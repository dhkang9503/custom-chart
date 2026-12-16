"""One chart, one BTC position. Only commands with a confirmed preview can add exposure."""
import asyncio
import json
import secrets
import time

from gate import CONTRACT, oid
from sizing import Refused, dec, fmt, positive, quote, require, validate_levels


def clock():
    return int(time.time() * 1000)


def encoded(obj):
    return json.dumps(obj, separators=(",", ":"), allow_nan=False, sort_keys=True)


async def binance(session, params):
    async with session.get("https://fapi.binance.com/fapi/v1/aggTrades",
                           params={"symbol": "BTCUSDT", "limit": 1000, **params},
                           allow_redirects=False) as response:
        if response.status != 200:
            raise Refused("market")
        return await response.json()


def reached(plan, value):
    return (value >= dec(plan["cancel"]) if plan["trigger"] == "이상"
            else value <= dec(plan["cancel"]))


async def invalidated(s, market):
    """Replay actual trades, including wicks missed while the service was restarting."""
    start = s["cursor"]
    end = min(start + 3599999, clock() - 1200)
    if start >= end:
        return False
    query = ({"fromId": s["nextId"]} if "nextId" in s
             else {"startTime": start, "endTime": end})
    ticks = await market(query)
    require(isinstance(ticks, list), "market")
    for t in ticks:
        if t["T"] > end:
            break
        if t["T"] >= start and reached(s["plan"], positive(t["p"])):
            s["exit"] = float(t["p"])
            return True
    if len(ticks) == 1000 and ticks[-1]["T"] <= end:
        s["nextId"] = int(ticks[-1]["a"]) + 1
        s["cursor"] = ticks[-1]["T"]
    else:
        s.pop("nextId", None)
        s["cursor"] = end + 1
    return False


