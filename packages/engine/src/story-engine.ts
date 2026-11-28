import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Annotation, Command, END, interrupt, Send, START, StateGraph, type LangGraphRunnableConfig } from "@langchain/langgraph";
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

const threadKeySchema = z.object({
  ownerId: z.string().min(1),
  threadId: z.string().regex(/^[a-zA-Z0-9_-]+$/),
});

const startTurnSchema = threadKeySchema.extend({
  storyRoot: z.string().min(1),
  objective: z.string().trim().min(1),
  mode: z.enum(["collaborative", "autonomous"]).default("collaborative"),
  requireFoundationApproval: z.boolean().default(true),
  budget: turnBudgetSchema.default({}),
});

const unitSchema = z.object({
  objective: z.string().trim().min(1),
  skills: z.array(z.enum(ACTIVE_NOVELTEA_SKILLS)),
  review: z.enum(["trivial", "standard", "final"]).optional(),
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

function needsEditorialReview(unit: UnitDispatch | undefined) {
  return !!unit && (unit.review !== "trivial" || !!unit.milestone || unit.skills.includes("nt-story-architecture"));
}

const continueTurnSchema = z.strictObject({ kind: z.literal("continue"), budget: turnBudgetSchema.optional() });

export interface ResumeTurnInput extends ThreadKey {
  readonly response?: AuthorResponseInput | z.input<typeof continueTurnSchema>;
}

type WorkNode = "intake_and_plan" | "author_unit" | "merge_and_validate" | "independent_review" | "commit_checkpoint";
type Destination = WorkNode | "await_author" | typeof END;

const finalReviewLenses = Object.keys(FINAL_REVIEW_LENSES) as ReviewLens[];
const emptyUsage: TurnUsage = { calls: 0, tokens: 0, costUsd: 0, elapsedMs: 0 };

interface LensJob {
  state: TurnState;
  lens: ReviewLens;
}

export interface LensResult {
  lens: ReviewLens;
  feedback?: ReviewFeedback;
  usage: TurnUsage;
  stoppedForBudget?: BudgetLimit;
}

interface NodeContext {
  readonly activity?: TurnActivity;
  readonly started: number;
  readonly signal: AbortSignal;
  readonly wallDeadline: AbortSignal;
  usage: TurnUsage;
  stoppedForBudget?: BudgetLimit;
}

function usageAtBoundary(context: NodeContext): TurnUsage {
  return { ...context.usage, elapsedMs: context.usage.elapsedMs + performance.now() - context.started };
}

function createNodeContext(activity: TurnActivity | undefined, started: number, usage: TurnUsage) {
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
}

async function initialTurnState(input: StartTurnInput): Promise<TurnState> {
  const parsed = startTurnSchema.parse(input);
  const storyRoot = await realpath(parsed.storyRoot);
  const worktree = await openThreadWorktree(storyRoot);
  await worktree.assertClean();
  return {
    ...parsed, storyRoot, ...await worktree.head(),
    draftSha: null, draftRefs: [], storyHasFoundation: false, plan: [], activeUnits: [],
    pendingAuthorPrompt: null, authorResponses: [],
    ...workUnitReset, reviewerFeedback: [], validationFeedback: null,
    usage: emptyUsage,
    cancelled: false, rescueRef: null,
  };
}

type LeadDecision =
  | { kind: "ask_author"; prompt: QuestionSetPrompt }
  | { kind: "dispatch_units"; units: UnitDispatch[] }
  | { kind: "complete_turn" };

function leadTools(choose: (decision: LeadDecision) => void): ToolDefinition[] {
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
      "For a Milestone-scoped Work unit, specify its Milestone ID and native readiness stage. " +
      "Use review: trivial only for mechanical edits such as a minor typo fix. Substantive work defaults to Editorial review. " +
      "Use review: final for the final holistic Work unit when completing a full Story. " +
      "The remaining units can be revised at the next checkpoint.",
      z.object({ units: z.array(unitSchema).min(1) }), ({ units }) => ({ kind: "dispatch_units", units })),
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

async function openReconciledWorktree(state: TurnState, expectedSha: string) {
  const worktree = await openThreadWorktree(state.storyRoot);
  await worktree.assertHead(state.branchRef, state.commitSha);
  await worktree.reconcile(expectedSha, state.threadId);
  return worktree;
}

function compileTurnGraph(options: StoryEngineOptions, checkpointer: SqliteSaver,
  activities: ReadonlyMap<string, TurnActivity>) {
  const readingWorktrees = new Map<string, { ready: Promise<unknown>; readers: number }>();

  function activityFor(config: LangGraphRunnableConfig): TurnActivity | undefined {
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
    await worktree.assertHead(state.branchRef, state.commitSha);
    if (state.draftSha && await worktree.matchesTree(state.commitSha)) {
      await worktree.reconcile(state.draftSha, state.threadId);
    }
    const rescueRef = await worktree.reconcile(state.commitSha, state.threadId);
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
    route: (state: typeof GraphState.State, activity: TurnActivity | undefined, previous: TurnState) =>
      Destination | Send<"independent_review", LensJob>[],
  ) {
    return async (input: typeof GraphState.State, config: LangGraphRunnableConfig) => {
      const started = performance.now();
      const initial = input.turn ? {
        ...await initialTurnState(input.turn), turn: null, continueAt: null, completedLenses: {}, lensResults: null,
      } : {};
      const state = { ...input, ...initial };
      const activity = activityFor(config);
      const cancel = activity?.controller.signal;
      const { context, deadline } = createNodeContext(activity, started, state.usage);
      const remaining = remainingBudget(state.budget, usageAtBoundary(context));
      const limit = exhaustedLimit(remaining);
      if (cancel?.aborted || activity?.pauseRequested || limit) {
        // A replay can find the promotion already done. Adopt it before pausing or cancelling.
        const head = name === "commit_checkpoint" ? await (await openThreadWorktree(state.storyRoot)).head() : null;
        if (!head || head.branchRef !== state.branchRef || head.commitSha !== state.draftSha) {
          if (cancel?.aborted) return cancelAt(state, initial);
          await openReconciledWorktree(state, state.draftSha ?? state.commitSha);
          if (cancel?.aborted) return cancelAt(state, initial);
          return pauseAt(name, { ...initial, usage: usageAtBoundary(context) }, limit);
        }
      }

      const timer = startWallTimer(deadline, remaining.maxWallTimeMs);
      let result: Partial<TurnState> | undefined;
      try {
        result = await run(state, context);
      } catch (error) {
        if (cancel?.aborted) {
          return cancelAt(state, { ...initial, usage: usageAtBoundary(context) });
        }
        if (error === deadline.signal.reason && deadline.signal.aborted) {
          return pauseAt(name, { ...initial, usage: usageAtBoundary(context) }, "wall_time");
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
      const update = {
        budget: state.budget ?? {},
        cancelled: state.cancelled ?? false,
        rescueRef: state.rescueRef ?? null,
        ...initial, ...result, usage: usageAtBoundary(context),
      };
      const updated = { ...state, ...update };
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
    request: Omit<PiRunRequest, "ownerId" | "threadId" | "roleConfig" | "signal" | "remainingBudget">) {
    const cancel = context.activity?.controller.signal;
    cancel?.throwIfAborted();
    const remaining = remainingBudget(state.budget, usageAtBoundary(context));
    context.stoppedForBudget = exhaustedLimit(remaining);
    if (context.stoppedForBudget) return false;

    const { signal } = context;
    let result: PiRunResult | undefined;
    try {
      result = await options.runtime.run({
        ...request, ownerId: state.ownerId, threadId: state.threadId,
        roleConfig: options.roles?.[request.role] ?? {}, signal, remainingBudget: remaining,
      });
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
    const worktree = await openReconciledWorktree(state, state.draftSha ?? state.commitSha);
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
        ...leadTools((decision) => { decisions.push(decision); }),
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
        await worktree.reconcile(state.commitSha, state.threadId);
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
        await worktree.assertHead(state.branchRef, state.commitSha);
        await worktree.reconcile(state.commitSha, state.threadId, prompt.draftSha);
        await worktree.discardDrafts(state.draftRefs);
        return new Command({
          goto: "intake_and_plan",
          update: { ...update, draftSha: null, draftRefs: [] },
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
        const worktree = await openReconciledWorktree(state, state.draftSha);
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
            objective: unit.objective,
            novelteaBinary: options.novelteaBinary,
          });
        } catch (error) {
          if (cancel?.aborted) return cancelAt(state);
          throw error;
        }
        return new Command({
          goto: "merge_and_validate",
          update: {
            draftSha: approvedDraftSha,
            approvedFoundationDraftSha: approvedDraftSha,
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
    const worktree = await openReconciledWorktree(state, baselineSha);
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
      ? `\nResolve these Editorial review blockers in the staged draft: ${JSON.stringify(blockers)}\n`
      : "";
    const authorPrompts: QuestionSetPrompt[] = [];
    const completed = await runPi(state, context, {
      role: "author", sessionId: writerSessionId,
      skills: [...skillNames].map((name) => inventory.get(name)),
      tools: [
        ...createPiWorkspaceTools(workspace, { profile: "writer" }),
        createAskAuthorTool((prompt) => { authorPrompts.push(prompt); }),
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
      baseSha: state.commitSha, ref, threadId: state.threadId, objective: unit.objective,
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
    await openReconciledWorktree(state, state.draftSha);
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
    if (!draftSha || !unit) throw new Error("No verified Work unit to commit.");
    const completed = plan.findIndex((unit) => unit.status === "pending");
    if (completed < 0) throw new Error("The verified Work unit is missing from the Turn plan.");
    const worktree = await openThreadWorktree(state.storyRoot);
    await worktree.checkpoint({
      branchRef: state.branchRef, commitSha: state.commitSha, threadId: state.threadId,
      draftRef: draftRef(state, unit.draftStep), draftSha, pruneDraftRefs: state.draftRefs,
      signal: context.activity?.controller.signal,
    });
    return {
      commitSha: draftSha, draftSha: null, draftRefs: [], storyHasFoundation: true,
      ...workUnitReset, activeUnits: [],
      plan: plan.map((unit, index): PlanUnit => index === completed ? { ...unit, status: "committed" } : unit),
    };
  }

  async function runReviewer(state: TurnState, context: NodeContext, lens?: ReviewLens) {
    const { draftSha, commitSha, activeUnits: [unit] } = state;
    if (!draftSha || !unit) throw new Error("No staged Work unit to review.");
    const { workspace, inventory } = await piWorkspace(state);
    const reviews: ReviewFeedback[] = [];
    const completed = await runPi(state, context, {
      role: "reviewer", sessionId: randomUUID(),
      skills: [inventory.get("nt-narrative-review"), inventory.get("nt-catalog")],
      tools: [
        ...createPiWorkspaceTools(workspace, {
          profile: "read-only", gitDiffRange: { baseSha: commitSha, targetSha: draftSha },
        }),
        createSubmitReviewTool((review) => { reviews.push(review); }),
      ],
      prompt: (lens
        ? `Review the entire staged Story independently using nt-narrative-review. Lens: ${FINAL_REVIEW_LENSES[lens]}.\n`
        : "Review the staged Work unit independently using nt-narrative-review.\n") +
        `Turn objective: ${state.objective}\n` +
        `Work unit: ${unit.objective}${unit.milestone ? `\nMilestone: ${unit.milestone.id}` : ""}${formatAuthorContext(state.authorResponses)}\n` +
        `Inspect git_diff for ${commitSha}..${draftSha} and use noveltea_narrative context --kind review for Story context.\n` +
        "Submit exactly one verdict with submit_review. Reserve blockers for defects that must be fixed before committing. " +
        "Put optional improvements in suggestions.",
    });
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
      return {
        ...update,
        pendingAuthorPrompt: {
          kind: "editorial_escalation",
          summary: "Editorial review still reports blockers after three rounds.",
          draftSha: state.draftSha!,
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
    if (!state.draftSha) throw new Error("No staged draft to review.");
    if (state.activeUnits[0]?.review === "final") {
      const count = unfinishedLenses(state).length;
      const { maxModelCalls, maxTokens } = remainingBudget(state.budget, usageAtBoundary(context));
      if (maxModelCalls !== undefined && maxModelCalls < count) context.stoppedForBudget = "model_calls";
      else if (maxTokens !== undefined && maxTokens < count) context.stoppedForBudget = "tokens";
      if (context.stoppedForBudget) await openReconciledWorktree(state, state.draftSha);
      return;
    }
    await openReconciledWorktree(state, state.draftSha);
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

  async function reviewLens({ lens, state }: LensJob, activity: TurnActivity | undefined) {
    if (!state.draftSha) throw new Error("No staged Story to review.");
    const { context, deadline } = createNodeContext(activity, performance.now(), emptyUsage);
    const timer = startWallTimer(deadline, state.budget.maxWallTimeMs);
    // One reconciliation for overlapping readers, including when Send tasks replay after restart.
    // Keep the lease until all overlapping reviews settle so no reader can reset another's tree.
    let worktree = readingWorktrees.get(state.storyRoot);
    if (!worktree) {
      worktree = { ready: openReconciledWorktree(state, state.draftSha), readers: 0 };
      readingWorktrees.set(state.storyRoot, worktree);
    }
    worktree.readers++;
    let feedback: ReviewFeedback | undefined;
    try {
      await worktree.ready;
      feedback = await runReviewer(state, context, lens);
    } catch (error) {
      if (!activity?.controller.signal.aborted) throw error;
    } finally {
      clearTimeout(timer);
      if (--worktree.readers === 0) readingWorktrees.delete(state.storyRoot);
    }
    const result: LensResult = { lens, feedback, usage: usageAtBoundary(context), stoppedForBudget: context.stoppedForBudget };
    return new Command({ goto: "independent_review", update: { lensResults: [result] } });
  }

  async function joinReviews(state: typeof GraphState.State, activity: TurnActivity | undefined) {
    const started = performance.now();
    const completedLenses = { ...state.completedLenses };
    const usage = { ...state.usage };
    let batchElapsed = 0;
    let stoppedForBudget: BudgetLimit | undefined;
    for (const result of state.lensResults) {
      if (result.feedback) completedLenses[result.lens] = result.feedback;
      usage.calls += result.usage.calls;
      usage.tokens += result.usage.tokens;
      usage.costUsd += result.usage.costUsd;
      batchElapsed = Math.max(batchElapsed, result.usage.elapsedMs);
      stoppedForBudget ??= result.stoppedForBudget;
    }
    usage.elapsedMs += batchElapsed;
    const update = { usage, completedLenses, lensResults: null };
    const cancel = activity?.controller.signal;
    if (cancel?.aborted) return cancelAt(state, update);
    if (!state.draftSha) throw new Error("No staged Story to finish reviewing.");
    // The fan-in checkpoint can replay independently of its readers.
    await openReconciledWorktree(state, state.draftSha);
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

  return new StateGraph({ stateSchema: GraphState, input: TurnInput, output: Turn })
    .addNode("intake_and_plan", atBoundary("intake_and_plan", intakeAndPlan, (state, activity) => {
      if (state.pendingAuthorPrompt) return "await_author";
      if (state.activeUnits.length) return "author_unit";
      return activity?.steering.hasPending ? "intake_and_plan" : END;
    }), { ends: ["await_author", "author_unit", "intake_and_plan", END] })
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
    .compile({ checkpointer })
    .withConfig({ recursionLimit: TURN_RECURSION_LIMIT });
}

export class StoryEngine {
  readonly #checkpointer: SqliteSaver;
  readonly graph: ReturnType<typeof compileTurnGraph>;
  readonly #running = new Set<string>();
  readonly #queues = new Map<string, SteeringQueue>();
  readonly #activities = new Map<string, TurnActivity>();

  constructor(options: StoryEngineOptions) {
    this.#checkpointer = SqliteSaver.fromConnString(options.checkpointPath);
    this.graph = compileTurnGraph(options, this.#checkpointer, this.#activities);
  }

  async #invoke(thread_id: string,
    input: typeof TurnInput.State | Command<unknown, Partial<typeof GraphState.State>, Destination>,
    cancel = false): Promise<TurnState> {
    let queue = this.#queues.get(thread_id);
    if (!queue) {
      queue = new SteeringQueue();
      this.#queues.set(thread_id, queue);
    }
    const activity = new TurnActivity(queue);
    if (cancel) activity.controller.abort();
    this.#activities.set(thread_id, activity);
    try {
      const config = { configurable: { thread_id }, durability: "sync" as const };
      let state = await this.graph.invoke(input, config);
      if (activity.controller.signal.aborted && state.pendingAuthorPrompt) {
        state = await this.graph.invoke(new Command({ resume: true }), config);
      }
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
      this.#queues.delete(thread_id);
      return await this.#invoke(thread_id, { turn: { ...parsed, storyRoot } });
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
    return this.#withPausedTurn(key, false, async () => {
      await this.#invoke(key, new Command({ resume: true }), true);
      return true;
    });
  }

  async #withPausedTurn<T>(thread_id: string, whenNotPaused: T,
    run: (prompt: AuthorPrompt | TurnPausePrompt) => Promise<T>): Promise<T> {
    if (this.#running.has(thread_id)) {
      throw new Error("A Turn is already running for this Thread or worktree.");
    }
    this.#running.add(thread_id);
    let storyRoot: string | null = null;
    try {
      const snapshot = await this.graph.getState({ configurable: { thread_id } });
      const prompt = snapshot.values?.pendingAuthorPrompt ?? null;
      if (!snapshot.next.includes("await_author") || !prompt || !snapshot.values?.storyRoot) {
        return whenNotPaused;
      }
      storyRoot = await realpath(snapshot.values.storyRoot);
      if (this.#running.has(storyRoot)) {
        storyRoot = null;
        throw new Error("A Turn is already running for this Thread or worktree.");
      }
      this.#running.add(storyRoot);
      return await run(prompt);
    } finally {
      this.#running.delete(thread_id);
      if (storyRoot) this.#running.delete(storyRoot);
    }
  }

  async resumeTurn(input: ResumeTurnInput): Promise<TurnState> {
    const { ownerId, threadId } = threadKeySchema.parse(input);
    const key = threadCheckpointKey(ownerId, threadId);
    const result = await this.#withPausedTurn<TurnState | null>(key, null, (prompt) => {
      const response = prompt.kind === "turn_pause"
        ? continueTurnSchema.parse(input.response ?? { kind: "continue" })
        : parseAuthorResponse(prompt, input.response);
      return this.#invoke(key, new Command({ resume: response }));
    });
    if (!result) throw new Error("Thread is not paused waiting for author input.");
    return result;
  }

  close(): void {
    if (this.#running.size) throw new Error("Cannot close StoryEngine while a Turn is running.");
    this.#checkpointer.db.close();
  }
}
