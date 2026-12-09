import { realpath } from "node:fs/promises";
import { Command, END, type LangGraphRunnableConfig, type Send } from "@langchain/langgraph";
import type { ReviewLens } from "./editorial-review.js";
import { requiredSandboxFactory } from "./docker-workspace-backend.js";
import { createLocalWorkspaceBackend } from "./local-workspace-backend.js";
import type { NovelteaNarrativeRequest } from "./noveltea-narrative.js";
import type { PiRunRequest, PiRunResult, RoleScope } from "./pi-runtime.js";
import { authorRoleScope, resolveRoleProfile } from "./role-profiles.js";
import type { WorkspaceBackendContext, WorkspaceToolBackend } from "./workspace-backend.js";
import { resolveInstalledSkills } from "./skills.js";
import type { StudioGraphOptions } from "./story-engine.js";
import { openThreadWorktree } from "./thread-worktree.js";
import { addTokenBreakdowns, exhaustedLimit, remainingBudget, validTokenBreakdown, type BudgetLimit, type TurnUsage } from "./turn-budget.js";
import type { TurnActivity, TurnPausePrompt } from "./turn-controls.js";
import {
  emptyUsage, startTurnSchema, plannerReset, workUnitReset, type GraphState, type StartTurnInput, type TurnState, type WorkNode,
} from "./turn-state.js";
import { emitTurnEvent, type TurnEventPayload } from "./turn-events.js";
import { tracePiRun } from "./tracing.js";

export type Destination = WorkNode | "await_author" | typeof END;

export interface LensJob {
  state: TurnState;
  lens: ReviewLens;
  baseUsage?: TurnUsage;
}

export interface NodeContext {
  readonly activity?: TurnActivity<TurnState>;
  readonly started: number;
  readonly signal: AbortSignal;
  readonly wallDeadline: AbortSignal;
  usage: TurnUsage;
  stoppedForBudget?: BudgetLimit;
  replanRequested?: boolean;
  plannerInvalidated?: boolean;
  rescueRef?: string | null;
}

export function usageAtBoundary(context: NodeContext): TurnUsage {
  return { ...context.usage, elapsedMs: context.usage.elapsedMs + performance.now() - context.started };
}

export function createNodeContext(activity: TurnActivity<TurnState> | undefined, started: number, usage: TurnUsage) {
  const deadline = new AbortController();
  const cancel = activity?.controller.signal;
  const context: NodeContext = {
    activity, started, usage: { ...usage, costUsd: usage.costUsd ?? 0 },
    wallDeadline: deadline.signal,
    signal: cancel ? AbortSignal.any([cancel, deadline.signal]) : deadline.signal,
  };
  return { context, deadline };
}

export function startWallTimer(deadline: AbortController, wallTime: number | undefined) {
  // Longer ceilings still apply at boundaries due to Node's signed 32-bit timer delay.
  return wallTime !== undefined && wallTime <= 2_147_483_647
    ? setTimeout(() => deadline.abort(), Math.ceil(wallTime))
    : undefined;
}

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
    pendingAuthorPrompt: null, authorResponses: [], assistantResponse: null,
    ...plannerReset, ...workUnitReset, reviewerFeedback: [], reviewEvidenceLedger: [], validationFeedback: null,
    usage: emptyUsage,
    cancelled: false, rescueRef,
  };
}

