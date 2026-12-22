"""All Gate and proxy calls stay in process or on an ephemeral loopback server."""
import hashlib
import hmac
import json
import secrets
import time
import unittest
from decimal import Decimal as D
from unittest.mock import AsyncMock, patch

from aiohttp import ClientSession, web
from aiohttp.test_utils import TestClient, TestServer

from gate import CONTRACT, PREFIX, Gate, GateError
from ledger import Ledger
from server import Service, application, order_config, setup_status, signature
from tickets import Blocked, OrderGate, Tickets, size_ticket

CONFIG = dict(GATE_API_KEY='fixture', GATE_API_SECRET='mock', PROXY_SECRET='p'*32,
              TRADING_ENABLED='1', TRADE_SECRET='t'*32)
PLAN = dict(entry=45519, stop=45411, target=46853.4, leverage=10, budget=5,
            entryRate=0.05, exitRate=0.05, takerRate=0.05)


def request(plan=PLAN, **changes):
    cap, qty, _ = size_ticket(plan)
    return {**dict(action='place', drawingId='drawing1', requestId=secrets.token_hex(16),
                   at=int(time.time()*1000), period='1H', plan=plan, margin=cap,
                   quantity=float(qty), version=2), **changes}


class LocalGate:
    uid = '1234'
    streaming = False

    def __init__(self):
        self.sent = []
        self.orders = []
        self.responses = {
            'accounts': dict(user=1234, available='500'),
            'positions/BTC_USDT': dict(contract=CONTRACT, mode='single', size=0,
                                       leverage='0', cross_leverage_limit=10),
            'contracts/BTC_USDT': dict(name=CONTRACT, order_price_round='0.1',
                                       quanto_multiplier='0.0001', order_size_min='1',
                                       order_size_max='1000000', last_price='45600')}
        self.failure = None

    async def get(self, path):
        return self.responses[path]

    async def pages(self, path, **_):
        return self.orders if path == 'orders' else []

    async def write(self, tag, order_id=None, body=None):
        self.sent.append(body or order_id)
        if order_id:
            current = self.orders.pop()
            if self.failure == 'race':
                current['left'] = '200'
            if self.failure == 'price':
                self.responses['contracts/BTC_USDT']['last_price'] = '45000'
            return dict(current, status='finished', finish_as='cancelled')
        order = dict(body, id=str(len(self.sent)), status='open', left=body['size'])
        if self.failure == 'reject':
            raise GateError(400, 'orders', 'READ_ONLY')
        self.orders.append(order)
        if self.failure == 'timeout':
            raise TimeoutError()
        if self.failure == 'missing':
            del order['tpsl_sl_trigger_price']
        return order


