import assert from 'node:assert/strict'
import test from 'node:test'
import { groupOrders, orderName, orderPrice, positionOutlook } from '../src/gateLayers.ts'

const sells = Array.from({length:30}, (_, i) => ({
  id: String(i), side:'SELL', kind:'LIMIT', price:46470 + i * 10, triggerPrice:null,
  quantity:0.0005, remainingQuantity:0.0002, reduceOnly:false, closeAll:false,
}))

const long = {side: 'LONG', entryPrice: 40000, quantity: 0.025, leverage: 10}
const tp = {kind: 'TP', side: 'SELL', closeAll: true, triggerPrice: 40800, price: 40790}
const sl = {...tp, kind: 'SL', triggerPrice: 39800, price: 0}

test('full exits use live average, remaining BTC and trigger prices before rounding', () => {
  const orders = [tp, sl, ...sells, {...tp, side: 'BUY'}, {...sl, closeAll: false}]
  assert.deepEqual(positionOutlook(long, orders), {
    tp: {trigger: 40800, pnl: 20}, sl: {trigger: 39800, pnl: -5}, ratio: 4,
  })
  const changed = positionOutlook({...long, entryPrice: 40100, quantity: 0.01},
    [{...tp, triggerPrice: 40600}, sl])
  assert.equal(changed.tp.pnl, 5)
  assert.equal(changed.sl.pnl, -3)
  assert.equal(changed.ratio, 5 / 3)
})

test('short protection reverses the price move and filters out long exits', () => {
  const orders = [tp, sl, {...tp, side: 'BUY', triggerPrice: 39400},
    {...sl, side: 'BUY', triggerPrice: 40300}]
  assert.deepEqual(positionOutlook({...long, side: 'SHORT'}, orders), {
    tp: {trigger: 39400, pnl: 15}, sl: {trigger: 40300, pnl: -7.5}, ratio: 2,
  })
})

test('partial, absent, invalid or ambiguous protection never implies a full exit', () => {
  for (const orders of [[], [{...tp, closeAll: false}], [tp, {...tp, triggerPrice: 41000}],
    [{...tp, triggerPrice: NaN}], [{...tp, triggerPrice: 0}], [{...tp, side: 'BUY'}]]) {
    const result = positionOutlook(long, [sl, ...orders])
    assert.equal(result.tp, undefined)
    assert.equal(result.sl.pnl, -5)
    assert.equal(result.ratio, undefined)
  }
  assert.equal(positionOutlook(long, [tp]).ratio, undefined)
})

test('a break-even or profitable stop and a losing target do not produce a reward ratio', () => {
  for (const triggerPrice of [40000, 40100]) {
    const result = positionOutlook(long, [tp, {...sl, triggerPrice}])
    assert.ok(result.sl.pnl >= 0)
    assert.equal(result.ratio, undefined)
  }
  assert.equal(positionOutlook(long, [{...tp, triggerPrice: 39900}, sl]).ratio, undefined)
})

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
