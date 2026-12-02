import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Client, RunTree } from "langsmith";
import { withRunTree } from "langsmith/traceable";
import {
  ACTIVE_NOVELTEA_SKILLS,
  StoryEngine,
  type PiRunRequest,
  type PiRuntimeProvider,
} from "../src/index.js";

interface RecordedRun {
  id: string;
  name: string;
  run_type?: string;
  parent_run_id?: string | null;
  trace_id?: string;
  project_name?: string;
  session_name?: string;
  extra?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  inputs?: Record<string, unknown>;
  outputs?: Record<string, unknown>;
  error?: string;
}

function createOfflineTracingClient() {
  const runs = new Map<string, RecordedRun>();
  const client = new Client({
    apiKey: "test-secret-api-key",
    apiUrl: "http://127.0.0.1:1",
    autoBatchTracing: false,
  });
  Object.assign(client, {
    createRun: async (run: RecordedRun) => {
      runs.set(run.id, { ...run });
    },
    updateRun: async (id: string, patch: Partial<RecordedRun>) => {
      const existing = runs.get(id) ?? { id, name: "" };
      runs.set(id, { ...existing, ...patch });
    },
    awaitPendingTraceBatches: async () => undefined,
  });
  return { client, runs };
}

async function createStoryFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "studio-trace-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storyRoot = join(root, "story");
  const skillsDir = join(root, "skills");
  await mkdir(join(storyRoot, "characters"), { recursive: true });
  await mkdir(join(storyRoot, "creative-direction"), { recursive: true });
  await writeFile(
    join(storyRoot, "characters/mara.md"),
    "---\nschema: '0.1'\ntype: character\nid: character.mara\ntitle: mara\nstatus: draft\ndecisions: []\nmotivation: Bring the boats home.\n---\nMara watches the harbr.\n",
  );
  await writeFile(
    join(storyRoot, "creative-direction/harbor.md"),
    "---\nschema: '0.1'\ntype: creative-direction\nid: creative-direction.harbor\ntitle: harbor\nstatus: draft\ndecisions: []\npremise: A watchkeeper races the tide.\ncentral_conflict: The fleet cannot see the fog bank.\ngenre: Adventure\ntone: Quiet tension\nplayer_experience: Warn the fleet.\nscope: One evening on the quay.\n---\nMara keeps watch until the fleet comes home.\n",
  );
  for (const name of ACTIVE_NOVELTEA_SKILLS) {
    if (name === "nt-narrative-review") {
      await mkdir(join(skillsDir, name, "references"), { recursive: true });
      for (const procedure of ["continuity.md", "player-experience.md", "narrative-craft.md"]) {
        await writeFile(join(skillsDir, name, "references", procedure), "# " + procedure + " procedure");
      }
    }
    await mkdir(join(skillsDir, name), { recursive: true });
    await writeFile(join(skillsDir, name, "SKILL.md"), `# ${name}\n`);
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: storyRoot, encoding: "utf8" }).trim();
  git("init", "-qb", "thread");
  git("config", "user.name", "Studio Test");
  git("config", "user.email", "studio@example.test");
  git("add", ".");
  git("commit", "-qm", "Initial Story");
  return { storyRoot, skillsDir, checkpointPath: join(root, "turns.sqlite") };
}

async function runPiWithExtension(
  request: PiRunRequest,
  toolName: string,
  toolArgs: Record<string, unknown>,
) {
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => Promise<void>>>();
  const fakePi = {
    on(name: string, fn: (event: unknown, ctx: unknown) => Promise<void>) {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
    },
    registerCommand() {},
  };
  for (const extension of request.extensions) {
    await extension(fakePi as never);
  }
  const ctx = {
    cwd: "/tmp/story",
    sessionManager: { getSessionId: () => request.sessionId },
    ui: { setStatus() {}, notify() {} },
    model: { provider: "test", name: request.roleConfig.model ?? "mock-model" },
    getContextUsage: () => ({ tokens: 25 }),
  };
  const emit = async (name: string, payload: unknown) => {
    for (const handler of handlers.get(name) ?? []) {
      await handler(payload, ctx);
    }
  };
  const assistant = {
    role: "assistant",
    content: [{ type: "text", text: `Calling ${toolName}` }],
    stopReason: "toolUse",
    usage: { input: 10, output: 5, totalTokens: 15 },
  };
  const finalAssistant = {
    role: "assistant",
    content: [{ type: "text", text: "Completed step." }],
    stopReason: "stop",
    usage: { input: 12, output: 6, totalTokens: 18 },
  };

  await emit("session_start", {});
  await emit("before_agent_start", { prompt: request.prompt, images: [] });
  await emit("turn_start", { turnIndex: 0, timestamp: 1 });
  await emit("before_provider_request", { payload: { messages: [{ role: "user", content: request.prompt }] } });
  await emit("message_end", { message: assistant });

  const match = request.tools.find((candidate) => candidate.name === toolName);
  assert.ok(match, `Expected tool ${toolName}`);
  const toolCallId = `${request.sessionId}-${toolName}`;
  await emit("tool_execution_start", { toolName, toolCallId, args: toolArgs });
  const result = await match.execute("call-1", toolArgs, undefined, undefined, {} as Parameters<typeof match.execute>[4]);
  await emit("tool_execution_end", { toolCallId, isError: false, result });
  await emit("turn_end", { turnIndex: 0, message: finalAssistant, toolResults: [] });
  await emit("agent_end", { messages: [assistant, finalAssistant] });
  await emit("agent_settled", {});
  await emit("session_shutdown", {});
  return { tokens: 33, costUsd: 0.01 };
}

