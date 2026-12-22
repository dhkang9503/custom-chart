"""Gate v4 adapter. All output quantities are BTC, times are UTC ms."""
import asyncio
import hashlib
import hmac
import json
import math
import re
import time
from decimal import Decimal
from urllib.parse import urlencode

import aiohttp

CONTRACT = "BTC_USDT"
PREFIX = "/api/v4/futures/usdt/"
REST = "https://api.gateio.ws"
WS = "wss://fx-ws.gateio.ws/v4/ws/usdt"
CHANNELS = ("futures.orders", "futures.usertrades", "futures.positions")
READ_ROUTES = {"contracts", "accounts", "positions", "orders", "price_orders",
               "my_trades", "my_trades_timerange", "position_close", "orders_timerange"}
ERROR_LABELS = {"INVALID_KEY", "INVALID_SIGNATURE", "IP_FORBIDDEN", "READ_ONLY",
                "REQUEST_EXPIRED", "MISSING_REQUIRED_HEADER", "INVALID_PARAM_VALUE",
                "INVALID_PARAMETER", "INVALID_CREDENTIALS", "FORBIDDEN", "ACCOUNT_LOCKED",
                "USER_NOT_FOUND", "POSITION_NOT_FOUND", "ORDER_NOT_FOUND", "TOO_MANY_REQUESTS", "UNAUTHORIZED",
                "INVALID_ARGUMENT", "INVALID_REQUEST_BODY", "INVALID_REQUEST", "INVALID_ORDER_TYPE",
                "INVALID_PRICE", "INVALID_SIZE", "INVALID_ORDER_SIZE", "INVALID_TRIGGER_PRICE",
                "CONTRACT_NOT_FOUND", "POSITION_EMPTY", "POSITION_CLOSED", "ORDER_SIZE_TOO_SMALL",
                "ORDER_SIZE_TOO_LARGE", "PRICE_TOO_HIGH", "PRICE_TOO_LOW", "INSUFFICIENT_AVAILABLE",
                "AUTO_INVALID_PARAM", "AUTO_ORDER_EXCEED", "AUTO_TRIGGER_PRICE_LESS_LAST",
                "AUTO_TRIGGER_PRICE_LARGER_LAST", "ORDER_POC_IMMEDIATE", "REDUCE_EXCEEDED"}


class OrderNotRetained(Exception):
    """A known numeric ID was explicitly not found and is absent from history."""


class GateError(RuntimeError):
    def __init__(self, status, endpoint, label, message=None):
        super().__init__(f"Gate HTTP {status}")
        route = endpoint.split("/", 1)[0]
        self.route = route if route in READ_ROUTES else "other"
        self.status = status
        self.label = label if isinstance(label, str) and label in ERROR_LABELS else "other"
        # Only fixed field names may appear in diagnostics. Never store a raw response.
        self.fields = []
        if endpoint == "price_orders" and isinstance(message, str):
            words = set(re.findall(r"[a-z_]+", message.lower()))
            self.fields = sorted(words & {"order_type", "strategy_type", "price_type", "trigger",
                                          "rule", "expiration", "tif", "price", "size", "amount",
                                          "reduce_only", "close", "position", "contract", "json"})


def sign(secret, message):
    return hmac.new(secret.encode(), message.encode(), hashlib.sha512).hexdigest()


def number(v):
    value = float(v)
    if not math.isfinite(value):
        raise ValueError("Non-finite value")
    return value


def optional(v):
    return None if v in (None, "") else number(v)


def ms(t):
    return int(Decimal(str(t)) * 1000)


def oid(value):
    if not str(value).isdigit():
        raise ValueError("Missing identifier")
    return str(value)


