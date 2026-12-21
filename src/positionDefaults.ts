import { getMember, isActive } from './room.ts'
import { baseRisk, settingsOf, validSettings, type PositionSettings } from './position.ts'
import type { ExchangeSnapshot } from './exchange.ts'

export type Account = ExchangeSnapshot['account']
const key = 'risk.v1.' + (isActive() ? getMember()?.room : 'personal')
export const decimal = (v: string) => (v.trim() ? Number(v.replaceAll(',', '')) : NaN)
const fallback = {
  risk: '5',
  unit: 'USDT',
  leverage: '10',
  entryRate: '0.05',
  exitRate: '0.05',
  takerRate: '0.05',
  balance: '',
  manual: false,
  lastBudget: 0,
}
export type Preferences = typeof fallback

// Read the former calculator preferences, never its last three prices.
export function readPreferences(): Preferences {
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? '{}')
    return Object.fromEntries(
      Object.entries(fallback).map(([k, v]) => [k, typeof stored[k] === typeof v ? stored[k] : v]),
    ) as Preferences
  } catch {
    return fallback
  }
}
export function rememberPreferences(values: Preferences, lastBudget: number) {
  const { risk, unit, leverage, entryRate, exitRate, takerRate, balance, manual } = values
  try {
    localStorage.setItem(
      key,
      JSON.stringify({
        risk,
        unit,
        leverage,
        entryRate,
        exitRate,
        takerRate,
        balance,
        manual,
        lastBudget,
      }),
    )
    return true
  } catch {
    return false
  }
}
export function riskSettings(values: Preferences, balance?: number): PositionSettings {
  const risk = decimal(values.risk)
  const pct = values.unit === '%'
  return {
    leverage: decimal(values.leverage),
    budget: pct ? ((balance ?? NaN) * risk) / 100 : risk,
    entryRate: decimal(values.entryRate),
    exitRate: decimal(values.exitRate),
    takerRate: decimal(values.takerRate),
    ...(pct && { percent: risk }),
  }
}
export function newPositionRisk(account?: Account) {
  const values = readPreferences()
  const balance = isActive() && !values.manual ? account?.balance : decimal(values.balance)

  const risk = riskSettings(values, balance)
  if (validSettings(risk)) return { risk }
  // A missing balance must not leave a device stuck in percentage mode.
  // Use a visible fixed limit until the user can edit the drawing.
  const fixed = settingsOf(risk)
  fixed.budget = values.lastBudget || baseRisk.budget
  const fallback = validSettings(fixed) ? fixed : baseRisk
  return {
    risk: fallback,
    notice:
      '설정이나 잔고를 확인할 수 없어 한도를 ' +
      +fallback.budget.toFixed(4) +
      ' USDT로 표시해요. 포지션 설정에서 변경할 수 있어요.',
  }
}
