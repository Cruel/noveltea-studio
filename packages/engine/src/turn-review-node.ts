import { randomUUID } from "node:crypto";
import { Command, Send, type LangGraphRunnableConfig } from "@langchain/langgraph";
import { formatAuthorContext } from "./author-prompt.js";
import { createSubmitReviewTool, FINAL_REVIEW_LENSES, type ReviewFeedback, type ReviewLens } from "./editorial-review.js";
import { createPiWorkspaceTools } from "./pi-tools.js";
import { exhaustedLimit, remainingBudget, type BudgetLimit, type TurnBudget } from "./turn-budget.js";
import type { TurnActivity } from "./turn-controls.js";
import {
  createNodeContext, openReconciledWorktree, startWallTimer, usageAtBoundary,
  type createTurnRuntime, type Destination, type LensJob, type NodeContext,
} from "./turn-node-runtime.js";
import { emptyUsage, type GraphState, type LensResult, type TurnState, type UnitDispatch } from "./turn-state.js";

const MAX_REVIEW_ROUNDS = 3;

export function needsEditorialReview(unit: UnitDispatch | undefined) {
  return !!unit && (unit.review !== "trivial" || !!unit.milestone || unit.skills.includes("nt-story-architecture"));
}

function reviewTargetSha(state: TurnState): string {
  if (state.draftSha) return state.draftSha;
  if (state.activeUnits[0]?.reviewOnly) return state.commitSha;
  throw new Error("No staged Story to review.");
}

const finalReviewLenses = Object.keys(FINAL_REVIEW_LENSES) as ReviewLens[];

export function createReviewNode({
  activityFor, atBoundary, cancelAt, narrative, pauseAt, piWorkspace, runPi, emit,
}: ReturnType<typeof createTurnRuntime>) {
  const readingWorktrees = new Map<string, { ready: Promise<{ rescueRef: string | null }>; readers: number }>();

  async function runReviewer(state: TurnState, context: NodeContext, lens?: ReviewLens) {
    const unit = state.activeUnits[0];
    if (!unit) throw new Error("No Work unit to review.");
    const baseSha = unit.review === "final" ? state.turnBaseSha : state.commitSha;
    const targetSha = reviewTargetSha(state);
    const { workspace, inventory } = await piWorkspace(state, "reviewer", lens);
    const reviews: ReviewFeedback[] = [];
    // The first pending plan entry is the active Work unit; the rest are deferred.
    const deferred = state.plan.filter(({ status }) => status === "pending").slice(1)
      .map(({ title, objective }) => ({ title, objective }));
    const completed = await runPi(state, context, {
      role: "reviewer", sessionId: randomUUID(),
      skills: [inventory.get("nt-catalog"), inventory.get("nt-narrative-review")],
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
        `Inspect git_diff for ${baseSha}..${targetSha}.\n` +
        (lens
          ? "Use noveltea_narrative context --kind review for whole-Story context.\n"
          : `Remaining pending plan obligations (deferred): ${JSON.stringify(deferred)}\n` +
            "Evaluate the staged diff against this Work unit's deliverable. Inspect affected records and focused context as needed, rather than re-reading the whole Story. " +
            "Do not raise blockers solely because explicitly deferred downstream work is not yet complete.\n") +
        "Submit exactly one verdict with submit_review. Reserve blockers for defects that must be fixed before the Work unit is complete. " +
        "Put optional improvements in suggestions.",
    }, lens);
    if (!completed) return;
    if (reviews.length !== 1) throw new Error("Reviewer must submit exactly one Editorial verdict.");
    if (lens) {
      if (context.activity) context.activity.liveReviewLenses[lens] = reviews[0]!;
      emit(state, { type: "review_lens_completed", lens, feedback: reviews[0]! });
    }
    return reviews[0]!;
  }

  function finishReview(state: TurnState, reviewerFeedback: ReviewFeedback[]): Partial<TurnState> {
    emit(state, { type: "review_completed", reviewRound: state.reviewRound + 1, feedback: reviewerFeedback });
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
      if (context.activity) context.activity.liveReviewLenses = { ...state.completedLenses };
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
      const job: LensJob = { lens, baseUsage: state.usage, state: { ...state, budget, usage: emptyUsage } };
      return new Send("independent_review", job);
    });
  });

  async function reviewLens({ lens, state, baseUsage }: LensJob, activity: TurnActivity<TurnState> | undefined) {
    const targetSha = reviewTargetSha(state);
    if (activity && !activity.liveUsage && baseUsage) activity.liveUsage = () => baseUsage;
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
    if (activity) activity.liveUsage = () => usage;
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
    if (activity) {
      activity.liveReviewLenses = {};
      activity.liveState = { ...state, ...finished };
    }
    const next = reviewDestination({ ...state, ...finished });
    if (activity?.pauseRequested && (next === "author_unit" || next === "commit_checkpoint")) {
      return pauseAt(next, finished);
    }
    return new Command({ goto: next, update: finished });
  }

  return function independentReview(input: typeof GraphState.State | LensJob, config: LangGraphRunnableConfig) {
    const activity = activityFor(config);
    if ("lens" in input) return reviewLens(input, activity);
    if (input.lensResults?.length) return joinReviews(input, activity);
    return beginReview(input, config);
  };
}
