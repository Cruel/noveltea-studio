import { realpath } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { Command, END, START, Overwrite, StateGraph, isGraphInterrupt, type StateSnapshot, type BaseCheckpointSaver, type LangGraphRunnableConfig } from "@langchain/langgraph";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";
import { z } from "zod";
import {
  parseAuthorResponse,
  type AuthorExchange, type AuthorPrompt, type AuthorResponse, type AuthorResponseInput,
} from "./author-prompt.js";
import type { ValidationFeedback } from "./draft-validation.js";
import type { ReviewFeedback, ReviewLens } from "./editorial-review.js";
import type { PiRoleConfigs, PiRuntimeProvider, RoleProfiles } from "./pi-runtime.js";
import type { WorkspaceBackendFactory } from "./workspace-backend.js";
import { copyForkCheckpoint } from "./fork-checkpoint.js";
import { openThreadWorktree } from "./thread-worktree.js";
import { validTokenBreakdown, type TurnBudget, type TurnUsage } from "./turn-budget.js";
import {
  SteeringAccess, InMemorySteeringStore, TurnActivity, type SteeringStore, type Steering, type SteeringInput, type ThreadKey, type TurnPausePrompt,
} from "./turn-controls.js";
import {
  createSuppressedLangGraphCallbacks, traceTurnInvoke, type StoryEngineTracingOptions, type TracedTurnRequest,
} from "./tracing.js";
import { emitTurnEvent, type TurnEventListener, type TurnNode } from "./turn-events.js";
import { createTurnNodes } from "./turn-nodes.js";
import type { Destination, LensJob } from "./turn-node-runtime.js";
import { needsDraftEditorialReview } from "./turn-review-node.js";
import {
  continueTurnSchema, emptyUsage, GraphState, startTurnSchema, threadIdSchema, threadKeySchema, Turn, TurnInput,
  plannerReset, workUnitReset, type LensResult, type StartTurnInput, type PlanUnit, type TurnState, type UnitDispatch,
} from "./turn-state.js";

export type { StartTurnInput, PlanUnit, TurnState, UnitDispatch, LensResult } from "./turn-state.js";
export type { AuthorExchange, AuthorPrompt, AuthorResponse, AuthorResponseInput, ReviewFeedback };

// A Turn can run several Work units and their full repair loops in one invocation.
const TURN_RECURSION_LIMIT = 100;

export interface ResumeTurnInput extends ThreadKey {
  readonly response?: AuthorResponseInput | z.input<typeof continueTurnSchema>;
  readonly checkpointId?: string;
}

export function parseResumeResponse(prompt: AuthorPrompt | TurnPausePrompt | null, input: unknown) {
  if (prompt?.kind === "turn_pause") return continueTurnSchema.parse(input ?? { kind: "continue" });
  if (prompt) return parseAuthorResponse(prompt, input);
  if (input !== undefined) throw new Error("Thread is not waiting for an author response.");
  return undefined;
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
  readonly budget: TurnBudget;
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
  readonly assistantResponse?: string | null;
  readonly mode: "collaborative" | "autonomous";
  readonly checkpointId: string | null;
  readonly next: readonly string[];
  readonly commitSha: string;
  readonly draftSha: string | null;
  readonly plan: readonly PlanUnit[];
  readonly activeUnits: readonly (UnitDispatch & { draftStep: string })[];
  readonly activeNodes: readonly string[];
  readonly pendingAuthorPrompt: AuthorPrompt | TurnPausePrompt | null;
  readonly reviewerFeedback: readonly ReviewFeedback[];
  readonly reviewLensFeedback?: Readonly<Partial<Record<ReviewLens, ReviewFeedback>>>;
  readonly reviewRound: number;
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
    ...(usage?.tokenBreakdown ? { tokenBreakdown: validTokenBreakdown(usage.tokens ?? 0, usage.tokenBreakdown) } : {}),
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
    budget: { ...(values?.budget ?? {}) },
    usage: cloneUsage(values?.usage),
    cancelled: Boolean(values?.cancelled),
    rescueRef: values?.rescueRef ?? null,
  };
}

