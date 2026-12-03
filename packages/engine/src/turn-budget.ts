import { z } from "zod";

export const turnBudgetSchema = z.strictObject({
  maxWallTimeMs: z.int().nonnegative().optional(),
  maxModelCalls: z.int().nonnegative().optional(),
  maxTokens: z.int().nonnegative().optional(),
  maxCostUsd: z.number().nonnegative().optional(),
});

export type TurnBudget = z.infer<typeof turnBudgetSchema>;
export type BudgetLimit = "wall_time" | "model_calls" | "tokens" | "cost";

/** Provider-reported, non-overlapping token categories. Cache writes are new input, not hits. */
export interface TokenBreakdown {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
}

export const emptyTokenBreakdown: TokenBreakdown = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

export interface TurnUsage {
  readonly elapsedMs: number;
  readonly calls: number;
  readonly tokens: number;
  /** Absent when a legacy or provider usage record cannot be partitioned exactly. */
  readonly tokenBreakdown?: TokenBreakdown;
  readonly costUsd: number;
}

export function validTokenBreakdown(tokens: number, value: TokenBreakdown | undefined): TokenBreakdown | undefined {
  if (!value) return undefined;
  const { input, cacheRead, cacheWrite, output } = value;
  const parts = [input, cacheRead, cacheWrite, output];
  if (parts.some(part => !Number.isSafeInteger(part) || part < 0) ||
      parts.reduce((sum, part) => sum + part, 0) !== tokens) return undefined;
  return { input, cacheRead, cacheWrite, output };
}

/** Never treat a missing historical/provider breakdown as a cache miss or hit. */
export function addTokenBreakdowns(
  a: Pick<TurnUsage, "tokens" | "tokenBreakdown">,
  b: Pick<TurnUsage, "tokens" | "tokenBreakdown">,
): TokenBreakdown | undefined {
  const left = a.tokens === 0 ? emptyTokenBreakdown : validTokenBreakdown(a.tokens, a.tokenBreakdown);
  const right = b.tokens === 0 ? emptyTokenBreakdown : validTokenBreakdown(b.tokens, b.tokenBreakdown);
  if (!left || !right) return undefined;
  return { input: left.input + right.input, cacheRead: left.cacheRead + right.cacheRead,
    cacheWrite: left.cacheWrite + right.cacheWrite, output: left.output + right.output };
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
