import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Annotation, Command, END, interrupt, Send, START, StateGraph, type LangGraphRunnableConfig, type StateSnapshot } from "@langchain/langgraph";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";
import { z } from "zod";
import {
  createAskAuthorTool,
  parseAuthorResponse,
  responseSchemaForPrompt,
  type AuthorExchange,
  type AuthorPrompt,
  type AuthorResponse,
  type AuthorResponseInput,
  type QuestionSetPrompt,
} from "./author-prompt.js";
import { readDraftValidation, type ValidationFeedback } from "./draft-validation.js";
import { createSubmitReviewTool, FINAL_REVIEW_LENSES, type ReviewFeedback, type ReviewLens } from "./editorial-review.js";
import {
  inspectFoundationRecord,
  inspectValidationSummary,
  stageApprovedFoundation,
} from "./foundation.js";
import { createLocalWorkspaceBackend } from "./local-workspace-backend.js";
import { runNovelteaNarrative, type NovelteaNarrativeRequest } from "./noveltea-narrative.js";
import { createPiWorkspaceTools } from "./pi-tools.js";
import type { PiRoleConfigs, PiRunRequest, PiRunResult, PiRuntimeProvider } from "./pi-runtime.js";
import { ACTIVE_NOVELTEA_SKILLS, resolveInstalledSkills, type NovelTeaSkillName } from "./skills.js";
import { openThreadWorktree } from "./thread-worktree.js";
import {
  exhaustedLimit, remainingBudget, turnBudgetSchema, type BudgetLimit, type TurnBudget, type TurnUsage,
} from "./turn-budget.js";
import {
  SteeringQueue, TurnActivity, type Steering, type SteeringInput, type ThreadKey, type TurnPausePrompt,
} from "./turn-controls.js";
import {
  createSuppressedLangGraphCallbacks,
  tracePiRun,
  traceTurnInvoke,
  type StoryEngineTracingOptions,
  type TracedTurnRequest,
} from "./tracing.js";

const threadIdSchema = z.string().regex(/^[a-zA-Z0-9_-]+$/);

const threadKeySchema = z.object({
  ownerId: z.string().min(1),
  threadId: threadIdSchema,
});

const startTurnSchema = threadKeySchema.extend({
  storyRoot: z.string().min(1),
  objective: z.string().trim().min(1),
  mode: z.enum(["collaborative", "autonomous"]).default("collaborative"),
  requireFoundationApproval: z.boolean().default(true),
  budget: turnBudgetSchema.default({}),
});

const MAX_UNIT_TITLE_LENGTH = 72;
const unitSchema = z.object({
  title: z.string().trim().min(1).max(MAX_UNIT_TITLE_LENGTH).regex(/^[^\r\n]+$/).optional()
    .describe("Optional concise Git commit subject (one line, at most 72 characters)."),
  objective: z.string().trim().min(1),
  skills: z.array(z.enum(ACTIVE_NOVELTEA_SKILLS)),
  review: z.enum(["trivial", "standard", "final"]).optional(),
  reviewOnly: z.literal(true).optional(),
  milestone: z.object({
    id: z.string().trim().regex(/^milestone\.[a-z0-9-]+$/),
    stage: z.enum(["foundation", "architecture", "interactive", "composition", "review"]),
  }).optional(),
});
const MAX_VALIDATION_RETRIES = 3;
const MAX_REVIEW_ROUNDS = 3;
// A Turn can run several Work units and their full repair loops in one invocation.
const TURN_RECURSION_LIMIT = 100;
const workUnitReset = {
  writerSessionId: null,
  validationRetryCount: 0,
  reviewRound: 0,
  approvedProtectedDraftSha: null,
  approvedFoundationDraftSha: null,
};
export type UnitDispatch = z.infer<typeof unitSchema>;
export type PlanUnit = UnitDispatch & { status: "pending" | "committed" };
export type { AuthorExchange, AuthorPrompt, AuthorResponse, AuthorResponseInput, ReviewFeedback };

function unitCommitMessage({ title, objective }: UnitDispatch): string {
  const firstLine = objective.split(/\r?\n|\r/, 1)[0]!.trim();
  const characters = Array.from(firstLine);
  const prefix = characters.slice(0, MAX_UNIT_TITLE_LENGTH - 3).join("");
  const fallback = characters.length <= MAX_UNIT_TITLE_LENGTH ? firstLine
    : `${(prefix.replace(/\s+\S*$/, "") || prefix).trimEnd()}...`;
  return `${title ?? fallback}\n\n${objective}`;
}

function needsEditorialReview(unit: UnitDispatch | undefined) {
  return !!unit && (unit.review !== "trivial" || !!unit.milestone || unit.skills.includes("nt-story-architecture"));
}

function reviewTargetSha(state: TurnState): string {
  if (state.draftSha) return state.draftSha;
  if (state.activeUnits[0]?.reviewOnly) return state.commitSha;
  throw new Error("No staged Story to review.");
}

const continueTurnSchema = z.strictObject({ kind: z.literal("continue"), budget: turnBudgetSchema.optional() });

export interface ResumeTurnInput extends ThreadKey {
  readonly response?: AuthorResponseInput | z.input<typeof continueTurnSchema>;
  readonly checkpointId?: string;
}

export type ThreadStatus = "active" | "paused" | "interrupted" | "completed" | "cancelled";

export interface InspectThreadInput extends ThreadKey {
  readonly historyLimit?: number;
}

export interface ThreadCheckpointSummary {
  readonly checkpointId: string;
  readonly parentCheckpointId: string | null;
  readonly createdAt: string | null;
  readonly step: number | null;
  readonly source: string | null;
  readonly next: readonly string[];
  readonly commitSha: string | null;
  readonly draftSha: string | null;
  readonly pendingAuthorPrompt: AuthorPrompt | TurnPausePrompt | null;
  readonly reviewRound: number;
  readonly validationRetryCount: number;
  readonly plan: readonly PlanUnit[];
  readonly usage: TurnUsage;
  readonly cancelled: boolean;
  readonly rescueRef: string | null;
}

export interface ThreadInspection {
  readonly ownerId: string;
  readonly threadId: string;
  readonly status: ThreadStatus;
  readonly storyRoot: string;
  readonly branchRef: string;
  readonly objective: string;
  readonly mode: "collaborative" | "autonomous";
  readonly checkpointId: string | null;
  readonly next: readonly string[];
  readonly commitSha: string;
  readonly draftSha: string | null;
  readonly plan: readonly PlanUnit[];
  readonly activeUnits: readonly (UnitDispatch & { draftStep: string })[];
  readonly pendingAuthorPrompt: AuthorPrompt | TurnPausePrompt | null;
  readonly reviewerFeedback: readonly ReviewFeedback[];
  readonly validationFeedback: ValidationFeedback | null;
  readonly usage: TurnUsage;
  readonly budget: TurnBudget;
  readonly cancelled: boolean;
  readonly rescueRef: string | null;
  readonly pauseRequested: boolean;
  readonly pendingSteering: readonly Steering[];
  readonly checkpoints: readonly ThreadCheckpointSummary[];
}

export interface ForkThreadInput {
  readonly ownerId: string;
  readonly sourceThreadId: string;
  readonly targetThreadId: string;
  readonly targetStoryRoot: string;
  readonly targetBranch?: string;
  readonly checkpointId?: string;
  readonly commitSha?: string;
  readonly draftSha?: string | null;
}

export interface ThreadForkResult {
  readonly ownerId: string;
  readonly sourceThreadId: string;
  readonly sourceCheckpointId: string;
  readonly threadId: string;
  readonly storyRoot: string;
  readonly branchRef: string;
  readonly commitSha: string;
  readonly draftSha: string | null;
  readonly checkpointId: string;
  readonly inspection: ThreadInspection;
}

type WorkNode = "intake_and_plan" | "author_unit" | "merge_and_validate" | "independent_review" | "commit_checkpoint";
type Destination = WorkNode | "await_author" | typeof END;

const finalReviewLenses = Object.keys(FINAL_REVIEW_LENSES) as ReviewLens[];
const emptyUsage: TurnUsage = { calls: 0, tokens: 0, costUsd: 0, elapsedMs: 0 };

const forkThreadSchema = z.object({
  ownerId: z.string().min(1),
  sourceThreadId: threadIdSchema,
  targetThreadId: threadIdSchema,
  targetStoryRoot: z.string().min(1),
  targetBranch: z.string().trim().min(1).optional(),
  checkpointId: z.string().trim().min(1).optional(),
  commitSha: z.string().trim().min(1).optional(),
  draftSha: z.string().trim().min(1).nullable().optional(),
}).superRefine((value, ctx) => {
  if (value.sourceThreadId === value.targetThreadId) {
    ctx.addIssue({
      code: "custom",
      path: ["targetThreadId"],
      message: "targetThreadId must differ from sourceThreadId.",
    });
  }
});

function cloneUsage(usage?: Partial<TurnUsage>): TurnUsage {
  return {
    calls: usage?.calls ?? 0,
    tokens: usage?.tokens ?? 0,
    costUsd: usage?.costUsd ?? 0,
    elapsedMs: usage?.elapsedMs ?? 0,
  };
}

function cloneUnits<T extends UnitDispatch>(units: readonly T[]): T[] {
  return units.map((unit) => ({
    ...unit,
    skills: [...unit.skills],
    ...(unit.milestone ? { milestone: { ...unit.milestone } } : {}),
  }));
}