class Gate:
    def __init__(self, session, key, secret):
        self.session = session
        self.key = key
        self.secret = secret
        self.uid = None
        self.multiplier = None
        self.streaming = False

    async def get(self, endpoint, *, order_id=None, **params):
        if endpoint not in (READ_ROUTES - {"contracts", "positions"}) | {
                "contracts/" + CONTRACT, "positions/" + CONTRACT}:
            raise ValueError("Unsupported Gate resource")
        if order_id is not None:
            if (endpoint != "orders" or params or not isinstance(order_id, str)
                    or not re.fullmatch("[0-9]{1,24}", order_id)):
                raise ValueError("Invalid Gate order lookup")
            endpoint += "/" + order_id
        path, query = PREFIX + endpoint, urlencode(params)
        stamp = str(int(time.time()))
        message = "\n".join(("GET", path, query, hashlib.sha512(b"").hexdigest(), stamp))
        headers = {"KEY": self.key, "Timestamp": stamp, "SIGN": sign(self.secret, message),
                   "X-Gate-Size-Decimal": "1"}
        url = REST + path + ("?" + query if query else "")
        async with self.session.get(url, headers=headers, allow_redirects=False) as response:
            if response.status not in (200, 201, 202, 204):
                try:
                    error = await response.json()
                except (ValueError, aiohttp.ClientError):
                    error = None
                label = error.get("label") if isinstance(error, dict) else None
                if (response.status == 404 and endpoint == "positions/" + CONTRACT
                        and label == "POSITION_NOT_FOUND"):
                    return {"contract": CONTRACT, "size": 0}
                raise GateError(response.status, endpoint, label,
                                error.get("message") if isinstance(error, dict) else None)
            return await response.json() if response.status != 204 else {}

    async def pages(self, endpoint, **params):
        items = []
        for offset in range(0, 10000, 100):
            page = await self.get(endpoint, contract=CONTRACT, limit=100, offset=offset, **params)
            if not isinstance(page, list):
                raise ValueError("Expected a list")
            items.extend(page)
            if len(page) < 100:
                return items
        # Never commit a truncated view as a complete set of open orders.
        raise ValueError("Page limit exceeded")

    async def watch(self, wake):
        """Private streams wake reconciliation. REST remains authoritative on reconnect."""
        delay = 2
        while True:
            if not self.uid:
                await asyncio.sleep(2)
                continue
            try:
                async with self.session.ws_connect(WS, heartbeat=20, timeout=aiohttp.ClientWSTimeout(ws_receive=65)) as ws:
                    confirmed = set()
                    for channel in CHANNELS:
                        stamp = int(time.time())
                        auth = sign(self.secret, f"channel={channel}&event=subscribe&time={stamp}")
                        await ws.send_json({
                            "time": stamp, "channel": channel, "event": "subscribe",
                            "payload": [self.uid, CONTRACT],
                            "auth": {"method": "api_key", "KEY": self.key, "SIGN": auth},
                        })
                    async for msg in ws:
                        if msg.type != aiohttp.WSMsgType.TEXT:
                            break
                        data = msg.json()
                        if data.get("error"):
                            break
                        if data.get("channel") not in CHANNELS:
                            continue
                        if data["event"] == "subscribe" and data["result"]["status"] == "success":
                            confirmed.add(data["channel"])
                            if len(confirmed) == len(CHANNELS):
                                self.streaming = True
                                delay = 2
                                wake.set()
                        elif data["event"] == "update":
                            wake.set()
            except (aiohttp.ClientError, OSError, ValueError, KeyError, TypeError, AttributeError):
                pass
            finally:
                self.streaming = False
            await asyncio.sleep(delay)
            delay = min(60, delay * 2)

    def btc(self, size):
        return number(abs(Decimal(str(size))) * self.multiplier)

    def position(self, p):
        if p["contract"] != CONTRACT or p.get("mode", "single") != "single":
            raise ValueError("Expected a one-way BTC position")
        size = number(p["size"])
        if not size:
            return None
        leverage = number(p["leverage"])
        return {
            "side": "LONG" if size > 0 else "SHORT",
            "quantity": self.btc(size), "entryPrice": number(p["entry_price"]),
            "leverage": leverage or optional(p.get("cross_leverage_limit")),
            "marginMode": "ISOLATED" if leverage else "CROSS",
            "unrealizedPnl": number(p["unrealised_pnl"]),
        }

    def order(self, raw, position):
        item = raw.get("initial", raw)
        if item["contract"] != CONTRACT:
            raise ValueError("Unexpected order contract")
        trigger = raw.get("trigger")
        size = number(item.get("amount") or item.get("size", 0))
        auto = item.get("auto_size") or ""
        kind = raw.get("order_type") or ""
        closing = item.get("close") or item.get("is_close") or auto or "close-" in kind
        reduce = bool(closing or item.get("reduce_only") or item.get("is_reduce_only"))
        side = "BUY" if size > 0 else "SELL" if size < 0 else None
        if closing and (not side or "close-" in kind):
            if auto or "close-" in kind:
                side = "SELL" if "long" in auto + kind else "BUY" if "short" in auto + kind else None
            elif position:
                side = "SELL" if position["side"] == "LONG" else "BUY"
        quantity = self.btc(size)
        remaining = quantity if trigger else self.btc(item["left"])
        if remaining > quantity:
            raise ValueError("Unexpected remaining size")
        parent = str(raw.get("me_order_id") or "")
        if parent == "0":
            parent = ""
        rule = int(trigger["rule"]) if trigger else None
        purpose = "TRIGGER" if trigger else "REDUCE" if reduce else "LIMIT"
        if trigger and reduce and side and rule in (1, 2) and int(trigger.get("strategy_type", 0)) == 0:
            purpose = "TP" if (rule == 1) == (side == "SELL") else "SL"
        return {
            "id": ("trigger:" if trigger else "") + oid(raw["id"]),
            "tag": str(item.get("text", "")), "parentId": parent,
            "side": side, "kind": purpose, "reduceOnly": reduce,
            "closeAll": bool(closing and size == 0 and not parent),
            "orderType": kind, "timeInForce": item.get("tif"),
            "triggerBasis": int(trigger.get("price_type", 0)) if trigger else None,
            "price": number(item["price"]), "triggerPrice": number(trigger["price"]) if trigger else None,
            "triggerRule": rule, "quantity": quantity, "remainingQuantity": remaining,
            "filledQuantity": round(quantity - remaining, 12), "at": ms(raw["create_time"]),
        }

    def fill(self, t):
        size = number(t["size"])
        # my_trades_timerange uses trade_id, while my_trades uses id.
        trade_id = oid(t.get("trade_id", t.get("id")))
        return {
            "id": trade_id, "orderId": oid(t["order_id"]), "at": ms(t["create_time"]),
            "side": "BUY" if size > 0 else "SELL", "price": number(t["price"]),
            "quantity": self.btc(size), "closedQuantity": self.btc(t["close_size"]) if t.get("close_size") is not None else None,
            "fee": optional(t.get("fee")), "role": t.get("role"),
        }

    def closed(self, c):
        side = c["side"].upper()
        long, short = optional(c.get("long_price")), optional(c.get("short_price"))
        return {
            "id": f'{c["time"]}:{side}:{c.get("first_open_time", 0)}',
            "at": ms(c["time"]), "openedAt": ms(c.get("first_open_time") or 0), "side": side, "pnl": number(c["pnl"]),
            "fee": optional(c.get("pnl_fee")), "funding": optional(c.get("pnl_fund")),
            "entryPrice": long if side == "LONG" else short,
            "exitPrice": short if side == "LONG" else long,
            "quantity": self.btc(c["accum_size"]) if c.get("accum_size") is not None else None,
        }

    def finished_order(self, o):
        size, left = abs(Decimal(str(o["size"]))), abs(Decimal(str(o["left"])))
        if not size.is_finite() or not left.is_finite() or left > size:
            raise ValueError("Invalid finished order size")
        return {"id": oid(o["id"]), "at": ms(o["finish_time"]),
                "created": ms(o["create_time"]), "result": o.get("finish_as"),
                "tag": str(o.get("text") or ""), "filled": self.btc(size - left)}

    async def lookup_order(self, order_id, tag, created, snap):
        """Resolve a missing chart entry using the account's read credentials only."""
        try:
            raw = await self.get("orders", order_id=order_id)
        except GateError as error:
            if error.status != 404 and error.label != "ORDER_NOT_FOUND":
                raise
            # Gate drops zero-fill cancellations from single-order queries after
            # ten minutes. The rolling sync may also exclude the placement time.
            start = created // 1000 - 120
            end = min(snap["syncedAt"] // 1000, start + 604799)
            rows = await self.pages("orders_timerange", **{"from": start, "to": end})
            raw = next((o for o in rows if str(o.get("id")) == order_id), None)
            if (raw is None and error.label == "ORDER_NOT_FOUND" and error.status in (400, 404)
                    and end == snap["syncedAt"] // 1000 and end - created // 1000 >= 600):
                raise OrderNotRetained from None
            if raw is None:
                raise
        if (not isinstance(raw, dict) or str(raw.get("id")) != order_id
                or raw.get("contract") != CONTRACT or raw.get("text") not in (tag, "", None)
                or (raw.get("user") is not None and str(raw["user"]) != self.uid)):
            return None
        if raw.get("status") == "open":
            order = self.order(raw, snap["position"])
            return order if order["kind"] == "LIMIT" and order["tag"] == tag else None
        if (raw.get("status") != "finished" or not raw.get("finish_as")
                or not raw.get("finish_time") or not number(raw["size"])):
            return None
        return self.finished_order(raw)

    async def no_executions(self, order_id, created, now):
        # Check both the order-specific trade list and the complete overlap window.
        # An error, an incomplete page, or any sign of execution cannot clear a ticket.
        trades = await self.get("my_trades", contract=CONTRACT, order=order_id, limit=1)
        if trades != []:
            return False
        history = await self.pages("my_trades_timerange", **{"from": created // 1000 - 120,
                                                             "to": now // 1000})
        return all(oid(row["order_id"]) != order_id for row in history)

    async def read(self, since, now):
        # Bound recovery to a rolling week. Re-read overlaps to catch late fills.
        window = {"from": max(now - 604799, since - 120), "to": now}
        acct, raw, orders, triggers, fills, closes, finished, contract = await asyncio.gather(
            self.get("accounts"), self.get("positions/" + CONTRACT),
            self.pages("orders", status="open"), self.pages("price_orders", status="open"),
            self.pages("my_trades_timerange", **window),
            self.pages("position_close", **window), self.pages("orders_timerange", **window),
            self.get("contracts/" + CONTRACT),
        )
        mult = Decimal(contract["quanto_multiplier"])
        if not mult.is_finite() or mult <= 0 or contract["name"] != CONTRACT:
            raise ValueError("Invalid contract")
        self.multiplier = mult
        user = raw.get("user") or acct.get("user")
        self.uid = oid(user) if user else None
        pos = self.position(raw)
        balance, pnl = number(acct["total"]), number(acct["unrealised_pnl"])
        account = {
            "balance": balance, "equity": round(balance + pnl, 8),
            "available": number(acct["available"]), "positionMargin": number(acct["position_margin"]),
            "orderMargin": number(acct["order_margin"]),
        }
        completed = [self.finished_order(o) for o in finished
                     if o.get("status") == "finished" and o.get("finish_time") and o.get("finish_as")
                     and o.get("contract") == CONTRACT and o.get("size") is not None
                     and o.get("left") is not None]
        return ({"account": account, "position": pos, "gatePrice": optional(contract.get("last_price")),
                 "gateLeverage": optional(raw.get("leverage")) or optional(raw.get("cross_leverage_limit")),
                 "gateMode": "ISOLATED" if optional(raw.get("leverage")) else "CROSS",
                 "orders": [self.order(o, pos) for o in orders + triggers if o.get("status") == "open"],
                 "syncedAt": now * 1000},
                [self.fill(t) for t in fills], [self.closed(c) for c in closes], completed)
