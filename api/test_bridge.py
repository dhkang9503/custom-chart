import asyncio
import hashlib
import hmac
import json
import secrets
import tempfile
import time
import unittest
from decimal import Decimal
from unittest.mock import MagicMock, patch

from aiohttp import ClientSession, web
from aiohttp.test_utils import TestClient, TestServer

from gate import CONTRACT, Gate, GateError, PREFIX, CHANNELS
from ledger import Ledger
from server import EVENTS, RESOURCES, Service, application, failure_code, report_failure, signature


NOW = int(time.time())
ORDER = 9876543210123456789


def fixtures(path):
    if path == "accounts":
        return {"total": "690", "available": "445.2", "unrealised_pnl": "12.50",
                "position_margin": "240", "order_margin": "4.8", "user": 1234}
    if path == "contracts/BTC_USDT":
        return {"name": CONTRACT, "quanto_multiplier": "0.0001"}
    if path == "positions/BTC_USDT":
        return {"contract": CONTRACT, "user": 1234, "size": "280", "entry_price": "43098",
                "leverage": "0", "cross_leverage_limit": "5", "unrealised_pnl": "12.50"}
    if path == "orders":
        return [{"id": ORDER, "contract": CONTRACT, "status": "open", "size": "465",
                 "left": "185", "price": "43050", "create_time": NOW-200}]
    if path == "price_orders":
        return [{"id": 11, "initial": {"contract": CONTRACT, "close": True, "size": 0, "price": "0"},
                 "trigger": {"price": "42650", "rule": 2}, "status": "open", "create_time": NOW-150}]
    if path == "my_trades_timerange":
        return [{"trade_id": str(ORDER+1), "order_id": str(ORDER), "size": "280", "price": "43098",
                 "close_size": 0, "create_time": NOW-190, "fee": "-0.2", "role": "maker"}]
    if path == "orders_timerange":
        return [{"id": 11, "contract": CONTRACT, "status": "finished", "size": "-80", "left": "-80",
                 "create_time": NOW-200, "finish_time": NOW-100, "finish_as": "cancelled"},
                {"id": 12, "contract": CONTRACT, "status": "finished", "size": "20", "left": "0",
                 "create_time": NOW-205, "finish_time": NOW-90, "finish_as": "filled"}]
    if path == "position_close":
        return [{"side": "short", "time": NOW-300, "long_price": "45280.7", "short_price": "50290.3",
                 "pnl": "89.14", "pnl_fee": "-0.56", "pnl_fund": "0.1", "accum_size": "178"}]
    raise AssertionError(path)


class OfflineGate(Gate):
    async def get(self, endpoint, **params):
        return fixtures(endpoint)