function resolveThreadStatus(
  isActive: boolean,
  next: readonly string[],
  pendingAuthorPrompt: unknown,
  cancelled: boolean,
): ThreadStatus {
  if (isActive) return "active";
  if (next.includes("await_author") && pendingAuthorPrompt) return "paused";
  if (next.length > 0) return "interrupted";
  if (cancelled) return "cancelled";
  return "completed";
}

function summarizeCheckpoint(snapshot: StateSnapshot, checkpointId: string): ThreadCheckpointSummary {
  const values = snapshot.values as Partial<TurnState> | undefined;
  return {
    checkpointId,
    parentCheckpointId: snapshot.parentConfig?.configurable?.checkpoint_id ?? null,
    createdAt: snapshot.createdAt ?? null,
    step: typeof snapshot.metadata?.step === "number" ? snapshot.metadata.step : null,
    source: typeof snapshot.metadata?.source === "string" ? snapshot.metadata.source : null,
    next: [...snapshot.next],
    commitSha: values?.commitSha ?? null,
    draftSha: values?.draftSha ?? null,
    pendingAuthorPrompt: values?.pendingAuthorPrompt ? structuredClone(values.pendingAuthorPrompt) : null,
    reviewRound: values?.reviewRound ?? 0,
    validationRetryCount: values?.validationRetryCount ?? 0,
    plan: cloneUnits(values?.plan ?? []),
    usage: cloneUsage(values?.usage),
    cancelled: Boolean(values?.cancelled),
    rescueRef: values?.rescueRef ?? null,
  };
}

interface LensJob {
  state: TurnState;
  lens: ReviewLens;
}

interface NodeContext {
  readonly activity?: TurnActivity<TurnState>;
  readonly started: number;
  readonly signal: AbortSignal;
  readonly wallDeadline: AbortSignal;
  usage: TurnUsage;
  stoppedForBudget?: BudgetLimit;
  rescueRef?: string | null;
}

export interface LensResult {
  lens: ReviewLens;
  feedback?: ReviewFeedback;
  usage: TurnUsage;
  stoppedForBudget?: BudgetLimit;
  rescueRef?: string | null;
}

function usageAtBoundary(context: NodeContext): TurnUsage {
  return { ...context.usage, elapsedMs: context.usage.elapsedMs + performance.now() - context.started };
}

function createNodeContext(activity: TurnActivity<TurnState> | undefined, started: number, usage: TurnUsage) {
  const deadline = new AbortController();
  const cancel = activity?.controller.signal;
  const context: NodeContext = {
    activity, started, usage: { ...usage, costUsd: usage.costUsd ?? 0 },
    wallDeadline: deadline.signal,
    signal: cancel ? AbortSignal.any([cancel, deadline.signal]) : deadline.signal,
  };
  return { context, deadline };
}

function startWallTimer(deadline: AbortController, wallTime: number | undefined) {
  // Longer ceilings still apply at boundaries due to Node's signed 32-bit timer delay.
  return wallTime !== undefined && wallTime <= 2_147_483_647
    ? setTimeout(() => deadline.abort(), Math.ceil(wallTime))
    : undefined;
}

const Turn = Annotation.Root({
  ownerId: Annotation<string>(),
  threadId: Annotation<string>(),
  storyRoot: Annotation<string>(),
  branchRef: Annotation<string>(),
  objective: Annotation<string>(),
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
  writerSessionId: Annotation<string | null>(),
  validationRetryCount: Annotation<number>(),
  validationFeedback: Annotation<ValidationFeedback | null>(),
  approvedProtectedDraftSha: Annotation<string | null>(),
  approvedFoundationDraftSha: Annotation<string | null>(),
  reviewRound: Annotation<number>(),
  budget: Annotation<TurnBudget>(),
  usage: Annotation<TurnUsage>(),
  cancelled: Annotation<boolean>(),
  rescueRef: Annotation<string | null>(),
});

export type TurnState = typeof Turn.State;
export type StartTurnInput = z.input<typeof startTurnSchema>;

const TurnInput = Annotation.Root({ turn: Annotation<StartTurnInput | null>() });
const GraphState = Annotation.Root({
  ...Turn.spec, ...TurnInput.spec, continueAt: Annotation<WorkNode | null>(),
  completedLenses: Annotation<Partial<Record<ReviewLens, ReviewFeedback>>>(),
  lensResults: Annotation<LensResult[], LensResult[] | null>({
    reducer: (results, update) => update === null ? [] : [...results, ...update],
    default: () => [],
  }),
});

export interface StoryEngineOptions {
  readonly runtime: PiRuntimeProvider;
  readonly checkpointPath: string;
  readonly roles?: PiRoleConfigs;
  readonly skillsDir?: string;
  readonly novelteaBinary?: string;
  readonly tracing?: StoryEngineTracingOptions;
}

export type StudioGraphOptions = Omit<StoryEngineOptions, "checkpointPath"> & {
  readonly checkpointPath?: string;
};

async function initialTurnState(input: StartTurnInput, rescueOnReplay = false): Promise<TurnState> {
  const parsed = startTurnSchema.parse(input);
  const storyRoot = await realpath(parsed.storyRoot);
  const worktree = await openThreadWorktree(storyRoot);
  const head = await worktree.head();
  let rescueRef: string | null = null;
  if (rescueOnReplay) {
    rescueRef = await worktree.reconcile(head.commitSha, parsed.threadId, head);
  } else {
    await worktree.assertClean();
  }
  return {
    ...parsed, storyRoot, ...head, turnBaseSha: head.commitSha,
    draftSha: null, draftRefs: [], storyHasFoundation: false, plan: [], activeUnits: [],
    pendingAuthorPrompt: null, authorResponses: [],
    ...workUnitReset, reviewerFeedback: [], validationFeedback: null,
    usage: emptyUsage,
    cancelled: false, rescueRef,
  };
}

type LeadDecision =
  | { kind: "ask_author"; prompt: QuestionSetPrompt }
  | { kind: "dispatch_units"; units: UnitDispatch[] }
  | { kind: "complete_turn" };

function leadTools(choose: (decision: LeadDecision) => void, hasDraft: boolean): ToolDefinition[] {
  function control<T extends z.ZodObject>(name: "dispatch_units" | "complete_turn", description: string, schema: T,
    toDecision: (input: z.infer<T>) => LeadDecision): ToolDefinition {
    return {
      name, label: name, description,
      parameters: z.toJSONSchema(schema) as unknown as ToolDefinition["parameters"],
      async execute(_id, args) {
        choose(toDecision(schema.parse(args)));
        return { content: [{ type: "text", text: "Decision recorded." }], details: undefined };
      },
    };
  }
  return [
    createAskAuthorTool((prompt) => { choose({ kind: "ask_author", prompt }); }),
    control("dispatch_units", "Propose an ordered plan and dispatch its first Work unit. " +
      "Give each Work unit a concise title for its Git checkpoint and a detailed objective. " +
      "For a Milestone-scoped Work unit, specify its Milestone ID and native readiness stage. " +
      "Use review: trivial only for mechanical edits such as a minor typo fix. Substantive work defaults to Editorial review. " +
      "Use review: final for the final holistic Work unit when completing a full Story. Set reviewOnly: true when no edits are needed and no draft is staged; supply skills for any repairs requested by reviewers. " +
      "The remaining units can be revised at the next checkpoint.",
      z.object({ units: z.array(unitSchema).min(1) }), ({ units }) => {
        if (units.some((unit) => unit.reviewOnly && unit.review !== "final")) {
          throw new Error("reviewOnly requires review: final.");
        }
        if (hasDraft && units[0]?.reviewOnly) {
          throw new Error("A staged draft must be resolved through authoring and validation before read-only final review.");
        }
        return { kind: "dispatch_units", units };
      }),
    control("complete_turn", "Finish when the Turn objective is met. For a full-Story objective, first dispatch " +
      "and complete a holistic Work unit with review: final.", z.object({}),
      () => ({ kind: "complete_turn" })),
  ];
}

function threadCheckpointKey(ownerId: string, threadId: string): string {
  return JSON.stringify([ownerId, threadId]);
}

function formatAuthorContext(authorResponses: readonly AuthorExchange[]): string {
  return authorResponses.length ? `\nAuthor responses: ${JSON.stringify(authorResponses)}` : "";
}

async function openReconciledWorktree(state: TurnState, expectedSha: string, context?: NodeContext) {
  const worktree = await openThreadWorktree(state.storyRoot);
  const rescueRef = await worktree.reconcile(expectedSha, state.threadId, {
    branchRef: state.branchRef,
    commitSha: state.commitSha,
  });
  if (rescueRef && context) {
    context.rescueRef = rescueRef;
  }
  return { worktree, rescueRef };
}

