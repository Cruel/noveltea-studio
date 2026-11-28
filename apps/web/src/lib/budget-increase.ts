import type { BudgetLimit, ThreadInspection, TurnBudget } from '@noveltea/engine'

export const budgetLimits = {
  wall_time: ['maxWallTimeMs', 'Wall time (milliseconds)', 'elapsedMs'],
  model_calls: ['maxModelCalls', 'Model calls', 'calls'],
  tokens: ['maxTokens', 'Tokens', 'tokens'],
  cost: ['maxCostUsd', 'Cost (USD)', 'costUsd'],
} as const satisfies Record<BudgetLimit, readonly [keyof TurnBudget, string, keyof ThreadInspection['usage']]>

export function isBudgetIncrease(inspection: Pick<ThreadInspection, 'budget' | 'usage'>, budget: TurnBudget, limit: BudgetLimit) {
  if (budget[budgetLimits[limit][0]] === undefined) return false
  return Object.values(budgetLimits).every(([key, , usageKey]) => {
    const value = budget[key]
    return value === undefined || (Number.isFinite(value) && (key === 'maxCostUsd' || Number.isSafeInteger(value)) &&
      value > Math.max(inspection.usage[usageKey], inspection.budget[key] ?? 0))
  })
}
