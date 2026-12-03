import type { ThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionFactory, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { RoleMethodologyTemplate } from "./pi-methodology.js";
import type { InstalledSkill } from "./skills.js";
import type { BudgetLimit, TokenBreakdown, TurnBudget } from "./turn-budget.js";

export type PiRole = "planner" | "author" | "reviewer";

export interface PiRoleConfig {
  readonly model?: string;
  readonly thinking?: ThinkingLevel | "off";
}

export type RoleScope = PiRole | `${PiRole}:${string}`;
/** Scope-to-profile mapping; callers can assign the same profile to multiple scopes. */
export type RoleProfiles = Readonly<Partial<Record<RoleScope | "default", PiRoleConfig>>>;

export type PiRoleConfigs = Readonly<Partial<Record<PiRole, PiRoleConfig>>>;

/** Opt-in mixed-model preset; model IDs resolve through the host's configured provider. */
export function createMixedRoleConfigs(): PiRoleConfigs {
  return {
    planner: { model: "gpt-6.2-sol", thinking: "medium" },
    author: { model: "gpt-6-luna", thinking: "high" },
    reviewer: { model: "gpt-6.2-sol", thinking: "medium" },
  };
}

export interface PiRunRequest {
  readonly ownerId: string;
  readonly threadId: string;
  readonly role: PiRole;
  readonly roleConfig: PiRoleConfig;
  readonly roles?: PiRoleConfigs;
  readonly roleScope?: RoleScope;
  readonly sessionId: string;
  readonly prompt: string;
  /** Planner transcript anchor from the previous acknowledged boundary, and
   * the identity of this attempt. The immutable addendum matches the graph's fingerprint. */
  readonly plannerBoundary?: {
    readonly previousId: string | null;
    readonly id: string;
    readonly systemAddendum: string;
  };
  /** Host-preloaded immutable methodology, matching the reviewer's checkpoint fingerprint. */
  readonly systemAddendum?: string;
  /** Structured immutable role methodology template (primed prefix + optional specialist suffix). */
  readonly methodology?: RoleMethodologyTemplate;
  /** Full context when a requested warm transcript is missing or invalidated. */
  readonly fullPromptFallback?: string;
  /** Initial-review tools when the warm transcript cannot be restored. */
  readonly fullPromptFallbackTools?: readonly ToolDefinition[];
  readonly skills: readonly InstalledSkill[];
  readonly tools: readonly ToolDefinition[];
  readonly extensions: readonly ExtensionFactory[];
  /** Stop scheduling tools when aborted and wait for any in-flight tool before settling. */
  readonly signal: AbortSignal;
  /** Remaining allowances for providers that run multiple model calls for one request. */
  readonly remainingBudget: Readonly<TurnBudget>;
}

export interface PiRunResult {
  readonly tokens: number;
  readonly tokenBreakdown?: TokenBreakdown;
  /** The number of model calls started. Defaults to one. */
  readonly calls?: number;
  /** Measured cost in USD. Required when a cost ceiling is configured. */
  readonly costUsd?: number;
  /** Report when a budget prevents the run from finishing, along with usage to date. */
  readonly stoppedForBudget?: BudgetLimit;
}

/**
 * The host owns Pi session storage and credentials. Only expose the supplied tools and register the supplied extensions.
 * For plannerBoundary, restore only the previous acknowledged transcript branch and mark the new boundary after a successful control decision.
 * Check remainingBudget before starting additional model calls within a run.
 * On abort, return any known usage when available.
 */
export interface PiRuntimeProvider {
  run(request: PiRunRequest): Promise<PiRunResult>;
}