export async function openReconciledWorktree(state: TurnState, expectedSha: string, context?: NodeContext) {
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

export function createTurnRuntime(
  options: StudioGraphOptions,
  activities: ReadonlyMap<string, TurnActivity<TurnState>>,
) {
  // Resolve once at graph construction: required sandbox configuration fails
  // closed before a Turn starts, and every node uses the same factory.
  const workspaceBackendFactory = requiredSandboxFactory() ?? options.workspaceBackendFactory ?? createLocalWorkspaceBackend;
  function emit(state: TurnState, event: TurnEventPayload) {
    emitTurnEvent(options.onEvent, state, event);
  }

  async function emitSnapshot(state: TurnState, worktree: Awaited<ReturnType<typeof openThreadWorktree>>,
    type: "draft_snapshotted" | "checkpoint_committed", sha: string) {
    const activity = activities.get(JSON.stringify([state.ownerId, state.threadId]));
    if (activity) {
      activity.liveState = { ...state, ...(type === "draft_snapshotted"
        ? { draftSha: sha } : { commitSha: sha, draftSha: null }) };
    }
    if (!options.onEvent) return;
    // The Git operation has already succeeded. Observability must not invalidate it.
    try {
      const changedPaths = await worktree.changedPaths(state.commitSha, sha);
      emit(state, type === "draft_snapshotted" ? { type, draftSha: sha, changedPaths }
        : { type, commitSha: sha, changedPaths });
    } catch {
      // A transient Git read failure should not interrupt the Turn.
    }
  }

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
    await worktree.releaseDrafts(state.draftRefs, state.draftSha);
    return new Command({
      goto: END,
      update: {
        budget: state.budget ?? {}, usage: { ...state.usage, costUsd: state.usage.costUsd ?? 0 },
        ...update, rescueRef, cancelled: true, continueAt: null, pendingAuthorPrompt: null,
        activeUnits: [], draftSha: null, draftRefs: [], writerSessionId: null, reviewerSessionIds: {}, completedLenses: {}, lensResults: null,
      },
    });
  }

  function atBoundary(
    name: WorkNode,
    run: (state: typeof GraphState.State, context: NodeContext) => Promise<Partial<typeof GraphState.State> | undefined>,
    route: (state: typeof GraphState.State, activity: TurnActivity<TurnState> | undefined, previous: TurnState,
      context: NodeContext) => Destination | Send<"independent_review", LensJob>[],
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
        ...(context.plannerInvalidated ? plannerReset : {}),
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
      let result: Partial<typeof GraphState.State> | undefined;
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
        ...initial, ...(context.plannerInvalidated ? plannerReset : {}), ...result, usage: usageAtBoundary(context),
      };
      const updated = { ...state, ...update };
      if (activity) {
        activity.liveState = updated;
        activity.liveUsage = () => updated.usage;
      }
      if (cancel?.aborted) return cancelAt(updated, update);
      if (context.stoppedForBudget) return pauseAt(name, update, context.stoppedForBudget);
      const next = route(updated, activity, state, context);
      if (activity?.pauseRequested && next !== "await_author" && next !== END) {
        return pauseAt(Array.isArray(next) ? name : next, update);
      }
      if (activity && next === END) activity.accepting = false;
      return new Command({ goto: next, update });
    };
  }

  async function piWorkspace(state: TurnState, step: WorkspaceBackendContext["step"], lens?: ReviewLens) {
    const inventory = await resolveInstalledSkills({ skillsDir: options.skillsDir });
    const workspace = await workspaceBackendFactory({
      ownerId: state.ownerId, threadId: state.threadId, step,
      unit: state.activeUnits[0], lens,
      storyRoot: state.storyRoot,
      installedSkills: inventory,
      novelteaBinary: options.novelteaBinary,
    });
    return { workspace, inventory };
  }

  function reviewerRoleConfig(context: NodeContext, lens?: ReviewLens) {
    return resolveRoleProfile(lens ? `reviewer:${lens}` : "reviewer", context.activity?.roleProfiles ?? options.roleProfiles, options.roles);
  }

  async function runPi(state: TurnState, context: NodeContext,
    request: Omit<PiRunRequest, "ownerId" | "threadId" | "roleConfig" | "roles" | "extensions" | "signal" | "remainingBudget">,
    lens?: ReviewLens) {
    const cancel = context.activity?.controller.signal;
    cancel?.throwIfAborted();
    const remaining = remainingBudget(state.budget, usageAtBoundary(context));
    context.stoppedForBudget = exhaustedLimit(remaining);
    if (context.stoppedForBudget) return false;

    const { signal } = context;
    const profiles = context.activity?.roleProfiles ?? options.roleProfiles;
    const roleScope: RoleScope = request.role === "author"
      ? authorRoleScope((state.activeUnits[0]?.skills ?? []).filter((name) => request.skills.some((skill) => skill.name === name)), profiles)
      : request.role === "reviewer" && lens ? `reviewer:${lens}` : request.role;
    const roleConfig = resolveRoleProfile(roleScope, profiles, options.roles);
    const piStarted = performance.now();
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
          ...(options.roles ? { roles: options.roles } : {}),
          ...(profiles ? {
            roleScope,
            roles: {
              planner: resolveRoleProfile("planner", profiles, options.roles),
              author: resolveRoleProfile("author", profiles, options.roles),
              reviewer: resolveRoleProfile("reviewer", profiles, options.roles),
            },
          } : {}),
          extensions,
          signal,
          remainingBudget: remaining,
        }),
      );
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    const delta = {
      calls: result?.calls ?? 1, tokens: result?.tokens ?? 0, costUsd: result?.costUsd ?? 0,
      tokenBreakdown: validTokenBreakdown(result?.tokens ?? 0, result?.tokenBreakdown),
      elapsedMs: performance.now() - piStarted,
    };
    context.usage = {
      ...context.usage,
      calls: context.usage.calls + delta.calls,
      tokens: context.usage.tokens + delta.tokens,
      tokenBreakdown: addTokenBreakdowns(context.usage, delta),
      costUsd: context.usage.costUsd + delta.costUsd,
    };
    // Parallel review lenses have independent budget contexts. Aggregate their
    // completed calls into the shared live inspection before publishing totals.
    const activity = context.activity;
    if (lens && activity) {
      const previous = activity.liveUsage ?? (() => state.usage);
      const base = previous();
      const total = { ...base, calls: base.calls + delta.calls,
        tokens: base.tokens + delta.tokens, tokenBreakdown: addTokenBreakdowns(base, delta), costUsd: base.costUsd + delta.costUsd };
      activity.liveUsage = () => total;
    }
    emit(state, { type: "usage_updated", delta, total: activity?.liveUsage?.() ?? usageAtBoundary(context) });
    cancel?.throwIfAborted();
    if (!signal.aborted && result && remaining.maxCostUsd !== undefined && result.costUsd === undefined) {
      throw new Error("PiRuntimeProvider must report costUsd when the Turn has a cost ceiling.");
    }
    context.stoppedForBudget = context.wallDeadline.aborted ? "wall_time" : result?.stoppedForBudget;
    return !context.stoppedForBudget;
  }

  async function narrative(workspace: WorkspaceToolBackend, context: NodeContext,
    request: NovelteaNarrativeRequest, maxOutputBytes?: number) {
    try {
      return await workspace.novelteaNarrative(request, { signal: context.signal, maxOutputBytes });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ABORT_ERR") context.signal.throwIfAborted();
      throw error;
    }
  }

  return { activityFor, atBoundary, cancelAt, narrative, pauseAt, piWorkspace, reviewerRoleConfig, runPi, emit, emitSnapshot };
}
