import assert from 'node:assert/strict'
import test from 'node:test'
import { chartOrders, groupOrders, orderName, orderPrice } from '../src/gateLayers.ts'

const sells = Array.from({length:30}, (_, i) => ({
  id: String(i), side:'SELL', kind:'LIMIT', price:46470 + i * 10, triggerPrice:null,
  quantity:0.0005, remainingQuantity:0.0002, reduceOnly:false, closeAll:false,
}))
test('labels merge and split with visible pixel spacing, using unfilled BTC only', () => {
  const before = structuredClone(sells)
  const groups = groupOrders(sells, p => (47000-p) * 0.1)
  assert.equal(groups.length, 1)
  assert.equal(groups[0].orders.length, 30)
  assert.equal(groups[0].high, 46760)
  assert.equal(groups[0].low, 46470)
  assert.equal(groups[0].quantity, 0.006)
  assert.equal(groupOrders(sells, p => (47000-p) * 3).length, 30)
  assert.deepEqual(sells, before)
})
test('sides, reductions and protection remain distinguishable even at the same price', () => {
  const order = sells[0]
  const tp = {...order, side:'BUY', triggerPrice:41700, price:0, kind:'TP', reduceOnly:true}
  const short = { side:'SHORT', quantity:0.001 }
  const entire = {...tp, closeAll:true, remainingQuantity:0}
  const mixed = [order, {...order, side:'BUY'}, {...order, kind:'REDUCE', reduceOnly:true},
    tp, entire, {...tp, kind:'SL'}]
  assert.equal(groupOrders(mixed, () => 1).length, mixed.length)
  assert.equal(orderName(tp, short), 'TP 부분 20%')
  assert.equal(orderName(entire, short), 'TP 전체')
  assert.equal(orderPrice(tp), 41700)
  assert.equal(orderName(tp, null), 'TP 부분')
})

test('phone strip and canvas share layer filters, order bounds and off-screen exits', () => {
  const tp = {...sells[0], id:'tp', kind:'TP', side:'BUY', triggerPrice:42000}
  const sl = {...tp, id:'sl', kind:'SL', triggerPrice:48000, closeAll:true}
  const orders = [tp, ...sells, sl]
  const visible = (hidden, top=47000) => chartOrders({orders, hidden}, p => (top-p)*.1, 100)
  assert.deepEqual(visible([]).map(g => g.orders.length), [30,1,1])
  assert.deepEqual(visible(['open','tp']).map(g => g.high), [48000])
  assert.deepEqual(visible(['sl'], 46000).map(g => g.high), [42000])
  const [group] = visible(['sl','tp'], 46500)
  assert.equal(group.high, 46760)
  assert.equal(group.low, 46470)
  assert.equal(group.orders.length, 30)
  assert.deepEqual(visible(['tp','sl','open']), [])
})
