import { z } from "zod";

export const turnBudgetSchema = z.strictObject({
  maxWallTimeMs: z.int().nonnegative().optional(),
  maxModelCalls: z.int().nonnegative().optional(),
  maxTokens: z.int().nonnegative().optional(),
  maxCostUsd: z.number().nonnegative().optional(),
});

export type TurnBudget = z.infer<typeof turnBudgetSchema>;
export type BudgetLimit = "wall_time" | "model_calls" | "tokens" | "cost";

export interface TurnUsage {
  readonly elapsedMs: number;
  readonly calls: number;
  readonly tokens: number;
  readonly costUsd: number;
}

export function remainingBudget(budget: TurnBudget | undefined, usage: TurnUsage): TurnBudget {
  const remaining: TurnBudget = {};
  if (budget?.maxWallTimeMs !== undefined) remaining.maxWallTimeMs = Math.max(0, budget.maxWallTimeMs - usage.elapsedMs);
  if (budget?.maxModelCalls !== undefined) remaining.maxModelCalls = Math.max(0, budget.maxModelCalls - usage.calls);
  if (budget?.maxTokens !== undefined) remaining.maxTokens = Math.max(0, budget.maxTokens - usage.tokens);
  if (budget?.maxCostUsd !== undefined) {
    const balance = budget.maxCostUsd - usage.costUsd;
    remaining.maxCostUsd = balance <= Number.EPSILON * budget.maxCostUsd ? 0 : balance;
  }
  return remaining;
}

export function exhaustedLimit(remaining: TurnBudget): BudgetLimit | undefined {
  if (remaining.maxWallTimeMs === 0) return "wall_time";
  if (remaining.maxModelCalls === 0) return "model_calls";
  if (remaining.maxTokens === 0) return "tokens";
  if (remaining.maxCostUsd === 0) return "cost";
}