export interface StoryEngineOptions<TSteeringStore extends SteeringStore | undefined = SteeringStore | undefined> {
  readonly runtime: PiRuntimeProvider;
  readonly checkpointPath?: string;
  /** Caller owns the lifetime of an injected saver. */
  readonly checkpointer?: BaseCheckpointSaver;
  readonly roles?: PiRoleConfigs;
  readonly roleProfiles?: RoleProfiles;
  readonly resolveRoleProfiles?: (key: ThreadKey) => RoleProfiles | Promise<RoleProfiles>;
  readonly workspaceBackendFactory?: WorkspaceBackendFactory;
  readonly onEvent?: TurnEventListener;
  readonly steeringStore?: TSteeringStore;
  readonly skillsDir?: string;
  readonly novelteaBinary?: string;
  readonly tracing?: StoryEngineTracingOptions;
}

export type StudioGraphOptions = Omit<StoryEngineOptions, "checkpointPath"> & {
  readonly checkpointPath?: string;
};

function threadCheckpointKey(ownerId: string, threadId: string): string {
  return JSON.stringify([ownerId, threadId]);
}

function compileTurnGraph(options: StudioGraphOptions, checkpointer: BaseCheckpointSaver | undefined,
  activities: ReadonlyMap<string, TurnActivity<TurnState>>) {
  const { atBoundary, intakeAndPlan, awaitAuthor, authorUnit, mergeAndValidate, independentReview, commitCheckpoint } =
    createTurnNodes(options, activities);
  function observeNode<I extends typeof GraphState.State | LensJob, R>(
    node: TurnNode, run: (input: I, config: LangGraphRunnableConfig) => R,
  ) {
    return async (input: I, config: LangGraphRunnableConfig): Promise<Awaited<R>> => {
      const state = input as typeof GraphState.State;
      const key = "lens" in input ? (input as LensJob).state : state.turn ?? state;
      const lens = "lens" in input ? { lens: input.lens } : {};
      const emit = (outcome: "completed" | "interrupted" | "failed") =>
        emitTurnEvent(options.onEvent, key, { type: "node_completed", node, ...lens, outcome });
      const activity = activities.get(threadCheckpointKey(key.ownerId, key.threadId));
      const nodeKey = lens.lens ? node + ":" + lens.lens : node;
      activity?.activeNodes.add(nodeKey);
      emitTurnEvent(options.onEvent, key, { type: "node_started", node, ...lens });
      try {
        const result = await run(input, config);
        if (result instanceof Command && result.update && !Array.isArray(result.update)) {
          const prompt = (result.update as Partial<TurnState>).pendingAuthorPrompt;
          if (prompt) emitTurnEvent(options.onEvent, key, { type: "author_prompt_ready", prompt });
        }
        emit("completed");
        return result;
      } catch (error) {
        emit(isGraphInterrupt(error) ? "interrupted" : "failed");
        throw error;
      } finally {
        activity?.activeNodes.delete(nodeKey);
      }
    };
  }
  const suppressedCallbacks = !checkpointer ? createSuppressedLangGraphCallbacks(options.tracing) : undefined;
  return new StateGraph({ stateSchema: GraphState, input: TurnInput, output: Turn })
    .addNode("intake_and_plan", observeNode("intake_and_plan", atBoundary("intake_and_plan", intakeAndPlan, (state, _activity, _previous, context) => {
      if (state.pendingAuthorPrompt) return "await_author";
      if (state.activeUnits.length) return state.activeUnits[0]?.reviewOnly ? "independent_review" : "author_unit";
      return context.replanRequested ? "intake_and_plan" : END;
    })), { ends: ["await_author", "author_unit", "independent_review", "intake_and_plan", END] })
    .addNode("await_author", observeNode("await_author", awaitAuthor), {
      ends: ["intake_and_plan", "author_unit", "merge_and_validate", "independent_review", "commit_checkpoint", END],
    })
    .addNode("author_unit", observeNode("author_unit", atBoundary("author_unit", authorUnit,
      (state) => state.pendingAuthorPrompt ? "await_author" : "merge_and_validate")),
    { ends: ["await_author", "merge_and_validate", END] })
    .addNode("merge_and_validate", observeNode("merge_and_validate", atBoundary("merge_and_validate", mergeAndValidate,
      (state, _activity, previous) => {
        if (state.pendingAuthorPrompt) return "await_author";
        if (state.validationRetryCount > previous.validationRetryCount) return "author_unit";
        // Delegated approval creates a new host-authored metadata revision.
        if (!state.storyHasFoundation && state.draftSha !== previous.draftSha) return "merge_and_validate";
        return needsDraftEditorialReview(state) ? "independent_review" : "commit_checkpoint";
      })), { ends: ["await_author", "author_unit", "merge_and_validate", "independent_review", "commit_checkpoint", END] })
    .addNode("independent_review", observeNode("independent_review", independentReview),
      { ends: ["independent_review", "await_author", "author_unit", "merge_and_validate", "commit_checkpoint", END] })
    .addNode("commit_checkpoint", observeNode("commit_checkpoint", atBoundary("commit_checkpoint", commitCheckpoint, () => "intake_and_plan")),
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

export class StoryEngine<TSteeringStore extends SteeringStore | undefined = undefined> {
  readonly #checkpointer: BaseCheckpointSaver;
  readonly #ownedCheckpointer?: SqliteSaver;
  readonly #options: StoryEngineOptions;
  readonly graph: ReturnType<typeof compileTurnGraph>;
  readonly #running = new Set<string>();
  readonly #defaultSteeringStore?: InMemorySteeringStore;
  readonly #steeringStore: SteeringStore;
  readonly #activities = new Map<string, TurnActivity<TurnState>>();

  constructor(options: StoryEngineOptions<TSteeringStore>) {
    this.#options = options;
    this.#defaultSteeringStore = options.steeringStore ? undefined : new InMemorySteeringStore();
    this.#steeringStore = options.steeringStore ?? this.#defaultSteeringStore!;
    if (options.checkpointer && options.checkpointPath) throw new Error("Supply either checkpointer or checkpointPath, not both.");
    if (!options.checkpointer && !options.checkpointPath) throw new Error("A checkpointer or checkpointPath is required.");
    this.#ownedCheckpointer = options.checkpointer ? undefined : SqliteSaver.fromConnString(options.checkpointPath!);
    this.#checkpointer = options.checkpointer ?? this.#ownedCheckpointer!;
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

  async #settleSteering(thread_id: string, key: ThreadKey): Promise<void> {
    const latest = await this.graph.getState({ configurable: { thread_id } });
    await this.#steeringStore.settleDelivery(key, latest.values?.steeringDeliveryId ?? null);
  }

  async #invoke(thread_id: string,
    input: typeof TurnInput.State | Command<unknown, Partial<typeof GraphState.State>, Destination> | null,
    traceMeta: TracedTurnRequest,
    cancel = false,
    checkpoint_id?: string): Promise<TurnState> {
    const key = { ownerId: traceMeta.ownerId, threadId: traceMeta.threadId };
    const steering = new SteeringAccess(key, this.#steeringStore, this.#defaultSteeringStore);
    const activity = new TurnActivity<TurnState>(steering, traceMeta.kind !== "start",
      cancel ? undefined : await this.#options.resolveRoleProfiles?.(key));
    if (cancel) activity.controller.abort();
    this.#activities.set(thread_id, activity);
    emitTurnEvent(this.#options.onEvent, traceMeta, { type: "turn_started", kind: traceMeta.kind });
    try {
      await this.#settleSteering(thread_id, key);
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
      activity.accepting = false;
      await this.#settleSteering(thread_id, key);
      if (!state.pendingAuthorPrompt) this.#defaultSteeringStore?.clear(key);
      emitTurnEvent(this.#options.onEvent, traceMeta, {
        type: "turn_settled", status: state.cancelled ? "cancelled" : state.pendingAuthorPrompt ? "paused" : "completed",
      });
      return state;
    } catch (error) {
      activity.accepting = false;
      emitTurnEvent(this.#options.onEvent, traceMeta, { type: "turn_settled", status: "interrupted" });
      throw error;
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
      this.#defaultSteeringStore?.clear(parsed);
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

  queueSteering(input: SteeringInput): TSteeringStore extends SteeringStore ? Promise<Steering> : Steering {
    const { ownerId, threadId, message } = threadKeySchema.extend({ message: z.string().trim().min(1) }).parse(input);
    const key = threadCheckpointKey(ownerId, threadId);
    const activity = this.#activities.get(key);
    if (!activity?.accepting || activity.controller.signal.aborted) throw new Error("Thread has no active Turn.");
    return activity.steering.enqueue(message) as TSteeringStore extends SteeringStore ? Promise<Steering> : Steering;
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
      const awaitingAuthor = snapshot.next.includes("await_author");
      const prompt = snapshot.values?.pendingAuthorPrompt ?? null;
      if (awaitingAuthor && !prompt) return null;
      if (!awaitingAuthor && input.response !== undefined) {
        throw new Error("Thread is not waiting for an author response.");
      }
      const response = awaitingAuthor ? parseResumeResponse(prompt, input.response) : undefined;
      let resumeCheckpointId = checkpointId;
      if (checkpointId) {
        const latest = await this.graph.getState({ configurable: { thread_id: key } });
        if (latest.config?.configurable?.checkpoint_id !== checkpointId) {
          // Rewind creates a new execution lineage. Explicitly reschedule the
          // historical destination, without inheriting diverged Pi transcripts.
          await this.#settleSteering(key, { ownerId, threadId });
          const destinations = [...new Set(snapshot.next)];
          const lensResults = (snapshot.values.lensResults as LensResult[] | undefined) ?? [];
          const forked = await this.graph.updateState(snapshot.config, new Command({
            update: {
              ...plannerReset,
              writerSessionId: null,
              reviewerSessionIds: {},
              ...(lensResults.length ? {
                lensResults: new Overwrite(lensResults.map(({ reviewerSession: _session, ...result }) => result)),
              } : {}),
            },
            goto: destinations,
          }), awaitingAuthor ? "intake_and_plan" : "independent_review");
          resumeCheckpointId = forked.configurable?.checkpoint_id ?? checkpointId;
        }
      }
      return this.#invoke(key, awaitingAuthor ? new Command({ resume: response }) : null,
        traceMeta, false, resumeCheckpointId);
    });
    if (!result) {
      throw new Error(checkpointId
        ? `Checkpoint "${checkpointId}" is not resumable.`
        : "Thread is not paused waiting for author input.");
    }
    return result;
  }

  /** Delete only LangGraph execution history; Git and application records belong to callers. */
  async deleteThreadCheckpoints(input: ThreadKey): Promise<void> {
    const key = threadKeySchema.parse(input);
    const id = threadCheckpointKey(key.ownerId, key.threadId);
    if (this.#running.has(id)) throw new Error("A Turn is already running for this Thread.");
    this.#running.add(id);
    try {
      const latest = await this.graph.getState({ configurable: { thread_id: id } });
      if (latest.next.length) throw new Error("Settle or cancel the unfinished Turn first.");
      await this.#checkpointer.deleteThread(id);
      this.#defaultSteeringStore?.clear(key);
    } finally {
      this.#running.delete(id);
    }
  }

  /** Startup-only recovery: cross-check durable execution against the owner-scoped
   * attachment, settle steering, and retain Git state for idempotent node replay.
   * In particular, never undo a promotion that preceded its LangGraph write. */
  async recoverInterruptedThread(input: ThreadKey & { storyRoot: string; branchName: string }): Promise<void> {
    const key = threadKeySchema.parse(input);
    const id = threadCheckpointKey(key.ownerId, key.threadId);
    if (this.#running.has(id)) throw new Error("Cannot recover a live Thread.");
    const inspection = await this.inspectThread({ ...key, historyLimit: 1 });
    if (inspection?.status !== "interrupted") return;
    const storyRoot = await realpath(input.storyRoot);
    if (await realpath(inspection.storyRoot) !== storyRoot ||
        inspection.branchRef !== "refs/heads/" + input.branchName) {
      throw new Error("Interrupted Thread checkpoint attachment mismatch.");
    }
    const worktree = await openThreadWorktree(storyRoot);
    const actual = await worktree.head();
    if (actual.branchRef !== inspection.branchRef) throw new Error("Interrupted Thread branch mismatch.");
    await worktree.verifyCommit(inspection.commitSha);
    if (inspection.draftSha) await worktree.verifyCommit(inspection.draftSha);
    // Replaying the pending node restores/rescues dirty edits and reconciles
    // Git promotion atomically. Do not rewind the branch at worker startup.
    await this.#settleSteering(id, key);
  }

  /** Lightweight current-state inspection for catalog views. No history,
   * transcript, steering, worktree or model access is needed. */
  async inspectThreadStatus(input: ThreadKey): Promise<{
    status: ThreadStatus;
    promptKind: (AuthorPrompt | TurnPausePrompt)["kind"] | null;
  } | null> {
    const parsed = threadKeySchema.parse(input);
    const key = threadCheckpointKey(parsed.ownerId, parsed.threadId);
    const latest = await this.graph.getState({ configurable: { thread_id: key } });
    const active = this.#running.has(key) || this.#activities.has(key);
    if (!active && !latest.values?.commitSha && !(latest.next.length && latest.values?.turn)) return null;
    const prompt = latest.values?.pendingAuthorPrompt as AuthorPrompt | TurnPausePrompt | null | undefined;
    const status = resolveThreadStatus(active, latest.next, prompt, Boolean(latest.values?.cancelled));
    return { status, promptKind: status === "paused" ? prompt?.kind ?? null : null };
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
        assistantResponse: null,
        ...plannerReset, ...workUnitReset,
        reviewerFeedback: [],
        reviewEvidenceLedger: [],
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
    const durable = latest.values as typeof GraphState.State;
    const sameReview = durable?.activeUnits?.[0]?.draftStep === sourceState.activeUnits[0]?.draftStep &&
      durable?.reviewRound === sourceState.reviewRound;
    const reviewLensFeedback = sourceState.activeUnits[0]?.review === "final"
      ? { ...(sameReview ? durable.completedLenses : {}),
          ...Object.fromEntries((sameReview ? durable.lensResults ?? [] : []).flatMap(result => result.feedback ? [[result.lens, result.feedback]] : [])),
          ...liveActivity?.liveReviewLenses }
      : {};
    const usage = liveActivity?.liveUsage ? liveActivity.liveUsage() : cloneUsage(sourceState.usage);
    const pendingSteering = await (liveActivity?.steering.pending() ??
      this.#steeringStore.listPending({ ownerId: parsed.ownerId, threadId: parsed.threadId }));
    return {
      ownerId: sourceState.ownerId,
      threadId: sourceState.threadId,
      status,
      storyRoot: sourceState.storyRoot,
      branchRef: sourceState.branchRef,
      objective: sourceState.objective,
      assistantResponse: status === "completed" ? sourceState.assistantResponse ?? null : null,
      mode: sourceState.mode,
      checkpointId: latest.config?.configurable?.checkpoint_id ?? null,
      next: [...latest.next],
      commitSha: sourceState.commitSha,
      draftSha: sourceState.draftSha ?? null,
      plan: cloneUnits(sourceState.plan ?? []),
      activeUnits: cloneUnits(sourceState.activeUnits ?? []),
      activeNodes: [...(liveActivity?.activeNodes ?? [])],
      pendingAuthorPrompt: sourceState.pendingAuthorPrompt ? structuredClone(sourceState.pendingAuthorPrompt) : null,
      reviewRound: sourceState.reviewRound ?? 0,
      reviewerFeedback: (sourceState.reviewerFeedback ?? []).map((review) => ({
        ...review,
        blockers: [...review.blockers],
        suggestions: [...review.suggestions],
        ...(review.findings ? { findings: structuredClone(review.findings) } : {}),
      })),
      reviewLensFeedback: structuredClone(reviewLensFeedback),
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

  async forkThread(input: ForkThreadInput, admit?: (revision: { commitSha: string; draftSha: string | null }, phase: "before" | "after") => Promise<void>): Promise<ThreadForkResult> {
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
        beforeCheckout: admit ? revision => admit(revision, "before") : undefined,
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
        // Recheck actual storage before a durable checkpoint exists; the
        // same rollback path removes a fork that exceeded its estimate.
        await admit?.(forked, "after");
        await copyForkCheckpoint(this.#checkpointer, targetKey, parsed.targetThreadId, selected, sourceTuple, forked);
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
    this.#ownedCheckpointer?.db.close();
  }
}
