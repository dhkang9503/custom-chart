import asyncio
import hashlib
import json
import secrets
import tempfile
import time
import unittest
from copy import deepcopy
from decimal import Decimal
from unittest.mock import patch

from aiohttp import ClientSession, web
from aiohttp.test_utils import TestClient, TestServer

from gate import CONTRACT, PREFIX, Gate, GateError, sign
from ledger import Ledger
from server import Service, application, signature
from sizing import Refused, quote
from trading import Trading, clock, invalidated

PLAN = dict(id="demo", stage="대기", side="SHORT", low=48670, high=48950, tp=44750, sl=51200,
            trigger="이하", cancel=43656, risk=3)
GRID = dict(count=10, shape="flat", leverage=10)
CONTRACT_DATA = dict(name=CONTRACT, quanto_multiplier="0.0001", order_price_round="0.1",
                     order_size_min="1", order_size_max="100000", leverage_min="1",
                     leverage_max="125", maker_fee_rate="0.0002", taker_fee_rate="0.0005")
POSITION = dict(mode="single", contract=CONTRACT, size="0", leverage="0",
                cross_leverage_limit="10", unrealised_pnl="0", entry_price="48670")
ACCOUNT = dict(total="690", available="680", unrealised_pnl="0", position_margin="0", order_margin="0")
BOOK = dict(contract=CONTRACT, highest_bid="45999", lowest_ask="46001", last="46000")
ACTOR = "e"*64


async def market(params):
    return [dict(a=1, T=params.get("startTime", clock()), p="46000")]


class SimulatedGate(Gate):
    """Local deterministic exchange, no credentials, no network."""
    def __init__(self):
        super().__init__(None, "demo", "dummy")
        self.raw = POSITION.copy()
        self.account = ACCOUNT.copy()
        self.book = BOOK.copy()
        self.entries, self.triggers, self.completed, self.fills, self.closes = [], [], [], [], []
        self.trigger_history = {}
        self.details = {}
        self.writes = []
        self.seq = 1000
        self.reject = self.timeout = self.no_stop = False

    def uid_next(self):
        self.seq += 1
        return self.seq

    async def get(self, endpoint, **params):
        if endpoint.startswith("orders/"):
            key = int(endpoint.split("/")[-1])
            if key not in self.details:
                raise GateError(404, endpoint, "ORDER_NOT_FOUND")
            return deepcopy(self.details[key])
        if endpoint.startswith("price_orders/"):
            key = int(endpoint.split("/")[-1])
            return deepcopy(next((o for o in self.triggers if o["id"] == key),
                                 self.trigger_history.get(key)))
        return deepcopy({"contracts/"+CONTRACT: CONTRACT_DATA, "positions/"+CONTRACT: self.raw,
                         "accounts": self.account, "orders": self.entries, "price_orders": self.triggers,
                         "my_trades_timerange": self.fills, "orders_timerange": self.completed,
                         "position_close": self.closes, "tickers": [self.book]}[endpoint])

    async def request(self, method, endpoint, body=None, **params):
        self.writes.append((method, endpoint, body, params))
        if endpoint == "batch_orders":
            assert 1 <= len(body) <= 10
            result = []
            for i, order in enumerate(body):
                if self.reject and i == 1:
                    result.append({"succeeded": False, "label": "INSUFFICIENT_AVAILABLE"})
                    continue
                o = dict(order, id=self.uid_next(), left=order["size"], create_time=time.time(), status="open")
                self.entries.append(o)
                result.append(dict(o, succeeded=True))
            if self.timeout:
                raise asyncio.TimeoutError()
            return result
        if endpoint == "positions/" + CONTRACT + "/leverage":
            self.raw.update(params)
            return self.raw
        if method == "DELETE":
            items = self.entries if endpoint.startswith("orders/") else self.triggers
            order = next(x for x in items if str(x["id"]) == endpoint.split("/")[-1])
            items.remove(order)
            if items is self.entries:
                order = dict(order, finish_as="cancelled", finish_time=time.time(), status="finished")
                self.completed.append(order)
                self.details[order["id"]] = order
            return order
        if endpoint == "price_orders":
            if self.no_stop:
                raise RuntimeError()
            o = dict(body, id=self.uid_next(), create_time=time.time(), status="open")
            self.triggers.append(o)
            return {"id": o["id"]}
        if endpoint.startswith("price_orders/amend/"):
            o = next(o for o in self.triggers if o["id"] == body["order_id"])
            o["trigger"]["price"] = body["trigger_price"]
            o["initial"]["price"] = body["price"]
            return o
        if endpoint == "orders":
            assert body["reduce_only"] and body["tif"] == "ioc" and body["price"] == "0"
            order = dict(body, id=self.uid_next(), create_time=time.time(), left="0", status="finished",
                         finish_time=time.time(), finish_as="filled")
            self.completed.append(order)
            self.raw["size"] = str(Decimal(self.raw["size"]) + Decimal(body["size"]))
            return order
        raise AssertionError(endpoint)

    def fill_entry(self, qty, index=0):
        o = self.entries[index]
        size = -qty if int(o["size"]) < 0 else qty
        assert abs(int(o["left"])) >= qty
        o["left"] = str(int(o["left"]) - size)
        self.raw["size"] = str(int(self.raw["size"]) + size)
        self.fills.append(dict(id=self.uid_next(), order_id=o["id"], price=o["price"], size=str(size),
                               create_time=time.time(), fee="-0.05", close_size=0))
        if not int(o["left"]):
            self.entries.remove(o)
            self.completed.append(dict(o, finish_as="filled", finish_time=time.time(), status="finished"))

    def settle(self, pnl="5.60"):
        self.raw["size"] = "0"
        self.closes.append(dict(side="short", time=time.time(), long_price="44750", short_price="48670",
                                first_open_time=int(self.fills[0]["create_time"]), pnl=pnl, pnl_fee="-0.11",
                                pnl_fund="0.02", accum_size=sum(abs(int(f["size"])) for f in self.fills)))


class TradingTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.dbpath = d.name + "/gate.db"
        self.gate = SimulatedGate()
        self.init_service()
        await self.svc.refresh()

    def init_service(self):
        ledger = Ledger(self.dbpath)
        self.addCleanup(ledger.db.close)
        self.svc = Service(ledger, "r"*48, "https://test.invalid", "w"*48)
        self.svc.gate = self.gate
        self.tr = self.svc.trading
        self.tr.market = market

    async def preview(self, **changes):
        args = dict(plan=PLAN.copy(), settings={**GRID, **changes}, member=ACTOR)
        token = await self.tr.preview(args)
        return {**args, "ticket": token["ticket"]}

    async def start(self, **changes):
        args = await self.preview(**changes)
        await self.tr.execute(args)
        await self.svc.refresh()
        return args

    async def manage(self, action, **opts):
        s = self.tr.active
        return await self.tr.manage(dict(action=action, ticket=s["ticket"], revision=s["revision"]) | opts)

    def test_sizing(self):
        def calc(plan=PLAN, grid=GRID, contract=CONTRACT_DATA):
            return quote(plan, grid, contract, POSITION, ACCOUNT, BOOK)
        for long in [True, False]:
            p = dict(PLAN, side="LONG", low=42100, high=42300, tp=46500, sl=41300) if long else PLAN
            for shape in ("flat", "up", "down"):
                q = calc(p, dict(GRID, shape=shape, count=4))
                prices = [float(o["price"]) for o in q["orders"]]
                sizes = [abs(int(o["size"])) for o in q["orders"]]
                self.assertEqual(sorted(prices, reverse=long), prices)
                self.assertEqual(sorted(sizes, reverse=shape=="down"), sizes)
                self.assertLessEqual(q["loss"], 690*.03)
                self.assertLessEqual(q["margin"], 690*.2)
                self.assertGreater(q["loss"], abs(q["average"]-p["sl"]) * q["quantity"])
        for plan, grid in [(dict(PLAN, risk=5.1), GRID), (PLAN, dict(GRID, count=101)),
                           (dict(PLAN, high=48670.1), GRID), (dict(PLAN, tp=PLAN["low"]), GRID),
                           (PLAN, dict(GRID, count=100)), (PLAN,dict(GRID,leverage=200))]:
            with self.assertRaises(Refused):
                calc(plan, grid)
        q = calc(contract=dict(CONTRACT_DATA, enable_decimal=True, order_size_min="0.1"))
        self.assertGreater(q["quantity"], 0)
        self.assertTrue(all(Decimal(o["price"]) % Decimal(".1") == 0 for o in q["orders"]))

    def test_risk_budget_and_margin_are_independent(self):
        def size(risk, count=1, account=ACCOUNT, plan=PLAN):
            return quote(dict(plan, risk=risk), dict(GRID, count=count), CONTRACT_DATA,
                         POSITION, account, BOOK)
        for value in [-1, 0, 0.099, 5.001, None, "3", True, float("inf"), float("nan")]:
            with self.subTest(value=value), self.assertRaises(Refused):
                size(value)
        previous = 0
        for risk in [0.1, 1.25, 3, 3.5, 5]:
            q = size(risk)
            self.assertAlmostEqual(q["riskLimit"], 690 * risk / 100)
            self.assertLessEqual(q["loss"], q["riskLimit"])
            self.assertGreater(q["quantity"], previous)
            previous = q["quantity"]
        with self.assertRaisesRegex(Refused, "minimum"):
            size(0.1, 10)  # do not round a small grid up to the exchange minimum
        for available, limit in [(680, 138), (60, 60)]:
            q = size(5, 10, dict(ACCOUNT, available=str(available)), dict(PLAN, sl=49000))
            self.assertEqual(q["marginLimit"], limit)
            self.assertLessEqual(q["margin"], limit)
            self.assertLess(q["loss"], q["riskLimit"])

    async def test_risk_change_requires_fresh_preview_and_uses_new_sizes(self):
        old = await self.preview()
        args = dict(old, plan=dict(PLAN, risk=5))
        with self.assertRaisesRegex(Refused, "stale"):
            await self.tr.execute(args)
        self.assertFalse(self.gate.entries)
        preview = await self.tr.preview(args)
        await self.tr.execute(dict(args, ticket=preview["ticket"]))
        self.assertEqual(self.tr.active["quote"]["riskLimit"], 34.5)
        self.assertEqual([o["size"] for o in self.gate.entries],
                         [o["size"] for o in preview["quote"]["orders"]])

    def test_long_and_short_immediate_limits_keep_original_prices_and_sizes(self):
        long = dict(PLAN, side="LONG", low=43000, high=43130, tp=44080, sl=42650)
        for plan, field, cases in [
            (long, "lowest_ask", [(43300,0), (43130,1), (43065,5), (43000,10), (42900,10)]),
            (PLAN, "highest_bid", [(46000,0), (48670,1), (48810,5), (48950,10), (49000,10)]),
        ]:
            baseline = None
            for price, count in cases:
                book = dict(BOOK, last=str(price), **{field: str(price)})
                q = quote(plan, GRID, CONTRACT_DATA, POSITION, ACCOUNT, book)
                self.assertEqual(q["immediateCount"], count)
                self.assertAlmostEqual(q["immediateQuantity"], sum(o["quantity"] for o in q["orders"][:count]))
                baseline = baseline or q["orders"]
                self.assertEqual(q["orders"], baseline)
            book = dict(BOOK, last=str(plan["sl"]), **{field: str(plan["sl"])})
            with self.assertRaisesRegex(Refused, "stopReached"):
                quote(plan, GRID, CONTRACT_DATA, POSITION, ACCOUNT, book)

    def test_pre_entry_target_is_not_an_invalidation_for_resting_limits(self):
        long = dict(PLAN, side="LONG", low=43000, high=43130, tp=44080, sl=42650,
                    trigger="이상", cancel=44440)
        for plan, after, edge, first in [
            (long, 44200, "lowest_ask", long["high"]),
            (PLAN, 44000, "highest_bid", PLAN["low"]),
        ]:
            for price in (plan["tp"], after):
                book = dict(BOOK, last=str(price), highest_bid=str(price-1), lowest_ask=str(price+1))
                q = quote(plan, GRID, CONTRACT_DATA, POSITION, ACCOUNT, book)
                self.assertEqual(q["immediateCount"], 0)
                self.assertEqual(len(q["orders"]), 10)
                # Reject inconsistent quotes that would cross the entry and TP together.
                with self.assertRaisesRegex(Refused, "targetReached"):
                    quote(plan, GRID, CONTRACT_DATA, POSITION, ACCOUNT, {**book, edge: str(first)})

    async def test_resting_short_below_target_gets_exits_only_on_fill(self):
        args = dict(plan=PLAN.copy(), settings=GRID, member=ACTOR)
        async def latest(params):
            return [dict(a=1, T=clock(), p="44000")]
        self.tr.market = latest
        self.gate.book.update(highest_bid="43999.9", lowest_ask="44000", last="44000")
        preview = await self.tr.preview(args)
        self.assertEqual(preview["quote"]["immediateCount"], 0)
        self.assertFalse(self.gate.writes)
        await self.tr.execute(dict(args, ticket=preview["ticket"]))
        await self.svc.refresh()
        self.assertEqual(len(self.gate.entries), 10)
        self.assertEqual([o["price"] for o in self.gate.entries],
                         [o["price"] for o in preview["quote"]["orders"]])
        self.assertTrue(all(int(o["size"]) < 0 and o["tif"] == "gtc" for o in self.gate.entries))
        self.assertFalse(self.gate.triggers)
        self.gate.book.update(highest_bid="48669.9", lowest_ask="48670", last="48670")
        self.gate.fill_entry(1)
        await self.svc.refresh()
        await self.svc.refresh()
        self.assertTrue(self.tr.active["protected"])
        self.assertEqual(sorted(o["trigger"]["price"] for o in self.gate.triggers), ["44750", "51200"])

    async def test_flat_across_batches_and_cancel_line_still_checked_at_execute(self):
        self.gate.book.update(highest_bid="43999", lowest_ask="44001", last="44000")
        args = await self.preview(count=12)
        async def expired(params):
            return [dict(a=1, T=clock(), p=str(PLAN["cancel"]))]
        self.tr.market = expired
        with self.assertRaisesRegex(Refused, "expired"):
            await self.tr.execute(args)
        self.assertFalse(self.gate.writes)
        self.tr.market = market
        await self.start(count=12)
        self.assertEqual(len(self.gate.entries), 12)
        self.assertFalse(self.gate.triggers)

    async def test_price_crossing_during_preview_does_not_block_long_entries(self):
        plan = dict(PLAN, side="LONG", low=43000, high=43130, tp=44080, sl=42650,
                    trigger="이상", cancel=44440)
        self.gate.book.update(lowest_ask="43210", highest_bid="43209", last="43210")
        async def latest(params):
            return [{"p": "42980", "T": clock(), "a": 1}]
        self.tr.market = latest
        args = dict(plan=plan, settings=GRID, member=ACTOR)
        preview = await self.tr.preview(args)
        self.assertEqual(preview["quote"]["immediateCount"], 0)
        self.gate.book.update(lowest_ask="42980", highest_bid="42979", last="42980")
        await self.tr.execute(dict(args, ticket=preview["ticket"]))
        self.assertEqual(self.tr.active["quote"]["immediateCount"], 10)
        self.assertEqual([o["price"] for o in self.gate.entries],
                         [o["price"] for o in preview["quote"]["orders"]])
        self.assertTrue(all(o["tif"] == "gtc" and int(o["size"]) > 0 for o in self.gate.entries))
        self.assertFalse(self.gate.triggers)

    async def test_no_entry_if_stop_reached_after_preview(self):
        args = await self.preview()
        self.gate.book.update(highest_bid="51200", lowest_ask="51201", last="51200")
        with self.assertRaisesRegex(Refused, "stopReached"):
            await self.tr.execute(args)
        self.assertFalse(self.gate.writes)

    async def test_immediate_fills_protected_across_batches_with_delayed_history(self):
        self.gate.account.update(total="10000", available="8000")
        self.gate.book.update(highest_bid="49000", lowest_ask="49001", last="49000")
        send = self.gate.request
        protection_seen = []
        async def take(method, endpoint, body=None, **params):
            result = await send(method, endpoint, body, **params)
            if endpoint == "batch_orders":
                protection_seen.append(len(self.gate.triggers))
                for o in result:
                    self.gate.fill_entry(abs(int(o["size"])))
                    o.update(status="finished", finish_as="filled", left="0")
                self.gate.fills.clear()
                self.gate.completed.clear()
            return result
        self.gate.request = take
        await self.start(count=23)
        await self.svc.refresh()
        self.assertEqual(protection_seen, [0, 2, 2])
        self.assertEqual(self.tr.active["held"], self.tr.active["quote"]["quantity"])
        self.assertTrue(self.tr.active["protected"])
        self.assertEqual(len(self.gate.triggers), 2)
        self.assertFalse(self.tr.active.get("warning"))

    async def test_confirm_bound_to_originator_plan_and_fresh_account(self):
        args = await self.preview()
        for bad in (dict(args, member="a"*64), dict(args, plan=dict(PLAN, tp=43000))):
            with self.assertRaises(Refused):
                await self.tr.execute(bad)
        self.gate.account["total"] = "400"
        with self.assertRaises(Refused):
            await self.tr.execute(args)
        with patch("trading.clock",return_value=clock()+46000), self.assertRaises(Refused):
            await self.tr.execute(args)
        self.assertFalse(self.gate.writes)

    async def test_submission_restart_replay_and_batching(self):
        self.gate.account.update(total="10000", available="8000")
        args = await self.start(count=23, leverage=8)
        self.assertEqual(self.gate.raw["cross_leverage_limit"],"8")
        self.assertEqual([len(o[2]) for o in self.gate.writes if o[1]=="batch_orders"], [10,10,3])
        self.assertEqual(len({o["text"] for o in self.gate.entries}),23)
        self.assertTrue(all(not any(k.startswith("tpsl_") for k in o) for o in self.gate.entries))
        self.assertFalse(self.gate.triggers)
        self.init_service()
        await self.svc.refresh()
        self.assertTrue((await self.tr.execute(args))["duplicate"])
        self.assertEqual(len(self.gate.entries),23)
        with self.assertRaises(Refused):
            await self.preview()

    async def test_partial_rejection_and_unknown_ack(self):
        for defect in ("reject", "timeout"):
            setattr(self.gate,defect,True)
            args = await self.start()
            self.assertFalse(self.gate.entries)
            await self.svc.refresh()
            self.assertIsNone(self.tr.active)
            self.assertEqual(self.tr.lifecycle(args["ticket"])["cause"], "주문 등록 실패")
            setattr(self.gate,defect,False)

    async def test_partial_fill_stop_amend_and_close(self):
        args = await self.start()
        self.gate.fill_entry(2)
        await self.svc.refresh()
        await self.svc.refresh()
        self.assertEqual(self.tr.active["stage"], "부분체결")
        self.assertTrue(self.tr.active["protected"])
        self.assertEqual(len(self.gate.triggers),2)
        self.gate.fill_entry(2,1)
        await self.svc.refresh()
        self.assertTrue(self.tr.active["protected"])
        self.assertEqual(len(self.gate.triggers),2)
        with self.assertRaises(Refused):
            await self.manage("close", percent=100)
        await self.manage("cancel", id=str(self.gate.entries[0]["id"]))
        await self.svc.refresh()
        self.assertEqual(len(self.gate.entries),9)
        await self.manage("cancel")
        await self.svc.refresh()
        self.assertEqual(self.tr.active["stage"], "진입")
        await self.manage("protect", tp=44500, sl=50800)
        await self.svc.refresh()
        self.assertTrue(self.tr.active["protected"])
        self.assertEqual(len(self.gate.triggers), 2)
        self.assertEqual({(o["trigger"]["price"], o["initial"]["price"]) for o in self.gate.triggers},
                         {("50800", "50800"), ("44500", "44500")})
        self.assertTrue(all(o["initial"]["tif"] == "gtc" for o in self.gate.triggers))
        with self.assertRaises(Refused):
            await self.manage("protect",tp=44000,sl=52000)
        rev = self.tr.active["revision"]
        await self.manage("close",percent=50)
        with self.assertRaises(Refused):
            await self.manage("close",percent=50,revision=rev)
        await self.svc.refresh()
        self.assertEqual(self.gate.raw["size"],"-2")
        await self.manage("close",percent=100)
        self.gate.settle()
        await self.svc.refresh()
        await self.svc.refresh()
        self.assertFalse(self.gate.triggers)
        self.assertEqual(self.tr.lifecycle(args["ticket"])["stage"],"익절")
        journal = self.tr.summary()["journal"]
        self.assertEqual(journal[0]["result"]["fee"],-.11)
        self.assertEqual(journal[0]["result"]["pnl"],5.6)

    async def test_expiry_and_cancel_fill_race(self):
        async def falling(params):
            return [dict(T=params["startTime"]+1, p="43600", a=3)]
        for raced in (False,True):
            args = await self.start()
            self.tr.market = falling
            self.tr.active["cursor"] -= 3000
            old = self.gate.request
            async def intercept(method, endpoint, body=None, **params):
                if raced and method=="DELETE" and not self.gate.fills:
                    self.gate.fill_entry(1)
                return await old(method, endpoint, body, **params)
            self.gate.request = intercept
            await self.svc.refresh()
            await self.svc.refresh()
            self.assertEqual(self.tr.lifecycle(args["ticket"])["stage"], "진입" if raced else "폐기")
            self.tr.market = market
            self.gate.request = old

    async def test_entire_limit_on_first_partial_long_fill_followed_by_all_entries(self):
        plan = dict(PLAN, side="LONG", low=43000, high=43130, tp=44080, sl=42650,
                    trigger="이상", cancel=44440)
        self.gate.book.update(lowest_ask="43340", highest_bid="43339", last="43339")
        async def latest(params):
            return [{"p": "43339", "T": clock(), "a": 1}]
        self.tr.market = latest
        args = dict(plan=plan, settings=GRID, member=ACTOR)
        ticket = (await self.tr.preview(args))["ticket"]
        await self.tr.execute(dict(args, ticket=ticket))
        await self.svc.refresh()
        self.assertEqual(self.tr.summary()["active"]["protection"], {"SL": "waiting", "TP": "waiting"})
        self.assertFalse(self.gate.triggers)
        self.gate.fill_entry(1)
        await self.svc.refresh()
        self.assertFalse(self.tr.active["protected"])
        self.assertEqual(self.tr.active["protection"], {"SL": "checking", "TP": "checking"})
        self.assertEqual(len(self.gate.triggers), 2)
        ids = [order["id"] for order in self.gate.triggers]
        for o in self.gate.triggers:
            self.assertEqual(o["order_type"], "close-long-position")
            price = "44080" if o["trigger"]["rule"] == 1 else "42650"
            self.assertEqual(o["trigger"]["price"], price)
            self.assertEqual(o["trigger"]["price_type"], 0)
            self.assertEqual(o["initial"], dict(contract=CONTRACT, size=0, amount="0", text="api", price=price,
                                                tif="gtc", close=True, reduce_only=True))
        self.init_service()
        await self.svc.refresh()
        self.assertTrue(self.tr.active["protected"])
        self.assertEqual(self.tr.active["held"], 0.0001)
        while self.gate.entries:
            self.gate.fill_entry(int(self.gate.entries[0]["left"]))
            await self.svc.refresh()
            self.assertEqual(self.tr.active["held"], self.gate.btc(self.gate.raw["size"]))
            self.assertEqual(self.tr.active["protection"], {"TP": "confirmed", "SL": "confirmed"})
            self.assertEqual([o["id"] for o in self.gate.triggers], ids)
        self.assertEqual(len([o for o in self.gate.writes if o[1] == "price_orders"]), 2)
        self.assertEqual(self.tr.active["stage"], "진입")

    async def test_flat_cancel_does_not_submit_guards(self):
        args = await self.start()
        await self.manage("cancel")
        await self.svc.refresh()
        self.assertIsNone(self.tr.active)
        self.assertEqual(self.tr.lifecycle(args["ticket"])["cause"], "주문 취소")
        self.assertFalse(any(write[1] == "price_orders" for write in self.gate.writes))

    async def test_reset_remembers_delete_even_without_history_after_restart(self):
        args = await self.start()
        await self.manage("reset")
        self.gate.completed.clear()
        self.gate.details.clear()
        writes = len(self.gate.writes)
        self.init_service()
        await self.svc.refresh()
        self.assertIsNone(self.tr.active)
        self.assertEqual(self.tr.lifecycle(args["ticket"])["cause"], "재설정")
        # The pre-command refresh may have already completed this very reset.
        await self.tr.manage(dict(ticket=args["ticket"], action="reset", revision=1))
        await self.preview()
        self.assertEqual(len(self.gate.writes), writes)

    async def test_existing_reset_recovers_from_individual_order_details(self):
        args = await self.start()
        await self.manage("reset")
        for item in self.tr.active["orders"].values():
            item.pop("cancelledEmpty")
        self.tr.active["warning"] = "uncertain"
        self.tr.save(self.tr.active)
        self.gate.completed.clear()
        self.init_service()
        await self.svc.refresh()
        self.assertEqual(self.tr.active["warning"], "resetChecking")
        await self.svc.refresh()
        self.assertIsNone(self.tr.active)
        self.assertEqual(self.tr.lifecycle(args["ticket"])["cause"], "재설정")

    async def test_expired_history_reset_waits_then_finishes_without_second_click(self):
        args = await self.start()
        self.gate.entries.clear()
        await self.svc.refresh()
        await self.manage("reset")
        await self.svc.refresh()
        self.assertEqual(self.tr.active["warning"], "resetWaiting")
        self.assertEqual(self.tr.active["stopping"], "reset")
        self.init_service()
        with patch("time.time", return_value=time.time() + 125):
            await self.svc.refresh()
        self.assertIsNone(self.tr.active)
        self.assertEqual(self.tr.lifecycle(args["ticket"])["cause"], "재설정")
        self.assertEqual([w[1] for w in self.gate.writes], ["batch_orders"])

    async def test_reset_wait_does_not_release_lost_ack_without_confirmation(self):
        await self.start()
        self.gate.entries.clear()
        for item in self.tr.active["orders"].values():
            del item["id"]
        self.tr.active["stopping"] = "failed"
        with patch("time.time", return_value=time.time() + 150):
            await self.svc.refresh()
            self.assertEqual(self.tr.active["warning"], "resetNeeded")
            await self.manage("reset")
            await self.svc.refresh()
            self.assertEqual(self.tr.active["warning"], "resetWaiting")
        with patch("time.time", return_value=time.time() + 153):
            await self.svc.refresh()
            self.assertIsNone(self.tr.active)

    async def test_reset_full_window_detects_fill_missing_from_recent_poll(self):
        await self.start(count=1)
        self.gate.entries.clear()
        await self.svc.refresh()
        await self.manage("reset")
        get = self.gate.get
        async def delayed(endpoint, **params):
            if endpoint == "my_trades_timerange" and params["to"] - params["from"] > 240:
                return [{"trade_id": "123"}]
            return await get(endpoint, **params)
        self.gate.get = delayed
        self.tr.active["started"] -= 300000
        with patch("time.time", return_value=time.time() + 5):
            await self.svc.refresh()
        self.assertEqual(self.tr.active["warning"], "resetConflict")
        with self.assertRaises(Refused):
            await self.preview()

    async def test_reset_racing_partial_fill_protects_position(self):
        await self.start()
        send = self.gate.request
        async def intercept(method, endpoint, body=None, **params):
            if method == "DELETE" and not self.gate.fills:
                self.gate.fill_entry(1)
            return await send(method, endpoint, body, **params)
        self.gate.request = intercept
        await self.manage("reset")
        self.assertFalse(next(iter(self.tr.active["orders"].values())).get("cancelledEmpty"))
        await self.svc.refresh()
        await self.svc.refresh()
        self.assertTrue(self.tr.active["protected"])
        self.assertEqual(self.tr.active["held"], 0.0001)
        self.assertEqual(len(self.gate.triggers), 2)
        with self.assertRaises(Refused):
            await self.manage("reset")

    async def test_reset_does_not_ignore_failed_lookup_or_other_order(self):
        await self.start(count=1)
        original = self.gate.entries.pop()
        await self.svc.read_snapshot()
        await self.manage("reset")
        get = self.gate.get
        async def fail(endpoint, **params):
            if endpoint.startswith("orders/"):
                raise GateError(503, endpoint, "UNAVAILABLE")
            return await get(endpoint, **params)
        self.gate.get = fail
        with patch("time.time", return_value=time.time() + 150):
            await self.svc.refresh()
            self.assertEqual(self.tr.active["warning"], "resetLookup")
        self.gate.get = get
        self.gate.entries.append(dict(original, text="foreign", id=765))
        with patch("time.time", return_value=time.time() + 165):
            await self.svc.refresh()
            self.assertEqual(self.tr.active["warning"], "resetConflict")
        self.assertEqual([order["id"] for order in self.gate.entries], [765])

    async def test_first_position_arrives_before_fill_history(self):
        await self.start()
        stale = await self.gate.read(0, int(time.time()))
        self.gate.fill_entry(1)
        stale[0]["position"] = self.gate.position(self.gate.raw)
        self.svc.ledger.commit(*stale)
        await self.tr.reconcile()
        self.assertEqual(len(self.gate.triggers), 2)
        self.assertEqual(len(self.gate.entries), 10)
        self.assertNotIn("stopping", self.tr.active)

    async def test_first_position_lags_fill_history(self):
        await self.start()
        self.gate.fill_entry(1)
        stale = await self.gate.read(0, int(time.time()))
        stale[0]["position"] = None
        self.svc.ledger.commit(*stale)
        await self.tr.reconcile()
        self.assertEqual(len(self.gate.triggers), 2)
        self.assertEqual(len(self.gate.entries), 10)
        self.assertNotIn("stopping", self.tr.active)

    async def test_legacy_rejections_are_visible_without_reposting_or_exposing_payloads(self):
        await self.start()
        self.gate.fill_entry(1)
        await self.manage("cancel")
        self.tr.active["rejectedGuards"] = {"SL": "other", "TP": "INVALID_PARAM_VALUE"}
        self.tr.save(self.tr.active)
        self.init_service()
        before = len(self.gate.writes)
        for _ in range(3):
            await self.svc.refresh()
        summary = self.tr.summary()["active"]
        self.assertEqual(summary["guardErrors"], {"TP": "INVALID_PARAM_VALUE", "SL": "GATE_REJECTED"})
        self.assertEqual(len(self.gate.writes), before)
        self.assertNotIn("guardErrors", self.tr.lifecycle(summary["ticket"]))
        exc = GateError(400, "price_orders", "private", "bad size; private=1234")
        self.assertEqual(exc.fields, ["size"])
        self.assertNotIn("private", str(exc))

    async def test_one_leg_rejected_keeps_other_and_stops_entries(self):
        await self.start()
        self.gate.fill_entry(1)
        send = self.gate.request
        async def reject(method, endpoint, body=None, **params):
            if endpoint == "price_orders" and body["trigger"]["rule"] == 2:
                raise GateError(400, endpoint, "INVALID_PARAMETER")
            return await send(method, endpoint, body, **params)
        self.gate.request = reject
        await self.svc.refresh()
        self.gate.request = send
        self.init_service()
        await self.svc.refresh()
        self.assertFalse(self.gate.entries)
        self.assertEqual(len(self.gate.triggers), 1)
        self.assertEqual(self.tr.active["protection"], {"SL": "confirmed", "TP": "error"})
        self.assertEqual(self.tr.summary()["active"]["guardErrors"], {"TP": "400 · INVALID_PARAMETER"})
        self.assertFalse(self.tr.active["protected"])
        with self.assertRaises(Refused):
            await self.manage("protect", tp=44000, sl=50800)
        kept = self.gate.triggers[0]["id"]
        self.assertEqual(self.tr.summary()["active"]["retryGuards"], ["TP"])
        await self.manage("retryGuards", id="TP", tp=PLAN["tp"], sl=PLAN["sl"])
        await self.svc.refresh()
        self.assertEqual(self.gate.triggers[0]["id"], kept)
        self.assertEqual(len(self.gate.triggers), 2)
        self.assertTrue(self.tr.active["protected"])

    async def rejected_pair(self):
        await self.start()
        self.gate.fill_entry(2)
        send = self.gate.request
        async def reject(method, endpoint, body=None, **params):
            if endpoint == "price_orders":
                raise GateError(400, endpoint, "AUTO_INVALID_PARAM", "price")
            return await send(method, endpoint, body, **params)
        self.gate.request = reject
        await self.svc.refresh()
        self.gate.request = send
        await self.svc.refresh()
        self.assertEqual(self.tr.summary()["active"]["retryGuards"], ["SL", "TP"])
        return dict(id="SL+TP", tp=PLAN["tp"], sl=PLAN["sl"])

    async def test_manual_recovery_preserves_limits_and_full_close_across_restart(self):
        args = await self.rejected_pair()
        original = len(self.gate.writes)
        rev = self.tr.active["revision"]
        await self.manage("retryGuards", **args)
        self.assertFalse(self.tr.active["protected"])
        with self.assertRaises(Refused):
            await self.manage("retryGuards", **args, revision=rev)
        self.init_service()
        await self.svc.refresh()
        self.assertEqual(self.tr.summary()["active"]["retryGuards"], [])
        self.assertEqual(self.tr.summary()["active"]["guardErrors"], {})
        self.assertTrue(self.tr.active["protected"])
        self.assertEqual(len(self.gate.writes) - original, 2)
        for method, endpoint, body, _ in self.gate.writes[original:]:
            self.assertEqual((method, endpoint), ("POST", "price_orders"))
            self.assertEqual(body["order_type"], "plan-close-short-position")
            initial = body["initial"]
            self.assertTrue(initial["close"] and initial["reduce_only"])
            self.assertEqual((initial["size"], initial["amount"], initial["tif"]), (0, "0", "gtc"))
            self.assertEqual(initial["price"], body["trigger"]["price"])
            self.assertIn(initial["price"], ("51200", "44750"))

    async def test_recovery_refuses_external_orders_crossed_stop_and_stale_levels(self):
        args = await self.rejected_pair()
        original = len(self.gate.writes)
        for bad in [dict(args, id="SL"), dict(args, sl=51201)]:
            with self.assertRaises(Refused):
                await self.manage("retryGuards", **bad)
        self.gate.book.update(last="51201")
        with self.assertRaisesRegex(Refused, "stopReached"):
            await self.manage("retryGuards", **args)
        self.gate.book.update(last=str(PLAN["tp"]))
        with self.assertRaisesRegex(Refused, "targetReached"):
            await self.manage("retryGuards", **args)
        self.gate.book.update(last="46000")
        self.gate.triggers.append(dict(self.tr.guard_body(PLAN, "SL"), id=1234,
                                       create_time=time.time(), status="open"))
        await self.svc.refresh()
        self.assertEqual(self.tr.summary()["active"]["retryGuards"], [])
        with self.assertRaisesRegex(Refused, "guardConflict"):
            await self.manage("retryGuards", **args)
        self.assertEqual(len(self.gate.writes), original)
        self.assertEqual(self.gate.triggers[0]["id"], 1234)

    async def test_recovery_timeout_never_reposts_even_after_restart(self):
        args = await self.rejected_pair()
        self.gate.no_stop = True
        await self.manage("retryGuards", **args)
        issued = len(self.gate.writes)
        self.gate.no_stop = False
        self.init_service()
        await self.svc.refresh()
        self.assertEqual(self.tr.active["protection"], {"SL":"unknown", "TP":"unknown"})
        self.assertEqual(self.tr.summary()["active"]["retryGuards"], [])
        with self.assertRaises(Refused):
            await self.manage("retryGuards", **args)
        self.assertEqual(len(self.gate.writes), issued)

    async def test_trigger_ownership_and_cleanup(self):
        args = await self.start()
        self.gate.fill_entry(1)
        for rule, price, parent in [(1,"51200",0),(2,"44750",0),(1,"51200",999)]:
            self.gate.triggers.append(dict(id=self.gate.uid_next(), me_order_id=parent or self.gate.entries[0]["id"],
                order_type="close-short-order", status="open", create_time=time.time(),
                initial=dict(contract=CONTRACT, size=1, price="0", reduce_only=True),
                trigger=dict(rule=rule, price=price)))
        previous = deepcopy(self.gate.triggers)
        await self.svc.refresh()
        self.assertFalse(self.tr.active["protected"])
        await self.svc.refresh()
        self.assertTrue(self.tr.active["protected"])
        self.assertEqual(len(self.gate.triggers), 5)
        for order in self.gate.triggers[3:]:
            self.assertEqual(order["order_type"], "close-short-position")
            self.assertEqual(order["initial"]["price"], "51200" if order["trigger"]["rule"] == 1 else "44750")
        self.gate.settle("-3.2")
        for _ in range(3):
            await self.svc.refresh()
        self.assertFalse(self.gate.entries)
        self.assertEqual(self.gate.triggers, previous)
        self.assertEqual(self.tr.lifecycle(args["ticket"])["stage"], "손절")

    async def test_wrong_execution_price_never_counts_as_protection(self):
        await self.start()
        self.gate.fill_entry(2)
        await self.svc.refresh()
        self.gate.triggers[0]["initial"]["price"] = "0"
        await self.svc.refresh()
        self.assertFalse(self.tr.active["protected"])
        self.assertEqual(self.tr.active["protection"], {"SL": "error", "TP": "confirmed"})
        self.assertEqual(self.tr.active["warning"], "protection")
        self.assertFalse(self.gate.entries)
        self.assertEqual(len(self.gate.triggers), 2)

    async def test_triggered_resting_limit_stops_entries_without_duplicate(self):
        await self.start()
        self.gate.fill_entry(2)
        await self.svc.refresh()
        await self.svc.refresh()
        fired = self.gate.triggers.pop(0)
        self.gate.trigger_history[fired["id"]] = dict(fired, status="finished", finish_as="succeeded", trade_id=777)
        for _ in range(3):
            await self.svc.refresh()
        self.assertFalse(self.gate.entries)
        self.assertEqual(len(self.gate.triggers), 1)
        self.assertEqual(self.tr.active["warning"], "limitPending")
        self.assertEqual(self.tr.active["protection"], {"SL": "triggered", "TP": "confirmed"})
        self.assertFalse(self.tr.active["protected"])

    async def test_only_confirmed_expiration_rearms_missing_leg(self):
        await self.start()
        self.gate.fill_entry(2)
        await self.svc.refresh()
        old = self.gate.triggers.pop(1)
        self.gate.trigger_history[old["id"]] = dict(old, status="finished", finish_as="expired")
        await self.svc.refresh()
        self.assertEqual(self.tr.active["protection"], {"SL": "confirmed", "TP": "checking"})
        self.assertEqual(len(self.gate.triggers), 2)
        self.assertNotEqual(self.gate.triggers[1]["id"], old["id"])
        await self.svc.refresh()
        self.assertTrue(self.tr.active["protected"])

    async def test_lost_guard_ack_does_not_resubmit_or_claim_foreign_order(self):
        await self.start()
        self.gate.fill_entry(2)
        send = self.gate.request
        async def lose(method, endpoint, body=None, **params):
            reply = await send(method, endpoint, body, **params)
            if endpoint == "price_orders" and body["trigger"]["rule"] == 1:
                raise asyncio.TimeoutError()
            return reply
        self.gate.request = lose
        await self.svc.refresh()
        self.assertFalse(self.gate.entries)
        self.init_service()
        with patch("trading.clock", return_value=clock()+60000):
            await self.svc.refresh()
        self.assertFalse(self.tr.active["protected"])
        self.assertEqual(self.tr.active["protection"], {"SL": "unknown", "TP": "confirmed"})
        self.assertEqual(len(self.gate.triggers), 2)

    async def test_protection_failure_stops_accumulation(self):
        await self.start()
        self.gate.fill_entry(1)
        self.gate.no_stop=True
        await self.svc.refresh()
        self.assertEqual(self.tr.active["warning"],"protection")
        self.assertFalse(self.gate.entries)
        self.assertFalse(self.tr.active["protected"])

    async def test_external_positions_and_order_ids(self):
        self.gate.raw.update(size=1)
        with self.assertRaises(Refused):
            await self.preview()
        self.gate.raw.update(size=0)
        await self.start()
        with self.assertRaises(Refused):
            await self.manage("cancel", id="111")
        self.gate.raw.update(size=3)
        await self.svc.refresh()
        self.assertEqual(self.tr.active["warning"],"mixed")
        self.assertFalse(self.gate.triggers)
        self.assertEqual(self.gate.raw["size"],3)

    async def test_price_page_continuation(self):
        s={"plan":PLAN,"cursor":clock()-2000}
        async def ticks(q):
            if "fromId" in q:
                self.assertEqual(q["fromId"],1000)
                return [dict(a=1000,T=s["cursor"],p=43000)]
            return [dict(a=i,T=s["cursor"],p=47000) for i in range(1000)]
        self.assertFalse(await invalidated(s,ticks))
        self.assertTrue(await invalidated(s,ticks))

    async def test_post_signatures_and_concurrent_execute(self):
        def headers(path,body,secret):
            now,nonce=str(int(time.time())),secrets.token_hex(16)
            return {"X-Chart-Time":now,"X-Chart-Nonce":nonce,"Content-Type":"application/json",
                    "X-Chart-Signature":signature(secret,now,nonce,"POST",path,body)}
        path="/v1/preview"
        body=json.dumps(dict(member=ACTOR,plan=PLAN,settings=GRID))
        async with TestClient(TestServer(application(self.svc))) as client:
            self.assertEqual((await client.post(path,data=body,headers=headers(path,body,self.svc.secret))).status,403)
            auth=headers(path,body,self.svc.write)
            self.assertEqual((await client.post(path,data=body+" ",headers=auth)).status,403)
            reply=await client.post(path,data=body,headers=auth)
            self.assertEqual(reply.status,200)
            self.assertEqual((await client.post(path,data=body,headers=auth)).status,403)
            ticket=(await reply.json())["ticket"]
            path="/v1/execute"
            body=json.dumps(dict(member=ACTOR,plan=PLAN,ticket=ticket))
            results=await asyncio.gather(*(client.post(path,data=body,headers=headers(path,body,self.svc.write)) for _ in range(2)))
            self.assertEqual([r.status for r in results],[200,200])
            self.assertEqual(len(self.gate.entries),10)
            self.svc.write=None
            self.assertEqual((await client.post(path,data=body,headers=auth)).status,403)

    async def test_gate_write_signature_and_response_status(self):
        async def endpoint(req):
            payload=await req.read()
            message="\n".join((req.method,req.path,req.query_string,hashlib.sha512(payload).hexdigest(),req.headers["Timestamp"]))
            self.assertEqual(req.headers["SIGN"],sign("mock",message))
            self.assertTrue(int(req.headers["x-gate-exptime"])>clock())
            return web.json_response({"id":123},status=201)
        app=web.Application()
        app.router.add_route("*",PREFIX+"{rest:.*}",endpoint)
        async with TestServer(app) as server, ClientSession() as session:
            with patch("gate.REST",str(server.make_url("")).rstrip("/")):
                gate=Gate(session,"demo","mock")
                for method in ("POST","PUT","DELETE"):
                    self.assertEqual((await gate.request(method,"orders",{"price":"14"},id="1"))["id"],123)
