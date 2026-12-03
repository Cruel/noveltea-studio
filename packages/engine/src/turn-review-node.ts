import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { currentReviewObservations, isEvidencePath, isolatedKnowledgeGrant } from "./review-invalidation.js";
import type { InstalledSkillInventory } from "./skills.js";
import { Command, Send, type LangGraphRunnableConfig } from "@langchain/langgraph";
import { formatAuthorContext } from "./author-prompt.js";
import { createSubmitReviewTool, FINAL_REVIEW_LENSES, REVIEW_PROCEDURES, previousReviewFindings, activeReviewFindings, consolidatedRepairFindings, type ReviewFeedback, type ReviewLens } from "./editorial-review.js";
import { readDraftValidation, type ValidationFeedback } from "./draft-validation.js";
import { buildRoleMethodology } from "./pi-methodology.js";
import { openThreadWorktree } from "./thread-worktree.js";
import { createPiWorkspaceTools } from "./pi-tools.js";
import { addTokenBreakdowns, exhaustedLimit, remainingBudget, type BudgetLimit, type TurnBudget } from "./turn-budget.js";
import type { TurnActivity } from "./turn-controls.js";
import {
  createNodeContext, openReconciledWorktree, startWallTimer, usageAtBoundary,
  type createTurnRuntime, type Destination, type LensJob, type NodeContext,
} from "./turn-node-runtime.js";
import { emptyUsage, type GraphState, type LensResult, type ReviewerSession, type TurnState, type UnitDispatch } from "./turn-state.js";

const MAX_REVIEW_ROUNDS = 3;

export function needsEditorialReview(unit: UnitDispatch | undefined) {
  return !!unit && (unit.review !== "trivial" || !!unit.milestone || unit.skills.includes("nt-story-architecture"));
}

export function needsDraftEditorialReview(state: TurnState): boolean {
  // A new Foundation is substantive even if a planner mislabels it trivial.
  // The only exception is the exact draft already cleared before approval.
  if (!state.storyHasFoundation) return state.foundationEditorialClearedSha !== state.draftSha;
  return needsEditorialReview(state.activeUnits[0]);
}

function reviewTargetSha(state: TurnState): string {
  if (state.draftSha) return state.draftSha;
  if (state.activeUnits[0]?.reviewOnly) return state.commitSha;
  throw new Error("No staged Story to review.");
}

const finalReviewLenses = Object.keys(FINAL_REVIEW_LENSES) as ReviewLens[];