class BridgeTests(unittest.IsolatedAsyncioTestCase):
    def test_startup_reporting_excludes_payloads_and_credentials(self):
        from pathlib import Path
        with tempfile.TemporaryDirectory() as root, patch("server.__file__", root + "/server.py"):
            marker = Path(root, ".readiness")
            report_failure(ValueError("private value"))
            self.assertFalse(marker.exists())
            marker.touch()
            report_failure(GateError(403, "accounts/private", "IP_FORBIDDEN"))
            self.assertEqual(marker.read_text(), "gate accounts 403 IP_FORBIDDEN\n")
            report_failure(GateError(400, "private/123", "arbitrary private value"))
            self.assertEqual(marker.read_text(), "gate other 400 other\n")
            self.assertEqual(failure_code(KeyError("PROXY_SECRET")), "missing PROXY_SECRET")
            self.assertEqual(failure_code(KeyError("private")), "KeyError")
            self.assertEqual(failure_code(ValueError("private")), "ValueError")

    async def test_gate_http_error_keeps_only_known_codes(self):
        async def reject(req):
            return web.json_response({"label": "INVALID_KEY", "message": "private"}, status=401)
        app = web.Application()
        app.router.add_get(PREFIX + "accounts", reject)
        async with TestServer(app) as server, ClientSession() as session:
            with patch("gate.REST", str(server.make_url("")).rstrip("/")):
                with self.assertRaises(GateError) as ctx:
                    await Gate(session, "demo", "mock").get("accounts")
            self.assertEqual(failure_code(ctx.exception), "gate accounts 401 INVALID_KEY")
            self.assertNotIn("private", str(ctx.exception))

    async def asyncSetUp(self):
        self.gate = OfflineGate(None, "demo", "mock")
        self.data = await self.gate.read(0, NOW)
        self.db = Ledger(":memory:")
        self.addCleanup(self.db.db.close)
        self.db.commit(*self.data)
        self.secret = secrets.token_hex(32)
        self.svc = Service(self.db, self.secret, "https://chart.invalid")
        self.svc.healthy = True

    async def test_normalization(self):
        snap, fills, history, _ = self.data
        self.assertEqual(snap["account"]["equity"], 702.5)
        self.assertEqual(snap["position"]["leverage"], 5)
        self.assertEqual(snap["position"]["marginMode"], "CROSS")
        entry, stop = snap["orders"]
        self.assertEqual(entry["id"], str(ORDER))
        self.assertEqual(entry["filledQuantity"], 0.028)
        self.assertEqual(entry["remainingQuantity"], 0.0185)
        self.assertEqual(stop["kind"], "SL")
        self.assertTrue(stop["closeAll"])
        self.assertEqual(fills[0]["id"], str(ORDER+1))
        self.assertEqual(fills[0]["orderId"], str(ORDER))
        self.assertEqual(history[0]["entryPrice"], 50290.3)
        self.assertEqual(history[0]["funding"], 0.1)
        self.assertNotIn('"user"', json.dumps(self.data))

    def test_trade_identity_is_stable_across_list_and_time_range(self):
        trade = fixtures("my_trades_timerange")[0]
        legacy = dict(trade)
        legacy["id"] = int(legacy.pop("trade_id"))
        self.assertEqual(self.gate.fill(trade), self.gate.fill(legacy))
        self.assertEqual(self.gate.fill(dict(trade, id=42))["id"], str(ORDER+1))
        del legacy["id"]
        with self.assertRaises(ValueError):
            self.gate.fill(legacy)

    async def test_short_and_non_exit_condition(self):
        raw = dict(fixtures("positions/BTC_USDT"), size="-280", leverage="3")
        pos = self.gate.position(raw)
        self.assertEqual(pos["side"], "SHORT")
        self.assertEqual(pos["marginMode"], "ISOLATED")
        t = fixtures("price_orders")[0]
        self.assertEqual(self.gate.order(t, pos)["kind"], "TP")
        t["initial"].update(size=100, close=False)
        self.assertEqual(self.gate.order(t, pos)["kind"], "TRIGGER")
        t["initial"]["reduce_only"] = True
        t["trigger"]["rule"] = 1
        self.assertEqual(self.gate.order(t, pos)["kind"], "SL")
        self.assertIsNone(self.gate.position(dict(raw, size="0")))
        with self.assertRaises(ValueError):
            self.gate.position(dict(raw, mode="dual_long"))

    async def test_no_execution_paths_or_dynamic_gate_routes(self):
        async with TestClient(TestServer(application(self.svc))) as c:
            for action in ('preview', 'manage', 'execute', 'lifecycle'):
                self.assertEqual((await c.post('/v1/' + action)).status, 404)
            for route in application(self.svc).router.routes():
                self.assertEqual(route.method, 'GET')
        client = Gate(None, 'test', 'fixture')
        self.assertFalse(hasattr(client, 'request'))
        for route in ('orders/1', 'positions/ETH_USDT', '../orders', 'orders?status=open'):
            with self.assertRaises(ValueError):
                await client.get(route)
        for route, order_id in [('positions', '1'), ('orders', '../1'), ('orders', '1?x'),
                                ('orders', '9'*25), ('orders', '')]:
            with self.assertRaises(ValueError):
                await client.get(route, order_id=order_id)

    async def test_readiness_checks_running_routes(self):
        async with TestClient(TestServer(application(self.svc))) as c:
            res = await c.get("/readyz")
            self.assertEqual(res.status, 200)
            self.assertEqual(await res.json(), {"ready": True, "readOnly": True})
        mixed = application(self.svc)
        mixed.router.add_post("/fixture", self.svc.read)
        async with TestClient(TestServer(mixed)) as c:
            res = await c.get("/readyz")
            self.assertEqual(res.status, 503)
            self.assertEqual(await res.json(), {"ready": False, "readOnly": False})

    async def test_entire_and_partial_protection(self):
        for side, size, tp, sl in [('LONG', -80, 1, 2), ('SHORT', 80, 2, 1)]:
            for kind, rule in [('TP', tp), ('SL', sl)]:
                t = fixtures('price_orders')[0]
                t['trigger']['rule'] = rule
                entire = self.gate.order(t, {'side': side})
                self.assertTrue(entire['closeAll'])
                self.assertEqual(entire['kind'], kind)
                t['initial'].update(size=size, close=False, reduce_only=True)
                partial = self.gate.order(t, {'side': side})
                self.assertFalse(partial['closeAll'])
                self.assertEqual(partial['remainingQuantity'], 0.008)
                self.assertEqual(partial['kind'], kind)

    async def test_pagination_and_decimal_contracts(self):
        class Paged(OfflineGate):
            async def get(self, endpoint, **params):
                return [1] * (100 if params["offset"] == 0 else 5)
        gate = Paged(None, "", "")
        self.assertEqual(len(await gate.pages("orders")), 105)
        gate.multiplier = Decimal("0.001")
        self.assertEqual(gate.btc("-2.1"), .0021)

    async def test_restart_and_late_replay(self):
        with tempfile.TemporaryDirectory() as d:
            path = d + "/state.sqlite"
            ledger = Ledger(path)
            ledger.commit(*self.data)
            batch = ledger.pending()
            self.assertEqual({e["type"] for e in batch},
                             {"POSITION_UPDATED", "POSITION_CLOSED", "PARTIALLY_FILLED", "FILLED",
                              "ORDER_CREATED", "ORDER_CANCELLED"})
            ledger.db.close()
            ledger = Ledger(path)
            self.assertEqual(ledger.snapshot, self.data[0])
            self.assertEqual(ledger.pending(), batch)
            ledger.acknowledge(batch)
            ledger.commit(*self.data)
            self.assertEqual(ledger.pending(), [])
            self.assertEqual(len(ledger.recent("fills", 20)), 1)
            self.assertEqual(len(ledger.recent("history", 20)), 1)
            ledger.db.close()

    async def test_paper_market_only_fixed_signed_public_data(self):
        def headers(path):
            stamp, nonce = str(int(time.time())), secrets.token_hex(16)
            return {"X-Chart-Time": stamp, "X-Chart-Nonce": nonce,
                    "X-Chart-Signature": signature(self.secret, stamp, nonce, "GET", path)}
        session = self.svc.public_market = MagicMock()
        upstream = session.get.return_value.__aenter__.return_value
        upstream.status = 200
        upstream.json.return_value = [[60000, 1, 2, 1, 2]]
        base = "/v1/paper-market?"
        async with TestClient(TestServer(application(self.svc))) as c:
            k = base + "kind=klines&startTime=60000&endTime=95000"
            self.assertEqual((await c.get(k)).status, 403)
            self.assertEqual((await c.post(k)).status, 405)
            for query in ("kind=orders&fromId=0", "kind=klines&fromId=0",
                          "kind=aggTrades&fromId=0&symbol=ETHUSDT", "kind=aggTrades&fromId=0&fromId=1",
                          "kind=aggTrades&startTime=1&endTime=100000", "kind=klines&url=other"):
                path = base + query
                self.assertEqual((await c.get(path, headers=headers(path))).status, 400)
            session.get.assert_not_called()
            auth = headers(k)
            self.assertEqual(await (await c.get(k, headers=auth)).json(), [[60000, 1, 2, 1, 2]])
            self.assertEqual((await c.get(k, headers=auth)).status, 403)
            session.get.assert_called_once_with("https://fapi.binance.com/fapi/v1/klines",
                params={"interval": "1m", "limit": "499", "symbol": "BTCUSDT",
                        "startTime": "60000", "endTime": "95000"}, allow_redirects=False)
            path = base + "kind=aggTrades&fromId=12"
            upstream.status = 503
            self.assertEqual((await c.get(path, headers=headers(path))).status, 502)
            session.get.assert_called_with("https://fapi.binance.com/fapi/v1/aggTrades",
                params={"symbol": "BTCUSDT", "limit": "1000", "fromId": "12"}, allow_redirects=False)

    async def test_only_signed_fresh_reads(self):
        def headers(target, delta=0):
            stamp = str(int(time.time()) + delta)
            nonce = secrets.token_hex(16)
            return {"X-Chart-Time": stamp, "X-Chart-Nonce": nonce,
                    "X-Chart-Signature": signature(self.secret, stamp, nonce, "GET", target)}
        async with TestClient(TestServer(application(self.svc))) as c:
            for name in RESOURCES:
                path = f"/v1/{name}?symbol=BTCUSDT"
                self.assertEqual((await c.get(path)).status, 403)
                self.assertEqual((await c.get(path, headers=headers(path, -70))).status, 403)
                auth = headers(path)
                r = await c.get(path, headers=auth)
                self.assertEqual(r.status, 200)
                self.assertIn("no-store", r.headers["Cache-Control"])
                result = await r.json()
                self.assertTrue(result["fresh"])
                self.assertTrue(result["readOnly"])
                self.assertNotIn("enabled", result)
                self.assertNotIn("trading", result)
                self.assertEqual((await c.get(path, headers=auth)).status, 403)
            self.assertEqual((await c.get("/v1/orders", headers=headers("/v1/fills"))).status, 403)
            self.assertEqual((await c.post("/v1/orders")).status, 405)
            self.assertEqual((await c.delete("/v1/orders")).status, 405)
            self.db.snapshot["syncedAt"] -= 60000
            self.assertEqual((await c.get("/readyz")).status, 503)
            r = await c.get("/v1/snapshot", headers=headers("/v1/snapshot"))
            self.assertEqual(r.status, 503)
            self.assertNotIn("account", await r.json())

    async def test_rest_signatures_and_stream_wakeup(self):
        paths = []
        async def endpoint(req):
            text = "\n".join(("GET", req.path, req.query_string, hashlib.sha512(b"").hexdigest(),
                              req.headers["Timestamp"]))
            self.assertEqual(req.headers["SIGN"], hmac.new(b"mock", text.encode(), "sha512").hexdigest())
            paths.append(req.path)
            return web.json_response(fixtures(req.path[len(PREFIX):]))
        async def stream(req):
            ws = web.WebSocketResponse()
            await ws.prepare(req)
            for channel in CHANNELS:
                sub = await ws.receive_json()
                self.assertEqual(sub["channel"], channel)
                self.assertEqual(sub["payload"], ["1234", CONTRACT])
                await ws.send_json({"event":"subscribe","channel":channel,"result":{"status":"success"}})
            await ws.receive()
            return ws
        app = web.Application()
        app.router.add_get(PREFIX + "{rest:.*}", endpoint)
        app.router.add_get("/ws", stream)
        async with TestServer(app) as server, ClientSession() as session:
            with patch("gate.REST", str(server.make_url("")).rstrip("/")), \
                    patch("gate.WS", str(server.make_url("/ws")).replace("http:", "ws:")):
                gate = Gate(session, "demo", "mock")
                self.assertEqual(await gate.read(0, NOW), self.data)
                self.assertEqual(len(paths), 8)
                wake = asyncio.Event()
                task = asyncio.create_task(gate.watch(wake))
                try:
                    await asyncio.wait_for(wake.wait(), 2)
                    self.assertTrue(gate.streaming)
                finally:
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)

    async def test_webhook_signed_retry(self):
        async def hook(req):
            body = await req.text()
            self.assertEqual(req.headers["X-Chart-Signature"], signature(
                self.secret, req.headers["X-Chart-Time"], req.headers["X-Chart-Nonce"], "POST", EVENTS, body))
            return web.json_response({"accepted": len(json.loads(body)["events"]) if accept else 0})
        app = web.Application()
        app.router.add_post(EVENTS, hook)
        async with TestServer(app) as server, ClientSession() as session:
            self.svc.origin = str(server.make_url("")).rstrip("/")
            batch = self.db.pending()
            accept = False
            with self.assertRaises(RuntimeError):
                await self.svc.send(session, batch)
            self.assertEqual(batch, self.db.pending())
            accept = True
            await self.svc.send(session, batch)
            self.assertEqual([], self.db.pending())
