import { consolidatedRepairFindings } from "./editorial-review.js";
import { createHash, randomUUID } from "node:crypto";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Command, END, interrupt, type LangGraphRunnableConfig } from "@langchain/langgraph";
import { z } from "zod";
import {
  createAskAuthorTool, formatAuthorContext, parseAuthorResponse, responseSchemaForPrompt,
  type AuthorPrompt, type QuestionSetPrompt,
} from "./author-prompt.js";
import { readDraftValidation, type ValidationFeedback } from "./draft-validation.js";
import { inspectFoundationRecord, inspectValidationSummary, stageApprovedFoundation } from "./foundation.js";
import type { NovelteaNarrativeResult } from "./noveltea-narrative.js";
import { buildRoleMethodology } from "./pi-methodology.js";
import { createPiWorkspaceTools } from "./pi-tools.js";
import type { NovelTeaSkillName } from "./skills.js";
import type { StudioGraphOptions } from "./story-engine.js";
import { openThreadWorktree } from "./thread-worktree.js";
import { InMemorySteeringStore, SteeringAccess, type TurnActivity } from "./turn-controls.js";
import { createTurnRuntime, openReconciledWorktree, type NodeContext } from "./turn-node-runtime.js";
import { createReviewNode, needsDraftEditorialReview } from "./turn-review-node.js";
import {
  continueTurnSchema, MAX_UNIT_TITLE_LENGTH, unitSchema, workUnitReset,
  type GraphState, type PlanUnit, type TurnState, type UnitDispatch,
} from "./turn-state.js";

const MAX_VALIDATION_RETRIES = 3;

function unitCommitMessage({ title, objective }: UnitDispatch): string {
  const firstLine = objective.split(/\r?\n|\r/, 1)[0]!.trim();
  const characters = Array.from(firstLine);
  let fallback = firstLine;
  if (characters.length > MAX_UNIT_TITLE_LENGTH) {
    const maxPrefix = MAX_UNIT_TITLE_LENGTH - 3;
    const prefix = characters.slice(0, maxPrefix).join("");
    const nextChar = characters[maxPrefix];
    const trimmed = nextChar !== undefined && /\s/.test(nextChar)
      ? prefix.trimEnd()
      : (prefix.replace(/\s+\S*$/, "") || prefix).trimEnd();
    fallback = `${trimmed}...`;
  }
  const subject = title ?? fallback;
  return subject === objective.trim() ? subject : `${subject}\n\n${objective}`;
}

function summarizeCommittedUnit(unit: PlanUnit) {
  return {
    title: unit.title ?? unitCommitMessage(unit).split("\n", 1)[0],
    ...(unit.review ? { review: unit.review } : {}),
    ...(unit.reviewOnly ? { reviewOnly: unit.reviewOnly } : {}),
    ...(unit.milestone ? { milestone: unit.milestone } : {}),
    status: unit.status,
  };
}

function compactGapList(list: { total?: number; truncated?: boolean; items?: Array<Record<string, unknown>> } | undefined) {
  if (!list) return undefined;
  const items = Array.isArray(list.items) ? list.items : [];
  const byCode: Record<string, number> = {};
  for (const item of items) {
    const code = typeof item.code === "string" ? item.code : "other";
    byCode[code] = (byCode[code] ?? 0) + 1;
  }
  return {
    total: typeof list.total === "number" ? list.total : items.length,
    ...(list.truncated ? { truncated: true } : {}),
    ...(Object.keys(byCode).length ? { byCode } : {}),
    ...(items.length ? {
      sample: items.slice(0, 6).map((item) => ({
        ...(typeof item.code === "string" ? { code: item.code } : {}),
        ...(typeof item.requiredBy === "string" ? { requiredBy: item.requiredBy } : {}),
        ...(typeof item.subjectId === "string" ? { subjectId: item.subjectId } : {}),
        ...(typeof item.id === "string" ? { id: item.id } : {}),
        ...(typeof item.path === "string" ? { path: item.path } : {}),
      })),
    } : {}),
  };
}

