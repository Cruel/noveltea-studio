import { Annotation } from "@langchain/langgraph";
import { z } from "zod";
import type { AuthorExchange, AuthorPrompt } from "./author-prompt.js";
import type { ValidationFeedback } from "./draft-validation.js";
import type { ReviewEvidenceReceipt, ReviewFeedback, ReviewLens } from "./editorial-review.js";
import { ACTIVE_NOVELTEA_SKILLS } from "./skills.js";
import { emptyTokenBreakdown, turnBudgetSchema, type BudgetLimit, type TurnBudget, type TurnUsage } from "./turn-budget.js";
import type { TurnPausePrompt } from "./turn-controls.js";

export const threadIdSchema = z.string().regex(/^[a-zA-Z0-9_-]+$/);

export const threadKeySchema = z.object({
  ownerId: z.string().min(1),
  threadId: threadIdSchema,
});

const conversationMessageSchema = z.object({
  role: z.enum(["author", "assistant"]),
  content: z.string().min(1).max(32_000),
});

export const startTurnSchema = threadKeySchema.extend({
  storyRoot: z.string().min(1),
  objective: z.string().trim().min(1),
  conversation: z.array(conversationMessageSchema).max(40).default([]),
  mode: z.enum(["collaborative", "autonomous"]).default("collaborative"),
  requireFoundationApproval: z.boolean().default(true),
  budget: turnBudgetSchema.default({}),
});

export const MAX_UNIT_TITLE_LENGTH = 72;
export const unitSchema = z.object({
  title: z.string().trim().min(1).max(MAX_UNIT_TITLE_LENGTH).regex(/^[^\r\n]+$/).optional()
    .describe("Optional concise Git commit subject (one line, at most 72 characters)."),
  objective: z.string().trim().min(1),
  skills: z.array(z.enum(ACTIVE_NOVELTEA_SKILLS)),
  review: z.enum(["trivial", "standard", "final"]).optional(),
  reviewOnly: z.literal(true).optional(),
  milestone: z.object({
    id: z.string().trim().regex(/^milestone\.[a-z0-9-]+$/),
    stage: z.enum(["foundation", "architecture", "interactive", "composition", "review"]).describe("Requested readiness depth for this actual Milestone. For a complete playable Milestone use composition (including interactive dependencies); interactive alone is appropriate for explicitly narrower work or concrete dependencies."),
  }).optional(),
});
/** Cursor of the last planner decision acknowledged by LangGraph. */
export interface PlannerContext {
  fingerprint: string;
  boundaryId: string;
  authorResponseCount: number;
  committedCount: number;
  commitSha: string;
  draftSha: string | null;
  feedbackFingerprint: string;
}

export const plannerReset = {
  plannerSessionId: null,
  plannerContext: null,
};

export const workUnitReset = {
  writerSessionId: null,
  reviewerSessionIds: {},
  validationRetryCount: 0,
  reviewRound: 0,
  approvedProtectedDraftSha: null,
  approvedFoundationDraftSha: null,
  foundationEditorialClearedSha: null,
};
export type UnitDispatch = z.infer<typeof unitSchema>;
export type PlanUnit = UnitDispatch & { status: "pending" | "committed" };
export const continueTurnSchema = z.strictObject({ kind: z.literal("continue"), budget: turnBudgetSchema.optional() });

export type WorkNode = "intake_and_plan" | "author_unit" | "merge_and_validate" | "independent_review" | "commit_checkpoint";

export const emptyUsage: TurnUsage = { calls: 0, tokens: 0, tokenBreakdown: emptyTokenBreakdown, costUsd: 0, elapsedMs: 0 };

export interface ReviewerSession {
  sessionId: string;
  lastReviewedSha: string | null;
  skillFingerprint: string;
  reviewContextFingerprint?: string;
}
export type ReviewerSessions = Partial<Record<"unit" | ReviewLens, ReviewerSession>>;

export interface LensResult {
  lens: ReviewLens;
  feedback?: ReviewFeedback;
  reviewerSession?: ReviewerSession;
  usage: TurnUsage;
  stoppedForBudget?: BudgetLimit;
  rescueRef?: string | null;
}

export const Turn = Annotation.Root({
  ownerId: Annotation<string>(),
  threadId: Annotation<string>(),
  storyRoot: Annotation<string>(),
  branchRef: Annotation<string>(),
  objective: Annotation<string>(),
  conversation: Annotation<z.infer<typeof conversationMessageSchema>[]>(),
  assistantResponse: Annotation<string | null>(),
  mode: Annotation<"collaborative" | "autonomous">(),
  requireFoundationApproval: Annotation<boolean>(),
  commitSha: Annotation<string>(),
  turnBaseSha: Annotation<string>(),
  draftSha: Annotation<string | null>(),
  draftRefs: Annotation<string[]>(),
  storyHasFoundation: Annotation<boolean>(),
  plan: Annotation<PlanUnit[]>(),
  activeUnits: Annotation<(UnitDispatch & { draftStep: string })[]>(),
  pendingAuthorPrompt: Annotation<AuthorPrompt | TurnPausePrompt | null>(),
  authorResponses: Annotation<AuthorExchange[]>(),
  reviewerFeedback: Annotation<ReviewFeedback[]>(),
  reviewEvidenceLedger: Annotation<ReviewEvidenceReceipt[]>(),
  plannerSessionId: Annotation<string | null>(),
  plannerContext: Annotation<PlannerContext | null>(),
  writerSessionId: Annotation<string | null>(),
  reviewerSessionIds: Annotation<ReviewerSessions>(),
  validationRetryCount: Annotation<number>(),
  validationFeedback: Annotation<ValidationFeedback | null>(),
  approvedProtectedDraftSha: Annotation<string | null>(),
  approvedFoundationDraftSha: Annotation<string | null>(),
  // Exact reviewed (or explicitly waived) draft, carried only by host approval metadata changes.
  foundationEditorialClearedSha: Annotation<string | null>(),
  reviewRound: Annotation<number>(),
  budget: Annotation<TurnBudget>(),
  usage: Annotation<TurnUsage>(),
  cancelled: Annotation<boolean>(),
  rescueRef: Annotation<string | null>(),
});

export type TurnState = typeof Turn.State;
export type StartTurnInput = z.input<typeof startTurnSchema>;

export const TurnInput = Annotation.Root({ turn: Annotation<StartTurnInput | null>() });
export const GraphState = Annotation.Root({
  ...Turn.spec, ...TurnInput.spec, continueAt: Annotation<WorkNode | null>(),
  // Cross-store acknowledgement of the most recent successful planner delivery.
  // Steering content and status remain exclusively owned by SteeringStore.
  steeringDeliveryId: Annotation<string | null>(),
  completedLenses: Annotation<Partial<Record<ReviewLens, ReviewFeedback>>>(),
  lensResults: Annotation<LensResult[], LensResult[] | null>({
    reducer: (results, update) => update === null ? [] : [...results, ...update],
    default: () => [],
  }),
});
