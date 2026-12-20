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
export function sizePlan(plan: RiskPlan) {
  const { entry, stop, target, leverage, budget, entryRate, exitRate, takerRate } = plan
  if (![entry, stop, target].every((n) => Number.isFinite(n) && n > 0 && n <= 1e9))
    return { error: '진입가, 손절가, 익절가를 모두 입력해 주세요.' } as const
  const side = direction(plan)
  if (!side) return { error: '진입가는 손절가와 익절가 사이에 있어야 해요.' } as const
  if (!Number.isFinite(leverage) || leverage < 1 || leverage > 125)
    return { error: '레버리지를 1~125배로 입력해 주세요.' } as const
  if (![entryRate, exitRate, takerRate].every(feesValid))
    return { error: '수수료율은 각각 0~5%로 입력해 주세요.' } as const
  if (!Number.isFinite(budget) || budget <= 0 || budget > 1e9)
    return { error: '1회 손실 한도를 확인해 주세요.' } as const

  const move = Math.abs(entry - stop)
  const gain = Math.abs(target - entry)
  const fees = (exit: number) => (entry * entryRate + exit * exitRate) / 100
  const perBtc = move + fees(stop)
  // BTC_USDT has 0.0001 BTC per contract. Round down, never up to a minimum.
  const contracts = Math.floor((budget * 10000) / perBtc + 1e-10)
  if (!Number.isSafeInteger(contracts) || contracts < 1)
    return { error: '한도 내 수량이 최소 단위 0.0001 BTC보다 작아요.' } as const
  const quantity = contracts / 10000
  const notional = quantity * entry
  // Gate reserves taker fees even for an intended maker fill.
  const reserve = ((notional * takerRate) / 100) * (side === 'SHORT' ? 1 + 1 / leverage : 1)
  const margin = notional / leverage
  const initial = margin + reserve
  const loss = perBtc * quantity
  const profit = (gain - fees(target)) * quantity
  return {
    side,
    quantity,
    notional,
    margin,
    initial,
    reserve,
    orderCost: initial + (notional * takerRate) / 100,
    loss,
    profit,
    lossFees: fees(stop) * quantity,
    winFees: fees(target) * quantity,
    grossR: gain / move,
    netR: profit / loss,
  } as const
}

export function projectedPnl(plan: RiskPlan, exit: number) {
  const result = sizePlan(plan)
  if ('error' in result || !Number.isFinite(exit) || exit <= 0) return
  const fee = (result.quantity * (plan.entry * plan.entryRate + exit * plan.exitRate)) / 100
  return { fee, pnl: (exit - plan.entry) * result.quantity * (result.side === 'LONG' ? 1 : -1) - fee }
}
