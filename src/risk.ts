export type Levels = { entry: number; stop: number; target: number }
export type RiskPlan = Levels & {
  leverage: number
  budget: number // USDT, frozen at save even if the account balance changes
  entryRate: number // percent of traded notional
  exitRate: number
  takerRate: number
}

export function direction({ entry, stop, target }: Levels): 'LONG' | 'SHORT' | undefined {
  if (stop < entry && entry < target) return 'LONG'
  if (target < entry && entry < stop) return 'SHORT'
}

const feesValid = (n: number) => Number.isFinite(n) && n >= 0 && n <= 5
const validPrice = (n: number) => Number.isFinite(n) && n > 0 && n <= 1e9
const invalid = (error: string): { error: string; side?: never } => ({ error })
type StopPlan = Omit<RiskPlan, 'target'>
const feesPerBtc = ({ entry, entryRate, exitRate }: StopPlan, exit: number) =>
  (entry * entryRate + exit * exitRate) / 100

// Sizing depends only on the confirmed stop and entry. Use the exact same
// contract rounding and fee reservation before and after the target is set.
export function sizeAtStop(plan: StopPlan) {
  const { entry, stop, leverage, budget, entryRate, exitRate, takerRate } = plan
  if (!validPrice(entry) || !validPrice(stop) || entry === stop)
    return invalid('진입가와 손절가를 서로 다른 가격으로 지정해 주세요.')
  const side = entry > stop ? 'LONG' : 'SHORT'
  if (!Number.isFinite(leverage) || leverage < 1 || leverage > 125)
    return invalid('레버리지를 1~125배로 입력해 주세요.')
  if (![entryRate, exitRate, takerRate].every(feesValid))
    return invalid('수수료율은 각각 0~5%로 입력해 주세요.')
  if (!Number.isFinite(budget) || budget <= 0 || budget > 1e9)
    return invalid('1회 손실 한도를 확인해 주세요.')

  const stopFees = feesPerBtc(plan, stop)
  const perBtc = Math.abs(entry - stop) + stopFees
  // BTC_USDT has 0.0001 BTC per contract. Round down, never up to a minimum.
  const contracts = Math.floor((budget * 10000) / perBtc + 1e-10)
  if (!Number.isSafeInteger(contracts) || contracts < 1)
    return invalid('한도 내 수량이 최소 단위 0.0001 BTC보다 작아요.')
  const quantity = contracts / 10000
  const notional = quantity * entry
  // Gate reserves taker fees even for an intended maker fill.
  const reserve = ((notional * takerRate) / 100) * (side === 'SHORT' ? 1 + 1 / leverage : 1)
  const margin = notional / leverage
  const initial = margin + reserve
  const loss = perBtc * quantity
  return {
    side,
    quantity,
    notional,
    margin,
    initial,
    reserve,
    orderCost: initial + (notional * takerRate) / 100,
    loss,
    lossFees: stopFees * quantity,
  } as const
}

export function sizePlan(plan: RiskPlan) {
  const { entry, stop, target } = plan
  if (![entry, stop, target].every(validPrice))
    return invalid('진입가, 손절가, 익절가를 모두 입력해 주세요.')
  if (!direction(plan)) return invalid('진입가는 손절가와 익절가 사이에 있어야 해요.')
  const sized = sizeAtStop(plan)
  if ('error' in sized) return sized
  const gain = Math.abs(target - entry)
  const targetFees = feesPerBtc(plan, target)
  const profit = (gain - targetFees) * sized.quantity
  return {
    ...sized,
    profit,
    winFees: targetFees * sized.quantity,
    grossR: gain / Math.abs(entry - stop),
    netR: profit / sized.loss,
  } as const
}

export function projectedPnl(plan: RiskPlan, exit: number) {
  const result = sizePlan(plan)
  if ('error' in result || !Number.isFinite(exit) || exit <= 0) return
  const fee = (result.quantity * (plan.entry * plan.entryRate + exit * plan.exitRate)) / 100
  return { fee, pnl: (exit - plan.entry) * result.quantity * (result.side === 'LONG' ? 1 : -1) - fee }
}
