import type { Period } from './model.ts'
import { sizePlan, type RiskPlan } from './risk.ts'

export type ChartTicket = {
  drawingId: string
  orderId: string | null
  status: 'pending' | 'open' | 'partial' | 'filled' | 'unknown' | 'cancelled'
  quantity: number
  filled: number
  plan: RiskPlan
  period: Period
  created: number
  firstFill: number | null
  protected?: boolean
}

export function sizeTicket(plan: RiskPlan) {
  const raw = sizePlan(plan)
  if ('error' in raw) return raw
  if (raw.profit <= 0) return { error: '수수료를 포함한 예상 수익이 없어요.' } as const
  // Keep the drawing's loss limit intact. Only the order uses a whole-USDT cap.
  const marginLimit = Math.floor(raw.margin + 1e-10)
  const units = Math.floor((marginLimit * plan.leverage * 10000) / plan.entry + 1e-10)
  if (!marginLimit || !Number.isSafeInteger(units) || units < 1)
    return { error: '증거금을 버리면 최소 주문 수량 0.0001 BTC에 못 미쳐요.' } as const
  const quantity = Math.min(raw.quantity, units / 10000)
  const scale = quantity / raw.quantity
  return {
    ...raw,
    quantity,
    marginLimit,
    rawMargin: raw.margin,
    margin: raw.margin * scale,
    reserve: raw.reserve * scale,
    initial: raw.initial * scale,
    orderCost: raw.orderCost * scale,
    notional: raw.notional * scale,
    loss: raw.loss * scale,
    lossFees: raw.lossFees * scale,
    profit: raw.profit * scale,
    winFees: raw.winFees * scale,
  }
}

export function samePlan(a: RiskPlan, b: RiskPlan) {
  return (
    ['entry', 'stop', 'target', 'leverage', 'budget', 'entryRate', 'exitRate', 'takerRate'] as const
  ).every((k) => a[k] === b[k])
}

export const ticketErrors: Record<string, string> = {
  locked: '조회 전용이에요. 서버의 주문 설정을 확인해 주세요.',
  expired: '확인 시간이 지났어요. 최신 정보를 다시 확인해 주세요.',
  auth: '주문 확인 비밀번호가 일치하지 않아요.',
  limited: '입력 횟수를 초과했어요. 5분 후 다시 확인해 주세요.',
  stale: 'Gate 정보가 오래됐어요. 새로고침해 주세요.',
  invalid: '가격과 수량, 손실 한도를 확인해 주세요.',
  drawing: '공유 작도와 달라요. 저장이 끝난 뒤 다시 열어 주세요.',
  minimum: '정수 증거금으로 주문 가능한 수량이 없어요.',
  account: '조회 계좌와 주문 계좌가 달라요.',
  leverage: 'Gate에서 작도와 같은 레버리지를 먼저 설정해 주세요.',
  sizing: '서버가 계산한 주문 수량과 달라 중단했어요.',
  contract: 'Gate 계약 단위와 가격 또는 주문 수량이 맞지 않아요.',
  position: '단방향 BTC 포지션이 비어 있을 때만 주문할 수 있어요.',
  existing: '기존 주문이나 확인 중인 요청이 있어요. Gate에서 확인해 주세요.',
  funds: '주문 가능 잔고가 부족해요.',
  crossed: 'Gate 시세가 진입가를 지났어요. 즉시 체결되는 주문은 보내지 않아요.',
  duplicate: '이미 처리한 작도 또는 요청이에요. Gate 주문 내역을 확인해 주세요.',
  changed: '체결 또는 주문 상태가 바뀌었어요. 추가 주문은 중단했어요. Gate에서 확인해 주세요.',
  cancelled_only: '기존 주문은 취소됐고 새 주문은 등록되지 않았어요.',
  protection: 'TP·SL 등록을 확인하지 못했어요. 즉시 Gate에서 체결과 보호 주문을 확인해 주세요.',
  denied: '연결 또는 주문 서명을 확인해 주세요.',
  rejected: 'Gate가 요청을 거절했어요. 주문 및 계좌 상태를 확인해 주세요.',
  unknown: '처리 결과가 불확실해요. 다시 보내지 말고 Gate에서 주문과 TP·SL을 확인해 주세요.',
}
