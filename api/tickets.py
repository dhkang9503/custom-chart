"""Confirmed BTC_USDT entry orders. No execution or retry from the sync loop."""
import asyncio
import hashlib
import json
import re
import secrets
import time
from decimal import Decimal as D

from aiohttp import ClientError

from gate import Gate, GateError, OrderNotRetained, CONTRACT, PREFIX, REST, sign, oid
from ledger import event_id

LIVE = ('pending', 'open', 'partial', 'unknown')
STEP = D('0.0001')


class Blocked(Exception):
    pass


def require(test, code='invalid'):
    if not test:
        raise Blocked(code)


def num(value):
    require(type(value) in (int, float))
    d = D(str(value))
    require(d.is_finite() and 0 <= d <= 10**9)
    return d


def size_ticket(plan):
    require(isinstance(plan, dict) and set(plan) == {
        'entry', 'stop', 'target', 'budget', 'leverage', 'entryRate', 'exitRate', 'takerRate'})
    e, s, t, budget, lev, er, xr, tr = (num(plan[k]) for k in
        ('entry', 'stop', 'target', 'budget', 'leverage', 'entryRate', 'exitRate', 'takerRate'))
    require(0 < min(e, s, t, budget) and (s < e < t or t < e < s))
    require(1 <= lev <= 125 and max(er, xr, tr) <= 5 and all(v % D('0.1') == 0 for v in (e, s, t)))
    loss = abs(e - s) + (e * er + s * xr) / 100
    require(abs(t - e) > (e * er + t * xr) / 100, 'cost')
    raw = (budget // (loss * STEP)) * STEP
    cap = int(raw * e // lev)
    qty = (D(cap) * lev // (e * STEP)) * STEP
    require(cap > 0 and 0 < qty <= raw and qty * loss <= budget, 'minimum')
    reserve = qty * e * tr / 100
    cost = qty * e / lev + reserve * (2 + (1 / lev if s > e else 0))
    return cap, qty, cost


class OrderGate(Gate):
    async def write(self, tag, order_id=None, body=None):
        # No generic method, path or leverage override is accepted from clients.
        require(re.fullmatch('t-cc[a-f0-9]{20}', tag))
        if order_id is not None:
            require(re.fullmatch('[0-9]{1,24}', order_id) and body is None)
            method, path, payload = 'DELETE', PREFIX + 'orders/' + order_id, b''
        else:
            require(body and body['contract'] == CONTRACT and body['text'] == tag and
                    body['tpsl_tp_trigger_price'] and body['tpsl_sl_trigger_price'])
            method, path = 'POST', PREFIX + 'orders'
            payload = json.dumps(body, separators=(',', ':')).encode()
        now = time.time()
        stamp = str(int(now))
        msg = '\n'.join((method, path, '', hashlib.sha512(payload).hexdigest(), stamp))
        headers = {'KEY': self.key, 'Timestamp': stamp, 'SIGN': sign(self.secret, msg),
                   'Content-Type': 'application/json', 'X-Gate-Size-Decimal': '1',
                   'x-gate-exptime': str(int(now * 1000) + 5000)}
        async with self.session.request(method, REST + path, headers=headers, data=payload,
                                        allow_redirects=False) as resp:
            result = await resp.json()
            if 400 <= resp.status < 500 and resp.status not in (408, 429):
                raise GateError(resp.status, 'orders', result.get('label'))
            require(resp.status in (200, 201) and result.get('contract') == CONTRACT
                    and result.get('text') == tag and oid(result['id']), 'unknown')
            return result


def covered(orders, position, plan):
    if not position:
        return False
    side = 'SELL' if position['side'] == 'LONG' else 'BUY'
    for kind, price in [('TP', plan['target']), ('SL', plan['stop'])]:
        matching = [o for o in orders if o['side'] == side and o['reduceOnly'] and
                    o['kind'] == kind and o['triggerPrice'] == price]
        if not any(o['closeAll'] for o in matching) and sum(
                D(str(o['remainingQuantity'])) for o in matching) < D(str(position['quantity'])):
            return False
    return True


class Tickets:
    def __init__(self, db, credentials=None):
        self.db = db
        self.credentials = credentials
        self.client = None
        self.retry_after = {}
        self.empty_check = {}
        self.lookup_status = {}
        db.execute('''CREATE TABLE IF NOT EXISTS chart_orders (
            tag TEXT PRIMARY KEY, drawing TEXT, order_id TEXT, request TEXT UNIQUE, created INTEGER,
            state TEXT, qty REAL, filled REAL, plan TEXT, period TEXT, first_fill INTEGER)''')

    def connect(self, session):
        if self.credentials:
            self.client = OrderGate(session, *self.credentials[:2])

    async def check_missing(self, gate, snap, order_id, tag, created, unfilled):
        previous = self.empty_check.pop(order_id, None)
        try:
            return await gate.lookup_order(order_id, tag, created, snap)
        except OrderNotRetained:
            # A missing record cannot establish why an order ended. Only classify
            # it as inactive after two independently verified empty account reads.
            if not unfilled or not gate.uid or snap['position'] or snap['orders']:
                self.lookup_status[order_id] = '주문·포지션 상태 재확인 필요'
                return None
            if snap.get('account', {}).get('orderMargin') != 0:
                self.lookup_status[order_id] = '주문 증거금 재확인 필요'
                return None
            registered = self.db.execute("SELECT 1 FROM notifications WHERE id=?",
                                         (event_id('ORDER_CREATED', order_id),)).fetchone()
            if not registered:
                self.lookup_status[order_id] = '주문 접수 이력 미확인'
                return None
            for (data,) in self.db.execute(
                    "SELECT data FROM journal WHERE category='fills' AND at>=?", (created-120000,)):
                if json.loads(data)['orderId'] == order_id:
                    self.lookup_status[order_id] = '기존 체결 이력 확인 · 종료 내역 재조회 대기'
                    return None
            now = snap['syncedAt']
            if not await gate.no_executions(order_id, created, now):
                self.lookup_status[order_id] = '거래소 체결 내역 재확인 필요'
                return None
            if previous and previous[0] == gate.uid and 30000 <= now - previous[1] <= 90000:
                return 'inactive'
            self.empty_check[order_id] = (gate.uid, now)
            return None

    async def recover_missing(self, gate, snap, completed):
        # Do this before committing the snapshot so recovered cancellations also
        # reach the event log. Never infer a cancellation from absence or a 404.
        seen = {o['id'] for o in snap['orders']} | {o['id'] for o in completed}
        rows = self.db.execute("""SELECT order_id,tag,created,filled,first_fill FROM chart_orders
            WHERE order_id IS NOT NULL AND state IN ('pending','open','partial','unknown')
            ORDER BY created DESC""").fetchall()
        now = time.monotonic()
        self.retry_after = {k: v for k, v in self.retry_after.items() if v > now and k not in seen}
        inactive = set()
        for order_id, tag, created, filled, first in rows:
            if order_id in seen:
                self.empty_check.pop(order_id, None)
                self.lookup_status.pop(order_id, None)
                continue
            if (snap['position'] or snap['orders'] or filled or first
                    or snap.get('account', {}).get('orderMargin') != 0):
                self.empty_check.pop(order_id, None)
            # A restart may fall between committing the journal and updating the ticket.
            saved = self.db.execute("SELECT data FROM journal WHERE category='completed' AND id=?",
                                    (order_id,)).fetchone()
            if saved:
                order = json.loads(saved[0])
                if (order.get('tag') in (tag, '') and order.get('id') == order_id
                        and (order.get('filled') or order.get('result') == 'cancelled')):
                    completed.append(order)
                    continue
            if order_id in self.retry_after:
                continue
            self.retry_after[order_id] = now + 30
            self.lookup_status.pop(order_id, None)
            try:
                order = await asyncio.wait_for(self.check_missing(
                    gate, snap, order_id, tag, created, not filled and not first and not saved), 4)
            except GateError as error:
                self.lookup_status[order_id] = f'{error.route} · {error.status} · {error.label}'
                continue
            except (ClientError, OSError, asyncio.TimeoutError, ArithmeticError,
                    ValueError, TypeError, KeyError, AttributeError):
                # Keep the account feed healthy. Reconcile leaves the ticket blocked.
                self.lookup_status[order_id] = '조회 실패 · 재시도 대기'
                continue
            if order == 'inactive':
                inactive.add(order_id)
            elif order:
                if 'result' in order:
                    completed.append(order)
                else:
                    snap['orders'].append(order)
            else:
                self.lookup_status.setdefault(order_id, '체결 없음 · 재확인 중' if order_id in self.empty_check
                                              else '종료 내역 미확인 · 재조회 대기')
                continue
            self.retry_after.pop(order_id, None)
            self.lookup_status.pop(order_id, None)
        return inactive

    def reconcile(self, snap, fills, completed, inactive=()):
        # Exact client tags also resolve lost HTTP replies after a restart.
        opened = {o['tag']:o for o in snap['orders'] if o['kind'] == 'LIMIT'}
        done = {o['tag']:o for o in completed}
        untagged = {o['id']:o for o in completed if not o['tag']}
        with self.db:
            for tag, oid_, state, filled, first in self.db.execute(
                    """SELECT tag,order_id,state,filled,first_fill FROM chart_orders
                    WHERE state in ('pending','open','partial','unknown','inactive')
                    OR (filled>0 AND first_fill IS NULL)""").fetchall():
                final = done.get(tag) or untagged.get(oid_)
                order = final or opened.get(tag)
                if state == 'inactive' and not order and not any(f['orderId'] == oid_ for f in fills):
                    continue
                if order and (not oid_ or oid_ == order['id']):
                    oid_ = order['id']
                    filled = max(filled, order.get('filledQuantity', order.get('filled', 0)))
                    if final:
                        if filled:
                            state = 'filled'
                        elif order.get('result') and order['result'] != 'filled' and not first:
                            state = 'cancelled'
                        else:
                            state = 'unknown'
                    else:
                        state = 'partial' if filled else 'open'
                elif oid_ in inactive and not filled and not first:
                    state = 'inactive'
                elif state in LIVE:
                    state = 'unknown'
                times = [f['at'] for f in fills if f['orderId'] == oid_]
                if times:
                    first = min(times + ([first] if first else []))
                    if state == 'open':
                        state = 'partial'
                    elif state in ('cancelled', 'inactive'):
                        state = 'unknown'
                self.db.execute('UPDATE chart_orders SET order_id=?, state=?, filled=?, first_fill=? WHERE tag=?',
                                (oid_, state, filled, first, tag))

    def view(self, snap):
        rows = self.db.execute("""SELECT drawing,order_id,created,state,qty,filled,plan,period,first_fill
          FROM chart_orders WHERE state!='rejected' ORDER BY created DESC, rowid DESC LIMIT 200""")
        tickets = []
        current = bool(snap["position"])
        for drawing, order_id, created, state, qty, filled, raw, period, first in rows:
            plan = json.loads(raw)
            row = dict(drawingId=drawing, orderId=order_id, created=created, status=state,
                       quantity=qty, filled=filled, plan=plan, period=period, firstFill=first)
            if state == 'unknown' and order_id in self.lookup_status:
                row['lookupStatus'] = self.lookup_status[order_id]
            if current and (filled or first):
                closed = self.db.execute("SELECT 1 FROM journal WHERE category='history' AND at>=? LIMIT 1",
                                         (first or created,)).fetchone()
                if not closed and snap['position']['side'] == ('LONG' if plan['entry'] > plan['stop'] else 'SHORT'):
                    row['protected'] = covered(snap['orders'], snap['position'], plan)
                    current = False
            tickets.append(row)
        return tickets

    async def check(self, user, plan, replacing=None):
        g = self.client
        acct, pos, spec, orders, stops = await asyncio.gather(
            g.get('accounts'), g.get('positions/' + CONTRACT), g.get('contracts/' + CONTRACT),
            g.pages('orders', status='open'), g.pages('price_orders', status='open'))
        require(user and str(acct.get('user')) == user, 'account')
        require(pos.get('contract') == CONTRACT and pos.get('mode') == 'single' and D(str(pos['size'])) == 0, 'position')
        require(not [o for o in orders if str(o['id']) != replacing] and not stops, 'existing')
        if replacing:
            tag, expected, quantity = self.db.execute(
                "SELECT tag,plan,qty FROM chart_orders WHERE order_id=?", (replacing,)).fetchone()
            current = next((o for o in orders if str(o['id']) == replacing), None)
            original = json.loads(expected)
            require(current and current.get('text') == tag and
                    D(str(current['left'])) == D(str(current['size'])) and
                    D(str(current['price'])) == D(str(original['entry'])) and
                    abs(D(str(current['size']))) * D(str(spec['quanto_multiplier'])) == D(str(quantity)),
                    'changed')
        require(D(str(pos.get('leverage'))) == D(str(plan['leverage'])) or
                (D(str(pos['leverage'])) == 0 and
                 D(str(pos.get('cross_leverage_limit', 0))) == D(str(plan['leverage']))), 'leverage')
        require(spec['name'] == CONTRACT and not spec.get('in_delisting'), 'contract')
        cap, qty, cost = size_ticket(plan)
        require(replacing or D(str(acct['available'])) >= cost, 'funds')
        tick = D(str(spec['order_price_round']))
        mult = D(str(spec['quanto_multiplier']))
        require(tick > 0 and mult > 0, 'contract')
        count = qty / mult
        require(count == count.to_integral_value() and
                D(str(spec['order_size_min'])) <= count <= D(str(spec['order_size_max'])) and
                all(D(str(plan[k])) % tick == 0 for k in ['entry','stop','target']), 'contract')
        long = plan['entry'] > plan['stop']
        last = D(str(spec['last_price']))
        entry = D(str(plan['entry']))
        require(last > 0 and (entry < last if long else entry > last), 'crossed')
        return str(int(count) if long else -int(count))

    async def cancel(self, tag, expected_id):
        result = await self.client.write(tag, order_id=expected_id)
        require(oid(result['id']) == expected_id and result.get('status') == 'finished', 'unknown')
        filled = D(str(result['left'])) != D(str(result['size']))
        require(result.get('finish_as') == 'cancelled', 'changed')
        with self.db:
            if filled:
                qty = abs(D(str(result['size'])))
                ratio = 1 - abs(D(str(result['left']))) / qty
                self.db.execute("UPDATE chart_orders SET state='filled',filled=qty*? WHERE tag=?",
                                (float(ratio), tag))
            else:
                self.db.execute("UPDATE chart_orders SET state='cancelled' WHERE tag=?", (tag,))
        require(not filled, 'changed')

    async def execute(self, data, user):
        require(self.client and self.credentials, 'locked')
        require(data.get('version') == 2, 'invalid')
        action, drawing, req = (data.get(k) for k in ('action','drawingId','requestId'))
        require(action in ('place','replace','cancel') and isinstance(drawing, str) and
                re.fullmatch('[a-zA-Z0-9_-]{1,90}', drawing) and isinstance(req, str) and
                re.fullmatch('[a-f0-9]{32}', req))
        stamp = data.get('at')
        require(type(stamp) is int and abs(int(time.time()*1000) - stamp) < 30000, 'expired')
        require(not self.db.execute('SELECT 1 FROM chart_orders WHERE request=?', (req,)).fetchone(), 'duplicate')
        old = self.db.execute('''SELECT tag, order_id, state, filled, plan FROM chart_orders
            WHERE drawing=? ORDER BY created DESC,rowid DESC LIMIT 1''', (drawing,)).fetchone()
        if action == 'place':
            require(not old or old[2] == 'rejected', 'duplicate')
        else:
            require(old and old[1] and data.get('orderId') == old[1] and old[2] in ('open','partial'), 'changed')
            if action == 'cancel':
                acct = await self.client.get('accounts')
                require(user and str(acct.get('user')) == user, 'account')
                try:
                    await self.cancel(old[0], old[1])
                except Blocked as e:
                    if str(e) != 'changed':
                        raise
                    return {'result':'partial'}
                return {'result':'cancelled'}
            require(not old[3] and old[2] == 'open', 'changed')
        require(not self.db.execute("SELECT 1 FROM chart_orders WHERE state IN ('pending','unknown')"
                                    " OR (state IN ('open','partial') AND drawing<>?)", (drawing,)).fetchone(), 'existing')
        plan, period = data.get('plan'), data.get('period')
        require(period in ('5m','15m','30m','1H','2H','3H','4H','1D','1W'), 'invalid')
        cap, qty, _ = size_ticket(plan)
        require(num(data.get('quantity')) == qty and num(data.get('margin')) == cap, 'sizing')
        replacing = action == 'replace'
        if replacing:
            before = json.loads(old[4])
            require((before['entry'] > before['stop']) == (plan['entry'] > plan['stop']) and before != plan, 'changed')
        count = await self.check(user, plan, old[1] if replacing else None)
        if replacing:
            await self.cancel(old[0], old[1])
            try:
                count = await self.check(user, plan)
            except Exception:
                raise Blocked('cancelled_only') from None
        tag = 't-cc' + secrets.token_hex(10)
        body = {'contract': CONTRACT, 'size': count, 'price':str(plan['entry']), 'tif':'poc',
                'text':tag, 'tpsl_tp_trigger_price':str(plan['target']),
                'tpsl_sl_trigger_price':str(plan['stop'])}
        # Persist before dispatch. Retrying an ambiguous placement is never safe.
        with self.db:
            self.db.execute('INSERT INTO chart_orders VALUES(?,?,?,?,?,?,?,?,?,?,?)',
                (tag, drawing, None, req, int(time.time()*1000), 'pending', float(qty), 0,
                 json.dumps(plan), period, None))
        try:
            order = await self.client.write(tag, body=body)
        except GateError:
            with self.db:
                self.db.execute("UPDATE chart_orders SET state='rejected' WHERE tag=?", (tag,))
            if replacing:
                raise Blocked('cancelled_only') from None
            raise
        order_id = oid(order['id'])
        with self.db:
            self.db.execute('UPDATE chart_orders SET order_id=? WHERE tag=?', (order_id,tag))
        def matches(key):
            value = order.get('tpsl_' + key + '_trigger_price')
            try:
                return value is not None and D(str(value)) == D(body['tpsl_' + key + '_trigger_price'])
            except ArithmeticError:
                return False
        require(order.get('status') in ('open', 'finished'), 'unknown')
        if order.get('status') == 'finished' and order.get('finish_as') != 'filled':
            raise Blocked('changed')
        if not matches('tp') or not matches('sl'):
            if order.get('status') == 'open':
                await self.cancel(tag, order_id)
            raise Blocked('protection')
        return {'result':'accepted', 'orderId':order_id}