class TestTickets(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.ledger = Ledger(':memory:')
        self.addCleanup(self.ledger.db.close)
        self.svc = Service(self.ledger, CONFIG['PROXY_SECRET'], 'https://local.invalid',
                           order_config(CONFIG), setup_status(CONFIG))
        self.svc.healthy = True
        self.t = self.svc.tickets
        self.g = self.svc.gate = self.t.client = LocalGate()
        self.snap = {'position': None, 'orders': [], 'syncedAt': int(time.time()*1000)}
        self.ledger.snapshot = self.snap

    def sync(self, filled=0):
        o = self.g.orders[0]
        self.snap['orders'] = [dict(id=o['id'], tag=o['text'], kind='LIMIT', filledQuantity=filled)]
        self.t.reconcile(self.snap, [], [])

    def test_disabled_and_legacy_keys(self):
        for change in [dict(TRADING_ENABLED='0'), dict(TRADE_SECRET=''),
                       dict(TRADE_SECRET='p'*32), dict(GATE_API_SECRET='t'*32), dict(GATE_TRADE_KEY='incomplete')]:
            self.assertIsNone(order_config(dict(CONFIG, **change)))
        self.assertEqual(order_config(CONFIG)[:2], ('fixture', 'mock'))
        self.assertEqual(order_config(dict(CONFIG, GATE_TRADE_KEY='two', GATE_TRADE_SECRET='sign'))[:2],
                         ('two', 'sign'))

    def test_margin_and_minimum(self):
        cap, qty, cost = size_ticket(PLAN)
        self.assertEqual((cap, qty), (147, D('0.0322')))
        self.assertEqual(cost, D('148.0368918'))
        for change in [dict(entry=PLAN['stop']), dict(target=45520), dict(budget=.001),
                       dict(stop=45411.01), dict(entry=float('inf')), dict(leverage=0)]:
            with self.assertRaises(Blocked):
                size_ticket(dict(PLAN, **change))

    async def test_guardrails(self):
        for data in (request(version=None), request(version=1), request(at=1), request(margin=148), request(quantity=.0325),
                     request(action='close'), request(action='cancel', orderId='42')):
            with self.assertRaises(Blocked):
                await self.t.execute(data, '1234')
        for key, change in [('accounts', dict(available='1')), ('accounts', dict(user=0)),
                            ('positions/BTC_USDT', dict(mode='dual_long')),
                            ('positions/BTC_USDT', dict(size=1)),
                            ('positions/BTC_USDT', dict(leverage=5)),
                            ('contracts/BTC_USDT', dict(order_size_min='1000')),
                            ('contracts/BTC_USDT', dict(last_price='45500'))]:
            with patch.dict(self.g.responses[key], change), self.assertRaises(Blocked):
                await self.t.execute(request(), '1234')
        self.g.orders = [dict(id=144)]
        with self.assertRaisesRegex(Blocked, 'existing'):
            await self.t.execute(request(), '1234')
        self.assertFalse(self.g.sent)

    async def test_native_both_signed_sides_and_duplicate(self):
        for plan, sign in [(PLAN, 1), (dict(PLAN, stop=45700, target=44200), -1)]:
            self.g.responses['contracts/BTC_USDT']['last_price'] = 45519+sign
            data = request(plan, drawingId='side' + str(sign))
            await self.t.execute(data, '1234')
            sent = self.g.sent[-1]
            self.assertEqual(sent['tif'], 'poc')
            self.assertEqual(int(sent['size']), sign*round(data['quantity']*10000))
            self.assertEqual(sent['tpsl_tp_trigger_price'], str(plan['target']))
            self.assertEqual(sent['tpsl_sl_trigger_price'], str(plan['stop']))
            with self.assertRaisesRegex(Blocked, 'duplicate'):
                await self.t.execute(data, '1234')
            self.sync()
            await self.t.execute(request(action='cancel', drawingId=data['drawingId'],
                                         orderId=self.g.orders[0]['id']), '1234')

    async def test_ambiguous_does_not_resend_after_restart(self):
        self.g.failure = 'timeout'
        with self.assertRaises(TimeoutError):
            await self.t.execute(request(), '1234')
        self.t = Tickets(self.ledger.db, order_config(CONFIG))
        self.t.client = self.g
        self.t.reconcile(self.snap, [], [])
        self.assertEqual(self.t.view(self.snap)[0]['status'], 'unknown')
        for other in ('drawing1', 'second'):
            with self.assertRaises(Blocked):
                await self.t.execute(request(drawingId=other), '1234')
        self.sync()
        self.assertEqual(self.t.view(self.snap)[0]['orderId'], '1')
        self.assertEqual(len(self.g.sent), 1)

    async def external_order(self):
        short = dict(PLAN, stop=45700, target=44200)
        self.g.responses['contracts/BTC_USDT']['last_price'] = '45400'
        await self.t.execute(request(short), '1234')
        self.sync()
        entry = self.g.orders.pop()
        now = int(time.time())
        gate = self.svc.gate = Gate(None, 'read', 'mock')
        gate.uid, gate.multiplier = self.g.uid, D('0.0001')
        gate.read = AsyncMock(side_effect=lambda since, at: (
            dict(position=None, orders=[], syncedAt=at*1000), [], [], []))
        return dict(entry, user=1234, status='finished', finish_as='cancelled',
                    create_time=now-1800, finish_time=now-1)

    async def test_external_cancel_after_unknown_restart_signed_get_and_no_resend(self):
        entry = await self.external_order()
        self.t.reconcile(dict(orders=[]), [], [])
        self.assertEqual(self.t.view(self.snap)[0]['status'], 'unknown')
        self.svc.tickets = Tickets(self.ledger.db)
        calls = []

        async def detail(req):
            calls.append(req.path)
            msg = '\n'.join(('GET', req.path, '', hashlib.sha512(b'').hexdigest(), req.headers['Timestamp']))
            self.assertEqual(req.headers['SIGN'], hmac.new(b'mock', msg.encode(), 'sha512').hexdigest())
            return web.json_response(entry)

        app = web.Application()
        app.router.add_get(PREFIX+'orders/1', detail)
        async with TestServer(app) as server, ClientSession() as session:
            self.svc.gate.session = session
            with patch('gate.REST', str(server.make_url('')).rstrip('/')):
                for _ in range(2):
                    snap = await self.svc.read_snapshot()
                    ticket = self.t.view(snap)[0]
                    self.assertEqual((ticket['status'], ticket['filled']), ('cancelled', 0))
                    self.assertNotIn('protected', ticket)
        self.assertEqual(calls, [PREFIX+'orders/1'])
        self.assertEqual([e['type'] for e in self.ledger.pending()], ['ORDER_CREATED', 'ORDER_CANCELLED'])
        self.assertEqual(len(self.g.sent), 1)
        with self.assertRaisesRegex(Blocked, 'duplicate'):
            await self.t.execute(request(), '1234')
        await self.t.execute(request(dict(PLAN, stop=45700, target=44200), drawingId='new'), '1234')

    async def test_old_external_cancel_history_and_persisted_replay(self):
        entry = await self.external_order()
        self.ledger.db.execute('UPDATE chart_orders SET created=?', (entry['create_time']*1000,))
        gate = self.svc.gate
        gate.get = AsyncMock(side_effect=GateError(404, 'orders', 'ORDER_NOT_FOUND'))
        gate.pages = AsyncMock(return_value=[dict(entry, id='100'), dict(entry, text='')])
        snap = await self.svc.read_snapshot()
        gate.get.assert_awaited_once_with('orders', order_id='1')
        self.assertLess(gate.pages.await_args.kwargs['from'], entry['create_time'])
        self.assertEqual(self.t.view(snap)[0]['status'], 'cancelled')
        # Replay the crash window between the two SQLite commits.
        self.ledger.db.execute("UPDATE chart_orders SET state='unknown'")
        await self.svc.read_snapshot()
        self.assertEqual(self.t.view(snap)[0]['status'], 'cancelled')
        self.assertEqual(gate.get.await_count, 1)
        self.assertEqual(len(self.ledger.pending()), 2)

    async def test_recent_cancel_without_optional_tag_uses_exact_id_only(self):
        entry = await self.external_order()
        gate = self.svc.gate
        gate.get = AsyncMock()
        done = gate.finished_order(dict(entry, text=''))
        gate.read = AsyncMock(return_value=(dict(self.snap, orders=[]), [], [], [done]))
        snap = await self.svc.read_snapshot()
        self.assertEqual(self.t.view(snap)[0]['status'], 'cancelled')
        gate.get.assert_not_awaited()

    async def archived_order(self):
        entry = await self.external_order()
        self.ledger.db.execute("UPDATE chart_orders SET created=?, state='unknown'",
                               (entry['create_time']*1000,))
        self.ledger.snapshot = None
        self.ledger.commit(dict(self.snap, orders=[dict(self.snap['orders'][0],
                           at=entry['create_time']*1000)]), [], [], [])
        self.at = int(time.time())*1000
        self.empty = dict(position=None, orders=[], account=dict(orderMargin=0))
        gate = self.svc.gate
        gate.read = AsyncMock(side_effect=lambda *_: (dict(self.empty, syncedAt=self.at), [], [], []))
        self.by_id, self.by_time = [], []
        async def get(path, **params):
            if path == 'orders':
                self.assertEqual(params, {'order_id':'1'})
                raise GateError(404, 'orders', 'ORDER_NOT_FOUND')
            if path == 'my_trades':
                self.assertEqual(params['order'], '1')
                return self.by_id
            if path == 'my_trades_timerange':
                self.assertLess(params['from'], entry['create_time'])
                self.assertEqual(params['to'], self.at // 1000)
                return self.by_time
            self.assertEqual(path, 'orders_timerange')
            return []
        gate.get = AsyncMock(side_effect=get)
        return entry

    async def next_check(self, delta=31):
        self.at += delta*1000
        self.t.retry_after.clear()
        snap = await self.svc.read_snapshot()
        return self.t.view(snap)[0]['status']

    async def test_expired_cancel_two_independent_checks_without_fabricated_event(self):
        entry = await self.archived_order()
        self.assertEqual(await self.next_check(), 'unknown')
        self.assertEqual(await self.next_check(1), 'unknown')
        self.assertEqual(await self.next_check(), 'inactive')
        self.assertEqual([e['type'] for e in self.ledger.pending()], ['ORDER_CREATED'])
        self.assertEqual(self.ledger.recent('completed', 1), [])
        self.assertEqual(len(self.g.sent), 1)
        # A late authoritative observation takes precedence over the inactive state.
        self.t.reconcile(self.ledger.snapshot, [], [self.svc.gate.finished_order(entry)])
        self.assertEqual(self.t.view(self.ledger.snapshot)[0]['status'], 'cancelled')

    async def test_expired_cancel_never_clears_on_partial_evidence(self):
        await self.archived_order()
        for _ in range(2):
            self.by_id = [dict(order_id='1')]
            self.assertEqual(await self.next_check(), 'unknown')
        self.by_id = []
        self.by_time = [dict(order_id=1)]
        for _ in range(2):
            self.assertEqual(await self.next_check(), 'unknown')
        self.by_time = []
        self.assertEqual(await self.next_check(), 'unknown')
        self.empty['account']['orderMargin'] = 1
        self.assertEqual(await self.next_check(), 'unknown')
        self.empty['account']['orderMargin'] = 0
        self.assertEqual(await self.next_check(), 'unknown')
        with patch.object(self.svc.gate, 'no_executions', side_effect=TimeoutError):
            self.assertEqual(await self.next_check(), 'unknown')
        self.assertEqual(await self.next_check(), 'unknown')
        self.ledger.db.execute("DELETE FROM notifications")
        self.assertEqual(await self.next_check(), 'unknown')
        self.assertEqual(len(self.g.sent), 1)

    async def test_expired_order_preserves_earlier_local_fill_and_unknown_response(self):
        await self.archived_order()
        self.ledger.commit(dict(self.empty, syncedAt=self.at),
                           [dict(id='7', orderId='1', at=self.at-12345)], [], [])
        for _ in range(2):
            self.assertEqual(await self.next_check(), 'unknown')
        self.ledger.db.execute("DELETE FROM journal")
        with patch.object(self.svc.gate, 'get', side_effect=lambda path, **kw:
                          [] if path != 'orders' else None):
            for _ in range(2):
                self.assertEqual(await self.next_check(), 'unknown')

    async def test_external_cancel_after_partial_fill_keeps_protection_check(self):
        entry = await self.external_order()
        gate = self.svc.gate
        gate.get = AsyncMock(return_value=dict(entry, left=str(int(entry['size'])+20)))
        pos = dict(side='SHORT', quantity=.002, entryPrice=PLAN['entry'])
        with patch.dict(self.snap, position=pos, orders=[]):
            gate.read = AsyncMock(return_value=(self.snap, [], [], []))
            snap = await self.svc.read_snapshot()
            ticket = self.t.view(snap)[0]
            self.assertEqual((ticket['status'], ticket['filled']), ('filled', .002))
            self.assertFalse(ticket['protected'])
            self.assertEqual(self.ledger.recent('completed', 1)[0]['result'], 'cancelled')
        self.assertEqual(len(self.g.sent), 1)

    async def test_unconfirmed_external_cancel_stays_blocked_and_retries(self):
        entry = await self.external_order()
        gate = self.svc.gate
        gate.pages = AsyncMock(return_value=[])
        gate.get = AsyncMock(side_effect=[
            GateError(404, 'orders', 'ORDER_NOT_FOUND'), TimeoutError(),
            dict(entry, id='2'), dict(entry, text='other'), dict(entry, contract='ETH_USDT'),
            dict(entry, user=9999), dict(entry, status='bad'), dict(entry, left=None), entry])
        for _ in range(8):
            self.t.retry_after.clear()
            snap = await self.svc.read_snapshot()
            self.assertTrue(self.svc.healthy)
            self.assertEqual(self.t.view(snap)[0]['status'], 'unknown')
            with self.assertRaisesRegex(Blocked, 'existing'):
                await self.t.execute(request(drawingId='new'), '1234')
        await self.svc.read_snapshot()
        self.assertEqual(gate.get.await_count, 8)
        self.assertFalse(self.ledger.pending())
        self.t.retry_after.clear()
        await self.svc.read_snapshot()
        self.assertEqual(self.t.view(snap)[0]['status'], 'cancelled')
        self.assertEqual(len(self.g.sent), 1)

    async def test_missing_from_open_page_may_still_be_open_or_filled(self):
        entry = await self.external_order()
        gate = self.svc.gate
        gate.get = AsyncMock(side_effect=[dict(entry, status='open'),
                                          dict(entry, finish_as='filled', left='0')])
        snap = await self.svc.read_snapshot()
        self.assertEqual(self.t.view(snap)[0]['status'], 'open')
        self.assertEqual(snap['orders'][0]['id'], '1')
        snap = await self.svc.read_snapshot()
        row = self.t.view(snap)[0]
        self.assertEqual((row['status'], row['filled']), ('filled', row['quantity']))
        self.assertEqual(len(self.g.sent), 1)

    async def test_missing_confirmation_cancels_only_this_entry(self):
        self.g.failure = 'missing'
        with self.assertRaisesRegex(Blocked, 'protection'):
            await self.t.execute(request(), '1234')
        self.assertEqual(self.g.sent[1:], ['1'])
        self.assertEqual(self.t.view(self.snap)[0]['status'], 'cancelled')

    async def replace(self, reason=None):
        await self.t.execute(request(), '1234')
        self.sync()
        self.g.failure = reason
        return await self.t.execute(request(dict(PLAN, target=46700), action='replace', orderId='1'), '1234')

    async def test_replace(self):
        self.assertEqual((await self.replace())['orderId'], '3')
        self.assertEqual(self.g.sent[1], '1')
        self.assertEqual(self.g.sent[-1]['tpsl_tp_trigger_price'], '46700')
        with self.assertRaisesRegex(Blocked, 'changed'):
            await self.t.execute(request(action='cancel', orderId='1'), '1234')

    async def test_race_does_not_replace(self):
        with self.assertRaisesRegex(Blocked, 'changed'):
            await self.replace('race')
        self.assertEqual(self.g.sent[1:], ['1'])

    async def test_changed_price_after_cancel(self):
        with self.assertRaisesRegex(Blocked, 'cancelled_only'):
            await self.replace('price')
        self.assertEqual(self.g.sent[1:], ['1'])

    async def test_partial_and_coverage(self):
        await self.t.execute(request(), '1234')
        self.g.orders[0]['left'] = '222'
        self.sync(.01)
        with self.assertRaisesRegex(Blocked, 'changed'):
            await self.t.execute(request(action='replace', orderId='1'), '1234')
        self.assertEqual((await self.t.execute(request(action='cancel', orderId='1'), '1234'))['result'], 'partial')
        self.snap.update(position=dict(side='LONG', quantity=.01), orders=[])
        self.t.reconcile(self.snap, [dict(at=1456, orderId='1')], [])
        self.assertFalse(self.t.view(self.snap)[0]['protected'])
        self.snap['orders'] = [dict(side='SELL', kind=k, triggerPrice=p, reduceOnly=True, closeAll=False,
                                    remainingQuantity=.01) for k,p in [('TP', PLAN['target']), ('SL', PLAN['stop'])]]
        self.assertTrue(self.t.view(self.snap)[0]['protected'])
        self.snap['orders'][1]['remainingQuantity'] = .0099
        self.assertFalse(self.t.view(self.snap)[0]['protected'])

    async def test_order_route_signing(self):
        async def handler(req):
            self.assertEqual(req.path, PREFIX+'orders')
            body = await req.read()
            raw = json.loads(body)
            msg = '\n'.join((req.method, req.path, '', hashlib.sha512(body).hexdigest(), req.headers['Timestamp']))
            self.assertEqual(req.headers['SIGN'], hmac.new(b'mock', msg.encode(), hashlib.sha512).hexdigest())
            return web.json_response(dict(raw, id=1234, status='open'), status=201)
        app = web.Application()
        app.router.add_post(PREFIX+'orders', handler)
        async with TestServer(app) as server, ClientSession() as sess:
            with patch('tickets.REST', str(server.make_url('')).rstrip('/')):
                adapter = OrderGate(sess, 'fixture', 'mock')
                self.g.write = adapter.write
                self.assertEqual((await self.t.execute(request(), '1234'))['orderId'], '1234')

    async def test_proxy_nonce_and_separate_secret(self):
        path = '/v1/ticket'
        body = json.dumps(request())
        stamp, nonce = str(int(time.time())), secrets.token_hex(16)
        headers = {'Content-Type':'application/json','X-Chart-Time':stamp,'X-Chart-Nonce':nonce}
        async with TestClient(TestServer(application(self.svc))) as client:
            self.assertTrue((await (await client.get('/readyz')).json())['tradeGuarded'])
            for key, status in [('p'*32,403), ('t'*32,200), ('t'*32,403)]:
                headers['X-Chart-Signature'] = signature(key, stamp, nonce, 'POST', path, body)
                res = await client.post(path, data=body, headers=headers)
                self.assertEqual(res.status, status)
            self.assertEqual(len(self.g.sent), 1)
            path = '/v1/snapshot?symbol=BTCUSDT'
            headers['X-Chart-Nonce'] = nonce = secrets.token_hex(16)
            headers['X-Chart-Signature'] = signature('p'*32, stamp, nonce, 'GET', path)
            headers['X-Chart-Proof'] = signature('t'*32, stamp, nonce, 'GET', path)
            data = await (await client.get(path, headers=headers)).json()
            self.assertTrue(data['orderSetup']['paired'] and data['orderEnabled'])
            self.assertEqual(data['orderSetup'], dict(server=True, paired=True, enabled=True, version=2))
            self.assertNotIn(CONFIG['TRADE_SECRET'], json.dumps(data))
            headers['X-Chart-Nonce'] = nonce = secrets.token_hex(16)
            headers['X-Chart-Signature'] = signature('p'*32, stamp, nonce, 'GET', path)
            # Stale proof must not be sufficient to enable orders.
            data = await (await client.get(path, headers=headers)).json()
            self.assertFalse(data['orderSetup']['paired'] or data['orderEnabled'])

    async def test_deployed_read_only_desk_has_quote_and_setup_flags(self):
        cfg = dict(CONFIG, TRADING_ENABLED='0')
        self.snap.update(gatePrice=45400, gateMode='CROSS', gateLeverage=10)
        service = Service(self.ledger, cfg['PROXY_SECRET'], 'https://local.invalid',
                          order_config(cfg), setup_status(cfg))
        service.healthy = True
        async with TestClient(TestServer(application(service))) as client:
            ready = await (await client.get('/readyz')).json()
            self.assertTrue(ready['quote'] and ready['readOnly'] and ready['pid'])
            stamp, nonce = str(int(time.time())), secrets.token_hex(16)
            path = '/v1/desk?symbol=BTCUSDT'
            headers = {'X-Chart-Time': stamp, 'X-Chart-Nonce': nonce,
                       'X-Chart-Signature': signature('p'*32, stamp, nonce, 'GET', path),
                       'X-Chart-Proof': signature('t'*32, stamp, nonce, 'GET', path)}
            data = await (await client.get(path, headers=headers)).json()
            self.assertEqual(data['gatePrice'], 45400)
            self.assertTrue(data['orderSetup']['paired'])
            self.assertFalse(data['orderSetup']['enabled'] or data['orderEnabled'])
            self.assertEqual((await client.post('/v1/ticket')).status, 404)