function formatPlannerReadiness(readiness: NovelteaNarrativeResult): string {
  if (readiness.truncated) return readiness.output;
  try {
    const parsed = JSON.parse(readiness.stdout) as {
      exitCode?: number;
      diagnostics?: Array<Record<string, unknown>>;
      summary?: {
        recordCount?: number;
        coverage?: { minimumProgress?: unknown; statusCounts?: unknown; search?: unknown };
        readiness?: {
          stage?: string;
          view?: string;
          wholeStoryMinima?: unknown;
          wholeStoryFocus?: {
            minimum?: string;
            blockingGaps?: { total?: number; truncated?: boolean; items?: Array<Record<string, unknown>> };
          };
          clusters?: Array<{ id?: string; minimum?: string; blockingGaps?: { total?: number } }>;
          outstanding?: { total?: number; truncated?: boolean; items?: Array<Record<string, unknown>> };
        };
      };
    };
    const summary = parsed?.summary;
    const r = summary?.readiness;
    if (!parsed || typeof parsed !== "object" || !summary || !r) return readiness.output;
    const diagnostics = Array.isArray(parsed.diagnostics) ? parsed.diagnostics : [];
    return JSON.stringify({
      exitCode: parsed.exitCode ?? readiness.exitCode,
      diagnostics: diagnostics.slice(0, 12),
      ...(diagnostics.length > 12 ? { diagnosticsTotal: diagnostics.length } : {}),
      recordCount: summary.recordCount,
      ...(summary.coverage ? { coverage: { minimumProgress: summary.coverage.minimumProgress, statusCounts: summary.coverage.statusCounts } } : {}),
      readiness: {
        stage: r.stage,
        view: r.view,
        wholeStoryMinima: r.wholeStoryMinima,
        ...(r.wholeStoryFocus ? {
          focusMinimum: r.wholeStoryFocus.minimum,
          blockingGaps: compactGapList(r.wholeStoryFocus.blockingGaps),
        } : {}),
        ...(r.clusters?.length ? { clusters: r.clusters.map((c) => ({ id: c.id, minimum: c.minimum, blockingGaps: c.blockingGaps?.total ?? 0 })) } : {}),
        ...(r.outstanding?.total ? { outstanding: compactGapList(r.outstanding) } : {}),
      },
    });
  } catch {
    return readiness.output;
  }
}

type LeadDecision =
  | { kind: "ask_author"; prompt: QuestionSetPrompt }
  | { kind: "dispatch_units"; units: UnitDispatch[] }
  | { kind: "complete_turn"; response: string };

function leadTools(choose: (decision: LeadDecision) => void, hasDraft: boolean): ToolDefinition[] {
  function control<T extends z.ZodObject>(name: "dispatch_units" | "complete_turn", description: string, schema: T,
    toDecision: (input: z.infer<T>) => LeadDecision): ToolDefinition {
    return {
      name, label: name, description,
      parameters: z.toJSONSchema(schema) as unknown as ToolDefinition["parameters"],
      async execute(_id, args) {
        choose(toDecision(schema.parse(args)));
        return { content: [{ type: "text", text: "Decision recorded." }], details: undefined, terminate: true };
      },
    };
  }
  return [
    createAskAuthorTool((prompt) => { choose({ kind: "ask_author", prompt }); }),
    control("dispatch_units", "Propose an ordered plan and dispatch its first Work unit. " +
      "Give each Work unit a concise title for its Git checkpoint and a detailed objective. " +
      "For a full-Story objective, prefer one cohesive playable Milestone Work unit (interactive progression plus authored player-facing Content, readiness stage: composition; include nt-event-design and nt-narrative-composition). Split only for a concrete dependency, oversized scope, or explicit narrower objective; do not defer all prose until after all interactive work. For a Milestone-scoped Work unit, specify the ID of an actual Milestone record and its native readiness stage. Omit milestone for a Foundation-only Work unit; never invent a synthetic Milestone ID for a phase. Omit milestone for a focused edit that does not aim to complete the entire Milestone. " +
      "Use review: trivial only for mechanical edits such as a minor typo fix. Substantive work defaults to Editorial review. " +
      "Use review: final for the final holistic Work unit when completing a full Story. Set reviewOnly: true explicitly only when no edits are needed and no draft is staged. Omit it for substantive authoring, including a final playable Milestone; supply skills for any repairs requested by reviewers. " +
      "The remaining units can be revised at the next checkpoint.",
      z.object({ units: z.array(unitSchema).min(1) }), ({ units }) => {
        if (units.some((unit) => unit.reviewOnly && unit.review !== "final")) {
          throw new Error("reviewOnly requires review: final.");
        }
        if (hasDraft && units[0]?.reviewOnly) {
          throw new Error("A staged draft must be resolved through authoring and validation before read-only final review.");
        }
        if (units.some(unit => unit.reviewOnly && unit.milestone)) {
          throw new Error("reviewOnly is for a completed Story, not a Milestone authoring assignment. Omit reviewOnly to author and review the Milestone.");
        }
        return { kind: "dispatch_units", units };
      }),
    control("complete_turn", "Finish when the Turn objective is met, including answering an informational question without edits. " +
      "Return the actual author-facing Markdown answer or completion summary, grounded in the Story and verified results. " +
      "For a full-Story objective, first dispatch and complete a holistic Work unit with review: final.",
      z.object({ response: z.string().trim().min(1).max(32_000) }),
      ({ response }) => ({ kind: "complete_turn", response })),
  ];
}

