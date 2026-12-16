"""One chart, one BTC position. Only commands with a confirmed preview can add exposure."""
import asyncio
import json
import secrets
import time

from gate import CONTRACT, ERROR_LABELS, GateError, oid
from sizing import Refused, dec, entry_book, fmt, positive, quote, require, validate_levels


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

    @staticmethod
    def guard_errors(s):
        errors = {}
        for leg, label in s.get("rejectedGuards", {}).items():
            if leg in ("TP", "SL"):
                reason = label if label in ERROR_LABELS else "GATE_REJECTED"
                info = s.get("guardFailure", {}).get(leg, {})
                fields = ", ".join(info.get("fields", []))
                errors[leg] = " · ".join(filter(None, (str(info.get("status", "")), reason, fields)))
        return errors

    def summary(self):
        rows = self.db.execute("""SELECT data FROM executions WHERE state='done'
                                 ORDER BY stamp DESC LIMIT 250""")
        journal = []
        for row in rows:
            s = json.loads(row[0])
            journal.append({"ticket": s["ticket"], "planId": s["plan"]["id"],
                            "stage": s["stage"], "ended": s["ended"], "cause": s["cause"],
                            "loss": s["quote"]["loss"], "profit": s["quote"]["profit"],
                            "average": s["quote"]["average"], "result": s.get("result"),
                            "guardErrors": self.guard_errors(s)})
        s = self.active
        active = None
        if s:
            active = {k: s.get(k) for k in (
                "ticket", "plan", "settings", "stage", "warning", "failed", "protected", "stopping",
                "revision", "open", "held", "quote", "pendingClose", "protection",
            )}
            active["guardErrors"] = self.guard_errors(s)
            active["retryGuards"] = self.recoverable(s, self.service.ledger.snapshot)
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
             "member": args["member"], "quote": q, "plan": plan, "settings": settings,
             "guardMode": "entire_limit"}
        self.save(s)
        return {k: s[k] for k in ("ticket", "expires", "quote")}

    async def execute(self, args):
        s = self.find("ticket=?", (args["ticket"],))
        require(s and s["member"] == args["member"] and s["plan"] == args["plan"], "stale")
        if s["state"] != "preview":
            return {"accepted": True, "duplicate": True}
        require(s.get("guardMode") == "entire_limit" and "immediateCount" in s["quote"]
                and clock() < s["expires"], "stale")
        plan, settings, q = s["plan"], s["settings"], s["quote"]
        fresh = await self.calculate(plan, settings)
        require(all(q[k] == fresh[k] for k in ("orders", "mode", "previousLeverage", "feeBps",
                                               "tick", "mult", "step")), "stale")
        require(clock() < s["expires"], "stale")
        # A change of spread cannot change a single submitted limit or size.
        s["quote"] = fresh
        now = clock()
        # Persist intent BEFORE the first exchange mutation. A crash can never resubmit an entry.
        s.update(state="active", stage="대기", started=now, cursor=now, orders={}, guards={},
                 revision=1, originalSl=plan["sl"], open=[], held=0, failed=[], protected=False,
                 protection={"SL": "waiting", "TP": "waiting"}, submitting=True)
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

    async def before_next_batch(self, s, offset):
        # All previous contracts must still be either resting or held. If an
        # earlier batch crossed the book, verify both exits before adding more.
        expected = sum(dec(o["quantity"]) for o in s["quote"]["orders"][:offset])
        for _ in range(3):
            snap = await self.service.read_snapshot()
            opened, guards, pending, filled = self.identify(s, snap)
            pos = snap["position"]
            held = dec(pos["quantity"]) if pos else dec(0)
            require(not s.get("mixed") and not s.get("stopping") and
                    (not pos or pos["side"] == s["plan"]["side"]), "mixed")
            require(len(snap["orders"]) == len(opened) + len(guards), "mixed")
            resting = sum(dec(o["remainingQuantity"]) for o in opened)
            if pending or filled != held or held + resting != expected:
                continue
            if pos and not await self.protect(s, guards, pos):
                require(not s.get("stopping"), "protection")
                continue
            book = (await self.gate.get("tickers", contract=CONTRACT))[0]
            entry_book(s["plan"], book, has_position=pos is not None)
            return
        raise Refused("stale")

    async def submit(self, s):
        orders = s["quote"]["orders"]
        for offset in range(0, len(orders), 10):
            if offset:
                await self.before_next_batch(s, offset)
            require(clock() < s["expires"], "stale")
            batch = []
            for i, row in enumerate(orders[offset:offset+10], offset):
                tag = "t-c" + s["ticket"][:20] + "-" + str(i)
                s["orders"][tag] = {"index": i}
                batch.append({"contract": CONTRACT, "size": row["size"], "price": row["price"],
                              "tif": "gtc", "text": tag})
            self.save(s)
            results = await self.gate.request("POST", "batch_orders", batch)
            require(isinstance(results, list) and len(results) == len(batch))
            for order, result in zip(batch, results):
                item = s["orders"][order["text"]]
                require(type(result.get("succeeded")) is bool)
                if result["succeeded"]:
                    require(result.get("text", order["text"]) == order["text"])
                    item["id"] = oid(result["id"])
                    if (result.get("status") == "finished" and result.get("finish_as") == "filled"
                            and result.get("left") is not None and dec(result["left"]) == 0):
                        item["filledOnSubmit"] = True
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
        guards = [o for o in snap["orders"] if o["id"] in s["guards"]]
        trades = self.history(s, "fills")
        fills = [o for o in trades if o["orderId"] in ids]
        if fills:
            opening = "BUY" if s["plan"]["side"] == "LONG" else "SELL"
            if any(f["orderId"] not in ids and f["at"] >= fills[0]["at"] and
                   f["side"] == opening for f in trades):
                s["mixed"] = True
        filled = sum((dec(f["quantity"]) for f in fills), dec(0))
        by_order = dec(0)
        for item in s["orders"].values():
            order = known.get(item.get("id"), {})
            if item.get("filledOnSubmit"):
                by_order += dec(s["quote"]["orders"][item["index"]]["quantity"])
            else:
                by_order += dec(order.get("filledQuantity", order.get("filled", 0)))
        total = max(filled, by_order, dec(s.get("filled", 0)))
        s["filled"] = float(total)
        if fills:
            s["first"] = fills[0]["at"]
        pending = [v for v in s["orders"].values() if not v.get("rejected")
                   and not v.get("cancelledEmpty") and not v.get("filledOnSubmit") and v.get("id") not in known]
        return opened, guards, pending, total

    @staticmethod
    def cancelled_empty(raw, key):
        # A successful HTTP response alone does not exclude a fill racing the cancellation.
        return (isinstance(raw, dict) and raw.get("contract") == CONTRACT and
                str(raw.get("id")) == key and raw.get("status") == "finished" and
                raw.get("finish_as") == "cancelled" and raw.get("left") is not None and
                dec(raw.get("size", 0)) != 0 and abs(dec(raw["size"])) == abs(dec(raw["left"])))

    async def cancel(self, s, orders):
        entries = {item["id"]: item for item in s["orders"].values() if "id" in item}
        for o in orders:
            key = o["id"]
            path = ("price_orders/" + oid(key[8:]) if key.startswith("trigger:")
                    else "orders/" + oid(key))
            raw = await self.gate.request("DELETE", path)
            if key in entries and self.cancelled_empty(raw, key):
                entries[key]["cancelledEmpty"] = True
                self.save(s)

    async def verify_empty(self, s, snap, pending):
        # The time-range feed may omit zero-fill cancellations. Prefer an
        # authoritative terminal response for every missing entry.
        if (snap["orders"] or snap["position"] or s.get("filled") or s.get("mixed")
                or s.get("first") or s.get("pendingClose") or s.get("guards")
                or s.get("pendingGuards") or self.history(s, "fills")):
            s.pop("emptySince", None)
            return "resetConflict"
        now = snap["syncedAt"]
        if now < s.get("lookupAfter", 0):
            return "resetLookup"
        missing = False
        lookups = 0
        # Limit per-cycle requests even for a 100-entry grid.
        for item in pending:
            key = item.get("id")
            if not key or item.get("notFound"):
                missing = True
                continue
            if lookups == 5:
                return "resetChecking"
            lookups += 1
            try:
                raw = await self.gate.get("orders/" + oid(key))
                if not self.cancelled_empty(raw, key):
                    s["lookupAfter"] = now + 10000
                    s.pop("emptySince", None)
                    return "resetConflict"
                item["cancelledEmpty"] = True
            except GateError as exc:
                if exc.status not in (400, 404) or exc.label != "ORDER_NOT_FOUND":
                    s["lookupAfter"] = now + 10000
                    return "resetLookup"
                item["notFound"] = True
                missing = True
        if not missing:
            return None
        # No ID or the exchange has aged the order out. A missing order is not
        # proof of cancellation. Never dismiss a lost submission without a reset.
        if any(not i.get("id") for i in pending) and s.get("stopping") != "reset":
            return "resetNeeded"
        start = s["started"]
        since = s.setdefault("emptySince", now)
        if now - since < 2000 or now < start + 120000:
            return "resetWaiting"
        if now - start > 604798000:
            return "resetConflict"
        # Verify the full execution interval, not only the latest polling window.
        fills = await self.gate.pages("my_trades_timerange", **{"from": start // 1000 - 1,
                                                               "to": now // 1000})
        if fills:
            s.pop("emptySince", None)
            return "resetConflict"
        return None

    @staticmethod
    def guard_body(plan, kind, planned=False):
        # Gate resolves size=0 + close at trigger time, including later fills.
        # A nonzero GTC limit stays on the book if the market gaps through it.
        long = plan["side"] == "LONG"
        price = fmt(positive(plan[kind.lower()]))
        return {"initial": {"contract": CONTRACT, "size": 0, "amount": "0", "price": price,
                            "tif": "gtc", "text": "api", "close": True, "reduce_only": True},
                "trigger": {"price": price, "price_type": 0, "strategy_type": 0,
                            "rule": 1 if long == (kind == "TP") else 2, "expiration": 604800},
                "order_type": ("plan-" if planned else "") + "close-" + plan["side"].lower() + "-position"}

    @staticmethod
    def matches_guard(order, plan, kind):
        target = dec(plan[kind.lower()])
        close = "close-" + plan["side"].lower() + "-position"
        return (order["kind"] == kind and order["closeAll"] and order["reduceOnly"]
                and order["side"] == ("SELL" if plan["side"] == "LONG" else "BUY")
                and order["orderType"] in (close, "plan-" + close)
                and order["triggerBasis"] == 0 and order["timeInForce"] == "gtc"
                and dec(order["price"]) == target and dec(order["triggerPrice"]) == target)

    def recoverable(self, s, snap):
        # Manual orders never confer ownership. A conflicting order, resting
        # child, ambiguous response or a changed position blocks this command.
        rejected = s.get("rejectedGuards", {})
        pos = snap.get("position") if snap else None
        if (not rejected or not pos or s.get("pendingGuards") or s.get("pendingClose")
                or s.get("mixed") or s.get("submitting") or s.get("open")
                or pos["side"] != s["plan"]["side"] or pos["quantity"] != s["held"]
                or dec(s["held"]) > dec(s.get("filled", 0))):
            return []
        kept = s["guards"]
        if (set(kept) != {o["id"] for o in snap["orders"]}
                or set(kept.values()) != {"TP", "SL"} - set(rejected)
                or len(kept) + len(rejected) != 2):
            return []
        if not all(self.matches_guard(o, s["plan"], kept[o["id"]]) for o in snap["orders"]):
            return []
        return [kind for kind in ("SL", "TP") if kind in rejected]

    async def ensure_guard(self, s, kind, guards, pos, retry=False):
        # Never infer ownership from price or blindly repeat a lost POST after restart.
        if not retry and kind in s.get("rejectedGuards", {}):
            return "error"
        if kind in s.get("pendingGuards", {}):
            return "unknown"
        keys = [key for key, leg in s["guards"].items() if leg == kind]
        if len(keys) > 1:
            return "error"
        if keys:
            key = keys[0]
            current = next((o for o in guards if o["id"] == key), None)
            if current is None:
                # A triggered GTC order may still be resting or partially filled.
                # Missing from the trigger list alone is NOT a reason to resubmit.
                raw = await self.gate.get("price_orders/" + oid(key[8:]))
                require(oid(raw["id"]) == key[8:], "protection")
                if raw.get("status") == "open":
                    current = self.gate.order(raw, pos)
                elif raw.get("finish_as") == "succeeded" or raw.get("trade_id") not in (None, "", 0, "0"):
                    return "triggered"
                elif raw.get("status") == "finished" and raw.get("finish_as") in ("cancelled", "expired"):
                    del s["guards"][key]
                else:
                    return "error"
            if current:
                return "confirmed" if self.matches_guard(current, s["plan"], kind) else "error"

        if retry:
            require(not keys and kind in s.get("rejectedGuards", {}), "protection")
            s.setdefault("plannedGuards", {})[kind] = True
        body = self.guard_body(s["plan"], kind, s.get("plannedGuards", {}).get(kind, False))
        s.setdefault("pendingGuards", {})[kind] = clock()
        # Persist the in-flight marker in the same write that clears a rejection.
        if retry:
            del s["rejectedGuards"][kind]
            s.get("guardFailure", {}).pop(kind, None)
        self.save(s)
        try:
            result = await self.gate.request("POST", "price_orders", body)
        except GateError as error:
            if error.status in (400, 401, 403, 404, 422):
                del s["pendingGuards"][kind]
                s.setdefault("rejectedGuards", {})[kind] = error.label
                s.setdefault("guardFailure", {})[kind] = {"status": error.status, "fields": error.fields}
                self.save(s)
            raise
        key = "trigger:" + oid(result["id"])
        require(key not in s["guards"], "protection")
        s["guards"][key] = kind
        del s["pendingGuards"][kind]
        self.save(s)
        self.service.wake.set()
        return "checking"

    async def protect(self, s, guards, pos, retry=()):
        # Submit both legs on the first owned fill. A slow/failing leg must not
        # delay the other. Confirm the two IDs against the exchange on every read.
        async def check(kind):
            try:
                return await self.ensure_guard(s, kind, guards, pos, kind in retry)
            except Exception:
                return "unknown" if kind in s.get("pendingGuards", {}) else "error"

        sl, tp = await asyncio.gather(check("SL"), check("TP"))
        s["protection"] = {"SL": sl, "TP": tp}
        if "triggered" in (sl, tp):
            s.update(warning="limitPending", stopping="exit")
        if any(status in ("unknown", "error") for status in (sl, tp)):
            s.update(warning="protection", stopping="protect")
        return sl == tp == "confirmed"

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
        s["protected"] = False
        s["protection"] = dict.fromkeys(("SL", "TP"), "checking" if pos or filled else "waiting")
        # Gate's parallel reads can straddle a fill. Re-read once in this cycle
        # before classifying new exposure as external or a reduction as an exit.
        previous = held
        if (not s.get("mixed") and (not pos or pos["side"] == plan["side"])
                and (dec(held) > filled or (dec(held) < filled and not s.get("stopping")))):
            snap = await self.service.read_snapshot()
            opened, guards, pending, filled = self.identify(s, snap)
            pos = snap["position"]
            held = pos["quantity"] if pos else 0
        ids = [o["id"] for o in opened]
        if (ids, held) != (s["open"], s["held"]):
            s.update(open=ids, held=held, revision=s["revision"]+1)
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
                await self.cancel(s, opened)
            return
        # Any reduction stops accumulation, including a manual partial close on Gate.
        if filled and dec(held) < filled and not s.get("stopping"):
            if previous == held:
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
            if s["protected"] and not s.get("pendingClose") and s.get("warning") == "uncertain" and not pending:
                s.pop("warning", None)
            if s.get("pendingClose"):
                if any(o.get("tag") == s["pendingClose"] for o in self.history(s, "completed")):
                    del s["pendingClose"]
                else:
                    s["warning"] = "uncertain"
        if opened and s.get("stopping"):
            self.save(s)
            await self.cancel(s, opened)
            self.service.wake.set()
            return
        if pending:
            if opened or pos or filled:
                s.setdefault("warning", "uncertain")
                s.pop("emptySince", None)
                return
            try:
                warning = await self.verify_empty(s, snap, pending)
            except Exception:
                s["lookupAfter"] = snap["syncedAt"] + 10000
                warning = "resetLookup"
            if warning:
                s["warning"] = warning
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
            await self.cancel(s, guards)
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
        if not s and args.get("action") == "reset":
            prior = self.lifecycle(args["ticket"])
            if prior.get("state") == "done" and prior.get("stage") == "대기":
                return {"accepted": True}
        require(s and s["ticket"] == args["ticket"] and args["revision"] == s["revision"], "stale")
        action = args["action"]
        snap = self.service.ledger.snapshot
        opened, guards, pending, filled = self.identify(s, snap)
        pos = snap["position"]
        require(action in ("cancel", "reset", "close", "protect", "retryGuards"))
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
                await self.cancel(s, matches)
            else:
                require(opened or (pending and not pos and not filled), "stale")
                if pending and not opened and not filled and not pos:
                    require(action == "reset" and not snap["orders"] and not self.history(s, "fills")
                            and not s.get("mixed") and not s.get("guards"), "resetConflict")
                if action == "reset":
                    s["warning"] = "resetChecking"
                s["stopping"] = action
                self.save(s)
                await self.cancel(s, opened)
                self.service.wake.set()
            return {"accepted": True}

        require(not s.get("mixed") and pos and pos["side"] == s["plan"]["side"] and dec(pos["quantity"]) <= filled
                and not pending and not s.get("pendingClose"), "mixed")
        require(not opened, "cancelFirst")
        q = s["quote"]
        if action == "retryGuards":
            retry = self.recoverable(s, snap)
            require(retry and args.get("id") == "+".join(retry), "guardConflict")
            require(args.get("tp") == s["plan"]["tp"] and args.get("sl") == s["plan"]["sl"], "stale")
            book = (await self.gate.get("tickers", contract=CONTRACT))[0]
            entry_book(s["plan"], book, has_position=True)
            s.pop("warning", None)
            s["protected"] = await self.protect(s, guards, pos, retry)
            self.save(s)
            self.service.wake.set()
            return {"accepted": True, "warning": s.get("warning")}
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
            require(s.get("protected") and len(guards) == 2 and
                    all(self.matches_guard(o, s["plan"], s["guards"][o["id"]]) for o in guards),
                    "protection")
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
                full = next((o for o in guards if s["guards"][o["id"]] == kind and
                             self.matches_guard(o, s["plan"], kind)), None)
                require(full, "protection")
                key = oid(full["id"][8:])
                limit = fmt(dec(price))
                s["protected"] = False
                s["protection"][kind] = "checking"
                self.save(s)
                await self.gate.request("PUT", "price_orders/amend/" + key,
                                        {"order_id": int(key), "trigger_price": limit,
                                         "close": True, "size": 0, "price": limit, "price_type": 0})
                s["plan"][kind.lower()] = price
                self.save(s)
        return {"accepted": True}
