import type { AuthorPrompt } from "./author-prompt.js";
import type { ValidationFeedback } from "./draft-validation.js";
import type { ReviewFeedback, ReviewLens } from "./editorial-review.js";
import type { TurnUsage } from "./turn-budget.js";
import type { ThreadKey, TurnPausePrompt } from "./turn-controls.js";
import type { PlanUnit, UnitDispatch, WorkNode } from "./turn-state.js";

export type TurnNode = WorkNode | "await_author";

export type TurnEvent = ThreadKey & (
  | { type: "turn_started"; kind: "start" | "resume" | "cancel" }
  | { type: "node_started"; node: TurnNode; lens?: ReviewLens }
  | { type: "node_completed"; node: TurnNode; lens?: ReviewLens; outcome: "completed" | "interrupted" | "failed" }
  | { type: "unit_dispatched"; unit: UnitDispatch & { readonly draftStep: string }; plan: readonly PlanUnit[] }
  | { type: "draft_snapshotted"; draftSha: string; changedPaths: readonly string[] }
  | { type: "validation_completed"; feedback: ValidationFeedback; needsRepair: boolean }
  | { type: "review_lens_completed"; lens: ReviewLens; feedback: ReviewFeedback }
  | { type: "review_completed"; reviewRound: number; feedback: readonly ReviewFeedback[] }
  | { type: "author_prompt_ready"; prompt: AuthorPrompt | TurnPausePrompt }
  | { type: "checkpoint_committed"; commitSha: string; changedPaths: readonly string[] }
  | { type: "usage_updated"; delta: TurnUsage; total: TurnUsage }
  | { type: "turn_settled"; status: "completed" | "paused" | "cancelled" | "interrupted" }
);
export type TurnEventListener = (event: TurnEvent) => void;

type WithoutThread<T> = T extends ThreadKey ? Omit<T, keyof ThreadKey> : never;
export type TurnEventPayload = WithoutThread<TurnEvent>;

/** Observers are ephemeral and cannot change or prevent graph execution. */
export function emitTurnEvent(listener: TurnEventListener | undefined, key: ThreadKey, event: TurnEventPayload): void {
  if (!listener) return;
  try {
    void Promise.resolve(listener(structuredClone({
      ownerId: key.ownerId, threadId: key.threadId, ...event,
    } as TurnEvent))).catch(() => {});
  } catch {
    // A disconnected observer must not prevent durable Story work.
  }
}