function makeScriptedTracingProvider(steps: Array<{ toolName: string; args: Record<string, unknown>; expectedExtensions: number }>): PiRuntimeProvider {
  return {
    async run(request) {
      const step = steps.shift();
      assert.ok(step, `Unexpected Pi call for role ${request.role}`);
      assert.equal(request.extensions.length, step.expectedExtensions);
      return runPiWithExtension(request, step.toolName, step.args);
    },
  };
}

function ancestorNames(run: RecordedRun, runs: Map<string, RecordedRun>): string[] {
  const names: string[] = [];
  let cursor: RecordedRun | undefined = run;
  const seen = new Set<string>();
  while (cursor?.parent_run_id && !seen.has(cursor.parent_run_id)) {
    seen.add(cursor.parent_run_id);
    const parent = runs.get(cursor.parent_run_id);
    if (!parent) break;
    names.push(parent.name);
    cursor = parent;
  }
  return names;
}

test("StoryEngine nests LangGraph node spans with Pi agent, LLM, and tool spans via langsmith-pi-extension", async (t) => {
  const f = await createStoryFixture(t);
  const { client, runs } = createOfflineTracingClient();

  const runtime = makeScriptedTracingProvider([
    {
      expectedExtensions: 1,
      toolName: "dispatch_units",
      args: {
        units: [{ objective: "Fix typo and finish final review", skills: ["nt-narrative-composition"], review: "final" }],
      },
    },
    {
      expectedExtensions: 1,
      toolName: "edit",
      args: { path: "characters/mara.md", oldText: "harbr", newText: "harbor" },
    },
    {
      expectedExtensions: 1,
      toolName: "submit_review",
      args: { verdict: "pass", summary: "Lens 1 passed.", blockers: [], dispositions: [], suggestions: [] },
    },
    {
      expectedExtensions: 1,
      toolName: "submit_review",
      args: { verdict: "pass", summary: "Lens 2 passed.", blockers: [], dispositions: [], suggestions: [] },
    },
    {
      expectedExtensions: 1,
      toolName: "submit_review",
      args: { verdict: "pass", summary: "Lens 3 passed.", blockers: [], dispositions: [], suggestions: [] },
    },
    {
      expectedExtensions: 1,
      toolName: "complete_turn",
      args: {},
    },
  ]);

  const engine = new StoryEngine({
    ...f,
    runtime,
    roles: {
      planner: { model: "test/planner", thinking: "low" },
      author: { model: "test/author", thinking: "high" },
      reviewer: { model: "test/reviewer", thinking: "medium" },
    },
    tracing: {
      enabled: true,
      client,
      projectName: "offline-studio",
      metadata: { "custom.suite": "tracing-test" },
    },
  });
  t.after(() => engine.close());

  const finalState = await engine.startTurn({
    ownerId: "owner-1",
    threadId: "trace-thread",
    storyRoot: f.storyRoot,
    objective: "Fix typo and run holistic review",
  });
  await client.awaitPendingTraceBatches();
  assert.equal(finalState.pendingAuthorPrompt, null);

  const allRuns = [...runs.values()];
  const turnRoot = allRuns.find((r) => r.name === "story_turn");
  assert.ok(turnRoot, `Expected story_turn root span, got ${allRuns.map((r) => r.name).join(", ")}`);
  assert.equal(turnRoot.parent_run_id ?? null, null);
  assert.equal(turnRoot.session_name ?? turnRoot.project_name, "offline-studio");

  for (const run of allRuns) {
    assert.equal(run.trace_id, turnRoot.trace_id, `Expected ${run.name} to share root trace_id`);
  }

  for (const nodeName of ["intake_and_plan", "author_unit", "merge_and_validate", "independent_review", "commit_checkpoint"]) {
    const nodeRuns = allRuns.filter((r) => r.name === nodeName);
    assert.ok(nodeRuns.length >= 1, `Expected LangGraph node span for ${nodeName}`);
    for (const nodeRun of nodeRuns) {
      assert.ok(ancestorNames(nodeRun, runs).includes("story_turn"), `${nodeName} must nest under story_turn`);
    }
  }

  const piPlannerRuns = allRuns.filter((r) => r.name === "pi_planner");
  const piAuthorRuns = allRuns.filter((r) => r.name === "pi_author");
  const piReviewerRuns = allRuns.filter((r) => r.name.startsWith("pi_reviewer:"));
  assert.equal(piPlannerRuns.length, 2);
  assert.equal(piAuthorRuns.length, 1);
  assert.equal(piReviewerRuns.length, 3);
  assert.deepEqual(piReviewerRuns.map((r) => r.name).sort(), [
    "pi_reviewer:continuity",
    "pi_reviewer:fairness",
    "pi_reviewer:voice",
  ]);

  assert.equal(runs.get(piPlannerRuns[0]!.parent_run_id ?? "")?.name, "intake_and_plan");
  assert.equal(runs.get(piAuthorRuns[0]!.parent_run_id ?? "")?.name, "author_unit");
  for (const reviewerSpan of piReviewerRuns) {
    assert.equal(runs.get(reviewerSpan.parent_run_id ?? "")?.name, "independent_review");
  }

  const piAgentRuns = allRuns.filter((r) => r.name === "Pi agent run");
  assert.equal(piAgentRuns.length, 6);
  const piWrapperIds = new Set([...piPlannerRuns, ...piAuthorRuns, ...piReviewerRuns].map((r) => r.id));
  for (const agentRun of piAgentRuns) {
    assert.ok(piWrapperIds.has(agentRun.parent_run_id ?? ""), "Pi agent run must link directly to pi_<role> span");
    const piTurn = allRuns.find((r) => r.name === "Pi turn 0" && r.parent_run_id === agentRun.id);
    assert.ok(piTurn, "Expected Pi turn 0 child under Pi agent run");
    const llmRun = allRuns.find((r) => r.run_type === "llm" && r.parent_run_id === piTurn.id);
    const toolRun = allRuns.find((r) => r.run_type === "tool" && r.parent_run_id === piTurn.id);
    assert.ok(llmRun, "Expected LLM span under Pi turn 0");
    assert.ok(toolRun, "Expected tool span under Pi turn 0");
    assert.ok(ancestorNames(toolRun, runs).includes("story_turn"));
  }

  assert.doesNotMatch(
    JSON.stringify(allRuns.map((r) => ({ extra: r.extra, metadata: r.metadata }))),
    /test-secret-api-key/,
  );
});