function compileTurnGraph(options: StudioGraphOptions, checkpointer: SqliteSaver | undefined,
  activities: ReadonlyMap<string, TurnActivity<TurnState>>) {
  const readingWorktrees = new Map<string, { ready: Promise<{ rescueRef: string | null }>; readers: number }>();

  function activityFor(config: LangGraphRunnableConfig): TurnActivity<TurnState> | undefined {
    return activities.get(config.configurable?.thread_id);
  }

  function pauseAt(continueAt: WorkNode, update: typeof GraphState.Update, limit?: BudgetLimit) {
    const pendingAuthorPrompt: TurnPausePrompt = limit
      ? { kind: "turn_pause", reason: "budget", limit }
      : { kind: "turn_pause", reason: "requested" };
    return new Command({
      goto: "await_author",
      update: { ...update, continueAt, pendingAuthorPrompt },
    });
  }

  async function cancelAt(state: TurnState, update: typeof GraphState.Update = {}) {
    const worktree = await openThreadWorktree(state.storyRoot);
    const actual = await worktree.head();
    if (actual.branchRef !== state.branchRef) {
      throw new Error("Thread HEAD no longer matches the Turn checkpoint.");
    }
    if (state.draftSha && await worktree.matchesTree(actual.commitSha)) {
      await worktree.reconcile(state.draftSha, state.threadId, {
        branchRef: state.branchRef,
        commitSha: state.commitSha,
      });
    }
    const rescueRef = (await worktree.reconcile(state.commitSha, state.threadId, {
      branchRef: state.branchRef,
      commitSha: state.commitSha,
    })) ?? update.rescueRef ?? state.rescueRef ?? null;
    await worktree.discardDrafts(state.draftRefs);
    return new Command({
      goto: END,
      update: {
        budget: state.budget ?? {}, usage: { ...state.usage, costUsd: state.usage.costUsd ?? 0 },
        ...update, rescueRef, cancelled: true, continueAt: null, pendingAuthorPrompt: null,
        activeUnits: [], draftSha: null, draftRefs: [], writerSessionId: null, completedLenses: {}, lensResults: null,
      },
    });
  }

  function atBoundary(
    name: WorkNode,
    run: (state: typeof GraphState.State, context: NodeContext) => Promise<Partial<TurnState> | undefined>,
    route: (state: typeof GraphState.State, activity: TurnActivity<TurnState> | undefined, previous: TurnState) =>
      Destination | Send<"independent_review", LensJob>[],
  ) {
    return async (input: typeof GraphState.State, config: LangGraphRunnableConfig) => {
      const started = performance.now();
      const activity = activityFor(config);
      const initial = input.turn ? {
        ...await initialTurnState(input.turn, Boolean(activity?.resuming)),
        turn: null,
        continueAt: null,
        completedLenses: {},
        lensResults: null,
      } : {};
      const state = { ...input, ...initial };
      const cancel = activity?.controller.signal;
      const { context, deadline } = createNodeContext(activity, started, state.usage);
      const boundaryUpdate = () => ({
        ...initial,
        ...(context.rescueRef ? { rescueRef: context.rescueRef } : {}),
        usage: usageAtBoundary(context),
      });
      if (activity) {
        activity.liveState = state;
        activity.liveUsage = () => usageAtBoundary(context);
      }
      const remaining = remainingBudget(state.budget, usageAtBoundary(context));
      const limit = exhaustedLimit(remaining);
      if (cancel?.aborted || activity?.pauseRequested || limit) {
        // A replay can find the promotion already done. Adopt it before pausing or cancelling.
        const head = name === "commit_checkpoint" ? await (await openThreadWorktree(state.storyRoot)).head() : null;
        if (!head || head.branchRef !== state.branchRef || head.commitSha !== state.draftSha) {
          if (cancel?.aborted) return cancelAt(state, boundaryUpdate());
          await openReconciledWorktree(state, state.draftSha ?? state.commitSha, context);
          if (cancel?.aborted) return cancelAt(state, boundaryUpdate());
          return pauseAt(name, boundaryUpdate(), limit);
        }
      }

      const timer = startWallTimer(deadline, remaining.maxWallTimeMs);
      let result: Partial<TurnState> | undefined;
      try {
        result = await run(state, context);
      } catch (error) {
        if (cancel?.aborted) {
          return cancelAt(state, boundaryUpdate());
        }
        if (error === deadline.signal.reason && deadline.signal.aborted) {
          return pauseAt(name, boundaryUpdate(), "wall_time");
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
      const update = {
        budget: state.budget ?? {},
        cancelled: state.cancelled ?? false,
        rescueRef: result?.rescueRef ?? context.rescueRef ?? state.rescueRef ?? null,
        ...initial, ...result, usage: usageAtBoundary(context),
      };
      const updated = { ...state, ...update };
      if (activity) {
        activity.liveState = updated;
        activity.liveUsage = () => updated.usage;
      }
      if (cancel?.aborted) return cancelAt(updated, update);
      if (context.stoppedForBudget) return pauseAt(name, update, context.stoppedForBudget);
      const next = route(updated, activity, state);
      if (activity?.pauseRequested && next !== "await_author" && next !== END) {
        return pauseAt(Array.isArray(next) ? name : next, update);
      }
      if (activity && next === END) activity.accepting = false;
      return new Command({ goto: next, update });
    };
  }

  async function piWorkspace(state: TurnState) {
    const inventory = await resolveInstalledSkills({ skillsDir: options.skillsDir });
    const workspace = await createLocalWorkspaceBackend({
      storyRoot: state.storyRoot,
      installedSkills: inventory,
      novelteaBinary: options.novelteaBinary,
    });
    return { workspace, inventory };
  }

  async function runPi(state: TurnState, context: NodeContext,
    request: Omit<PiRunRequest, "ownerId" | "threadId" | "roleConfig" | "extensions" | "signal" | "remainingBudget">,
    lens?: ReviewLens) {
    const cancel = context.activity?.controller.signal;
    cancel?.throwIfAborted();
    const remaining = remainingBudget(state.budget, usageAtBoundary(context));
    context.stoppedForBudget = exhaustedLimit(remaining);
    if (context.stoppedForBudget) return false;

    const { signal } = context;
    const roleConfig = options.roles?.[request.role] ?? {};
    let result: PiRunResult | undefined;
    try {
      result = await tracePiRun(
        options.tracing,
        {
          ownerId: state.ownerId,
          threadId: state.threadId,
          role: request.role,
          roleConfig,
          sessionId: request.sessionId,
          ...(lens ? { lens } : {}),
          commitSha: state.commitSha,
          draftSha: state.draftSha,
          skillNames: request.skills.map((skill) => skill.name),
          promptLength: request.prompt.length,
        },
        (extensions) => options.runtime.run({
          ...request,
          ownerId: state.ownerId,
          threadId: state.threadId,
          roleConfig,
          extensions,
          signal,
          remainingBudget: remaining,
        }),
      );
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    context.usage = {
      ...context.usage,
      calls: context.usage.calls + (result?.calls ?? 1),
      tokens: context.usage.tokens + (result?.tokens ?? 0),
      costUsd: context.usage.costUsd + (result?.costUsd ?? 0),
    };
    cancel?.throwIfAborted();
    if (!signal.aborted && result && remaining.maxCostUsd !== undefined && result.costUsd === undefined) {
      throw new Error("PiRuntimeProvider must report costUsd when the Turn has a cost ceiling.");
    }
    context.stoppedForBudget = context.wallDeadline.aborted ? "wall_time" : result?.stoppedForBudget;
    return !context.stoppedForBudget;
  }

  function draftRef(state: TurnState, step: string) {
    return `refs/noveltea/drafts/${state.threadId}/${step}`;
  }

  function needsFoundationApproval(state: TurnState) {
    return !state.storyHasFoundation && state.requireFoundationApproval &&
      state.approvedFoundationDraftSha !== state.draftSha;
  }

  async function narrative(state: TurnState, context: NodeContext,
    request: NovelteaNarrativeRequest, maxOutputBytes?: number) {
    try {
      return await runNovelteaNarrative(request, {
        storyRoot: state.storyRoot, binary: options.novelteaBinary, signal: context.signal, maxOutputBytes,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ABORT_ERR") context.signal.throwIfAborted();
      throw error;
    }
  }

  async function planAtBoundary(state: TurnState, context: NodeContext,
    steering: readonly string[]): Promise<Partial<TurnState> | undefined> {
    const { worktree } = await openReconciledWorktree(state, state.draftSha ?? state.commitSha, context);
    const { workspace, inventory } = await piWorkspace(state);
    const [readiness, metrics] = await Promise.all([
      narrative(state, context, { subcommand: "validate", args: ["--summary", "--readiness"] }),
      narrative(state, context, { subcommand: "metrics" }),
    ]);
    const storyHasFoundation = state.storyHasFoundation ||
      (!state.draftSha && inspectValidationSummary(readiness.stdout).hasCreativeDirection);
    const skills = (["nt-story-orchestrate", "nt-story-discovery", "nt-catalog"] as const)
      .map((name) => inventory.get(name));
    const decisions: LeadDecision[] = [];
    const stagedContext = state.draftSha ? `\nStaged draftSha: ${state.draftSha}` : "";
    const lastValidation = state.validationFeedback
      ? `\nLast Work unit validation: ${JSON.stringify(state.validationFeedback)}`
      : "";
    const completed = await runPi(state, context, {
      role: "planner", sessionId: randomUUID(), skills,
      tools: [
        ...createPiWorkspaceTools(workspace, { profile: "read-only" }),
        ...leadTools((decision) => { decisions.push(decision); }, Boolean(state.draftSha)),
      ],
      prompt: `Reassess any pending Work units against the current Story. Dispatch the next bounded Work unit with an updated plan, ask the author a Question set, or finish the Turn. Use exactly one control tool.\n` +
        `Objective: ${state.objective}\nMode: ${state.mode}\nFoundation approval required: ${state.requireFoundationApproval}\n` +
        `Plan: ${JSON.stringify(state.plan)}${stagedContext}${lastValidation}${formatAuthorContext(state.authorResponses)}` +
        (steering.length ? `\nSteering for the remaining Work units: ${JSON.stringify(steering)}` : "") +
        `\nReadiness: ${readiness.output}\nMetrics: ${metrics.output}`,
    });
    if (!completed) return;
    const decision = decisions[0];
    if (!decision || decisions.length !== 1) throw new Error("Planner must emit exactly one control decision.");
    const update = { storyHasFoundation };
    if (decision.kind === "ask_author") {
      return { ...update, activeUnits: [], pendingAuthorPrompt: decision.prompt };
    }
    const committed = state.plan.filter((unit) => unit.status === "committed");
    if (decision.kind === "complete_turn") {
      const { activity } = context;
      if (activity?.steering.hasPending) return { ...update, activeUnits: [] };
      if (activity) activity.accepting = false;
      if (state.draftSha) {
        const discardRescue = await worktree.reconcile(state.commitSha, state.threadId, {
          branchRef: state.branchRef,
          commitSha: state.commitSha,
          discardSha: state.draftSha,
        });
        if (discardRescue) context.rescueRef = discardRescue;
        await worktree.discardDrafts(state.draftRefs);
      }
      return {
        ...update,
        draftSha: null,
        draftRefs: [],
        activeUnits: [],
        ...workUnitReset,
        pendingAuthorPrompt: null,
        plan: committed,
      };
    }
    return {
      ...update,
      pendingAuthorPrompt: null,
      ...workUnitReset,
      reviewerFeedback: [],
      validationFeedback: null,
      activeUnits: decision.units.slice(0, 1).map((unit) => ({ ...unit, draftStep: randomUUID() })),
      plan: [...committed, ...decision.units.map((unit): PlanUnit => ({ ...unit, status: "pending" }))],
    };
  }

  async function intakeAndPlan(state: TurnState, context: NodeContext) {
    const { activity } = context;
    return activity
      ? activity.steering.deliver((messages) => planAtBoundary(state, context, messages))
      : planAtBoundary(state, context, []);
  }

  async function awaitAuthor(state: typeof GraphState.State, config: LangGraphRunnableConfig) {
    const cancel = activityFor(config)?.controller.signal;
    if (cancel?.aborted) return cancelAt(state);
    const prompt = state.pendingAuthorPrompt;
    if (!prompt) throw new Error("await_author invoked without a pendingAuthorPrompt.");
    if (prompt.kind === "turn_pause") {
      const next = state.continueAt;
      if (!next) throw new Error("No Turn continuation was checkpointed.");
      const { budget } = interrupt(prompt, { responseSchema: continueTurnSchema }) as z.output<typeof continueTurnSchema>;
      const unit = state.activeUnits[0];
      // Keep each checkpoint's draft reachable until this Work unit is committed.
      const activeUnits = next === "author_unit" && unit && state.draftRefs.includes(draftRef(state, unit.draftStep))
        ? [{ ...unit, draftStep: randomUUID() }]
        : state.activeUnits;
      return new Command({
        goto: next,
        update: { continueAt: null, pendingAuthorPrompt: null, budget: { ...state.budget, ...budget }, activeUnits },
      });
    }
    const response = parseAuthorResponse(prompt, interrupt(prompt, {
      responseSchema: responseSchemaForPrompt(prompt),
    }));
    const started = performance.now();
    const authorResponses = [...state.authorResponses, { prompt, response }];

    if (prompt.kind === "protected_canon_approval" || prompt.kind === "validation_escalation" ||
      prompt.kind === "editorial_escalation") {
      if (response.kind !== prompt.kind || state.draftSha !== prompt.draftSha) {
        throw new Error("Expected an author response for the staged draft.");
      }
      const update = { pendingAuthorPrompt: null, authorResponses };
      if (response.decision === "accept") {
        return new Command({ goto: "commit_checkpoint", update });
      }
      if (response.decision === "steer") {
        const unit = state.activeUnits[0];
        if (!unit) throw new Error("No staged Work unit to revise.");
        return new Command({
          goto: "author_unit",
          update: { ...update, reviewRound: 0, activeUnits: [{ ...unit, draftStep: randomUUID() }] },
        });
      }
      if (response.decision === "approve" && prompt.kind === "protected_canon_approval") {
        return new Command({
          goto: prompt.requiresValidation ? "merge_and_validate"
            : needsEditorialReview(state.activeUnits[0]) ? "independent_review" : "commit_checkpoint",
          update: { ...update, approvedProtectedDraftSha: prompt.draftSha },
        });
      }
      if (response.decision === "reject" || response.decision === "discard") {
        const worktree = await openThreadWorktree(state.storyRoot);
        const rescueRef = await worktree.reconcile(state.commitSha, state.threadId, {
          branchRef: state.branchRef,
          commitSha: state.commitSha,
          discardSha: prompt.draftSha,
        });
        await worktree.discardDrafts(state.draftRefs);
        return new Command({
          goto: "intake_and_plan",
          update: {
            ...update,
            ...(rescueRef ? { rescueRef } : {}),
            draftSha: null,
            draftRefs: [],
          },
        });
      }
      return new Command({
        goto: "intake_and_plan", update,
      });
    }

    if (prompt.kind === "foundation_approval") {
      if (response.kind !== "foundation_approval") {
        throw new Error("Expected a foundation_approval response.");
      }
      if (response.decision === "approve") {
        const unit = state.activeUnits[0];
        if (!state.draftSha || !unit) {
          throw new Error("No staged Foundation draft to approve.");
        }
        const { worktree, rescueRef } = await openReconciledWorktree(state, state.draftSha);
        const approvedStep = `${unit.draftStep}-approved`;
        const approvedRef = draftRef(state, approvedStep);
        let approvedDraftSha: string;
        try {
          cancel?.throwIfAborted();
          approvedDraftSha = await stageApprovedFoundation({
            worktree,
            storyRoot: state.storyRoot,
            commitSha: state.commitSha,
            threadId: state.threadId,
            prompt,
            acceptedDecisionIds: response.acceptedDecisionIds,
            approvedRef,
            commitMessage: unitCommitMessage(unit),
            novelteaBinary: options.novelteaBinary,
          });
        } catch (error) {
          if (cancel?.aborted) return cancelAt(state, rescueRef ? { rescueRef } : {});
          throw error;
        }
        return new Command({
          goto: "merge_and_validate",
          update: {
            draftSha: approvedDraftSha,
            approvedFoundationDraftSha: approvedDraftSha,
            ...(rescueRef ? { rescueRef } : {}),
            draftRefs: [...new Set([...state.draftRefs, approvedRef])],
            activeUnits: [{ ...unit, draftStep: approvedStep }],
            pendingAuthorPrompt: null,
            authorResponses,
            usage: {
              ...state.usage, costUsd: state.usage.costUsd ?? 0,
              elapsedMs: state.usage.elapsedMs + performance.now() - started,
            },
          },
        });
      }
      return new Command({
        goto: "intake_and_plan",
        update: { pendingAuthorPrompt: null, authorResponses },
      });
    }

    if (response.kind !== "question_set") {
      throw new Error("Expected a question_set response.");
    }
    return new Command({
      goto: "intake_and_plan",
      update: {
        pendingAuthorPrompt: null,
        authorResponses,
        requireFoundationApproval: response.delegateFoundationApproval
          ? false
          : state.requireFoundationApproval,
      },
    });
  }

  async function authorUnit(state: TurnState, context: NodeContext) {
    const unit = state.activeUnits[0];
    if (!unit) throw new Error("No Work unit was dispatched.");
    const baselineSha = state.draftSha ?? state.commitSha;
    const { worktree } = await openReconciledWorktree(state, baselineSha, context);
    const { workspace, inventory } = await piWorkspace(state);
    const skillNames = new Set<NovelTeaSkillName>(["nt-catalog", ...unit.skills]);
    const writerSessionId = state.writerSessionId ?? randomUUID();
    const milestoneContext = unit.milestone
      ? `\nMilestone: ${unit.milestone.id} (readiness stage: ${unit.milestone.stage})`
      : "";
    const validationContext = state.validationFeedback
      ? `\nRepair the staged draft using these native validation findings: ${JSON.stringify(state.validationFeedback)}\n`
      : "";
    const blockers = state.reviewerFeedback.flatMap((review) => review.blockers);
    const editorialContext = blockers.length
      ? `\nResolve these Editorial review blockers in the Story: ${JSON.stringify(blockers)}\n`
      : "";
    const authorPrompts: QuestionSetPrompt[] = [];
    const completed = await runPi(state, context, {
      role: "author", sessionId: writerSessionId,
      skills: [...skillNames].map((name) => inventory.get(name)),
      tools: [
        ...createPiWorkspaceTools(workspace, { profile: "writer" }),
        createAskAuthorTool(async (prompt) => {
          if (!(await worktree.matchesTree(baselineSha))) {
            throw new Error("Cannot call ask_author after modifying Story files. Finish your turn cleanly so the approval gates can inspect your staged draft.");
          }
          authorPrompts.push(prompt);
        }),
      ],
      prompt: `Turn objective: ${state.objective}\nWork unit: ${unit.objective}${milestoneContext}${formatAuthorContext(state.authorResponses)}\n${validationContext}${editorialContext}` +
        (state.writerSessionId && !validationContext ? "Continue the Work unit from its staged files.\n" : "") +
        "Use the supplied tools and skills to edit canonical draft records in /story. Stay within the Work unit objective, or call ask_author without making writes if blocked on author direction.",
    });
    await worktree.assertHead(state.branchRef, state.commitSha);
    if (!completed && await worktree.matchesTree(baselineSha)) return { writerSessionId };
    if (completed && authorPrompts.length > 0) {
      if (authorPrompts.length !== 1) {
        throw new Error("Author may emit at most one ask_author Question set per Work unit.");
      }
      if (!(await worktree.matchesTree(baselineSha))) {
        throw new Error("Author cannot call ask_author after modifying Story files.");
      }
      return {
        pendingAuthorPrompt: authorPrompts[0]!,
        activeUnits: [],
        writerSessionId: null,
      };
    }
    const ref = draftRef(state, unit.draftStep);
    const draftSha = await worktree.snapshotDraft({
      baseSha: state.commitSha, ref, threadId: state.threadId, message: unitCommitMessage(unit),
    });
    return {
      draftSha,
      draftRefs: [...new Set([...state.draftRefs, ref])],
      writerSessionId,
    };
  }

  async function mergeAndValidate(state: TurnState, context: NodeContext) {
    const unit = state.activeUnits[0];
    if (!state.draftSha || !unit) throw new Error("No staged draft to validate.");
    await openReconciledWorktree(state, state.draftSha, context);
    const milestoneArgs = unit.milestone
      ? ["--stage", unit.milestone.stage, "--milestone", unit.milestone.id]
      : [];
    const validation = await narrative(state, context, {
      subcommand: "validate", args: ["--base", state.commitSha, "--summary", "--readiness", ...milestoneArgs],
    }, 16 * 1024 * 1024);
    const { feedback, needsRepair, protectedFindings } = readDraftValidation(validation, state.commitSha, unit.milestone?.id);
    const needsFoundation = needsFoundationApproval(state);
    const validationFeedback = needsRepair || feedback.milestoneReadiness ? feedback : null;
    const pause = (pendingAuthorPrompt: AuthorPrompt) =>
      ({ validationFeedback, pendingAuthorPrompt });

    if (protectedFindings.length && state.approvedProtectedDraftSha !== state.draftSha) {
      return pause({
        kind: "protected_canon_approval",
        summary: "Approve the changes to Protected canon in this staged draft.",
        draftSha: state.draftSha,
        findings: protectedFindings,
        requiresValidation: needsRepair || needsFoundation,
      });
    }
    if (needsRepair) {
      if (state.validationRetryCount < MAX_VALIDATION_RETRIES) {
        return {
          validationFeedback,
          validationRetryCount: state.validationRetryCount + 1,
          activeUnits: [{ ...unit, draftStep: randomUUID() }],
        };
      }
      return pause({
        ...feedback,
        kind: "validation_escalation",
        summary: "Native validation still reports issues after three repair attempts.",
        draftSha: state.draftSha,
        canAccept: !feedback.protectionUnverified && !needsFoundation,
      });
    }
    if (needsFoundation) {
      const workspace = await createLocalWorkspaceBackend({ storyRoot: state.storyRoot });
      const foundation = await inspectFoundationRecord(workspace);
      return pause({
        kind: "foundation_approval",
        summary: `Approve Creative Direction "${foundation.title}" (${foundation.id}) before committing.`,
        draftSha: state.draftSha,
        foundationPath: foundation.path,
        foundationId: foundation.id,
        foundationTitle: foundation.title,
        decisions: [...foundation.decisions],
      });
    }
    return { validationFeedback };
  }

  async function commitCheckpoint(state: TurnState, context: NodeContext) {
    const { draftSha, plan, activeUnits: [unit] } = state;
    if (!unit || (!draftSha && !unit.reviewOnly)) throw new Error("No verified Work unit to commit.");
    const completed = plan.findIndex((unit) => unit.status === "pending");
    if (completed < 0) throw new Error("The verified Work unit is missing from the Turn plan.");
    let commitSha = state.commitSha;
    let rescueRef: string | null;
    if (!draftSha) {
      ({ rescueRef } = await openReconciledWorktree(state, commitSha, context));
    } else {
      const worktree = await openThreadWorktree(state.storyRoot);
      ({ rescueRef, commitSha } = await worktree.checkpoint({
        branchRef: state.branchRef, commitSha, threadId: state.threadId,
        draftRef: draftRef(state, unit.draftStep), draftSha, pruneDraftRefs: state.draftRefs,
        skipEmpty: unit.reviewOnly,
        signal: context.activity?.controller.signal,
      }));
    }
    return {
      commitSha, draftSha: null, draftRefs: [], storyHasFoundation: draftSha ? true : state.storyHasFoundation,
      ...(rescueRef ? { rescueRef } : {}),
      ...workUnitReset, activeUnits: [],
      plan: plan.map((unit, index): PlanUnit => index === completed ? { ...unit, status: "committed" } : unit),
    };
  }

  async function runReviewer(state: TurnState, context: NodeContext, lens?: ReviewLens) {
    const unit = state.activeUnits[0];
    if (!unit) throw new Error("No Work unit to review.");
    const baseSha = unit.review === "final" ? state.turnBaseSha : state.commitSha;
    const targetSha = reviewTargetSha(state);
    const { workspace, inventory } = await piWorkspace(state);
    const reviews: ReviewFeedback[] = [];
    const completed = await runPi(state, context, {
      role: "reviewer", sessionId: randomUUID(),
      skills: [inventory.get("nt-narrative-review"), inventory.get("nt-catalog")],
      tools: [
        ...createPiWorkspaceTools(workspace, {
          profile: "read-only", gitDiffRange: { baseSha, targetSha },
        }),
        createSubmitReviewTool((review) => { reviews.push(review); }),
      ],
      prompt: (lens
        ? `Review the entire Story independently using nt-narrative-review. Lens: ${FINAL_REVIEW_LENSES[lens]}.\n`
        : "Review the staged Work unit independently using nt-narrative-review.\n") +
        `Turn objective: ${state.objective}\n` +
        `Work unit: ${unit.objective}${unit.milestone ? `\nMilestone: ${unit.milestone.id}` : ""}${formatAuthorContext(state.authorResponses)}\n` +
        `Inspect git_diff for ${baseSha}..${targetSha} and use noveltea_narrative context --kind review for Story context.\n` +
        "Submit exactly one verdict with submit_review. Reserve blockers for defects that must be fixed before the Work unit is complete. " +
        "Put optional improvements in suggestions.",
    }, lens);
    if (!completed) return;
    if (reviews.length !== 1) throw new Error("Reviewer must submit exactly one Editorial verdict.");
    return reviews[0]!;
  }

  function finishReview(state: TurnState, reviewerFeedback: ReviewFeedback[]): Partial<TurnState> {
    const unit = state.activeUnits[0]!;
    const update = { reviewerFeedback, reviewRound: state.reviewRound + 1 };
    const blockers = reviewerFeedback.flatMap((review) => review.blockers);
    if (!blockers.length) return update;
    if (update.reviewRound >= MAX_REVIEW_ROUNDS) {
      // Only the first review-only round can run without a draft. Every
      // intervening repair snapshots its result, even if its tree is unchanged.
      if (!state.draftSha) throw new Error("Editorial escalation requires a staged repair draft.");
      return {
        ...update,
        pendingAuthorPrompt: {
          kind: "editorial_escalation",
          summary: "Editorial review still reports blockers after three rounds.",
          draftSha: state.draftSha,
          blockers,
        },
      };
    }
    return { ...update, activeUnits: [{ ...unit, draftStep: randomUUID() }] };
  }

  function reviewDestination(state: TurnState): Destination {
    if (state.pendingAuthorPrompt) return "await_author";
    return state.reviewerFeedback.some(({ blockers }) => blockers.length) ? "author_unit" : "commit_checkpoint";
  }

  function unfinishedLenses(state: typeof GraphState.State) {
    return finalReviewLenses.filter((lens) => !state.completedLenses?.[lens]);
  }

  const beginReview = atBoundary("independent_review", async (state, context) => {
    const targetSha = reviewTargetSha(state);
    if (state.activeUnits[0]?.review === "final") {
      const count = unfinishedLenses(state).length;
      const { maxModelCalls, maxTokens } = remainingBudget(state.budget, usageAtBoundary(context));
      if (maxModelCalls !== undefined && maxModelCalls < count) context.stoppedForBudget = "model_calls";
      else if (maxTokens !== undefined && maxTokens < count) context.stoppedForBudget = "tokens";
      if (context.stoppedForBudget) await openReconciledWorktree(state, targetSha, context);
      return;
    }
    await openReconciledWorktree(state, targetSha, context);
    const review = await runReviewer(state, context);
    if (review) return finishReview(state, [review]);
  }, (state) => {
    if (state.activeUnits[0]?.review !== "final") return reviewDestination(state);
    const lenses = unfinishedLenses(state);
    const remaining = remainingBudget(state.budget, state.usage);
    // Reserve disjoint allowances for parallel callers; wall time is shared.
    return lenses.map((lens, index) => {
      const share = (limit: number) => Math.floor(limit / lenses.length) + Number(index < limit % lenses.length);
      const budget: TurnBudget = { ...remaining };
      if (budget.maxModelCalls !== undefined) budget.maxModelCalls = share(budget.maxModelCalls);
      if (budget.maxTokens !== undefined) budget.maxTokens = share(budget.maxTokens);
      if (budget.maxCostUsd !== undefined) budget.maxCostUsd /= lenses.length;
      const job: LensJob = { lens, state: { ...state, budget, usage: emptyUsage } };
      return new Send("independent_review", job);
    });
  });

  async function reviewLens({ lens, state }: LensJob, activity: TurnActivity<TurnState> | undefined) {
    const targetSha = reviewTargetSha(state);
    const { context, deadline } = createNodeContext(activity, performance.now(), emptyUsage);
    const timer = startWallTimer(deadline, state.budget.maxWallTimeMs);
    // One reconciliation for overlapping readers, including when Send tasks replay after restart.
    // Keep the lease until all overlapping reviews settle so no reader can reset another's tree.
    let worktree = readingWorktrees.get(state.storyRoot);
    if (!worktree) {
      worktree = { ready: openReconciledWorktree(state, targetSha), readers: 0 };
      readingWorktrees.set(state.storyRoot, worktree);
    }
    worktree.readers++;
    let feedback: ReviewFeedback | undefined;
    let rescueRef: string | null = null;
    try {
      rescueRef = (await worktree.ready).rescueRef;
      feedback = await runReviewer(state, context, lens);
    } catch (error) {
      if (!activity?.controller.signal.aborted) throw error;
    } finally {
      clearTimeout(timer);
      if (--worktree.readers === 0) readingWorktrees.delete(state.storyRoot);
    }
    const result: LensResult = {
      lens, feedback, usage: usageAtBoundary(context), stoppedForBudget: context.stoppedForBudget,
      ...(rescueRef ? { rescueRef } : {}),
    };
    return new Command({ goto: "independent_review", update: { lensResults: [result] } });
  }

  async function joinReviews(state: typeof GraphState.State, activity: TurnActivity<TurnState> | undefined) {
    const started = performance.now();
    const completedLenses = { ...state.completedLenses };
    const usage = { ...state.usage };
    let batchElapsed = 0;
    let stoppedForBudget: BudgetLimit | undefined;
    let rescueRef = state.rescueRef ?? null;
    for (const result of state.lensResults) {
      if (result.feedback) completedLenses[result.lens] = result.feedback;
      usage.calls += result.usage.calls;
      usage.tokens += result.usage.tokens;
      usage.costUsd += result.usage.costUsd;
      batchElapsed = Math.max(batchElapsed, result.usage.elapsedMs);
      stoppedForBudget ??= result.stoppedForBudget;
      if (result.rescueRef) rescueRef = result.rescueRef;
    }
    usage.elapsedMs += batchElapsed;
    let update: typeof GraphState.Update = {
      usage, completedLenses, lensResults: null, ...(rescueRef ? { rescueRef } : {}),
    };
    const cancel = activity?.controller.signal;
    if (cancel?.aborted) return cancelAt(state, update);
    // The fan-in checkpoint can replay independently of its readers.
    const reconciled = await openReconciledWorktree(state, reviewTargetSha(state));
    if (reconciled.rescueRef) {
      rescueRef = reconciled.rescueRef;
      update = { ...update, rescueRef };
    }
    usage.elapsedMs += performance.now() - started;
    if (cancel?.aborted) return cancelAt(state, update);
    if (stoppedForBudget) {
      const limit = exhaustedLimit(remainingBudget(state.budget, usage));
      if (limit || !state.lensResults.some(({ feedback }) => feedback)) {
        return pauseAt("independent_review", update, limit ?? stoppedForBudget);
      }
      // A completed lens may have left enough of its share for an unfinished lens.
      return new Command({ goto: "independent_review", update });
    }
    const reviewerFeedback = finalReviewLenses.map((lens) => {
      const feedback = completedLenses[lens];
      if (!feedback) throw new Error(`Missing Editorial verdict for the ${lens} lens.`);
      return feedback;
    });
    const finished = { ...update, ...finishReview(state, reviewerFeedback), completedLenses: {} };
    const next = reviewDestination({ ...state, ...finished });
    if (activity?.pauseRequested && (next === "author_unit" || next === "commit_checkpoint")) {
      return pauseAt(next, finished);
    }
    return new Command({ goto: next, update: finished });
  }

  function independentReview(input: typeof GraphState.State | LensJob, config: LangGraphRunnableConfig) {
    const activity = activityFor(config);
    if ("lens" in input) return reviewLens(input, activity);
    if (input.lensResults?.length) return joinReviews(input, activity);
    return beginReview(input, config);
  }

  const suppressedCallbacks = !checkpointer ? createSuppressedLangGraphCallbacks(options.tracing) : undefined;
  return new StateGraph({ stateSchema: GraphState, input: TurnInput, output: Turn })
    .addNode("intake_and_plan", atBoundary("intake_and_plan", intakeAndPlan, (state, activity) => {
      if (state.pendingAuthorPrompt) return "await_author";
      if (state.activeUnits.length) return state.activeUnits[0]?.reviewOnly ? "independent_review" : "author_unit";
      return activity?.steering.hasPending ? "intake_and_plan" : END;
    }), { ends: ["await_author", "author_unit", "independent_review", "intake_and_plan", END] })
    .addNode("await_author", awaitAuthor, {
      ends: ["intake_and_plan", "author_unit", "merge_and_validate", "independent_review", "commit_checkpoint", END],
    })
    .addNode("author_unit", atBoundary("author_unit", authorUnit,
      (state) => state.pendingAuthorPrompt ? "await_author" : "merge_and_validate"),
    { ends: ["await_author", "merge_and_validate", END] })
    .addNode("merge_and_validate", atBoundary("merge_and_validate", mergeAndValidate,
      (state, _activity, previous) => {
        if (state.pendingAuthorPrompt) return "await_author";
        if (state.validationRetryCount > previous.validationRetryCount) return "author_unit";
        return needsEditorialReview(state.activeUnits[0]) ? "independent_review" : "commit_checkpoint";
      }), { ends: ["await_author", "author_unit", "independent_review", "commit_checkpoint", END] })
    .addNode("independent_review", independentReview,
      { ends: ["independent_review", "await_author", "author_unit", "commit_checkpoint", END] })
    .addNode("commit_checkpoint", atBoundary("commit_checkpoint", commitCheckpoint, () => "intake_and_plan"),
      { ends: ["await_author", "intake_and_plan", END] })
    .addEdge(START, "intake_and_plan")
    .compile(checkpointer ? { checkpointer } : {})
    .withConfig({
      recursionLimit: TURN_RECURSION_LIMIT,
      ...(suppressedCallbacks ? { callbacks: suppressedCallbacks } : {}),
    });
}

export function createStoryGraph(options: StudioGraphOptions) {
  return compileTurnGraph(options, undefined, new Map());
}

export class StoryEngine {
  readonly #checkpointer: SqliteSaver;
  readonly #options: StoryEngineOptions;
  readonly graph: ReturnType<typeof compileTurnGraph>;
  readonly #running = new Set<string>();
  readonly #queues = new Map<string, SteeringQueue>();
  readonly #activities = new Map<string, TurnActivity<TurnState>>();

  constructor(options: StoryEngineOptions) {
    this.#options = options;
    this.#checkpointer = SqliteSaver.fromConnString(options.checkpointPath);
    this.graph = compileTurnGraph(options, this.#checkpointer, this.#activities);
  }

  #invokeConfig(thread_id: string, checkpoint_id?: string) {
    const suppressedCallbacks = createSuppressedLangGraphCallbacks(this.#options.tracing);
    return {
      configurable: { thread_id, ...(checkpoint_id ? { checkpoint_id } : {}) },
      durability: "sync" as const,
      ...(suppressedCallbacks ? { callbacks: suppressedCallbacks } : {}),
    };
  }

  async #invoke(thread_id: string,
    input: typeof TurnInput.State | Command<unknown, Partial<typeof GraphState.State>, Destination> | null,
    traceMeta: TracedTurnRequest,
    cancel = false,
    checkpoint_id?: string): Promise<TurnState> {
    let queue = this.#queues.get(thread_id);
    if (!queue) {
      queue = new SteeringQueue();
      this.#queues.set(thread_id, queue);
    }
    const activity = new TurnActivity<TurnState>(queue, traceMeta.kind !== "start");
    if (cancel) activity.controller.abort();
    this.#activities.set(thread_id, activity);
    try {
      const config = this.#invokeConfig(thread_id, checkpoint_id);
      const state = await traceTurnInvoke(this.#options.tracing, traceMeta, async () => {
        let current = await this.graph.invoke(input, config);
        if (activity.controller.signal.aborted && current.pendingAuthorPrompt) {
          current = await this.graph.invoke(
            new Command({ resume: true }),
            this.#invokeConfig(thread_id),
          );
        }
        return current;
      });
      if (!state.pendingAuthorPrompt) this.#queues.delete(thread_id);
      return state;
    } finally {
      this.#activities.delete(thread_id);
    }
  }

  async #withLocks<T>(thread_id: string, storyRoot: string, fn: () => Promise<T>): Promise<T> {
    if (this.#running.has(thread_id) || this.#running.has(storyRoot)) {
      throw new Error("A Turn is already running for this Thread or worktree.");
    }
    this.#running.add(thread_id);
    this.#running.add(storyRoot);
    try {
      return await fn();
    } finally {
      this.#running.delete(thread_id);
      this.#running.delete(storyRoot);
    }
  }

  async startTurn(input: StartTurnInput): Promise<TurnState> {
    const parsed = startTurnSchema.parse(input);
    const thread_id = threadCheckpointKey(parsed.ownerId, parsed.threadId);
    const storyRoot = await realpath(parsed.storyRoot);
    return this.#withLocks(thread_id, storyRoot, async () => {
      const existing = await this.graph.getState({ configurable: { thread_id } });
      if (existing.next.includes("await_author")) {
        throw new Error("Thread is paused waiting for author input; call resumeTurn.");
      }
      if (existing.next.length > 0) {
        throw new Error("Thread has an interrupted Turn; call resumeTurn.");
      }
      this.#queues.delete(thread_id);
      return await this.#invoke(
        thread_id,
        { turn: { ...parsed, storyRoot } },
        {
          ownerId: parsed.ownerId,
          threadId: parsed.threadId,
          kind: "start",
          objective: parsed.objective,
          mode: parsed.mode,
        },
      );
    });
  }

  queueSteering(input: SteeringInput): Steering {
    const { ownerId, threadId, message } = threadKeySchema.extend({ message: z.string().trim().min(1) }).parse(input);
    const key = threadCheckpointKey(ownerId, threadId);
    const activity = this.#activities.get(key);
    if (!activity?.accepting || activity.controller.signal.aborted) throw new Error("Thread has no active Turn.");
    return activity.steering.enqueue(message);
  }

  requestPause(input: ThreadKey): boolean {
    const { ownerId, threadId } = threadKeySchema.parse(input);
    const activity = this.#activities.get(threadCheckpointKey(ownerId, threadId));
    if (!activity?.accepting || activity.controller.signal.aborted) return false;
    activity.pauseRequested = true;
    return true;
  }

  async cancelTurn(input: ThreadKey): Promise<boolean> {
    const { ownerId, threadId } = threadKeySchema.parse(input);
    const key = threadCheckpointKey(ownerId, threadId);
    const activity = this.#activities.get(key);
    if (activity) {
      if (!activity.accepting) return false;
      activity.controller.abort();
      return true;
    }
    if (this.#running.has(key)) return false;
    return this.#withResumableTurn(key, undefined, false, async (snapshot) => {
      if (snapshot.next.includes("await_author")) {
        if (!snapshot.values?.pendingAuthorPrompt) return false;
        await this.#invoke(key, new Command({ resume: true }), { ownerId, threadId, kind: "cancel" }, true);
        return true;
      }
      await this.#invoke(key, null, { ownerId, threadId, kind: "cancel" }, true);
      return true;
    });
  }

  async #withResumableTurn<T>(
    thread_id: string,
    checkpoint_id: string | undefined,
    whenNotResumable: T,
    run: (snapshot: Awaited<ReturnType<typeof this.graph.getState>>) => Promise<T>,
  ): Promise<T> {
    if (this.#running.has(thread_id)) {
      throw new Error("A Turn is already running for this Thread or worktree.");
    }
    this.#running.add(thread_id);
    let storyRoot: string | null = null;
    try {
      const snapshot = await this.graph.getState({
        configurable: { thread_id, ...(checkpoint_id ? { checkpoint_id } : {}) },
      });
      if (checkpoint_id && !snapshot.config?.configurable?.checkpoint_id) {
        throw new Error(`Checkpoint "${checkpoint_id}" was not found for this Thread.`);
      }
      const rawStoryRoot =
        snapshot.values?.storyRoot ??
        (snapshot.values?.turn as StartTurnInput | undefined)?.storyRoot;
      if (!snapshot.next.length || !rawStoryRoot) {
        return whenNotResumable;
      }
      storyRoot = await realpath(rawStoryRoot);
      if (this.#running.has(storyRoot)) {
        storyRoot = null;
        throw new Error("A Turn is already running for this Thread or worktree.");
      }
      this.#running.add(storyRoot);
      return await run(snapshot);
    } finally {
      this.#running.delete(thread_id);
      if (storyRoot) this.#running.delete(storyRoot);
    }
  }

  async resumeTurn(input: ResumeTurnInput): Promise<TurnState> {
    const { ownerId, threadId, checkpointId } = threadKeySchema.extend({
      checkpointId: z.string().trim().min(1).optional(),
    }).parse(input);
    const key = threadCheckpointKey(ownerId, threadId);
    const result = await this.#withResumableTurn<TurnState | null>(key, checkpointId, null, async (snapshot) => {
      const traceMeta: TracedTurnRequest = {
        ownerId,
        threadId,
        kind: "resume",
        ...(checkpointId ? { checkpointId } : {}),
      };
      if (snapshot.next.includes("await_author")) {
        const prompt = snapshot.values?.pendingAuthorPrompt ?? null;
        if (!prompt) return null;
        const response = prompt.kind === "turn_pause"
          ? continueTurnSchema.parse(input.response ?? { kind: "continue" })
          : parseAuthorResponse(prompt, input.response);
        let resumeCheckpointId = checkpointId;
        if (checkpointId) {
          const latest = await this.graph.getState({ configurable: { thread_id: key } });
          if (latest.config?.configurable?.checkpoint_id !== checkpointId) {
            // Forking a superseded await_author checkpoint clears prior __resume__ pending writes.
            const forked = await this.graph.updateState(snapshot.config, null);
            resumeCheckpointId = forked.configurable?.checkpoint_id ?? checkpointId;
          }
        }
        return this.#invoke(key, new Command({ resume: response }), traceMeta, false, resumeCheckpointId);
      }
      if (input.response !== undefined) {
        throw new Error("Thread is not waiting for an author response.");
      }
      return this.#invoke(key, null, traceMeta, false, checkpointId);
    });
    if (!result) {
      throw new Error(checkpointId
        ? `Checkpoint "${checkpointId}" is not resumable.`
        : "Thread is not paused waiting for author input.");
    }
    return result;
  }

  async inspectThread(input: InspectThreadInput): Promise<ThreadInspection | null> {
    const parsed = threadKeySchema.extend({
      historyLimit: z.int().positive().optional(),
    }).parse(input);
    const key = threadCheckpointKey(parsed.ownerId, parsed.threadId);
    const config = { configurable: { thread_id: key } };
    const latest = await this.graph.getState(config);
    const checkpoints: ThreadCheckpointSummary[] = [];
    for await (const snapshot of this.graph.getStateHistory(
      config,
      parsed.historyLimit ? { limit: parsed.historyLimit } : undefined,
    )) {
      const checkpointId = snapshot.config?.configurable?.checkpoint_id;
      if (!checkpointId) continue;
      checkpoints.push(summarizeCheckpoint(snapshot, checkpointId));
    }

    const activity = this.#activities.get(key);
    let sourceState: TurnState | null = activity?.liveState ?? (latest.values?.commitSha ? latest.values as TurnState : null);
    if (!sourceState && latest.next.length > 0 && latest.values?.turn) {
      const pendingTurn = startTurnSchema.parse(latest.values.turn);
      const storyRoot = await realpath(pendingTurn.storyRoot);
      const head = await (await openThreadWorktree(storyRoot)).head();
      sourceState = {
        ...pendingTurn,
        storyRoot,
        ...head,
        turnBaseSha: head.commitSha,
        draftSha: null,
        draftRefs: [],
        storyHasFoundation: false,
        plan: [],
        activeUnits: [],
        pendingAuthorPrompt: null,
        authorResponses: [],
        ...workUnitReset,
        reviewerFeedback: [],
        validationFeedback: null,
        usage: emptyUsage,
        cancelled: false,
        rescueRef: null,
      };
    }
    if (!sourceState) return null;

    const liveActivity = this.#activities.get(key);
    const isActive = this.#running.has(key) || Boolean(liveActivity);
    const status = resolveThreadStatus(
      isActive,
      latest.next,
      latest.values?.pendingAuthorPrompt,
      Boolean(latest.values?.cancelled),
    );
    const usage = liveActivity?.liveUsage ? liveActivity.liveUsage() : cloneUsage(sourceState.usage);
    const pendingSteering = liveActivity?.steering.pending() ?? this.#queues.get(key)?.pending() ?? [];
    return {
      ownerId: sourceState.ownerId,
      threadId: sourceState.threadId,
      status,
      storyRoot: sourceState.storyRoot,
      branchRef: sourceState.branchRef,
      objective: sourceState.objective,
      mode: sourceState.mode,
      checkpointId: latest.config?.configurable?.checkpoint_id ?? null,
      next: [...latest.next],
      commitSha: sourceState.commitSha,
      draftSha: sourceState.draftSha ?? null,
      plan: cloneUnits(sourceState.plan ?? []),
      activeUnits: cloneUnits(sourceState.activeUnits ?? []),
      pendingAuthorPrompt: sourceState.pendingAuthorPrompt ? structuredClone(sourceState.pendingAuthorPrompt) : null,
      reviewerFeedback: (sourceState.reviewerFeedback ?? []).map((review) => ({
        ...review,
        blockers: [...review.blockers],
        suggestions: [...review.suggestions],
      })),
      validationFeedback: sourceState.validationFeedback ? structuredClone(sourceState.validationFeedback) : null,
      usage,
      budget: { ...(sourceState.budget ?? {}) },
      cancelled: Boolean(sourceState.cancelled),
      rescueRef: sourceState.rescueRef ?? null,
      pauseRequested: liveActivity?.pauseRequested ?? false,
      pendingSteering,
      checkpoints,
    };
  }

  #buildForkChannelValues(
    rawValues: Record<string, unknown>,
    targetThreadId: string,
    forked: { readonly storyRoot: string; readonly branchRef: string; readonly draftRefs: readonly string[] },
  ): Record<string, unknown> {
    const channelValues: Record<string, unknown> = {
      ...rawValues,
      threadId: targetThreadId,
      storyRoot: forked.storyRoot,
      branchRef: forked.branchRef,
      draftRefs: forked.draftRefs,
      writerSessionId: null,
      rescueRef: null,
    };
    if (Array.isArray(channelValues.__pregel_tasks)) {
      channelValues.__pregel_tasks = channelValues.__pregel_tasks.map((task) => {
        if (!task || typeof task !== "object" || !("node" in task) || !("args" in task)) return task;
        const send = task as { node: string; args: unknown };
        if (!send.args || typeof send.args !== "object" || !("state" in send.args)) return task;
        const args = send.args as { state?: Record<string, unknown> };
        if (!args.state || typeof args.state !== "object") return task;
        return new Send(send.node, {
          ...args,
          state: {
            ...args.state,
            threadId: targetThreadId,
            storyRoot: forked.storyRoot,
            branchRef: forked.branchRef,
            draftRefs: forked.draftRefs,
            writerSessionId: null,
            rescueRef: null,
          },
        });
      });
    }
    return channelValues;
  }

  async #copyForkCheckpoint(
    targetKey: string,
    targetThreadId: string,
    selected: StateSnapshot,
    sourceTuple: NonNullable<Awaited<ReturnType<SqliteSaver["getTuple"]>>>,
    forked: { readonly storyRoot: string; readonly branchRef: string; readonly draftRefs: readonly string[] },
  ): Promise<void> {
    const forkedCheckpoint = {
      v: sourceTuple.checkpoint.v,
      id: sourceTuple.checkpoint.id,
      ts: sourceTuple.checkpoint.ts,
      channel_values: this.#buildForkChannelValues(
        sourceTuple.checkpoint.channel_values ?? {},
        targetThreadId,
        forked,
      ),
      channel_versions: { ...(sourceTuple.checkpoint.channel_versions ?? {}) },
      versions_seen: structuredClone(sourceTuple.checkpoint.versions_seen ?? {}),
    };
    const savedConfig = await this.#checkpointer.put(
      { configurable: { thread_id: targetKey, checkpoint_ns: "" } },
      forkedCheckpoint,
      {
        ...(sourceTuple.metadata ?? { source: "fork", step: 0 }),
        parents: {},
      },
    );
    if (selected.next.includes("await_author") && sourceTuple.pendingWrites?.length) {
      const writesByTask = new Map<string, [string, unknown][]>();
      for (const [taskId, channel, value] of sourceTuple.pendingWrites) {
        if (channel !== "__interrupt__") continue;
        const list = writesByTask.get(taskId) ?? [];
        list.push([channel, value]);
        writesByTask.set(taskId, list);
      }
      for (const [taskId, writes] of writesByTask) {
        await this.#checkpointer.putWrites(savedConfig, writes, taskId);
      }
    }
  }

  async forkThread(input: ForkThreadInput): Promise<ThreadForkResult> {
    const parsed = forkThreadSchema.parse(input);
    const sourceKey = threadCheckpointKey(parsed.ownerId, parsed.sourceThreadId);
    const targetKey = threadCheckpointKey(parsed.ownerId, parsed.targetThreadId);
    const lockedPath = resolve(parsed.targetStoryRoot);
    if (this.#running.has(targetKey) || this.#running.has(lockedPath)) {
      throw new Error("A Turn is already running for this Thread or worktree.");
    }
    this.#running.add(targetKey);
    this.#running.add(lockedPath);
    let realTargetLock: string | null = null;
    let forkedSummary: {
      sourceCheckpointId: string;
      storyRoot: string;
      branchRef: string;
      commitSha: string;
      draftSha: string | null;
    };
    try {
      const existingTarget = await this.#checkpointer.getTuple({ configurable: { thread_id: targetKey } });
      if (existingTarget) {
        throw new Error(`Target Thread "${parsed.targetThreadId}" already exists.`);
      }
      const selected = await this.#selectForkCheckpoint(sourceKey, parsed);
      const selectedCheckpointId = selected.config?.configurable?.checkpoint_id;
      if (!selectedCheckpointId) {
        throw new Error(`Checkpoint not found for source Thread "${parsed.sourceThreadId}".`);
      }
      const sourceTuple = await this.#checkpointer.getTuple({
        configurable: { thread_id: sourceKey, checkpoint_id: selectedCheckpointId },
      });
      if (!sourceTuple) {
        throw new Error(`Checkpoint "${selectedCheckpointId}" was not found for source Thread "${parsed.sourceThreadId}".`);
      }
      const sourceValues = selected.values as TurnState;
      const sourceWorktree = await openThreadWorktree(sourceValues.storyRoot);
      const forked = await sourceWorktree.forkWorktree({
        targetStoryRoot: parsed.targetStoryRoot,
        targetBranch: parsed.targetBranch ?? `thread-${parsed.targetThreadId}`,
        commitSha: sourceValues.commitSha,
        draftSha: sourceValues.draftSha,
        targetThreadId: parsed.targetThreadId,
        draftStep: sourceValues.activeUnits?.[0]?.draftStep ?? (sourceValues.draftSha ? randomUUID() : undefined),
      });
      if (forked.storyRoot !== lockedPath) {
        if (this.#running.has(forked.storyRoot)) {
          await forked.rollback();
          throw new Error("A Turn is already running for this Thread or worktree.");
        }
        realTargetLock = forked.storyRoot;
        this.#running.add(realTargetLock);
      }
      try {
        await this.#copyForkCheckpoint(targetKey, parsed.targetThreadId, selected, sourceTuple, forked);
      } catch (error) {
        await forked.rollback();
        throw error;
      }

      forkedSummary = {
        sourceCheckpointId: selectedCheckpointId,
        storyRoot: forked.storyRoot,
        branchRef: forked.branchRef,
        commitSha: forked.commitSha,
        draftSha: forked.draftSha,
      };
    } finally {
      this.#running.delete(targetKey);
      this.#running.delete(lockedPath);
      if (realTargetLock) this.#running.delete(realTargetLock);
    }

    const inspection = await this.inspectThread({ ownerId: parsed.ownerId, threadId: parsed.targetThreadId });
    if (!inspection) {
      throw new Error("Forked Thread checkpoint could not be loaded.");
    }
    return {
      ownerId: parsed.ownerId,
      sourceThreadId: parsed.sourceThreadId,
      sourceCheckpointId: forkedSummary.sourceCheckpointId,
      threadId: parsed.targetThreadId,
      storyRoot: forkedSummary.storyRoot,
      branchRef: forkedSummary.branchRef,
      commitSha: forkedSummary.commitSha,
      draftSha: forkedSummary.draftSha,
      checkpointId: forkedSummary.sourceCheckpointId,
      inspection,
    };
  }

  async #selectForkCheckpoint(sourceKey: string, selector: z.infer<typeof forkThreadSchema>): Promise<StateSnapshot> {
    if (selector.checkpointId) {
      const snapshot = await this.graph.getState({
        configurable: { thread_id: sourceKey, checkpoint_id: selector.checkpointId },
      });
      if (snapshot.config?.configurable?.checkpoint_id !== selector.checkpointId || !snapshot.values?.commitSha) {
        throw new Error(`Checkpoint "${selector.checkpointId}" was not found for source Thread "${selector.sourceThreadId}".`);
      }
      if (selector.commitSha !== undefined && snapshot.values.commitSha !== selector.commitSha) {
        throw new Error(`Checkpoint "${selector.checkpointId}" does not match commitSha "${selector.commitSha}".`);
      }
      if (selector.draftSha !== undefined && (snapshot.values.draftSha ?? null) !== selector.draftSha) {
        throw new Error(`Checkpoint "${selector.checkpointId}" does not match draftSha "${selector.draftSha}".`);
      }
      return snapshot;
    }

    const candidates: StateSnapshot[] = [];
    for await (const snapshot of this.graph.getStateHistory({ configurable: { thread_id: sourceKey } })) {
      if (snapshot.values?.commitSha) {
        if (selector.commitSha === undefined && selector.draftSha === undefined) {
          return snapshot;
        }
        candidates.push(snapshot);
      }
    }
    if (selector.draftSha !== undefined) {
      const match = candidates.find(
        (snapshot) =>
          (snapshot.values.draftSha ?? null) === selector.draftSha &&
          (selector.commitSha === undefined || snapshot.values.commitSha === selector.commitSha),
      );
      if (match) return match;
    } else if (selector.commitSha !== undefined) {
      const cleanAtCommit = candidates.filter(
        (snapshot) => snapshot.values.commitSha === selector.commitSha && !snapshot.values.draftSha,
      );
      const match =
        cleanAtCommit.find((snapshot) => !snapshot.values.cancelled && snapshot.next.length === 0) ??
        cleanAtCommit.find((snapshot) => snapshot.next.length === 0) ??
        cleanAtCommit.find((snapshot) => !snapshot.values.cancelled && snapshot.next.includes("intake_and_plan")) ??
        cleanAtCommit[0];
      if (match) return match;
    }

    throw new Error(`Matching checkpoint not found for source Thread "${selector.sourceThreadId}".`);
  }

  close(): void {
    if (this.#running.size) throw new Error("Cannot close StoryEngine while a Turn is running.");
    this.#checkpointer.db.close();
  }
}
