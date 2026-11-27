import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";
import { z } from "zod";
import { createLocalWorkspaceBackend } from "./local-workspace-backend.js";
import { createPiWorkspaceTools } from "./pi-tools.js";
import type { PiRoleConfigs, PiRunRequest, PiRuntimeProvider } from "./pi-runtime.js";
import { ACTIVE_NOVELTEA_SKILLS, resolveInstalledSkills, type NovelTeaSkillName } from "./skills.js";
import { openThreadWorktree } from "./thread-worktree.js";

const startTurnSchema = z.object({
  ownerId: z.string().min(1),
  threadId: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  storyRoot: z.string().min(1),
  objective: z.string().trim().min(1),
  mode: z.enum(["collaborative", "autonomous"]).default("collaborative"),
  requireFoundationApproval: z.boolean().default(true),
});

const unitSchema = z.object({
  objective: z.string().trim().min(1),
  skills: z.array(z.enum(ACTIVE_NOVELTEA_SKILLS)),
});
export type UnitDispatch = z.infer<typeof unitSchema>;
export type PlanUnit = UnitDispatch & { status: "pending" | "committed" };
const authorPromptSchema = z.object({ question: z.string().trim().min(1) });
export type AuthorPrompt = z.infer<typeof authorPromptSchema>;
export interface ReviewFeedback {
  summary: string;
  blockers: string[];
  suggestions: string[];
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
  plan: Annotation<PlanUnit[]>(),
  activeUnits: Annotation<(UnitDispatch & { draftStep: string })[]>(),
  pendingAuthorPrompt: Annotation<AuthorPrompt | null>(),
  reviewerFeedback: Annotation<ReviewFeedback[]>(),
  writerSessionId: Annotation<string | null>(),
  validationRetryCount: Annotation<number>(),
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
    draftSha: null, plan: [], activeUnits: [], pendingAuthorPrompt: null,
    reviewerFeedback: [], writerSessionId: null, validationRetryCount: 0, reviewRound: 0,
    usage: { calls: 0, tokens: 0, elapsedMs: 0 },
  };
}

type LeadDecision =
  | { kind: "ask_author"; prompt: AuthorPrompt }
  | { kind: "dispatch_units"; units: UnitDispatch[] }
  | { kind: "complete_turn" };

