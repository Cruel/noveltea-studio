import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Annotation, Command, END, interrupt, START, StateGraph } from "@langchain/langgraph";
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
import {
  inspectFoundationRecord,
  inspectValidationSummary,
  stageApprovedFoundation,
} from "./foundation.js";
import { createLocalWorkspaceBackend } from "./local-workspace-backend.js";
import { createPiWorkspaceTools } from "./pi-tools.js";
import type { PiRoleConfigs, PiRunRequest, PiRuntimeProvider } from "./pi-runtime.js";
import { ACTIVE_NOVELTEA_SKILLS, resolveInstalledSkills, type NovelTeaSkillName } from "./skills.js";
import { openThreadWorktree } from "./thread-worktree.js";

const threadKeySchema = z.object({
  ownerId: z.string().min(1),
  threadId: z.string().regex(/^[a-zA-Z0-9_-]+$/),
});

const startTurnSchema = threadKeySchema.extend({
  storyRoot: z.string().min(1),
  objective: z.string().trim().min(1),
  mode: z.enum(["collaborative", "autonomous"]).default("collaborative"),
  requireFoundationApproval: z.boolean().default(true),
});

const unitSchema = z.object({
  objective: z.string().trim().min(1),
  skills: z.array(z.enum(ACTIVE_NOVELTEA_SKILLS)),
  milestone: z.object({
    id: z.string().trim().regex(/^milestone\.[a-z0-9-]+$/),
    stage: z.enum(["foundation", "architecture", "interactive", "composition", "review"]),
  }).optional(),
});
const MAX_VALIDATION_RETRIES = 3;
// A Turn can run several Work units and their full repair loops in one invocation.
const TURN_RECURSION_LIMIT = 100;
const workUnitReset = {
  writerSessionId: null,
  validationRetryCount: 0,
  approvedProtectedDraftSha: null,
  approvedFoundationDraftSha: null,
};
export type UnitDispatch = z.infer<typeof unitSchema>;
export type PlanUnit = UnitDispatch & { status: "pending" | "committed" };
export type { AuthorExchange, AuthorPrompt, AuthorResponse, AuthorResponseInput };
export interface ReviewFeedback {
  summary: string;
  blockers: string[];
  suggestions: string[];
}

export interface ResumeTurnInput {
  readonly ownerId: string;
  readonly threadId: string;
  readonly response: AuthorResponseInput;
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
  pendingAuthorPrompt: Annotation<AuthorPrompt | null>(),
  authorResponses: Annotation<AuthorExchange[]>(),
  reviewerFeedback: Annotation<ReviewFeedback[]>(),
  writerSessionId: Annotation<string | null>(),
  validationRetryCount: Annotation<number>(),
  validationFeedback: Annotation<ValidationFeedback | null>(),
  approvedProtectedDraftSha: Annotation<string | null>(),
  approvedFoundationDraftSha: Annotation<string | null>(),
  reviewRound: Annotation<number>(),
  usage: Annotation<{ calls: number; tokens: number; elapsedMs: number }>(),
});

export type TurnState = typeof Turn.State;
export type StartTurnInput = z.input<typeof startTurnSchema>;