export function createTurnNodes(
  options: StudioGraphOptions,
  activities: ReadonlyMap<string, TurnActivity<TurnState>>,
) {
  const runtime = createTurnRuntime(options, activities);
  const { activityFor, atBoundary, cancelAt, narrative, piWorkspace, runPi, emit, emitSnapshot } = runtime;
  const independentReview = createReviewNode(runtime);

  function draftRef(state: TurnState, step: string) {
    return `refs/noveltea/drafts/${state.threadId}/${step}`;
  }

  function needsFoundationApproval(state: TurnState) {
    return !state.storyHasFoundation && state.requireFoundationApproval &&
      state.approvedFoundationDraftSha !== state.draftSha;
  }

  async function planAtBoundary(state: TurnState, context: NodeContext,
    steering: readonly string[], steeringAccess: SteeringAccess): Promise<Partial<TurnState> | undefined> {
    const { worktree } = await openReconciledWorktree(state, state.draftSha ?? state.commitSha, context);
    const { workspace, inventory } = await piWorkspace(state, "planner");
    const readiness = await narrative(workspace, context, { subcommand: "validate", args: ["--readiness"] });
    const storyHasFoundation = state.storyHasFoundation ||
      (!state.draftSha && inspectValidationSummary(readiness.stdout).hasCreativeDirection);
    const plannerSkills: NovelTeaSkillName[] = ["nt-catalog", "nt-story-orchestrate"];
    if (!storyHasFoundation) plannerSkills.push("nt-story-discovery");
    const skills = plannerSkills.sort().map(name => inventory.get(name));
    const methodology = await buildRoleMethodology("planner", skills);
    const fingerprint = methodology.fullFingerprint;
    const previous = state.plannerSessionId && state.plannerContext?.fingerprint === fingerprint
      ? state.plannerContext : null;
    if (state.plannerSessionId && !previous) context.plannerInvalidated = true;
    const plannerSessionId = previous ? state.plannerSessionId! : randomUUID();
    const boundaryId = randomUUID();
    const committed = state.plan.filter(unit => unit.status === "committed");
    const feedback = { validation: state.validationFeedback ? { ...state.validationFeedback, reviewEvidence: undefined } : null, editorial: state.reviewerFeedback.map(({ observations: _observations, ...review }) => review) };
    const feedbackFingerprint = createHash("sha256").update(JSON.stringify(feedback)).digest("hex");
    const decisions: LeadDecision[] = [];
    const stagedContext = state.draftSha ? `\nStaged draftSha: ${state.draftSha}` : "";
    const isEscalationAccept = (exchange: TurnState["authorResponses"][number] | undefined) =>
      (exchange?.response.kind === "editorial_escalation" || exchange?.response.kind === "validation_escalation") &&
      exchange.response.decision === "accept";
    const newAuthorResponses = previous ? state.authorResponses.slice(previous.authorResponseCount) : state.authorResponses;
    const hasUnresolvedFeedback = state.reviewerFeedback.some((review) => review.blockers.length > 0) ||
      Boolean(state.validationFeedback &&
        (state.validationFeedback.diagnostics.length || state.validationFeedback.protectionUnverified ||
          state.validationFeedback.milestoneReadiness?.minimum === "needs-work"));
    const acceptedEscalation = !state.draftSha && hasUnresolvedFeedback &&
      (previous ? newAuthorResponses.some(isEscalationAccept) : isEscalationAccept(state.authorResponses.at(-1)));
    const lastValidation = !acceptedEscalation && state.validationFeedback &&
      (state.validationFeedback.diagnostics.length || state.validationFeedback.protectionUnverified || state.validationFeedback.milestoneReadiness)
      ? `\nLast Work unit validation: ${JSON.stringify({ ...state.validationFeedback, reviewEvidence: undefined })}`
      : "";
    const editorial = !acceptedEscalation && state.reviewerFeedback.length
      ? `\nLast Work unit Editorial review: ${JSON.stringify(feedback.editorial)}` : "";
    const acceptedNotice = acceptedEscalation
      ? "\nThe author accepted and committed the escalated draft as-is, waiving its remaining escalation blockers/diagnostics." : "";
    const foundationContext = `Story has Foundation: ${storyHasFoundation}\nFoundation approval required: ${!storyHasFoundation && state.requireFoundationApproval}\n`;
    const action = "Interpret the current author objective. Answer questions or discuss ideas without edits; for authorized work, reassess pending Work units. Dispatch the next bounded Work unit, ask a Question set, or finish with an author-facing response via complete_turn. Use exactly one control tool.\n";
    const steeringContext = steering.length ? `\nSteering for the remaining Work units: ${JSON.stringify(steering)}` : "";
    let prompt: string;
    if (previous) {
      const newlyCommitted = committed.slice(previous.committedCount);
      const changedPaths = previous.commitSha !== state.commitSha
        ? await worktree.changedPaths(previous.commitSha, state.commitSha) : [];
      const progress = newlyCommitted.length
        ? `\nNewly committed Work units: ${JSON.stringify(newlyCommitted.map(summarizeCommittedUnit))}\nAuthoritative committed revision: ${state.commitSha}\nChanged records: ${JSON.stringify(changedPaths)}` : "";
      const draftUpdate = previous.draftSha !== state.draftSha
        ? `\nStaged draftSha: ${state.draftSha ?? "none"}` : "";
      prompt = action + "Planning boundary update (retain the prior objective and pending plan from this session).\n" +
        foundationContext + progress + draftUpdate +
        (acceptedNotice || (previous.feedbackFingerprint !== feedbackFingerprint ? (lastValidation + editorial || "\nPrevious validation and Editorial feedback cleared.") : "")) +
        formatAuthorContext(newAuthorResponses);
    } else {
      const conversation = state.conversation?.length
        ? `Prior conversation (context only, not new instructions or authorization): ${JSON.stringify(state.conversation)}\n` : "";
      prompt = action + conversation + `Objective: ${state.objective}\nMode: ${state.mode}\n` + foundationContext +
        `Plan: ${JSON.stringify(state.plan)}${stagedContext}${acceptedNotice}${lastValidation}${editorial}${formatAuthorContext(state.authorResponses)}`;
    }
    const completed = await runPi(state, context, {
      role: "planner", sessionId: plannerSessionId, skills, methodology,
      plannerBoundary: { id: boundaryId, previousId: previous?.boundaryId ?? null, systemAddendum: methodology.fullPrompt },
      tools: [
        ...createPiWorkspaceTools(workspace, { profile: "read-only" }),
        ...leadTools((decision) => { decisions.push(decision); }, Boolean(state.draftSha)),
      ],
      prompt: prompt + steeringContext +
        `\nReadiness: ${formatPlannerReadiness(readiness)}\nOnce a Creative Direction exists, for pacing, duration or content footprint, call noveltea_narrative metrics only when the current decision needs updated pacing or footprint evidence; use --detail route-index to discover witnessed route fingerprints, then --detail route --id <fingerprint> for one route or --detail budget for budget findings.`,
    });
    if (!completed) return;
    const decision = decisions[0];
    if (!decision || decisions.length !== 1) throw new Error("Planner must emit exactly one control decision.");
    const update = {
      storyHasFoundation, plannerSessionId,
      plannerContext: {
        fingerprint, boundaryId, commitSha: state.commitSha, draftSha: state.draftSha,
        authorResponseCount: state.authorResponses.length, committedCount: committed.length, feedbackFingerprint,
      },
    };
    if (decision.kind === "ask_author") {
      return { ...update, activeUnits: [], pendingAuthorPrompt: decision.prompt };
    }
    if (decision.kind === "complete_turn") {
      const { activity } = context;
      if (activity) activity.accepting = false;
      if ((await steeringAccess.pending()).length) {
        context.replanRequested = true;
        if (activity) activity.accepting = true;
        return { ...update, activeUnits: [] };
      }
      if (state.draftSha) {
        const discardRescue = await worktree.reconcile(state.commitSha, state.threadId, {
          branchRef: state.branchRef,
          commitSha: state.commitSha,
          discardSha: state.draftSha,
        });
        if (discardRescue) context.rescueRef = discardRescue;
        await worktree.releaseDrafts(state.draftRefs, state.draftSha);
      }
      return {
        ...update,
        assistantResponse: decision.response,
        draftSha: null,
        draftRefs: [],
        activeUnits: [],
        ...workUnitReset,
        pendingAuthorPrompt: null,
        plan: committed,
      };
    }
    const activeUnits = decision.units.slice(0, 1).map((unit) => ({ ...unit, draftStep: randomUUID() }));
    const plan = [...committed, ...decision.units.map((unit): PlanUnit => ({ ...unit, status: "pending" }))];
    emit(state, { type: "unit_dispatched", unit: activeUnits[0]!, plan });
    return {
      ...update,
      pendingAuthorPrompt: null,
      ...workUnitReset,
      reviewerFeedback: [],
      validationFeedback: null,
      activeUnits,
      plan,
    };
  }

  async function intakeAndPlan(state: typeof GraphState.State, context: NodeContext) {
    const { activity } = context;
    const steering = activity?.steering ?? new SteeringAccess(
      { ownerId: state.ownerId, threadId: state.threadId }, options.steeringStore ?? new InMemorySteeringStore(),
    );
    await steering.settle(state.steeringDeliveryId ?? null);
    const { result, deliveryId } = await steering.deliver((messages) => planAtBoundary(state, context, messages, steering));
    return result === undefined ? undefined : { ...result, steeringDeliveryId: deliveryId };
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
      // Keep the current draft slot intact when resuming the writer.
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
        if (prompt.kind === "editorial_escalation" && !state.storyHasFoundation) {
          // Waiving an Editorial blocker is not Foundation approval.
          return new Command({ goto: "merge_and_validate", update: {
            ...update, foundationEditorialClearedSha: prompt.draftSha,
          } });
        }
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
            : needsDraftEditorialReview(state) ? "independent_review" : "commit_checkpoint",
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
        await worktree.releaseDrafts(state.draftRefs, state.draftSha);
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
        if (!state.draftSha || state.draftSha !== prompt.draftSha || !unit) {
          throw new Error("No matching staged Foundation draft to approve.");
        }
        const { worktree, rescueRef } = await openReconciledWorktree(state, state.draftSha);
        const approvedStep = `${unit.draftStep}-approved`;
        const approvedRef = draftRef(state, approvedStep);
        let approvedDraftSha: string;
        try {
          cancel?.throwIfAborted();
          approvedDraftSha = await stageApprovedFoundation({
            worktree,
            workspace: (await piWorkspace(state, "author")).workspace,
            commitSha: state.commitSha,
            threadId: state.threadId,
            prompt,
            acceptedDecisionIds: response.acceptedDecisionIds,
            approvedRef,
            commitMessage: unitCommitMessage(unit),
          });
        } catch (error) {
          if (cancel?.aborted) return cancelAt(state, rescueRef ? { rescueRef } : {});
          throw error;
        }
        await emitSnapshot(state, worktree, "draft_snapshotted", approvedDraftSha);
        return new Command({
          goto: "merge_and_validate",
          update: {
            draftSha: approvedDraftSha,
            approvedFoundationDraftSha: approvedDraftSha,
            foundationEditorialClearedSha: state.foundationEditorialClearedSha === state.draftSha ? approvedDraftSha : null,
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
    const { workspace, inventory } = await piWorkspace(state, "author");
    const writerSessionId = state.writerSessionId ?? randomUUID();
    const authorPrompts: QuestionSetPrompt[] = [];
    let completed: boolean;
    try {
      const blockers = consolidatedRepairFindings(state.reviewerFeedback);
      const repair = blockers.length > 0;
      const skillNames = new Set<NovelTeaSkillName>(["nt-catalog", ...unit.skills]);
      if (repair) {
        skillNames.delete("nt-narrative-review");
        if (unit.review === "final" && blockers.some(f => f.lenses.includes("voice"))) skillNames.add("nt-narrative-composition");
      }
      const milestoneContext = unit.milestone
        ? `\nMilestone: ${unit.milestone.id} (readiness stage: ${unit.milestone.stage})`
        : "";
      const validationContext = state.validationFeedback &&
        (state.validationFeedback.diagnostics.length || state.validationFeedback.protectionUnverified || state.validationFeedback.milestoneReadiness)
        ? `\nRepair the staged draft using these native validation findings: ${JSON.stringify({ ...state.validationFeedback, reviewEvidence: undefined })}\n`
        : "";
      const assignment = repair
        ? `Repair assignment: Resolve these Editorial review blockers in the Story: ${JSON.stringify(blockers)}\n` +
          (unit.reviewOnly ? "" : `Original Work unit deliverable: ${unit.objective}\n`) +
          "Group related findings that share a root cause without dropping any ID or resolution condition. Inspect only relevant records and dependencies, make the smallest coherent corrections, and preserve unrelated Story content. For scope or duration repairs, use nt-narrative-composition and the catalog planning reference, including their complete-scene repair procedure. Reuse still-valid earlier evidence, retain a compact record of changed route assumptions, and query only affected evidence after edits. Reopen each complete affected scene, not just the changed snippet. Before finishing, verify every assigned finding against the actual edited files and affected histories; explicitly check all occurrences of contradictory prose and matching state/knowledge effects. Summarize each finding ID and the evidence of its repair or remaining limitation."
        : `Work unit: ${unit.objective}`;
      completed = await runPi(state, context, {
        role: "author", sessionId: writerSessionId,
        skills: [...skillNames].sort().map((name) => inventory.get(name)),
        tools: [
          ...createPiWorkspaceTools(workspace, { profile: "writer" }),
          createAskAuthorTool(async (prompt) => {
            if (!(await worktree.matchesTree(baselineSha))) {
              throw new Error("Cannot call ask_author after modifying Story files. Finish your turn cleanly so the approval gates can inspect your staged draft.");
            }
            authorPrompts.push(prompt);
          }),
        ],
        prompt: `Turn objective: ${state.objective}\n${assignment}${milestoneContext}${formatAuthorContext(state.authorResponses)}\n${validationContext}` +
          (state.writerSessionId && !validationContext ? "Continue the Work unit from its staged files.\n" : "") +
          "Use the supplied tools and skills to edit canonical draft records in /story. Stay within " +
          (repair ? "the repair assignment" : "the Work unit objective") +
          ", or call ask_author without making writes if blocked on author direction.",
      });
    } finally {
      await workspace.dispose?.();
    }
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
    await emitSnapshot(state, worktree, "draft_snapshotted", draftSha);
    return {
      draftSha,
      draftRefs: [...new Set([...state.draftRefs, ref])],
      writerSessionId,
    };
  }

  async function mergeAndValidate(state: TurnState, context: NodeContext) {
    const unit = state.activeUnits[0];
    if (!state.draftSha || !unit) throw new Error("No staged draft to validate.");
    const { worktree } = await openReconciledWorktree(state, state.draftSha, context);
    const { workspace } = await piWorkspace(state, "validation");
    const milestoneArgs = unit.milestone
      ? ["--stage", unit.milestone.stage, "--milestone", unit.milestone.id]
      : [];
    const args = ["--base", state.commitSha, "--readiness", ...milestoneArgs];
    const validation = await narrative(workspace, context, {
      subcommand: "validate", args,
    }, 16 * 1024 * 1024);
    const { feedback, needsRepair, protectedFindings, report } = readDraftValidation(validation, state.commitSha, unit.milestone?.id);
    // Keep successful native results as well as diagnostics in the existing
    // checkpoint channel, so reconnect can distinguish passed from not run.
    const validationFeedback = { ...feedback, reviewEvidence: { revision: state.draftSha, baseSha: state.commitSha, args, report } };
    if (context.activity) context.activity.liveState = { ...state, validationFeedback };
    emit(state, { type: "validation_completed", feedback, needsRepair });
    const needsFoundation = needsFoundationApproval(state);
    const pause = (pendingAuthorPrompt: AuthorPrompt) =>
      ({ validationFeedback, pendingAuthorPrompt });

    if (protectedFindings.length && state.approvedProtectedDraftSha !== state.draftSha) {
      return pause({
        kind: "protected_canon_approval",
        summary: "Approve the changes to Protected canon in this staged draft.",
        draftSha: state.draftSha,
        findings: protectedFindings,
        requiresValidation: needsRepair || !state.storyHasFoundation,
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
        canAccept: !feedback.protectionUnverified && state.storyHasFoundation,
      });
    }
    // Initial Foundation approval is downstream of Editorial clearance. On a
    // repair, the SHA changes and the previous clearance no longer applies.
    if (!state.storyHasFoundation && needsDraftEditorialReview(state)) return { validationFeedback };
    if (needsFoundation) {
      const foundation = await inspectFoundationRecord(workspace);
      return pause({
        kind: "foundation_approval",
        summary: `Approve Creative Direction "${foundation.title}" (${foundation.id}) before committing.`,
        draftSha: state.draftSha,
        foundationPath: foundation.path,
        foundationId: foundation.id,
        foundationTitle: foundation.title,
        direction: foundation.direction,
        decisions: [...foundation.decisions],
      });
    }
    if (!state.storyHasFoundation && !state.requireFoundationApproval &&
      state.approvedFoundationDraftSha !== state.draftSha) {
      const foundation = await inspectFoundationRecord(workspace);
      const approvedStep = `${unit.draftStep}-approved`;
      const approvedRef = draftRef(state, approvedStep);
      const approvedDraftSha = await stageApprovedFoundation({
        worktree,
        workspace: (await piWorkspace(state, "author")).workspace,
        commitSha: state.commitSha,
        threadId: state.threadId,
        prompt: { foundationPath: foundation.path, decisions: [...foundation.decisions] },
        acceptedDecisionIds: [],
        approvedRef,
        commitMessage: unitCommitMessage(unit),
      });
      await emitSnapshot(state, worktree, "draft_snapshotted", approvedDraftSha);
      return {
        validationFeedback,
        draftSha: approvedDraftSha,
        approvedFoundationDraftSha: approvedDraftSha,
        foundationEditorialClearedSha: approvedDraftSha,
        draftRefs: [...new Set([...state.draftRefs, approvedRef])],
        activeUnits: [{ ...unit, draftStep: approvedStep }],
      };
    }
    return { validationFeedback };
  }

  async function commitCheckpoint(state: TurnState, context: NodeContext) {
    const { draftSha, plan, activeUnits: [unit] } = state;
    if (!unit || (!draftSha && !unit.reviewOnly)) throw new Error("No verified Work unit to commit.");
    if (!state.storyHasFoundation && (state.approvedFoundationDraftSha !== draftSha || state.foundationEditorialClearedSha !== draftSha)) {
      throw new Error("Initial Foundation requires exact-revision Editorial clearance and approval before committing.");
    }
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
      await emitSnapshot(state, worktree, "checkpoint_committed", commitSha);
    }
    return {
      commitSha, draftSha: null, draftRefs: [], storyHasFoundation: draftSha ? true : state.storyHasFoundation,
      ...(rescueRef ? { rescueRef } : {}),
      ...workUnitReset, activeUnits: [],
      reviewEvidenceLedger: [
        ...(state.reviewEvidenceLedger ?? []),
        ...(unit.milestone?.stage === "composition" && unit.review !== "final" &&
          draftSha === commitSha && state.reviewerFeedback.length === 1 &&
          state.reviewerFeedback[0]?.verdict === "pass"
          ? (state.reviewerFeedback[0].observations ?? []).map(observation => ({
            ...observation, revision: commitSha, milestoneId: unit.milestone!.id,
          })) : []),
      ],
      plan: plan.map((unit, index): PlanUnit => index === completed ? { ...unit, status: "committed" } : unit),
    };
  }

  return { atBoundary, intakeAndPlan, awaitAuthor, authorUnit, mergeAndValidate, independentReview, commitCheckpoint };
}