function leadTools(choose: (decision: LeadDecision) => void): ToolDefinition[] {
  function control<T extends z.ZodObject>(name: LeadDecision["kind"], description: string, schema: T,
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
    control("ask_author", "Ask the author a question when unable to proceed.", authorPromptSchema,
      (prompt) => ({ kind: "ask_author", prompt })),
    control("dispatch_units", "Propose an ordered plan and dispatch its first Work unit. The remaining units can be revised at the next checkpoint.",
      z.object({ units: z.array(unitSchema).min(1) }), ({ units }) => ({ kind: "dispatch_units", units })),
    control("complete_turn", "Finish when the Turn objective is met.", z.object({}),
      () => ({ kind: "complete_turn" })),
  ];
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

  async function intakeAndPlan(input: typeof GraphState.State): Promise<Partial<typeof GraphState.State>> {
    const start = input.turn;
    const state = start ? await initialTurnState(start) : input;
    const worktree = await openThreadWorktree(state.storyRoot);
    await worktree.assertHead(state.branchRef, state.commitSha);
    await worktree.reconcile(state.draftSha ?? state.commitSha, state.threadId);
    const { workspace, inventory } = await piWorkspace(state);
    const [readiness, metrics] = await Promise.all([
      workspace.novelteaNarrative({ subcommand: "validate", args: ["--summary", "--readiness"] }),
      workspace.novelteaNarrative({ subcommand: "metrics" }),
    ]);
    const skills = (["nt-story-orchestrate", "nt-story-discovery", "nt-catalog"] as const)
      .map((name) => inventory.get(name));
    const decisions: LeadDecision[] = [];
    const usage = await runPi(state, {
      role: "planner", sessionId: randomUUID(), skills,
      tools: [
        ...createPiWorkspaceTools(workspace, { profile: "read-only" }),
        ...leadTools((decision) => { decisions.push(decision); }),
      ],
      prompt: `Reassess any pending Work units against the current Story. Dispatch the next bounded Work unit with an updated plan, or finish the Turn. Use exactly one control tool.\n` +
        `Objective: ${state.objective}\nMode: ${state.mode}\nFoundation approval required: ${state.requireFoundationApproval}\n` +
        `Plan: ${JSON.stringify(state.plan)}\nReadiness: ${readiness.output}\nMetrics: ${metrics.output}`,
    });
    const decision = decisions[0];
    if (!decision || decisions.length !== 1) throw new Error("Planner must emit exactly one control decision.");
    const update = { ...(start ? { ...state, turn: null } : {}), usage };
    if (decision.kind === "ask_author") return { ...update, pendingAuthorPrompt: decision.prompt };
    const committed = state.plan.filter((unit) => unit.status === "committed");
    if (decision.kind === "complete_turn") return { ...update, plan: committed };
    return {
      ...update,
      activeUnits: decision.units.slice(0, 1).map((unit) => ({ ...unit, draftStep: randomUUID() })),
      plan: [...committed, ...decision.units.map((unit): PlanUnit => ({ ...unit, status: "pending" }))],
    };
  }

  async function authorUnit(state: TurnState) {
    const unit = state.activeUnits[0];
    if (!unit) throw new Error("No Work unit was dispatched.");
    const worktree = await openThreadWorktree(state.storyRoot);
    await worktree.assertHead(state.branchRef, state.commitSha);
    await worktree.reconcile(state.draftSha ?? state.commitSha, state.threadId);
    const { workspace, inventory } = await piWorkspace(state);
    const skillNames = new Set<NovelTeaSkillName>(["nt-catalog", ...unit.skills]);
    const writerSessionId = randomUUID();
    const usage = await runPi(state, {
      role: "author", sessionId: writerSessionId,
      skills: [...skillNames].map((name) => inventory.get(name)),
      tools: createPiWorkspaceTools(workspace, { profile: "writer" }),
      prompt: `Turn objective: ${state.objective}\nWork unit: ${unit.objective}\n` +
        "Use the supplied tools and skills to edit canonical draft records in /story. Stay within the Work unit objective.",
    });
    await worktree.assertHead(state.branchRef, state.commitSha);
    const draftSha = await worktree.snapshotDraft({
      baseSha: state.commitSha, ref: draftRef(state, unit.draftStep), threadId: state.threadId, objective: unit.objective,
    });
    return { draftSha, writerSessionId, usage };
  }

  async function mergeAndValidate(state: TurnState) {
    if (!state.draftSha) throw new Error("No staged draft to validate.");
    const worktree = await openThreadWorktree(state.storyRoot);
    await worktree.assertHead(state.branchRef, state.commitSha);
    await worktree.reconcile(state.draftSha, state.threadId);
    const workspace = await createLocalWorkspaceBackend({
      storyRoot: state.storyRoot, novelteaBinary: options.novelteaBinary,
    });
    const validation = await workspace.novelteaNarrative({
      subcommand: "validate", args: ["--base", state.commitSha, "--summary", "--readiness"],
    });
    if (validation.exitCode !== 0) throw new Error(`Draft validation failed: ${validation.output}`);
    return {};
  }

  async function commitCheckpoint(state: TurnState) {
    const { draftSha, plan, activeUnits: [unit] } = state;
    if (!draftSha || !unit) throw new Error("No verified Work unit to commit.");
    const completed = plan.findIndex((unit) => unit.status === "pending");
    if (completed < 0) throw new Error("The verified Work unit is missing from the Turn plan.");
    const worktree = await openThreadWorktree(state.storyRoot);
    await worktree.checkpoint({
      branchRef: state.branchRef, commitSha: state.commitSha, threadId: state.threadId,
      draftRef: draftRef(state, unit.draftStep), draftSha,
    });
    return {
      commitSha: draftSha, draftSha: null, writerSessionId: null, reviewRound: 0,
      validationRetryCount: 0, activeUnits: [],
      plan: plan.map((unit, index): PlanUnit => index === completed ? { ...unit, status: "committed" } : unit),
    };
  }

  return new StateGraph({ stateSchema: GraphState, input: TurnInput, output: Turn })
    .addNode("intake_and_plan", intakeAndPlan)
    .addNode("author_unit", authorUnit)
    .addNode("merge_and_validate", mergeAndValidate)
    .addNode("commit_checkpoint", commitCheckpoint)
    .addEdge(START, "intake_and_plan")
    .addConditionalEdges("intake_and_plan", (state) => state.activeUnits.length ? "author_unit" : END,
      ["author_unit", END])
    .addEdge("author_unit", "merge_and_validate")
    .addEdge("merge_and_validate", "commit_checkpoint")
    .addEdge("commit_checkpoint", "intake_and_plan")
    .compile({ checkpointer });
}

export class StoryEngine {
  readonly #checkpointer: SqliteSaver;
  readonly graph: ReturnType<typeof compileTurnGraph>;
  readonly #running = new Set<string>();

  constructor(options: StoryEngineOptions) {
    this.#checkpointer = SqliteSaver.fromConnString(options.checkpointPath);
    this.graph = compileTurnGraph(options, this.#checkpointer);
  }

  async startTurn(input: StartTurnInput): Promise<TurnState> {
    const parsed = startTurnSchema.parse(input);
    const thread_id = JSON.stringify([parsed.ownerId, parsed.threadId]);
    const storyRoot = await realpath(parsed.storyRoot);
    if (this.#running.has(thread_id) || this.#running.has(storyRoot)) {
      throw new Error("A Turn is already running for this Thread or worktree.");
    }
    this.#running.add(thread_id);
    this.#running.add(storyRoot);
    try {
      return await this.graph.invoke({ turn: { ...parsed, storyRoot } }, {
        configurable: { thread_id }, durability: "sync",
      });
    } finally {
      this.#running.delete(thread_id);
      this.#running.delete(storyRoot);
    }
  }

  close(): void {
    if (this.#running.size) throw new Error("Cannot close StoryEngine while a Turn is running.");
    this.#checkpointer.db.close();
  }
}