const TurnInput = Annotation.Root({ turn: Annotation<StartTurnInput | null>() });
const GraphState = Annotation.Root({ ...Turn.spec, ...TurnInput.spec });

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
    ...workUnitReset, reviewerFeedback: [], validationFeedback: null, reviewRound: 0,
    usage: { calls: 0, tokens: 0, elapsedMs: 0 },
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
      "The remaining units can be revised at the next checkpoint.",
      z.object({ units: z.array(unitSchema).min(1) }), ({ units }) => ({ kind: "dispatch_units", units })),
    control("complete_turn", "Finish when the Turn objective is met.", z.object({}),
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

function compileTurnGraph(options: StoryEngineOptions, checkpointer: SqliteSaver) {
  async function piWorkspace(state: TurnState) {
    const inventory = await resolveInstalledSkills({ skillsDir: options.skillsDir });
    const workspace = await createLocalWorkspaceBackend({
      storyRoot: state.storyRoot,
      installedSkills: inventory,
      novelteaBinary: options.novelteaBinary,
    });
    return { workspace, inventory };
  }

  async function runPi(state: TurnState, request: Omit<PiRunRequest, "ownerId" | "threadId" | "roleConfig">) {
    const started = Date.now();
    const { tokens } = await options.runtime.run({
      ...request, ownerId: state.ownerId, threadId: state.threadId,
      roleConfig: options.roles?.[request.role] ?? {},
    });
    return {
      calls: state.usage.calls + 1,
      tokens: state.usage.tokens + tokens,
      elapsedMs: state.usage.elapsedMs + Date.now() - started,
    };
  }

  function draftRef(state: TurnState, step: string) {
    return `refs/noveltea/drafts/${state.threadId}/${step}`;
  }

  function needsFoundationApproval(state: TurnState) {
    return !state.storyHasFoundation && state.requireFoundationApproval &&
      state.approvedFoundationDraftSha !== state.draftSha;
  }

  async function intakeAndPlan(input: typeof GraphState.State): Promise<Partial<typeof GraphState.State>> {
    const start = input.turn;
    const state = start ? await initialTurnState(start) : input;
    const worktree = await openReconciledWorktree(state, state.draftSha ?? state.commitSha);
    const { workspace, inventory } = await piWorkspace(state);
    const [readiness, metrics] = await Promise.all([
      workspace.novelteaNarrative({ subcommand: "validate", args: ["--summary", "--readiness"] }),
      workspace.novelteaNarrative({ subcommand: "metrics" }),
    ]);
    const storyHasFoundation = start
      ? inspectValidationSummary(readiness.stdout).hasCreativeDirection
      : state.storyHasFoundation;
    const skills = (["nt-story-orchestrate", "nt-story-discovery", "nt-catalog"] as const)
      .map((name) => inventory.get(name));
    const decisions: LeadDecision[] = [];
    const stagedContext = state.draftSha ? `\nStaged draftSha: ${state.draftSha}` : "";
    const lastValidation = state.validationFeedback
      ? `\nLast Work unit validation: ${JSON.stringify(state.validationFeedback)}`
      : "";
    const usage = await runPi(state, {
      role: "planner", sessionId: randomUUID(), skills,
      tools: [
        ...createPiWorkspaceTools(workspace, { profile: "read-only" }),
        ...leadTools((decision) => { decisions.push(decision); }),
      ],
      prompt: `Reassess any pending Work units against the current Story. Dispatch the next bounded Work unit with an updated plan, ask the author a Question set, or finish the Turn. Use exactly one control tool.\n` +
        `Objective: ${state.objective}\nMode: ${state.mode}\nFoundation approval required: ${state.requireFoundationApproval}\n` +
        `Plan: ${JSON.stringify(state.plan)}${stagedContext}${lastValidation}${formatAuthorContext(state.authorResponses)}\nReadiness: ${readiness.output}\nMetrics: ${metrics.output}`,
    });
    const decision = decisions[0];
    if (!decision || decisions.length !== 1) throw new Error("Planner must emit exactly one control decision.");
    const update = { ...(start ? { ...state, storyHasFoundation, turn: null } : {}), usage };
    if (decision.kind === "ask_author") {
      return { ...update, activeUnits: [], pendingAuthorPrompt: decision.prompt };
    }
    const committed = state.plan.filter((unit) => unit.status === "committed");
    if (decision.kind === "complete_turn") {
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
      validationFeedback: null,
      activeUnits: decision.units.slice(0, 1).map((unit) => ({ ...unit, draftStep: randomUUID() })),
      plan: [...committed, ...decision.units.map((unit): PlanUnit => ({ ...unit, status: "pending" }))],
    };
  }

  async function awaitAuthor(state: TurnState) {
    const prompt = state.pendingAuthorPrompt;
    if (!prompt) throw new Error("await_author invoked without a pendingAuthorPrompt.");
    const response = parseAuthorResponse(prompt, interrupt(prompt, {
      responseSchema: responseSchemaForPrompt(prompt),
    }));
    const authorResponses = [...state.authorResponses, { prompt, response }];

    if (prompt.kind === "protected_canon_approval" || prompt.kind === "validation_escalation") {
      if (response.kind !== prompt.kind || state.draftSha !== prompt.draftSha) {
        throw new Error("Expected an author response for the staged draft.");
      }
      const update = { pendingAuthorPrompt: null, authorResponses };
      if (response.decision === "accept") {
        return new Command({ goto: "commit_checkpoint", update });
      }
      if (response.decision === "approve" && prompt.kind === "protected_canon_approval") {
        return new Command({
          goto: prompt.requiresValidation ? "merge_and_validate" : "commit_checkpoint",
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
        const approvedDraftSha = await stageApprovedFoundation({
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
        return new Command({
          goto: "merge_and_validate",
          update: {
            draftSha: approvedDraftSha,
            approvedFoundationDraftSha: approvedDraftSha,
            draftRefs: [...new Set([...state.draftRefs, approvedRef])],
            activeUnits: [{ ...unit, draftStep: approvedStep }],
            pendingAuthorPrompt: null,
            authorResponses,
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

  async function authorUnit(state: TurnState) {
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
    const authorPrompts: QuestionSetPrompt[] = [];
    const usage = await runPi(state, {
      role: "author", sessionId: writerSessionId,
      skills: [...skillNames].map((name) => inventory.get(name)),
      tools: [
        ...createPiWorkspaceTools(workspace, { profile: "writer" }),
        createAskAuthorTool((prompt) => { authorPrompts.push(prompt); }),
      ],
      prompt: `Turn objective: ${state.objective}\nWork unit: ${unit.objective}${milestoneContext}${formatAuthorContext(state.authorResponses)}\n${validationContext}` +
        "Use the supplied tools and skills to edit canonical draft records in /story. Stay within the Work unit objective, or call ask_author without making writes if blocked on author direction.",
    });
    await worktree.assertHead(state.branchRef, state.commitSha);
    if (authorPrompts.length > 0) {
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
        usage,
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
      usage,
    };
  }

  async function mergeAndValidate(state: TurnState) {
    const unit = state.activeUnits[0];
    if (!state.draftSha || !unit) throw new Error("No staged draft to validate.");
    await openReconciledWorktree(state, state.draftSha);
    const workspace = await createLocalWorkspaceBackend({
      storyRoot: state.storyRoot, novelteaBinary: options.novelteaBinary,
      maxNarrativeOutputBytes: 16 * 1024 * 1024,
    });
    const milestoneArgs = unit.milestone
      ? ["--stage", unit.milestone.stage, "--milestone", unit.milestone.id]
      : [];
    const validation = await workspace.novelteaNarrative({
      subcommand: "validate", args: ["--base", state.commitSha, "--summary", "--readiness", ...milestoneArgs],
    });
    const { feedback, needsRepair, protectedFindings } = readDraftValidation(validation, state.commitSha, unit.milestone?.id);
    const needsFoundation = needsFoundationApproval(state);
    const validationFeedback = needsRepair || feedback.milestoneReadiness ? feedback : null;
    const pause = (pendingAuthorPrompt: AuthorPrompt) =>
      new Command({ goto: "await_author", update: { validationFeedback, pendingAuthorPrompt } });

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
        return new Command({
          goto: "author_unit",
          update: {
            validationFeedback,
            validationRetryCount: state.validationRetryCount + 1,
            activeUnits: [{ ...unit, draftStep: randomUUID() }],
          },
        });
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
    return new Command({ goto: "commit_checkpoint", update: { validationFeedback } });
  }

  async function commitCheckpoint(state: TurnState) {
    const { draftSha, plan, activeUnits: [unit] } = state;
    if (!draftSha || !unit) throw new Error("No verified Work unit to commit.");
    const completed = plan.findIndex((unit) => unit.status === "pending");
    if (completed < 0) throw new Error("The verified Work unit is missing from the Turn plan.");
    const worktree = await openThreadWorktree(state.storyRoot);
    await worktree.checkpoint({
      branchRef: state.branchRef, commitSha: state.commitSha, threadId: state.threadId,
      draftRef: draftRef(state, unit.draftStep), draftSha, pruneDraftRefs: state.draftRefs,
    });
    return {
      commitSha: draftSha, draftSha: null, draftRefs: [], storyHasFoundation: true,
      ...workUnitReset, reviewRound: 0, activeUnits: [],
      plan: plan.map((unit, index): PlanUnit => index === completed ? { ...unit, status: "committed" } : unit),
    };
  }

  return new StateGraph({ stateSchema: GraphState, input: TurnInput, output: Turn })
    .addNode("intake_and_plan", intakeAndPlan)
    .addNode("await_author", awaitAuthor, { ends: ["intake_and_plan", "merge_and_validate", "commit_checkpoint"] })
    .addNode("author_unit", authorUnit)
    .addNode("merge_and_validate", mergeAndValidate, { ends: ["await_author", "author_unit", "commit_checkpoint"] })
    .addNode("commit_checkpoint", commitCheckpoint)
    .addEdge(START, "intake_and_plan")
    .addConditionalEdges(
      "intake_and_plan",
      (state) => state.pendingAuthorPrompt ? "await_author" : state.activeUnits.length ? "author_unit" : END,
      ["await_author", "author_unit", END],
    )
    .addConditionalEdges(
      "author_unit",
      (state) => state.pendingAuthorPrompt ? "await_author" : "merge_and_validate",
      ["await_author", "merge_and_validate"],
    )
    .addEdge("commit_checkpoint", "intake_and_plan")
    .compile({ checkpointer })
    .withConfig({ recursionLimit: TURN_RECURSION_LIMIT });
}

export class StoryEngine {
  readonly #checkpointer: SqliteSaver;
  readonly graph: ReturnType<typeof compileTurnGraph>;
  readonly #running = new Set<string>();

  constructor(options: StoryEngineOptions) {
    this.#checkpointer = SqliteSaver.fromConnString(options.checkpointPath);
    this.graph = compileTurnGraph(options, this.#checkpointer);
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
      return await this.graph.invoke({ turn: { ...parsed, storyRoot } }, {
        configurable: { thread_id }, durability: "sync",
      });
    });
  }

  async resumeTurn(input: ResumeTurnInput): Promise<TurnState> {
    const { ownerId, threadId } = threadKeySchema.parse(input);
    const thread_id = threadCheckpointKey(ownerId, threadId);
    if (this.#running.has(thread_id)) {
      throw new Error("A Turn is already running for this Thread or worktree.");
    }
    this.#running.add(thread_id);
    let storyRoot: string | null = null;
    try {
      const snapshot = await this.graph.getState({ configurable: { thread_id } });
      const prompt = snapshot.values?.pendingAuthorPrompt ?? null;
      if (!snapshot.next.includes("await_author") || !prompt || !snapshot.values?.storyRoot) {
        throw new Error("Thread is not paused waiting for author input.");
      }
      const response = parseAuthorResponse(prompt, input.response);
      storyRoot = await realpath(snapshot.values.storyRoot);
      if (this.#running.has(storyRoot)) {
        storyRoot = null;
        throw new Error("A Turn is already running for this Thread or worktree.");
      }
      this.#running.add(storyRoot);
      return await this.graph.invoke(new Command({ resume: response }), {
        configurable: { thread_id }, durability: "sync",
      });
    } finally {
      this.#running.delete(thread_id);
      if (storyRoot) this.#running.delete(storyRoot);
    }
  }

  close(): void {
    if (this.#running.size) throw new Error("Cannot close StoryEngine while a Turn is running.");
    this.#checkpointer.db.close();
  }
}