test("StoryEngine inherits an ambient LangSmith RunTree via withRunTree when tracing is not disabled", async (t) => {
  const f = await createStoryFixture(t);
  const { client, runs } = createOfflineTracingClient();
  const ambientParent = new RunTree({
    name: "caller-workflow",
    run_type: "chain",
    client,
    project_name: "ambient-project",
    tracingEnabled: true,
  });

  const runtime = makeScriptedTracingProvider([
    {
      expectedExtensions: 1,
      toolName: "dispatch_units",
      args: { units: [{ objective: "Fix typo", skills: ["nt-narrative-composition"], review: "trivial" }] },
    },
    {
      expectedExtensions: 1,
      toolName: "edit",
      args: { path: "characters/mara.md", oldText: "harbr", newText: "harbor" },
    },
    {
      expectedExtensions: 1,
      toolName: "complete_turn",
      args: {},
    },
  ]);

  const engine = new StoryEngine({ ...f, runtime });
  t.after(() => engine.close());

  await withRunTree(ambientParent, () =>
    engine.startTurn({
      ownerId: "owner-1",
      threadId: "ambient-thread",
      storyRoot: f.storyRoot,
      objective: "Fix typo",
    }),
  );
  await client.awaitPendingTraceBatches();

  const allRuns = [...runs.values()];
  const storyTurn = allRuns.find((r) => r.name === "story_turn");
  assert.ok(storyTurn);
  assert.equal(storyTurn.parent_run_id, ambientParent.id);
  assert.equal(storyTurn.trace_id, ambientParent.trace_id);
  const agentRuns = allRuns.filter((r) => r.name === "Pi agent run");
  assert.equal(agentRuns.length, 3);
  for (const agentRun of agentRuns) {
    assert.ok(ancestorNames(agentRun, runs).includes("story_turn"));
  }
});