class Trading:
    def __init__(self, service, market=None):
        self.service = service
        self.db = service.ledger.db
        self.market = market or (lambda args: binance(service.gate.session, args))
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS executions (
                ticket TEXT PRIMARY KEY, state TEXT, stamp INTEGER, data TEXT
            );
            CREATE UNIQUE INDEX IF NOT EXISTS one_active ON executions(state) WHERE state='active';

        """)
        self.active = self.find("state='active'")

    @property
    def gate(self):
        return self.service.gate

    def find(self, where, args=()):
        row = self.db.execute("SELECT data FROM executions WHERE " + where, args).fetchone()
        return json.loads(row[0]) if row else None

    def save(self, s):
        with self.db:
            self.db.execute("INSERT INTO executions VALUES(?,?,?,?) "
                            "ON CONFLICT(ticket) DO UPDATE SET state=excluded.state, "
                            "stamp=excluded.stamp, data=excluded.data",
                            (s["ticket"], s["state"], clock(), encoded(s)))
        if s["state"] == "active":
            self.active = s
        elif s is self.active:
            self.active = None

    def lifecycle(self, ticket):
        s = self.find("ticket=?", (ticket,))
        if not s:
            return {"state": "unknown"}
        if s["state"] == "preview":
            return {"state": "unused", "expires": s["expires"]}
        return {k: s.get(k) for k in ("state", "stage", "cause", "exit", "ended")} | {
            "planId": s["plan"]["id"], "tp": s["plan"]["tp"], "sl": s["plan"]["sl"],
        }

    def summary(self):
        rows = self.db.execute("""SELECT data FROM executions WHERE state='done'
                                 ORDER BY stamp DESC LIMIT 250""")
        journal = []
        for row in rows:
            s = json.loads(row[0])
            journal.append({"ticket": s["ticket"], "planId": s["plan"]["id"],
                            "stage": s["stage"], "ended": s["ended"], "cause": s["cause"],
                            "loss": s["quote"]["loss"], "profit": s["quote"]["profit"],
                            "average": s["quote"]["average"], "result": s.get("result")})
        s = self.active
        active = None
        if s:
            active = {k: s.get(k) for k in (
                "ticket", "plan", "settings", "stage", "warning", "failed", "protected", "stopping",
                "revision", "open", "held", "quote", "pendingClose",
            )}
        return {"active": active, "journal": journal}

    async def calculate(self, plan, settings):
        require(not self.active, "busy")
        contract, raw, account, orders, triggers, books = await asyncio.gather(
            self.gate.get("contracts/" + CONTRACT),
            self.gate.get("positions/" + CONTRACT), self.gate.get("accounts"),
            self.gate.pages("orders", status="open"), self.gate.pages("price_orders", status="open"),
            self.gate.get("tickers", contract=CONTRACT),
        )
        require(not orders and not triggers, "busy")
        require(len(books) == 1 and books[0]["contract"] == CONTRACT, "contract")
        if plan.get("cancel") is not None:
            ticks = await self.market({})
            require(bool(ticks), "market")
            require(not reached(plan, positive(ticks[-1]["p"])), "expired")
        return quote(plan, settings, contract, raw, account, books[0])

    async def preview(self, args):
        plan, settings = args["plan"], args["settings"]
        require(plan["stage"] == "대기" and isinstance(plan["id"], str))
        q = await self.calculate(plan, settings)
        with self.db:
            self.db.execute("DELETE FROM executions WHERE state='preview' AND stamp<?", (clock()-7*86400000,))

        s = {"state": "preview", "ticket": secrets.token_hex(16), "expires": clock()+45000,
             "member": args["member"], "quote": q, "plan": plan, "settings": settings}
        self.save(s)
        return {k: s[k] for k in ("ticket", "expires", "quote")}

    async def execute(self, args):
        s = self.find("ticket=?", (args["ticket"],))
        require(s and s["member"] == args["member"] and s["plan"] == args["plan"], "stale")
        if s["state"] != "preview":
            return {"accepted": True, "duplicate": True}
        require(clock() < s["expires"], "stale")
        plan, settings, q = s["plan"], s["settings"], s["quote"]
        fresh = await self.calculate(plan, settings)
        require(all(q[k] == fresh[k] for k in ("orders", "mode", "previousLeverage", "feeBps",
                                               "tick", "mult", "step")), "stale")
        require(clock() < s["expires"], "stale")
        now = clock()
        # Persist intent BEFORE the first exchange mutation. A crash can never resubmit an entry.
        s.update(state="active", stage="대기", started=now, cursor=now, orders={}, guards={},
                 revision=1, originalSl=plan["sl"], open=[], held=0, failed=[], protected=False, submitting=True)
        self.save(s)
        try:
            lev = settings["leverage"]
            if lev != q["previousLeverage"]:
                params = ({"leverage": "0", "cross_leverage_limit": str(lev)}
                          if q["mode"] == "CROSS" else {"leverage": str(lev)})
                await self.gate.request("POST", "positions/" + CONTRACT + "/leverage", **params)
                raw = await self.gate.get("positions/" + CONTRACT)
                require(raw["mode"] == "single" and not dec(raw["size"]) and
                        (dec(raw["leverage"]) == 0) == (q["mode"] == "CROSS") and
                        dec(raw["leverage"] if dec(raw["leverage"]) else raw["cross_leverage_limit"]) == lev,
                        "leverage")
            await self.submit(s)
        except Exception:
            s["warning"] = "uncertain"
            s["stopping"] = "failed"
        finally:
            s["submitting"] = False
            self.save(s)
            self.service.wake.set()
        return {"accepted": True, "warning": s.get("warning"), "failed": s["failed"]}

    async def submit(self, s):
        orders, plan = s["quote"]["orders"], s["plan"]
        for offset in range(0, len(orders), 10):
            if offset:
                # A stop or a cancellation may have happened during a prior chunk.
                # Never add another batch on a disappearing or partially filled grid.
                live = await self.gate.pages("orders", status="open")
                listed = {oid(o["id"]) for o in live}
                previous = {v["id"] for v in s["orders"].values()}
                require(listed == previous and all(dec(o["left"]) == dec(o["size"]) for o in live),
                        "stale")
            require(clock() < s["expires"], "stale")
            batch = []
            for i, row in enumerate(orders[offset:offset+10], offset):
                tag = "t-c" + s["ticket"][:20] + "-" + str(i)
                s["orders"][tag] = {"index": i}
                batch.append({"contract": CONTRACT, "size": row["size"], "price": row["price"],
                              "tif": "gtc", "text": tag,
                              "tpsl_tp_trigger_price": fmt(dec(plan["tp"])),
                              "tpsl_sl_trigger_price": fmt(dec(plan["sl"]))})
            self.save(s)
            results = await self.gate.request("POST", "batch_orders", batch)
            require(isinstance(results, list) and len(results) == len(batch))
            for order, result in zip(batch, results):
                item = s["orders"][order["text"]]
                require(type(result.get("succeeded")) is bool)
                if result["succeeded"]:
                    require(result.get("text", order["text"]) == order["text"])
                    item["id"] = oid(result["id"])
                else:
                    item["rejected"] = True
                    s["failed"].append(item["index"] + 1)
            self.save(s)
            if s["failed"]:
                s.update(stopping="failed", warning="partial")
                break

    def history(self, s, kind):
        rows = self.db.execute("SELECT data FROM journal WHERE category=? AND at>=? ORDER BY at",
                               (kind, s["started"] // 1000 * 1000 - 1000))
        return [json.loads(row[0]) for row in rows]

    def identify(self, s, snap):
        # Tags recover dropped batch responses. Price proximity never confers ownership.
        completed = self.history(s, "completed")
        known = {o["id"]: o for o in completed + snap["orders"]}
        for o in known.values():
            item = s["orders"].get(o.get("tag"))
            if item and not item.get("rejected"):
                require(item.get("id", o["id"]) == o["id"], "mixed")
                item["id"] = o["id"]
        ids = {v["id"] for v in s["orders"].values() if v.get("id")}
        opened = [o for o in snap["orders"] if o["id"] in ids]
        guards = [o for o in snap["orders"] if o["id"].startswith("trigger:") and
                  (o.get("parentId") in ids or o["id"] in s["guards"])]
        for o in guards:
            s["guards"][o["id"]] = o["kind"]
        trades = self.history(s, "fills")
        fills = [o for o in trades if o["orderId"] in ids]
        if fills:
            opening = "BUY" if s["plan"]["side"] == "LONG" else "SELL"
            if any(f["orderId"] not in ids and f["at"] >= fills[0]["at"] and
                   f["side"] == opening for f in trades):
                s["mixed"] = True
        filled = sum((dec(f["quantity"]) for f in fills), dec(0))
        by_order = sum((dec(known[i].get("filledQuantity", known[i].get("filled", 0)))
                        for i in ids if i in known), dec(0))
        total = max(filled, by_order, dec(s.get("filled", 0)))
        s["filled"] = float(total)
        if fills:
            s["first"] = fills[0]["at"]
        pending = any(not v.get("rejected") and v.get("id") not in known for v in s["orders"].values())
        return opened, guards, pending, total

    async def cancel(self, orders):
        for o in orders:
            key = o["id"]
            path = ("price_orders/" + oid(key[8:]) if key.startswith("trigger:")
                    else "orders/" + oid(key))
            await self.gate.request("DELETE", path)

    async def guard(self, s, kind, price):
        long = s["plan"]["side"] == "LONG"
        body = {"initial": {"contract": CONTRACT, "size": 0, "price": "0", "tif": "ioc",
                            "close": True, "reduce_only": True},
                "trigger": {"price": fmt(dec(price)), "price_type": 0, "strategy_type": 0,
                            "rule": 1 if long == (kind == "TP") else 2, "expiration": 604800},
                "order_type": "close-" + ("long" if long else "short") + "-position"}
        result = await self.gate.request("POST", "price_orders", body)
        key = "trigger:" + oid(result["id"])
        s["guards"][key] = kind
        self.save(s)
        return key

    async def protect(self, s, guards, pos):
        # Attached native triggers protect each fill even while EC2 is down.
        # If their combined size is insufficient, add a position-wide close trigger.
        ok = True
        for kind in ("SL", "TP"):
            target = s["plan"][kind.lower()]
            side = "SELL" if pos["side"] == "LONG" else "BUY"
            linked = [o for o in guards if o["kind"] == kind and o["reduceOnly"] and o["side"] == side]
            correct = [o for o in linked if o["triggerPrice"] == target]
            full = [o for o in correct if o["closeAll"]]
            covered = sum((dec(o["quantity"]) for o in correct), dec(0))
            if not full and covered < dec(pos["quantity"]):
                ok = False
                # Do not duplicate a write on unknown acknowledgement. Reconcile first.
                last = s.get("last" + kind, 0)
                if last and clock() - last <= 20000:
                    s["stopping"] = "protect"
                if clock() - last > 20000:
                    s["last" + kind] = clock()
                    self.save(s)
                    await self.guard(s, kind, target)
            elif full and not s["open"]:
                obsolete = [o for o in linked if o["id"] != full[0]["id"]]
                if obsolete:
                    await self.cancel(obsolete)
        return ok

    def finish(self, s, cause, result=None):
        if result:
            s["result"] = result
            s["stage"] = "익절" if result["pnl"] >= 0 else "손절"
        elif cause == "폐기선 도달":
            s["stage"] = "폐기"
        else:
            s["stage"] = "대기"
        s.update(state="done", ended=clock(), cause=cause, held=0, open=[], protected=False)
        self.save(s)

    async def reconcile(self):
        s = self.active
        if not s:
            return
        before = encoded(s)
        try:
            await self.advance(s, self.service.ledger.snapshot)
        except Exception as exc:
            s["warning"] = exc.args[0] if isinstance(exc, Refused) else "uncertain"
        finally:
            if before != encoded(s):
                self.save(s)

    async def advance(self, s, snap):
        if s.pop("submitting", False):
            s.update(stopping="failed", warning="uncertain")
        opened, guards, pending, filled = self.identify(s, snap)
        pos, plan = snap["position"], s["plan"]
        held = pos["quantity"] if pos else 0
        ids = [o["id"] for o in opened]
        if (ids, held) != (s["open"], s["held"]):
            s.update(open=ids, held=held, revision=s["revision"]+1)
        s["protected"] = False
        if s.get("warning") not in ("partial", "uncertain"):
            s.pop("warning", None)
        if not filled and not pos and plan.get("cancel") and not s.get("stopping"):
            try:
                if await invalidated(s, self.market):
                    s["stopping"] = "invalid"
            except Exception:
                s["warning"] = "market"
        if pos and (pos["side"] != plan["side"] or dec(held) > filled or s.get("mixed")):
            s["warning"] = "mixed"
            if opened:
                s["stopping"] = "mixed"
                self.save(s)
                await self.cancel(opened)
            return
        # Any reduction stops accumulation, including a manual partial close on Gate.
        if filled and dec(held) < filled and not s.get("stopping"):
            # The position and open-order snapshots arrive on independent REST calls.
            # Confirm a reduction before deleting the rest of an otherwise healthy grid.
            current = await self.gate.get("positions/" + CONTRACT)
            if self.gate.btc(current["size"]) == held:
                s["stopping"] = "exit"
            else:
                self.service.wake.set()
                s["warning"] = "settling"
                return
        if pos:
            s["stage"] = "부분체결" if opened else "진입"
            try:
                s["protected"] = await self.protect(s, guards, pos)
            except Exception:
                s["warning"] = "protection"
                s["stopping"] = "protect"
            if not s["protected"]:
                s["warning"] = "protection"
            elif not s.get("pendingClose") and s.get("warning") == "uncertain" and not pending:
                s.pop("warning", None)
            if s.get("pendingClose"):
                if any(o.get("tag") == s["pendingClose"] for o in self.history(s, "completed")):
                    del s["pendingClose"]
                else:
                    s["warning"] = "uncertain"
        if opened and s.get("stopping"):
            self.save(s)
            await self.cancel(opened)
            self.service.wake.set()
            return
        if pending:
            s["warning"] = "uncertain"
            return
        if opened or pos:
            return
        # A disappearance must have a terminal record. Recheck a flat account
        # before cleaning up guards, even if the earlier position read raced a fill.
        if filled:
            rows = [v for v in self.history(s, "history") if v["side"] == plan["side"]
                    and s.get("first") and v["at"] >= s["first"] // 1000 * 1000
                    and abs(v["openedAt"] - s["first"]) < 2000
                    and (v["quantity"] is None or dec(v["quantity"]) == filled)]
            if len(rows) != 1:
                s["warning"] = "settling"
                return
        if guards:
            raw = await self.gate.get("positions/" + CONTRACT)
            require(not dec(raw["size"]), "mixed")
            await self.cancel(guards)
            self.service.wake.set()
            return
        if filled:
            self.finish(s, "Gate 종료", rows[0])
        else:
            cause = {"invalid": "폐기선 도달", "failed": "주문 등록 실패",
                     "reset": "재설정"}.get(s.get("stopping"), "주문 취소")
            self.finish(s, cause)

    async def manage(self, args):
        s = self.active
        require(s and s["ticket"] == args["ticket"] and args["revision"] == s["revision"], "stale")
        action = args["action"]
        snap = self.service.ledger.snapshot
        opened, guards, pending, filled = self.identify(s, snap)
        pos = snap["position"]
        require(action in ("cancel", "reset", "close", "protect"))
        require(not s.get("submitting"), "stale")
        # A revision is consumed before I/O, including on a timeout.
        s["revision"] += 1
        self.save(s)
        if action in ("cancel", "reset"):
            if action == "reset":
                require(not filled and not pos, "busy")
            key = args.get("id")
            if key:
                matches = [o for o in opened if o["id"] == key]
                require(action == "cancel" and len(matches) == 1, "stale")
                await self.cancel(matches)
            else:
                require(opened or (pending and not pos and not filled), "stale")
                if pending and not opened and not filled and not pos:
                    # Only an explicit reset can release a lost acknowledgement.
                    require(action == "reset" and clock() - s["started"] > 120000
                            and not snap["orders"] and not self.history(s, "fills"), "uncertain")
                    self.finish(s, "재설정")
                    return {"accepted": True}
                s["stopping"] = action
                self.save(s)
                await self.cancel(opened)
            return {"accepted": True}

        require(not s.get("mixed") and pos and pos["side"] == s["plan"]["side"] and dec(pos["quantity"]) <= filled
                and not pending and not s.get("pendingClose"), "mixed")
        require(not opened, "cancelFirst")
        q = s["quote"]
        if action == "close":
            pct = args["percent"]
            require(type(pct) is int and 1 <= pct <= 100)
            mult, step = dec(q["mult"]), dec(q["step"])
            size = dec(pos["quantity"]) / mult
            part = (size * pct / 100 // step) * step
            require(part >= dec(q["minimum"]) and (part == size or size-part >= dec(q["minimum"])),
                    "minimum")
            tag = "t-x" + secrets.token_hex(12)
            s.update(pendingClose=tag, stopping="exit")
            self.save(s)
            await self.gate.request("POST", "orders", {
                "contract": CONTRACT, "price": "0", "tif": "ioc", "reduce_only": True,
                "size": fmt(-part if pos["side"] == "LONG" else part), "text": tag,
            })
        else:
            plan = {**s["plan"], "tp": args["tp"], "sl": args["sl"]}
            _, _, tp, sl = validate_levels(plan, dec(q["tick"]))
            original = dec(s["originalSl"])
            require(sl >= original if plan["side"] == "LONG" else sl <= original, "risk")
            book = (await self.gate.get("tickers", contract=CONTRACT))[0]
            last = positive(book["last"])
            require(min(tp, sl) < last < max(tp, sl), "marketable")
            for kind in ("SL", "TP"):
                price = plan[kind.lower()]
                if price == s["plan"][kind.lower()]:
                    continue
                # Amend a position-wide trigger in place. For linked child orders,
                # install and confirm the new guard before removing old coverage.
                full = next((o for o in guards if o["kind"] == kind and o["closeAll"]
                             and not o.get("parentId")), None)
                if full:
                    key = oid(full["id"][8:])
                    await self.gate.request("PUT", "price_orders/amend/" + key,
                                            {"order_id": int(key), "trigger_price": fmt(dec(price)),
                                             "close": True, "size": 0, "price": "0", "price_type": 0})
                else:
                    await self.guard(s, kind, price)
                s["plan"][kind.lower()] = price
                s["protected"] = False
                self.save(s)
        return {"accepted": True}