export function createReviewNode({
  activityFor, atBoundary, cancelAt, narrative, pauseAt, piWorkspace, reviewerRoleConfig, runPi, emit,
}: ReturnType<typeof createTurnRuntime>) {
  const readingWorktrees = new Map<string, { ready: Promise<{ rescueRef: string | null }>; readers: number }>();

  async function reviewIdentity(state: TurnState, context: NodeContext, inventory: InstalledSkillInventory, lens?: ReviewLens) {
    const unit = state.activeUnits[0]!;
    const skills = [inventory.get("nt-catalog"), inventory.get("nt-narrative-review")];
    const methodology = await buildRoleMethodology("reviewer", skills, lens ? REVIEW_PROCEDURES[lens] : undefined);
    const role = reviewerRoleConfig(context, lens);
    // Include on-demand methodology too: the reviewer may have read any of it.
    const hash = createHash("sha256").update(JSON.stringify([
      methodology.fullFingerprint, role, state.objective, unit.objective, unit.milestone,
      unit.review, unit.reviewOnly, unit.skills, state.authorResponses, state.turnBaseSha,
    ]));
    for (const path of [...new Set(inventory.list().flatMap(skill => skill.files))].sort()) {
      hash.update(path).update("\0").update(await readFile(path)).update("\0");
    }
    return { skills, methodology, contextFingerprint: role.model ? hash.digest("hex") : undefined };
  }

  async function retainPassingLenses(state: TurnState, context: NodeContext, validationFeedback: ValidationFeedback) {
    const retained = { ...(state as typeof GraphState.State).completedLenses };
    if (!state.reviewRound || state.reviewerFeedback.length !== finalReviewLenses.length) return retained;
    const target = reviewTargetSha(state);
    const report = validationFeedback.reviewEvidence;
    if (report?.revision !== target || report.report.exitCode !== 0 || report.report.diagnostics.length ||
      report.report.summary.protection.status !== "checked" || report.report.summary.protection.findings.length ||
      report.report.summary.authorization.status !== "unchanged") return retained;
    const candidates = finalReviewLenses.filter((lens, index) => !retained[lens] &&
      state.reviewerFeedback[index]?.verdict === "pass" && !state.reviewerFeedback[index]?.blockers.length &&
      state.reviewerSessionIds?.[lens]?.lastReviewedSha && state.reviewerSessionIds[lens]?.reviewContextFingerprint);
    if (!candidates.length) return retained;
    // Continuity remains responsible for validating a narrow knowledge repair.
    const continuity = state.reviewerFeedback[finalReviewLenses.indexOf("continuity")];
    const continuityPaths = new Set(activeReviewFindings(previousReviewFindings(continuity, "continuity", target)).flatMap(f => f.paths));
    const worktree = await openThreadWorktree(state.storyRoot);
    const { inventory } = await piWorkspace(state, "validation");
    const reasons = new Map<string, "unchanged-tree" | "isolated-knowledge-grant" | null>();
    for (const lens of candidates) {
      const prior = state.reviewerSessionIds[lens]!;
      try {
        const identity = await reviewIdentity(state, context, inventory, lens);
        if (prior.reviewContextFingerprint !== identity.contextFingerprint) continue;
        const source = prior.lastReviewedSha!;
        if (!reasons.has(source)) {
          const paths = await worktree.changedPaths(source, target);
          let reason: "unchanged-tree" | "isolated-knowledge-grant" | null = null;
          if (!paths.length) reason = "unchanged-tree";
          else if (continuity?.verdict === "revise" && !retained.continuity &&
            paths.every(path => continuityPaths.has(path)) &&
            isolatedKnowledgeGrant(await worktree.readMarkdownSnapshot(source), await worktree.readMarkdownSnapshot(target), paths))
            reason = "isolated-knowledge-grant";
          reasons.set(source, reason);
        }
        const reason = reasons.get(source);
        if (!reason || (reason === "isolated-knowledge-grant" && lens === "continuity")) continue;
        const feedback: ReviewFeedback = { ...state.reviewerFeedback[finalReviewLenses.indexOf(lens)]!,
          carriedForward: { fromRevision: source, toRevision: target, reason } };
        retained[lens] = feedback;
        emit(state, { type: "review_lens_completed", lens, feedback });
      } catch {
        // An unavailable dependency, missing Git object or changed methodology
        // means independent review is required, not an implicit pass.
      }
    }
    return retained;
  }

  async function runReviewer(state: TurnState, context: NodeContext, lens?: ReviewLens) {
    const unit = state.activeUnits[0];
    if (!unit) throw new Error("No Work unit to review.");
    const baseSha = unit.review === "final" ? state.turnBaseSha : state.commitSha;
    const targetSha = reviewTargetSha(state);
    const { workspace, inventory } = await piWorkspace(state, "reviewer", lens);
    const reviews: ReviewFeedback[] = [];
    const key = lens ?? "unit";
    const { skills, methodology, contextFingerprint } = await reviewIdentity(state, context, inventory, lens);
    const skillFingerprint = methodology.fullFingerprint;
    const previous = state.reviewerSessionIds?.[key];
    const session: ReviewerSession = previous?.skillFingerprint === skillFingerprint
      ? previous : { sessionId: `reviewer-${key}-${randomUUID()}`, lastReviewedSha: null, skillFingerprint };
    const priorSha = session.lastReviewedSha;
    const incrementalBaseSha = priorSha ?? undefined;
    const previousSha = previous?.lastReviewedSha;
    const changedPaths = previousSha
      ? await (await openThreadWorktree(state.storyRoot)).changedPaths(previousSha, targetSha)
      : [];
    const revisionNotice = previousSha
      ? `Previous reviewed SHA: ${previousSha}. Changed Story files (JSON paths): ${JSON.stringify(changedPaths)}. Earlier file snapshots in conversation history may be stale; re-read changed or otherwise affected records at the authoritative revision before relying on them.\n`
      : "";
    const lensLabel = lens ? `Lens: ${FINAL_REVIEW_LENSES[lens]}.\n` : "";
    const previousFeedback = state.reviewRound > 0 ? state.reviewerFeedback[lens ? finalReviewLenses.indexOf(lens) : 0] : undefined;
    const findings = previousReviewFindings(previousFeedback, key, previousSha ?? baseSha);
    const activeFindings = activeReviewFindings(findings);
    const priorFindingsNotice = `Previous unresolved findings (JSON): ${JSON.stringify(activeFindings)}\n`;
    const observedPaths = new Set<string>();
    const canObserve = !lens && unit.milestone?.stage === "composition";
    const trackedWorkspace = canObserve ? {
      ...workspace,
      read: async (params: Parameters<typeof workspace.read>[0]) => {
        const result = await workspace.read(params);
        if (params.scope !== "attachedSources" && isEvidencePath(result.path) &&
          !result.truncated && result.startLine === 1 && result.endLine >= result.totalLines)
          observedPaths.add(result.path);
        return result;
      },
    } : workspace;
    const submit = createSubmitReviewTool(review => reviews.push(review), {
      lens, revision: targetSha, round: state.reviewRound + 1, previous: findings,
      ...(canObserve ? { acceptObservation: (observation) => observation.paths.every(path => observedPaths.has(path)) } : {}),
    });
    const reviewTools = (incrementalBaseSha?: string) => [
      ...createPiWorkspaceTools(trackedWorkspace, { profile: "read-only", gitDiffRange: { baseSha, targetSha, incrementalBaseSha } }),
      submit,
    ];
    const foundationApproval = !state.storyHasFoundation && !state.approvedFoundationDraftSha
      ? "Foundation pre-approval review: assess whether this proposed Creative Direction is coherent and ready for author acceptance. Proposed/draft status is correct before approval. Resolve the requested Foundation scope and delegated decisions, but do not require downstream Character, Arc, Event or Content records. The host owns the subsequent approval gate.\n"
      : state.approvedFoundationDraftSha
      ? (state.approvedFoundationDraftSha === targetSha
        ? "Host-approved Foundation: the author approved this exact staged revision; status: approved is required and supersedes earlier instructions to keep the Foundation proposed. Do not request a downgrade or repeat approval merely because earlier instructions predate acceptance. Inspect for substantive defects normally.\n"
        : "The author approved an earlier Foundation revision. The host will require approval of any changed Foundation draft before commit; do not treat an earlier proposed-status instruction as overriding a subsequent approval.\n")
      : "";
    const validated = state.validationFeedback?.reviewEvidence;
    const nativeEvidence = validated?.revision === targetSha
      ? `Host native validation for exact target ${targetSha} (baseline ${validated.baseSha}; arguments ${JSON.stringify(validated.args)}): ${JSON.stringify(validated.report)}. Reuse this evidence; rerun only for additional scope or specific diagnostics. This is not an Editorial verdict.\n`
      : "";
    const compositionScope = unit.milestone?.stage === "composition"
      ? "This Work unit completes a playable Milestone, including its interactive progression and actual authored Content. Apply relevant continuity, player experience and narrative craft procedures together. Reconcile actual selected-route content and concrete interactions against that Milestone's duration and payoff; a structurally green readiness report or declared minutes is not evidence of sufficient narrative scope. Do not defer a material in-scope shortfall to final review.\n"
      : "";
    const receiptNotice = canObserve
      ? "On a pass, optionally submit compact observations for later independent reviews: specific local facts grouped by lens, with all supporting Story paths read completely in this round. No verdicts, unverified duration guarantees, or certification of future dependencies.\n"
      : "";
    const observations = lens && !priorSha
      ? (await currentReviewObservations(state.reviewEvidenceLedger ?? [], targetSha,
        (from, to) => openThreadWorktree(state.storyRoot).then(worktree => worktree.changedPaths(from, to)))).filter(receipt => receipt.lens === lens)
      : [];
    const priorObservationNotice = observations.length
      ? `Prior scoped-review observations (JSON; source bytes unchanged, not independent proof or a pass for this lens): ${JSON.stringify(observations)}. Use these as leads and avoid re-deriving routine local facts unless consequential or uncertain. Check cross-Milestone dependencies, changed or new evidence, and the complete Story independently; verify claims necessary for your verdict against actual sources.\n`
      : "";
    const retainedNotice = lens === "continuity" && Object.values((state as typeof GraphState.State).completedLenses ?? {}).some(
      feedback => feedback?.carriedForward?.reason === "isolated-knowledge-grant")
      ? "The host retained unrelated passing lenses only after proving an isolated additive knowledge change. Verify this repair against actual evidence, including its player-visible meaning and any cross-lens regressions; report material incidental defects.\n"
      : "";
    const verdictInstruction = retainedNotice + receiptNotice + nativeEvidence + foundationApproval + compositionScope + priorFindingsNotice + "Submit exactly one verdict with submit_review. Report only new distinct blockers with paths, concrete evidence and resolution conditions. Supply one disposition for every previous unresolved ID; do not repeat it as a new blocker. Verify each against current evidence, record unresolved if still present, and report new regressions separately. Put optional improvements in suggestions.";
    // The first pending plan entry is the active Work unit; the rest are deferred.
    const deferred = state.plan.filter(({ status }) => status === "pending").slice(1)
      .map(({ title, objective }) => ({ title, objective }));
    const fullPrompt = (lens
        ? `Review the entire Story independently using nt-narrative-review, restricted to your assigned lens. ${lensLabel}`
        : "Review the staged Work unit independently using nt-narrative-review.\n") +
        `Turn objective: ${state.objective}\n` +
        `Work unit: ${unit.objective}${unit.milestone ? `\nMilestone: ${unit.milestone.id}` : ""}${formatAuthorContext(state.authorResponses)}\n` +
        `Inspect git_diff for ${baseSha}..${targetSha}${lens ? " (start with statOnly: true; use path-scoped diffs for concrete gaps)" : ""}. Authoritative target Git SHA: ${targetSha}.\n` +
        revisionNotice + priorObservationNotice +
        (lens
          ? "Use noveltea_narrative context --kind review for whole-Story context, then inspect evidence relevant to your lens only. Do not repeat other lenses’ procedures; report significant incidental defects if encountered.\n"
          : `Remaining pending plan obligations (deferred): ${JSON.stringify(deferred)}\n` +
            "Evaluate the staged diff against this Work unit's deliverable. Select only relevant specialist review procedures, or a focused consistency check for a simple change. Inspect affected records and focused context as needed, rather than re-reading the whole Story. " +
            "Do not raise blockers solely because explicitly deferred downstream work is not yet complete.\n") +
        verdictInstruction;
    const prompt = priorSha
      ? lensLabel + `Editorial re-review, round ${state.reviewRound + 1}. Authoritative target Git SHA: ${targetSha}.\n` +
        revisionNotice +
        `Inspect git_diff (incremental by default) for ${priorSha}..${targetSha}. Reuse your earlier review; request scope: "full" only for a specific evidence gap that requires the original baseline, preferably with a file path. Verify previous findings and affected dependencies; investigate regressions within your scope.\n` +
        formatAuthorContext(state.authorResponses) + "\n" + verdictInstruction
      : fullPrompt;
    const completed = await runPi(state, context, {
      role: "reviewer", sessionId: session.sessionId,
      skills, methodology,
      tools: reviewTools(incrementalBaseSha),
      prompt,
      ...(priorSha ? { fullPromptFallback: fullPrompt, fullPromptFallbackTools: reviewTools() } : {}),
    }, lens);
    if (!completed) return { session };
    if (reviews.length !== 1) throw new Error("Reviewer must submit exactly one Editorial verdict.");
    if (lens) {
      if (context.activity) context.activity.liveReviewLenses[lens] = reviews[0]!;
      emit(state, { type: "review_lens_completed", lens, feedback: reviews[0]! });
    }
    return { feedback: reviews[0]!, session: { ...session, lastReviewedSha: targetSha, reviewContextFingerprint: contextFingerprint } };
  }

  function finishReview(state: TurnState, reviewerFeedback: ReviewFeedback[]): Partial<TurnState> {
    emit(state, { type: "review_completed", reviewRound: state.reviewRound + 1, feedback: reviewerFeedback });
    const unit = state.activeUnits[0]!;
    const update = { reviewerFeedback, reviewRound: state.reviewRound + 1 };
    const blockers = consolidatedRepairFindings(reviewerFeedback).map(f => f.summary);
    if (!blockers.length) return {
      ...update,
      ...(!state.storyHasFoundation && state.draftSha ? { foundationEditorialClearedSha: state.draftSha } : {}),
    };
    if (update.reviewRound >= MAX_REVIEW_ROUNDS) {
      // Only the first review-only round can run without a draft. Every
      // intervening repair snapshots its result, even if its tree is unchanged.
      if (!state.draftSha) throw new Error("Editorial escalation requires a staged repair draft.");
      return {
        ...update,
        pendingAuthorPrompt: {
          kind: "editorial_escalation",
          summary: !state.storyHasFoundation && state.requireFoundationApproval
            ? "Editorial review still reports blockers after three rounds. Accepting these findings as-is waives the remaining Editorial blockers; Foundation approval is still required."
            : "Editorial review still reports blockers after three rounds.",
          draftSha: state.draftSha,
          blockers,
        },
      };
    }
    return { ...update, activeUnits: [{ ...unit, draftStep: randomUUID() }] };
  }

  function reviewDestination(state: TurnState): Destination {
    if (state.pendingAuthorPrompt) return "await_author";
    if (state.reviewerFeedback.some(({ blockers }) => blockers.length)) return "author_unit";
    // Review the proposed Foundation first; only then show the approval card
    // or apply the explicitly delegated approval.
    if (!state.storyHasFoundation && state.approvedFoundationDraftSha !== state.draftSha) return "merge_and_validate";
    return "commit_checkpoint";
  }

  function unfinishedLenses(state: typeof GraphState.State) {
    return finalReviewLenses.filter((lens) => !state.completedLenses?.[lens]);
  }

  // A review-only Turn has no staged validation gate. Also recheck if the
  // host changed a draft during approval or the final lens needs the Turn baseline.
  async function reviewValidation(state: TurnState, context: NodeContext): Promise<ValidationFeedback> {
    const unit = state.activeUnits[0]!;
    const targetSha = reviewTargetSha(state);
    const baseSha = unit.review === "final" ? state.turnBaseSha : state.commitSha;
    const milestoneArgs = unit.review !== "final" && unit.milestone
      ? ["--stage", unit.milestone.stage, "--milestone", unit.milestone.id] : [];
    const args = ["--base", baseSha, "--readiness", ...milestoneArgs];
    const existing = state.validationFeedback?.reviewEvidence;
    if (existing?.revision === targetSha && existing.baseSha === baseSha &&
      JSON.stringify(existing.args) === JSON.stringify(args)) return state.validationFeedback!;
    await openReconciledWorktree(state, targetSha, context);
    const { workspace } = await piWorkspace(state, "validation");
    const result = await narrative(workspace, context, { subcommand: "validate", args }, 16 * 1024 * 1024);
    const { feedback, report } = readDraftValidation(result, baseSha, unit.review === "final" ? undefined : unit.milestone?.id);
    // Preserve the admission-gate result. Additional review evidence is not a
    // second consent or commit gate and can refer to the wider Turn baseline.
    return { ...(state.validationFeedback ?? feedback), reviewEvidence: { revision: targetSha, baseSha, args, report } };
  }

  const beginReview = atBoundary("independent_review", async (state, context) => {
    const targetSha = reviewTargetSha(state);
    if (state.activeUnits[0]?.review === "final") {
      const validationFeedback = await reviewValidation(state, context);
      const completedLenses = await retainPassingLenses(state, context, validationFeedback);
      if (context.activity) context.activity.liveReviewLenses = { ...completedLenses };
      const count = unfinishedLenses({ ...state, completedLenses }).length;
      const { maxModelCalls, maxTokens } = remainingBudget(state.budget, usageAtBoundary(context));
      if (maxModelCalls !== undefined && maxModelCalls < count) context.stoppedForBudget = "model_calls";
      else if (maxTokens !== undefined && maxTokens < count) context.stoppedForBudget = "tokens";
      if (context.stoppedForBudget) {
        return { validationFeedback, completedLenses };
      }
      // At least one unresolved lens is always evaluated during a repair round.
      if (count === 0) throw new Error("No remaining Editorial lens to review.");
      return { validationFeedback, completedLenses };
    }
    await openReconciledWorktree(state, targetSha, context);
    const validationFeedback = await reviewValidation(state, context);
    const { feedback, session } = await runReviewer({ ...state, validationFeedback }, context);
    return {
      validationFeedback,
      reviewerSessionIds: { ...state.reviewerSessionIds, unit: session },
      ...(feedback ? finishReview(state, [feedback]) : {}),
    };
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
    let reviewerSession: ReviewerSession | undefined;
    let rescueRef: string | null = null;
    try {
      rescueRef = (await worktree.ready).rescueRef;
      ({ feedback, session: reviewerSession } = await runReviewer(state, context, lens));
    } catch (error) {
      if (!activity?.controller.signal.aborted) throw error;
    } finally {
      clearTimeout(timer);
      if (--worktree.readers === 0) readingWorktrees.delete(state.storyRoot);
    }
    const result: LensResult = {
      lens, feedback, reviewerSession, usage: usageAtBoundary(context), stoppedForBudget: context.stoppedForBudget,
      ...(rescueRef ? { rescueRef } : {}),
    };
    return new Command({ goto: "independent_review", update: { lensResults: [result] } });
  }

  async function joinReviews(state: typeof GraphState.State, activity: TurnActivity<TurnState> | undefined) {
    const started = performance.now();
    const completedLenses = { ...state.completedLenses };
    const reviewerSessionIds = { ...state.reviewerSessionIds };
    const usage = { ...state.usage };
    let batchElapsed = 0;
    let stoppedForBudget: BudgetLimit | undefined;
    let rescueRef = state.rescueRef ?? null;
    for (const result of state.lensResults) {
      if (result.feedback) completedLenses[result.lens] = result.feedback;
      if (result.reviewerSession) reviewerSessionIds[result.lens] = result.reviewerSession;
      usage.calls += result.usage.calls;
      usage.tokenBreakdown = addTokenBreakdowns(usage, result.usage);
      usage.tokens += result.usage.tokens;
      usage.costUsd += result.usage.costUsd;
      batchElapsed = Math.max(batchElapsed, result.usage.elapsedMs);
      stoppedForBudget ??= result.stoppedForBudget;
      if (result.rescueRef) rescueRef = result.rescueRef;
    }
    usage.elapsedMs += batchElapsed;
    if (activity) activity.liveUsage = () => usage;
    let update: typeof GraphState.Update = {
      usage, completedLenses, reviewerSessionIds, lensResults: null, ...(rescueRef ? { rescueRef } : {}),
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
    if (activity?.pauseRequested && (next === "author_unit" || next === "commit_checkpoint" || next === "merge_and_validate")) {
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