test("StoryEngine omits tracing extensions and suppresses spans when tracing is disabled", async (t) => {
  const f = await createStoryFixture(t);
  const { client, runs } = createOfflineTracingClient();
  let fetchCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetchCalls++;
    throw new Error("Unexpected HTTP trace request while tracing is disabled");
  }) as typeof fetch;
  const prevTracing = process.env.LANGSMITH_TRACING;
  const prevV2 = process.env.LANGCHAIN_TRACING_V2;
  const prevPi = process.env.TRACE_TO_LANGSMITH;
  const prevKey = process.env.LANGSMITH_API_KEY;
  process.env.LANGSMITH_TRACING = "true";
  process.env.LANGCHAIN_TRACING_V2 = "true";
  process.env.TRACE_TO_LANGSMITH = "true";
  process.env.LANGSMITH_API_KEY = "test-secret-api-key";
  t.after(() => {
    globalThis.fetch = origFetch;
    if (prevTracing === undefined) delete process.env.LANGSMITH_TRACING;
    else process.env.LANGSMITH_TRACING = prevTracing;
    if (prevV2 === undefined) delete process.env.LANGCHAIN_TRACING_V2;
    else process.env.LANGCHAIN_TRACING_V2 = prevV2;
    if (prevPi === undefined) delete process.env.TRACE_TO_LANGSMITH;
    else process.env.TRACE_TO_LANGSMITH = prevPi;
    if (prevKey === undefined) delete process.env.LANGSMITH_API_KEY;
    else process.env.LANGSMITH_API_KEY = prevKey;
  });

  const ambientParent = new RunTree({
    name: "ambient-should-suppress",
    run_type: "chain",
    client,
    tracingEnabled: true,
  });

  const runtime = makeScriptedTracingProvider([
    {
      expectedExtensions: 0,
      toolName: "dispatch_units",
      args: { units: [{ objective: "Fix typo", skills: ["nt-narrative-composition"], review: "trivial" }] },
    },
    {
      expectedExtensions: 0,
      toolName: "edit",
      args: { path: "characters/mara.md", oldText: "harbr", newText: "harbor" },
    },
    {
      expectedExtensions: 0,
      toolName: "complete_turn",
      args: {},
    },
  ]);

  const engine = new StoryEngine({
    ...f,
    runtime,
    tracing: { enabled: false, client },
  });
  t.after(() => engine.close());

  await withRunTree(ambientParent, () =>
    engine.startTurn({
      ownerId: "owner-1",
      threadId: "suppressed-thread",
      storyRoot: f.storyRoot,
      objective: "Fix typo",
    }),
  );
  await new Promise((r) => setTimeout(r, 50));
  await client.awaitPendingTraceBatches();
  assert.equal(fetchCalls, 0);
  assert.equal(runs.size, 0);
});

test("StoryEngine preserves domain author metadata, recursively strips nested secrets, and validates tracing config", async (t) => {
  const f = await createStoryFixture(t);
  const { client, runs } = createOfflineTracingClient();

  const runtime = makeScriptedTracingProvider([
    {
      expectedExtensions: 1,
      toolName: "dispatch_units",
      args: { units: [{ objective: "Fix typo", skills: ["nt-narrative-composition"], review: "trivial" }] },
    },
    {
      expectedExtensions: 1,
      toolName: "edit",
      args: { path: "characters/mara.md", oldText: "harbr", newText: "harbor" },
    },
    {
      expectedExtensions: 1,
      toolName: "complete_turn",
      args: {},
    },
  ]);

  const unconfigured = new StoryEngine({
    ...f,
    runtime,
    tracing: { enabled: true },
  });
  await assert.rejects(
    unconfigured.startTurn({
      ownerId: "owner-1",
      threadId: "missing-creds",
      storyRoot: f.storyRoot,
      objective: "Fix typo",
    }),
    /no client, API key, or endpoint/i,
  );
  unconfigured.close();

  const engine = new StoryEngine({
    ...f,
    runtime,
    tracing: {
      enabled: true,
      client,
      projectName: "metadata-test",
      metadata: {
        authorId: "author-42",
        authority: "user-protected",
        auth: "should-strip-top-auth",
        nested: {
          keepMe: "visible",
          apiKey: "nested-secret-api-key",
          authToken: "nested-secret-token",
          list: [{ password: "nested-secret-password", note: "ok" }],
        },
      },
    },
  });
  t.after(() => engine.close());

  await engine.startTurn({
    ownerId: "owner-1",
    threadId: "metadata-thread",
    storyRoot: f.storyRoot,
    objective: "Fix typo",
  });
  await client.awaitPendingTraceBatches();

  const turnRoot = [...runs.values()].find((r) => r.name === "story_turn");
  assert.ok(turnRoot);
  const serialized = JSON.stringify([...runs.values()].map((r) => ({ extra: r.extra, metadata: r.metadata })));
  assert.match(serialized, /author-42/);
  assert.match(serialized, /user-protected/);
  assert.match(serialized, /visible/);
  assert.doesNotMatch(serialized, /should-strip-top-auth|nested-secret-api-key|nested-secret-token|nested-secret-password/);
});
