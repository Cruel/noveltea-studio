test("createPiRuntimeProvider reuses persisted writer sessions across revision rounds with delta-only usage", async (t) => {
  const f = await createFixture(t);
  const lunaModel = makeModel("openai-codex", "gpt-6-luna");

  let plannerRuns = 0;
  let reviewerRuns = 0;
  let sawPriorWriterTurn = false;
  let writerCalls = 0;

  const fake = createFakeModelRuntime([lunaModel], (call) => {
    const role = roleFromTools(call.toolNames);
    const lastMessage = call.context.messages.at(-1);
    if (role === "planner") {
      if (lastMessage?.role === "toolResult") {
        return { text: "Done.", inputTokens: 10, outputTokens: 5, costUsd: 0.001 };
      }
      plannerRuns++;
      if (plannerRuns === 1) {
        // All planners receive adaptive unit-sizing guidance.
        assert.match(call.systemPrompt, /one cohesive Work unit/i);
        return {
          toolCalls: [
            {
              name: "dispatch_units",
              arguments: {
                units: [
                  {
                    objective: "Polish Mara's description",
                    skills: ["nt-character-development"],
                    review: "standard",
                  },
                ],
              },
            },
          ],
          inputTokens: 50,
          outputTokens: 20,
          costUsd: 0.002,
        };
      }
      return {
        toolCalls: [{ name: "complete_turn", arguments: { response: "Done." } }],
        inputTokens: 40,
        outputTokens: 10,
        costUsd: 0.001,
      };
    }

    if (role === "author") {
      writerCalls++;
      if (writerCalls === 1) {
        return {
          toolCalls: [
            {
              name: "edit",
              arguments: {
                path: "characters/mara.md",
                oldText: "Mara watches the harbr.",
                newText: "Mara watches the rain-slick harbor.",
              },
            },
          ],
          inputTokens: 100,
          cacheReadTokens: 200,
          cacheWriteTokens: 50,
          outputTokens: 25,
          costUsd: 0.003,
        };
      }
      if (writerCalls === 2) {
        return { text: "First draft complete.", inputTokens: 60, outputTokens: 15, costUsd: 0.001 };
      }
      if (writerCalls === 3) {
        // Reopened session must contain the earlier assistant text from round 1.
        sawPriorWriterTurn = call.context.messages.some(
          (m) =>
            m.role === "assistant" &&
            Array.isArray(m.content) &&
            m.content.some((block) => block.type === "text" && block.text.includes("First draft complete.")),
        );
        return {
          toolCalls: [
            {
              name: "edit",
              arguments: {
                path: "characters/mara.md",
                oldText: "Mara watches the rain-slick harbor.",
                newText: "Mara watches the snowbound harbor.",
              },
            },
          ],
          inputTokens: 120,
          outputTokens: 30,
          costUsd: 0.004,
        };
      }
      return { text: "Revised to snowbound.", inputTokens: 70, outputTokens: 10, costUsd: 0.001 };
    }

    if (lastMessage?.role === "toolResult") {
      return { text: "Submitted.", inputTokens: 10, outputTokens: 5, costUsd: 0.001 };
    }
    reviewerRuns++;
    if (reviewerRuns === 1) {
      return {
        toolCalls: [
          {
            name: "submit_review",
            arguments: {
              verdict: "revise",
              summary: "Setting drift: rain contradicts snowbound setting.",
              blockers: [{ summary: "Replace rain-slick with snowbound harbor.", paths: ["characters/mara.md"], evidence: "rain-slick contradicts setting", resolution: "description says snowbound" }],
              dispositions: [],
              suggestions: [],
            },
          },
        ],
        inputTokens: 80,
        outputTokens: 20,
        costUsd: 0.002,
      };
    }
    return {
      toolCalls: [
        {
          name: "submit_review",
          arguments: {
            verdict: "pass",
            summary: "Setting drift resolved.",
            blockers: [], dispositions: [{ id: "unit-r1-1", status: "resolved", evidence: "Description now snowbound." }],
            suggestions: [],
          },
        },
      ],
      inputTokens: 80,
      outputTokens: 20,
      costUsd: 0.002,
    };
  });

  const engine = new StoryEngine({
    runtime: createPiRuntimeProvider({
      modelRuntime: fake.runtime,
      sessionsDir: f.sessionsDir,
    }),
    checkpointPath: f.checkpointPath,
    skillsDir: f.skillsDir,
    roles: {
      planner: { model: "openai-codex/gpt-6-luna" },
      author: { model: "openai-codex/gpt-6-luna" },
      reviewer: { model: "openai-codex/gpt-6-luna" },
    },
    tracing: { enabled: false },
  });
  t.after(() => engine.close());

  const state = await engine.startTurn({
    ownerId: "owner-reuse",
    threadId: "thread-reuse",
    storyRoot: f.storyRoot,
    objective: "Polish Mara's harbor line.",
  });

  assert.equal(state.pendingAuthorPrompt, null);
  assert.equal(sawPriorWriterTurn, true, "Revision round must reopen the same writer Pi session");
  assert.match(await readFile(join(f.storyRoot, "characters/mara.md"), "utf8"), /snowbound harbor/);
  // Exact delta accounting: must NOT double-count round 1 writer tokens/cost when session is reopened.
  const expectedTokens =
    (50 + 20) +
    (100 + 25 + 200 + 50) + (60 + 15) +
    (80 + 20) +
    (120 + 30) + (70 + 10) +
    (80 + 20) +
    (40 + 10);
  const expectedCost = 0.002 + 0.003 + 0.001 + 0.002 + 0.004 + 0.001 + 0.002 + 0.001;
  assert.equal(state.usage.calls, 8);
  assert.equal(state.usage.tokens, expectedTokens);
  assert.deepEqual(state.usage.tokenBreakdown, { input: 600, cacheRead: 200, cacheWrite: 50, output: 150 });
  assert.deepEqual((await engine.inspectThread({ ownerId: "owner-reuse", threadId: "thread-reuse" }))?.usage.tokenBreakdown, state.usage.tokenBreakdown);
  assert.ok(Math.abs(state.usage.costUsd - expectedCost) < 1e-9, `Expected ${expectedCost}, got ${state.usage.costUsd}`);
});

test("createPiRuntimeProvider enforces remainingBudget mid-run, handles abort/cancel, isolates per-owner runtimes, and redacts provider errors", async (t) => {
  const f = await createFixture(t);
  const solModel = makeModel("openai-codex", "gpt-6.2-sol");
  const seenOwners: string[] = [];

  // 1. Mid-run model_calls budget pause + resume with raised budget.
  let plannerStep = 0;
  let authorCalls = 0;
  const fakeBudget = createFakeModelRuntime([solModel], (call) => {
    const role = roleFromTools(call.toolNames);
    const lastMessage = call.context.messages.at(-1);
    if (role === "planner") {
      if (lastMessage?.role === "toolResult") return { text: "Ok.", inputTokens: 10, outputTokens: 5, costUsd: 0.001 };
      plannerStep++;
      if (plannerStep === 1) {
        return {
          toolCalls: [
            {
              name: "dispatch_units",
              arguments: {
                units: [
                  {
                    objective: "Fix typo trivially",
                    skills: ["nt-narrative-composition"],
                    review: "trivial",
                  },
                ],
              },
            },
          ],
          inputTokens: 20,
          outputTokens: 10,
          costUsd: 0.001,
        };
      }
      return { toolCalls: [{ name: "complete_turn", arguments: { response: "Done." } }], inputTokens: 20, outputTokens: 10, costUsd: 0.001 };
    }
    authorCalls++;
    if (authorCalls === 1) {
      return {
        toolCalls: [
          {
            name: "edit",
            arguments: {
              path: "characters/mara.md",
              oldText: "Mara watches the harbr.",
              newText: "Mara watches the harbor.",
            },
          },
        ],
        inputTokens: 30,
        outputTokens: 10,
        costUsd: 0.001,
      };
    }
    return { text: "Finished.", inputTokens: 20, outputTokens: 10, costUsd: 0.001 };
  });

  const budgetEngine = new StoryEngine({
    runtime: createPiRuntimeProvider({
      modelRuntime: (ownerId) => {
        seenOwners.push(ownerId);
        return fakeBudget.runtime;
      },
      sessionsDir: f.sessionsDir,
    }),
    checkpointPath: f.checkpointPath,
    skillsDir: f.skillsDir,
    roles: {
      planner: { model: "openai-codex/gpt-6.2-sol" },
      author: { model: "openai-codex/gpt-6.2-sol" },
    },
    tracing: { enabled: false },
  });
  t.after(() => budgetEngine.close());

  // Planner uses 1 call; budget of 2 allows only 1 author call, forcing a mid-session budget pause.
  const paused = await budgetEngine.startTurn({
    ownerId: "tenant-alpha",
    threadId: "thread-budget",
    storyRoot: f.storyRoot,
    objective: "Fix harbor typo",
    budget: { maxModelCalls: 2 },
  });
  assert.equal(paused.pendingAuthorPrompt?.kind, "turn_pause");
  if (paused.pendingAuthorPrompt?.kind === "turn_pause") {
    assert.equal(paused.pendingAuthorPrompt.reason, "budget");
    assert.equal(paused.pendingAuthorPrompt.limit, "model_calls");
  }
  assert.equal(paused.usage.calls, 2);
  assert.ok(seenOwners.length >= 2 && seenOwners.every((id) => id === "tenant-alpha"));

  const resumed = await budgetEngine.resumeTurn({
    ownerId: "tenant-alpha",
    threadId: "thread-budget",
    response: { kind: "continue", budget: { maxModelCalls: 10 } },
  });
  assert.equal(resumed.pendingAuthorPrompt, null);
  assert.equal(f.git("rev-list", "--count", "HEAD"), "2");
  assert.match(await readFile(join(f.storyRoot, "characters/mara.md"), "utf8"), /Mara watches the harbor\./);

  // 2. Provider error redaction (must never leak secret strings from stopReason: "error" or thrown SDK errors).
  const errorFixture = await createFixture(t);
  const secretToken = "sk-live-secret-999-do-not-leak";
  const fakeError = createFakeModelRuntime([solModel], () => ({
    stopReason: "error",
    errorMessage: `HTTP 401 Authorization: Bearer ${secretToken}`,
  }));
  const errorEngine = new StoryEngine({
    runtime: createPiRuntimeProvider({
      modelRuntime: fakeError.runtime,
      sessionsDir: errorFixture.sessionsDir,
    }),
    checkpointPath: errorFixture.checkpointPath,
    skillsDir: errorFixture.skillsDir,
    roles: { planner: { model: "openai-codex/gpt-6.2-sol" } },
    tracing: { enabled: false },
  });
  t.after(() => errorEngine.close());

  await assert.rejects(
    () =>
      errorEngine.startTurn({
        ownerId: "owner-err",
        threadId: "thread-err",
        storyRoot: errorFixture.storyRoot,
        objective: "Trigger provider error",
      }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(!error.message.includes(secretToken), `Leaked secret in error message: ${error.message}`);
      assert.match(error.message, /did not complete/i);
      return true;
    },
  );

  // 3. Cancel aborts an in-flight Pi session cleanly and leaves commitSha untouched.
  const cancelFixture = await createFixture(t);
  const initialSha = cancelFixture.git("rev-parse", "HEAD");
  let enteredSlowAuthor: (() => void) | undefined;
  const slowAuthorReady = new Promise<void>((resolveReady) => {
    enteredSlowAuthor = resolveReady;
  });
  let cancelPlanner = 0;
  const fakeCancel = createFakeModelRuntime([solModel], (call) => {
    const role = roleFromTools(call.toolNames);
    const lastMessage = call.context.messages.at(-1);
    if (role === "planner") {
      if (lastMessage?.role === "toolResult") return { text: "Dispatched." };
      cancelPlanner++;
      return {
        toolCalls: [
          {
            name: "dispatch_units",
            arguments: {
              units: [{ objective: "Slow edit", skills: ["nt-narrative-composition"], review: "trivial" }],
            },
          },
        ],
      };
    }
    enteredSlowAuthor?.();
    return { text: "Never finishes", delayMs: 5_000 };
  });
  const cancelEngine = new StoryEngine({
    runtime: createPiRuntimeProvider({
      modelRuntime: fakeCancel.runtime,
      sessionsDir: cancelFixture.sessionsDir,
    }),
    checkpointPath: cancelFixture.checkpointPath,
    skillsDir: cancelFixture.skillsDir,
    roles: {
      planner: { model: "openai-codex/gpt-6.2-sol" },
      author: { model: "openai-codex/gpt-6.2-sol" },
    },
    tracing: { enabled: false },
  });
  t.after(() => cancelEngine.close());

  const turnPromise = cancelEngine.startTurn({
    ownerId: "owner-cancel",
    threadId: "thread-cancel",
    storyRoot: cancelFixture.storyRoot,
    objective: "Slow edit to cancel",
  });
  await slowAuthorReady;
  assert.equal(await cancelEngine.cancelTurn({ ownerId: "owner-cancel", threadId: "thread-cancel" }), true);
  const cancelled = await turnPromise;
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.commitSha, initialSha);
  assert.equal(cancelFixture.git("rev-parse", "HEAD"), initialSha);
  assert.equal(cancelPlanner, 1);
});
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Client } from "langsmith";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Context,
  type JsonObject,
  type Model,
  type ModelsSimpleStreamOptions,
  type ToolCall,
} from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  ACTIVE_NOVELTEA_SKILLS,
  StoryEngine,
  createPiRuntimeProvider,
  createLocalWorkspaceBackend,
  createMixedRoleConfigs,
  resolveInstalledSkills,
  type PiRole,
  type PiRoleConfigs,
} from "../src/index.js";
import { assessNarrative } from "./narrative-rubric.js";

interface RecordedModelCall {
  readonly model: Model<Api>;
  readonly context: Context;
  readonly options?: ModelsSimpleStreamOptions;
  readonly systemPrompt: string;
  readonly toolNames: readonly string[];
}

interface ScriptedTurn {
  readonly text?: string;
  readonly toolCalls?: readonly { readonly name: string; readonly arguments: JsonObject }[];
  readonly stopReason?: "stop" | "length" | "toolUse" | "error" | "aborted";
  readonly errorMessage?: string;
  readonly inputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly outputTokens?: number;
  readonly costUsd?: number;
  readonly delayMs?: number;
}

function makeModel(provider: string, id: string): Model<Api> {
  return {
    id,
    name: id,
    api: "openai-responses",
    provider,
    baseUrl: "https://example.invalid/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 0.25 },
    contextWindow: 272_000,
    maxTokens: 32_000,
  };
}

function systemPromptOf(context: Context): string {
  if (typeof context.systemPrompt === "string" && context.systemPrompt.length > 0) return context.systemPrompt;
  const systemMessages = context.messages.filter((m) => (m as { role: string }).role === "system");
  return systemMessages
    .map((m) => {
      const parts: string[] = [];
      const content = (m as { content?: unknown }).content;
      if (typeof content === "string" && content.length > 0) parts.push(content);
      const sections = (m as { sections?: Record<string, string> }).sections;
      if (sections) parts.push(...Object.values(sections));
      return parts.join("\n");
    })
    .join("\n");
}

function declaredToolNamesOf(context: Context): string[] {
  const active = new Set<string>((context.tools ?? []).map((t) => t.name));
  for (const message of context.messages) {
    if ((message as { role: string }).role !== "system") continue;
    const sys = message as {
      toolsAdded?: Array<{ name: string }>;
      toolsRemoved?: string[];
    };
    for (const tool of sys.toolsAdded ?? []) {
      active.add(tool.name);
    }
    for (const name of sys.toolsRemoved ?? []) {
      active.delete(name);
    }
  }
  return [...active];
}

function createFakeModelRuntime(
  models: readonly Model<Api>[],
  respond: (call: RecordedModelCall, index: number) => ScriptedTurn | Promise<ScriptedTurn>,
  options: { readonly availableProviderIds?: readonly string[]; readonly authError?: Error } = {},
) {
  const calls: RecordedModelCall[] = [];
  const availableProviders = new Set(options.availableProviderIds ?? models.map((m) => m.provider));
  let callSeq = 0;

  const runtime = {
    getModel(provider: string, modelId: string) {
      return models.find((m) => m.provider === provider && m.id === modelId);
    },
    getModels(provider?: string) {
      return provider ? models.filter((m) => m.provider === provider) : [...models];
    },
    async getAvailable(provider?: string) {
      if (options.authError) throw options.authError;
      return models.filter((m) => availableProviders.has(m.provider) && (!provider || m.provider === provider));
    },
    hasConfiguredAuth(provider: string) {
      return availableProviders.has(provider);
    },
    async getAuth(modelOrProvider: string | Model<Api>) {
      if (options.authError) throw options.authError;
      const provider = typeof modelOrProvider === "string" ? modelOrProvider : modelOrProvider.provider;
      if (!availableProviders.has(provider)) return undefined;
      return { auth: { type: "api_key", apiKey: "test-key" } };
    },
    async settleCredentialWrites() {},
    streamSimple(model: Model<Api>, context: Context, streamOptions?: ModelsSimpleStreamOptions) {
      const stream = createAssistantMessageEventStream();
      const index = callSeq++;
      const recorded: RecordedModelCall = {
        model,
        context,
        options: streamOptions,
        systemPrompt: systemPromptOf(context),
        toolNames: declaredToolNamesOf(context),
      };
      calls.push(recorded);

      void (async () => {
        try {
          const scripted = await respond(recorded, index);
          if (scripted.delayMs) {
            await new Promise<void>((resolveDelay, rejectDelay) => {
              const timer = setTimeout(resolveDelay, scripted.delayMs);
              const onAbort = () => {
                clearTimeout(timer);
                rejectDelay(new Error("aborted"));
              };
              if (streamOptions?.signal?.aborted) {
                onAbort();
                return;
              }
              streamOptions?.signal?.addEventListener("abort", onAbort, { once: true });
            });
          }
          if (streamOptions?.signal?.aborted) {
            const abortedMsg: AssistantMessage = {
              role: "assistant",
              content: [],
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: "aborted",
              timestamp: Date.now(),
            };
            stream.push({ type: "error", reason: "aborted", error: abortedMsg });
            stream.end(abortedMsg);
            return;
          }

          const input = scripted.inputTokens ?? 100;
          const output = scripted.outputTokens ?? 25;
          const cacheRead = scripted.cacheReadTokens ?? 0;
          const cacheWrite = scripted.cacheWriteTokens ?? 0;
          const cost = scripted.costUsd ?? 0.002;
          const content: AssistantMessage["content"] = [];
          if (scripted.text) {
            content.push({ type: "text", text: scripted.text });
          }
          for (let i = 0; i < (scripted.toolCalls?.length ?? 0); i++) {
            const tc = scripted.toolCalls![i]!;
            const item: ToolCall = {
              type: "toolCall",
              id: `call_${index}_${i}`,
              name: tc.name,
              arguments: tc.arguments,
            };
            content.push(item);
          }
          const stopReason: "stop" | "length" | "toolUse" | "error" | "aborted" =
            scripted.stopReason ?? (scripted.toolCalls?.length ? "toolUse" : "stop");
          const message: AssistantMessage = {
            role: "assistant",
            content,
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: {
              input,
              output,
              cacheRead,
              cacheWrite,
              totalTokens: input + output + cacheRead + cacheWrite,
              cost: { input: cost / 2, output: cost / 2, cacheRead: 0, cacheWrite: 0, total: cost },
            },
            stopReason,
            ...(scripted.errorMessage ? { errorMessage: scripted.errorMessage } : {}),
            timestamp: Date.now(),
          };
          if (stopReason === "error" || stopReason === "aborted") {
            stream.push({ type: "error", reason: stopReason, error: message });
            stream.end(message);
          } else {
            stream.push({ type: "done", reason: stopReason, message });
            stream.end(message);
          }
        } catch {
          const abortedMsg: AssistantMessage = {
            role: "assistant",
            content: [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "aborted",
            timestamp: Date.now(),
          };
          stream.push({ type: "error", reason: "aborted", error: abortedMsg });
          stream.end(abortedMsg);
        }
      })();

      return stream;
    },
  } as unknown as ModelRuntime;

  return { runtime, calls };
}

async function createFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pi-provider-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const storyRoot = join(root, "story");
  const skillsDir = join(root, "skills");
  const sessionsDir = join(root, "sessions");
  const checkpointPath = join(root, "turns.sqlite");

  await mkdir(join(storyRoot, "characters"), { recursive: true });
  await mkdir(join(storyRoot, "creative-direction"), { recursive: true });
  await writeFile(
    join(storyRoot, "characters/mara.md"),
    "---\nschema: '0.1'\ntype: character\nid: character.mara\ntitle: Mara\nstatus: draft\ndecisions: []\nmotivation: Keep the harbor lantern lit.\n---\nMara watches the harbr.\n",
  );
  await writeFile(
    join(storyRoot, "creative-direction/harbor.md"),
    "---\nschema: '0.1'\ntype: creative-direction\nid: creative-direction.harbor\ntitle: Harbor\nstatus: approved\ndecisions: []\npremise: A watchkeeper races the tide.\ncentral_conflict: Fog hides the reef.\ngenre: Mystery\ntone: Quiet tension\nplayer_experience: Warn the fleet.\nscope: One evening on the quay.\n---\nMara keeps watch until the fleet returns.\n",
  );

  for (const name of ACTIVE_NOVELTEA_SKILLS) {
    if (name === "nt-narrative-review") {
      await mkdir(join(skillsDir, name, "references"), { recursive: true });
      for (const procedure of ["continuity.md", "player-experience.md", "narrative-craft.md"]) {
        await writeFile(join(skillsDir, name, "references", procedure), "# " + procedure + " procedure");
      }
    }
    await mkdir(join(skillsDir, name, "references"), { recursive: true });
    const disableLine = name === "nt-story-orchestrate" ? "disable-model-invocation: true\n" : "";
    await writeFile(
      join(skillsDir, name, "SKILL.md"),
      `---\nname: ${name}\ndescription: Skill guide for ${name}.\n${disableLine}---\n# ${name}\nRead references/guide.md.\n`,
    );
    await writeFile(join(skillsDir, name, "references/guide.md"), `# ${name} reference\n`);
    await writeFile(join(skillsDir, name, "references/sources.md"), "Provenance");
    await writeFile(join(skillsDir, name, "references/compatibility.md"), "Compatibility");
  }

  const git = (...args: string[]) => execFileSync("git", args, { cwd: storyRoot, encoding: "utf8" }).trim();
  git("init", "-qb", "thread");
  git("config", "user.name", "Provider Test");
  git("config", "user.email", "provider@example.test");
  git("add", ".");
  git("commit", "-qm", "Initial Story");

  return { root, storyRoot, skillsDir, sessionsDir, checkpointPath, git };
}

function roleFromTools(toolNames: readonly string[]): PiRole {
  if (toolNames.includes("dispatch_units")) return "planner";
  if (toolNames.includes("submit_review")) return "reviewer";
  return "author";
}

test("the Pi reviewer follows the narrative rubric submission contract", async (t) => {
  const f = await createFixture(t);
  const model = makeModel("openai-codex", "gpt-6.2-sol");
  const grade = { score: 2, evidence: "Example evidence for the submission contract." };
  const criteria = { prose: grade, mystery: grade, branchContinuity: grade, endings: grade };
  const fake = createFakeModelRuntime([model], (call, index) => {
    if (index === 0) {
      return { toolCalls: [{
        name: "submit_narrative_rubric",
        arguments: { criteria, endings: [{
          routeId: "route", eventId: "event.ending", branchId: "event.ending#choice/reveal",
          contentId: "authored-content.ending", consequence: "The truth becomes public.",
        }] },
      }] };
    }
    if (index === 1) {
      return { toolCalls: [{ name: "submit_narrative_rubric", arguments: { criteria, endings: [] } }] };
    }
    return { text: "Assessment recorded." };
  });
  const result = await assessNarrative({
    runtime: createPiRuntimeProvider({ modelRuntime: fake.runtime, sessionsDir: f.sessionsDir }),
    roleConfig: { model: "openai-codex/gpt-6.2-sol" },
    storyRoot: f.storyRoot,
    skillsDir: f.skillsDir,
    commitSha: f.git("rev-parse", "HEAD"),
    metrics: { routes: [], routeBounds: {}, contentFootprint: { totalWordCount: 0, authoredContent: [] } },
    files: new Map(),
  });

  const call = fake.calls[0];
  assert.ok(call);
  assert.match(call.systemPrompt, /Independent reviewer \(read-only\)/);
  assert.doesNotMatch(call.systemPrompt, /\bsubmit_review\b/);
  assert.ok(call.toolNames.includes("submit_narrative_rubric"));
  assert.ok(!call.toolNames.includes("submit_review"));
  const request = call.context.messages.find((message) => message.role === "user");
  assert.match(JSON.stringify(request?.content), /Use submit_narrative_rubric to record one successful assessment/);
  assert.match(call.systemPrompt, /If the tool rejects the submission, correct the arguments and retry/);
  const rejected = fake.calls[1]?.context.messages.at(-1);
  assert.equal(rejected?.role, "toolResult");
  assert.equal(rejected.isError, true);
  assert.equal(fake.calls.length, 2, "Accepted rubric submission terminates without a follow-up model call");
  const paths = (await readdir(f.sessionsDir, { recursive: true })).filter(path => path.endsWith(".jsonl"));
  const sessions = await Promise.all(paths.map(async path =>
    (await readFile(join(f.sessionsDir, path), "utf8")).trim().split("\n")
      .map(line => JSON.parse(line)).filter(entry => entry.type === "message").map(entry => entry.message),
  ));
  const accepted = sessions.find(messages =>
    messages.some(message => message.role === "toolResult" && message.toolName === "submit_narrative_rubric"),
  )?.at(-1);
  assert.equal(accepted?.role, "toolResult");
  assert.equal(accepted.toolName, "submit_narrative_rubric");
  assert.equal(accepted.isError, false);
  assert.deepEqual(result.report, { criteria, endings: [] });
});

test("createPiRuntimeProvider executes a StoryEngine Turn with per-role models, uniform thinking levels, host-resolved skills, zero bash, and usage capture", async (t) => {
  const f = await createFixture(t);
  const solModel = makeModel("openai-codex", "gpt-6.2-sol");
  const lunaModel = makeModel("openai-codex", "gpt-6-luna");

  let plannerCount = 0;
  let authorStep = 0;
  let reviewerStep = 0;

  const fake = createFakeModelRuntime([solModel, lunaModel], (call) => {
    const role = roleFromTools(call.toolNames);
    if (role === "planner") {
      const hasToolResult = call.context.messages.at(-1)?.role === "toolResult";
      if (hasToolResult) {
        return { text: "Planned.", inputTokens: 40, outputTokens: 10, costUsd: 0.001 };
      }
      plannerCount++;
      if (plannerCount === 1) {
        return {
          toolCalls: [
            {
              name: "dispatch_units",
              arguments: {
                units: [
                  {
                    objective: "Fix the harbor typo in characters/mara.md",
                    skills: ["nt-narrative-composition"],
                    review: "standard",
                  },
                ],
              },
            },
          ],
          inputTokens: 200,
          outputTokens: 50,
          costUsd: 0.004,
        };
      }
      return {
        toolCalls: [{ name: "complete_turn", arguments: { response: "Done." } }],
        inputTokens: 150,
        outputTokens: 30,
        costUsd: 0.003,
      };
    }

    if (role === "author") {
      authorStep++;
      if (authorStep === 1) {
        return {
          toolCalls: [
            {
              name: "edit",
              arguments: {
                path: "characters/mara.md",
                oldText: "Mara watches the harbr.",
                newText: "Mara watches the harbor.",
              },
            },
          ],
          inputTokens: 300,
          outputTokens: 60,
          costUsd: 0.005,
        };
      }
      if (authorStep === 2) {
        return {
          toolCalls: [{ name: "ask_author", arguments: {
            questions: [{ id: "approval", prompt: "Should I keep the corrected draft?", options: [], allowFreeText: true, allowDelegation: true }],
            allowDelegateRemaining: true,
          } }],
          inputTokens: 100,
          outputTokens: 20,
          costUsd: 0.001,
        };
      }
      const result = call.context.messages.at(-1);
      assert.equal(result?.role, "toolResult");
      if (result?.role === "toolResult") {
        assert.equal(result.isError, true);
        assert.match(JSON.stringify(result.content), /finish.*turn.*approval gates/i);
      }
      return { text: "Fixed typo.", inputTokens: 120, outputTokens: 20, costUsd: 0.002 };
    }

    reviewerStep++;
    if (reviewerStep === 1) {
      return {
        toolCalls: [
          {
            name: "submit_review",
            arguments: {
              verdict: "pass",
              summary: "Typo fixed cleanly.",
              blockers: [], dispositions: [],
              suggestions: [],
            },
          },
        ],
        inputTokens: 220,
        outputTokens: 40,
        costUsd: 0.003,
      };
    }
    return { text: "Review submitted.", inputTokens: 80, outputTokens: 15, costUsd: 0.001 };
  });

  const runtime = createPiRuntimeProvider({
    modelRuntime: fake.runtime,
    sessionsDir: f.sessionsDir,
  });

  const engine = new StoryEngine({
    runtime,
    checkpointPath: f.checkpointPath,
    skillsDir: f.skillsDir,
    roles: {
      planner: { model: "openai-codex/gpt-6.2-sol", thinking: "medium" },
      author: { model: "openai-codex/gpt-6-luna", thinking: "low" },
      reviewer: { model: "openai-codex/gpt-6-luna" },
    },
    tracing: { enabled: false },
  });
  t.after(() => engine.close());

  const state = await engine.startTurn({
    ownerId: "owner-1",
    threadId: "thread-1",
    storyRoot: f.storyRoot,
    objective: "Fix the harbor typo in Mara's sheet.",
  });

  assert.equal(state.pendingAuthorPrompt, null);
  assert.equal(f.git("rev-list", "--count", "HEAD"), "2");
  assert.match(await readFile(join(f.storyRoot, "characters/mara.md"), "utf8"), /Mara watches the harbor\./);

  // Zero raw bash tool in any model call; expected confined tools present.
  for (const call of fake.calls) {
    assert.ok(!call.toolNames.includes("bash"), `bash must never be exposed, got ${call.toolNames.join(", ")}`);
    assert.ok(call.toolNames.includes("noveltea_narrative"));
    assert.ok(call.toolNames.includes("read"));
  }

  const plannerCalls = fake.calls.filter((c) => roleFromTools(c.toolNames) === "planner");
  const authorCalls = fake.calls.filter((c) => roleFromTools(c.toolNames) === "author");
  const reviewerCalls = fake.calls.filter((c) => roleFromTools(c.toolNames) === "reviewer");

  assert.equal(plannerCalls.length, 2);
  assert.equal(authorCalls.length, 3);
  assert.equal(reviewerCalls.length, 1);

  // Explicit and default thinking levels are model-independent.
  assert.equal(plannerCalls[0]!.model.id, "gpt-6.2-sol");
  assert.equal(plannerCalls[0]!.options?.reasoning, "medium");
  assert.equal(authorCalls[0]!.model.id, "gpt-6-luna");
  assert.equal(authorCalls[0]!.options?.reasoning, "low");
  assert.equal(reviewerCalls[0]!.model.id, "gpt-6-luna");
  assert.equal(reviewerCalls[0]!.options?.reasoning, "medium");

  // Task-selected primary methodology is already present; only references are listed for reading.
  const assertSkills = (prompt: string, names: string[]) => {
    assert.deepEqual([...prompt.matchAll(/^# (nt-[a-z-]+)$/gm)].map(match => match[1]), names);
    assert.doesNotMatch(prompt, /\/SKILL\.md/);
    assert.doesNotMatch(prompt, /sources\.md|compatibility\.md/);
    for (const name of names) assert.ok(prompt.includes(`skill://${name}/references/guide.md`));
  };
  assertSkills(plannerCalls[0]!.systemPrompt, ["nt-catalog", "nt-story-orchestrate"]);
  assertSkills(authorCalls[0]!.systemPrompt, ["nt-catalog", "nt-narrative-composition"]);
  assertSkills(reviewerCalls[0]!.systemPrompt, ["nt-catalog", "nt-narrative-review"]);

  // Usage accounting: 6 total model calls, including recoverable tool error.
  assert.equal(state.usage.calls, 6);
  assert.equal(state.usage.tokens, 250 + 360 + 120 + 140 + 260 + 180);
  assert.ok(Math.abs(state.usage.costUsd - 0.018) < 1e-9, `Expected 0.018 USD, got ${state.usage.costUsd}`);
  assert.ok(state.usage.elapsedMs > 0);
  const checkpoint = await engine.inspectThread({ ownerId: "owner-1", threadId: "thread-1" });
  assert.equal(checkpoint?.usage.calls, state.usage.calls);
  assert.equal(checkpoint?.usage.tokens, state.usage.tokens);
  assert.equal(checkpoint?.usage.costUsd, state.usage.costUsd);

  // Verify the reviewer session itself ends on the accepted tool result.
  const paths = (await readdir(f.sessionsDir, { recursive: true })).filter(path => path.endsWith(".jsonl"));
  const sessions = await Promise.all(paths.map(async path =>
    (await readFile(join(f.sessionsDir, path), "utf8")).trim().split("\n")
      .map(line => JSON.parse(line)).filter(entry => entry.type === "message").map(entry => entry.message),
  ));
  const reviewMessages = sessions.find(messages =>
    messages.some(message => message.role === "toolResult" && message.toolName === "submit_review"),
  );
  assert.ok(reviewMessages);
  const reviewAssistants = reviewMessages.filter(message => message.role === "assistant");
  assert.equal(reviewAssistants.length, 1);
  assert.equal(reviewAssistants[0].stopReason, "toolUse");
  assert.equal(reviewMessages.at(-1).role, "toolResult");
  assert.equal(reviewMessages.at(-1).toolName, "submit_review");
  assert.equal(reviewMessages.at(-1).isError, false);
});

test("createPiRuntimeProvider registers tracing extensions and reports unknown model or missing auth cleanly", async (t) => {
  const f = await createFixture(t);
  const solModel = makeModel("openai-codex", "gpt-6.2-sol");
  const runs = new Map<string, { id: string; name: string; parent_run_id?: string | null; trace_id?: string }>();
  const client = new Client({
    apiKey: "test-secret-api-key",
    apiUrl: "http://127.0.0.1:1",
    autoBatchTracing: false,
  });
  Object.assign(client, {
    createRun: async (run: { id: string; name: string; parent_run_id?: string | null; trace_id?: string }) => {
      runs.set(run.id, { ...run });
    },
    updateRun: async (id: string, patch: Partial<{ name: string; parent_run_id?: string | null; trace_id?: string }>) => {
      const existing = runs.get(id) ?? { id, name: "" };
      runs.set(id, { ...existing, ...patch });
    },
    awaitPendingTraceBatches: async () => undefined,
  });

  const fake = createFakeModelRuntime([solModel], (call) => {
    const lastMessage = call.context.messages.at(-1);
    if (lastMessage?.role === "toolResult") return { text: "Complete.", inputTokens: 10, outputTokens: 5, costUsd: 0.001 };
    return {
      toolCalls: [{ name: "complete_turn", arguments: { response: "Done." } }],
      inputTokens: 20,
      outputTokens: 10,
      costUsd: 0.001,
    };
  });

  const engine = new StoryEngine({
    runtime: createPiRuntimeProvider({
      modelRuntime: fake.runtime,
      sessionsDir: f.sessionsDir,
    }),
    checkpointPath: f.checkpointPath,
    skillsDir: f.skillsDir,
    roles: { planner: { model: "openai-codex/gpt-6.2-sol" } },
    tracing: { enabled: true, client, projectName: "pi-provider-trace-test" },
  });
  t.after(() => engine.close());

  await engine.startTurn({
    ownerId: "owner-trace",
    threadId: "thread-trace",
    storyRoot: f.storyRoot,
    objective: "Check current Story status",
  });

  const recorded = [...runs.values()];
  const rootTurn = recorded.find((r) => r.name === "story_turn");
  const piPlanner = recorded.find((r) => r.name === "pi_planner");
  assert.ok(rootTurn, "Expected story_turn root span");
  assert.ok(piPlanner, "Expected pi_planner span");
  assert.equal(piPlanner.trace_id, rootTurn.trace_id);
  const childUnderPi = recorded.some(
    (r) =>
      r.parent_run_id === piPlanner.id ||
      (r.trace_id === rootTurn.trace_id && r.name !== "story_turn" && r.name !== "pi_planner"),
  );
  assert.ok(childUnderPi, "Expected nested Pi extension spans under the story_turn trace");

  // Unknown model error
  const badModelEngine = new StoryEngine({
    runtime: createPiRuntimeProvider({
      modelRuntime: fake.runtime,
      sessionsDir: f.sessionsDir,
    }),
    checkpointPath: join(f.root, "bad-model.sqlite"),
    skillsDir: f.skillsDir,
    roles: { planner: { model: "openai-codex/nonexistent-model" } },
    tracing: { enabled: false },
  });
  t.after(() => badModelEngine.close());
  await assert.rejects(
    () =>
      badModelEngine.startTurn({
        ownerId: "owner-bad",
        threadId: "thread-bad-model",
        storyRoot: f.storyRoot,
        objective: "Fail on unknown model",
      }),
    /does not recognize model/i,
  );

  // Missing provider auth error
  const unauthFake = createFakeModelRuntime([solModel], () => ({ text: "unreachable" }), {
    availableProviderIds: [],
  });
  const unauthEngine = new StoryEngine({
    runtime: createPiRuntimeProvider({
      modelRuntime: unauthFake.runtime,
      sessionsDir: f.sessionsDir,
    }),
    checkpointPath: join(f.root, "unauth.sqlite"),
    skillsDir: f.skillsDir,
    roles: { planner: { model: "openai-codex/gpt-6.2-sol" } },
    tracing: { enabled: false },
  });
  t.after(() => unauthEngine.close());
  await assert.rejects(
    () =>
      unauthEngine.startTurn({
        ownerId: "owner-unauth",
        threadId: "thread-unauth",
        storyRoot: f.storyRoot,
        objective: "Fail on missing credential",
      }),
    /no usable pi credential/i,
  );
});

test("mixed role preset assigns Sol to planning and Editorial review and Luna high to authoring with adaptive planner guidance", async (t) => {
  const roles: PiRoleConfigs = createMixedRoleConfigs();
  assert.deepEqual(roles, {
    planner: { model: "gpt-6.2-sol", thinking: "medium" },
    author: { model: "gpt-6-luna", thinking: "high" },
    reviewer: { model: "gpt-6.2-sol", thinking: "medium" },
  });

  const f = await createFixture(t);
  const solModel = makeModel("openai-codex", "gpt-6.2-sol");
  const lunaModel = makeModel("openai-codex", "gpt-6-luna");
  const fake = createFakeModelRuntime([solModel, lunaModel], (call) => {
    const lastMessage = call.context.messages.at(-1);
    if (lastMessage?.role === "toolResult") {
      return { text: "Done.", inputTokens: 10, outputTokens: 5, costUsd: 0.001 };
    }
    return {
      toolCalls: [{ name: "complete_turn", arguments: { response: "Done." } }],
      inputTokens: 20,
      outputTokens: 10,
      costUsd: 0.001,
    };
  });

  const engine = new StoryEngine({
    runtime: createPiRuntimeProvider({
      modelRuntime: fake.runtime,
      sessionsDir: f.sessionsDir,
    }),
    checkpointPath: f.checkpointPath,
    skillsDir: f.skillsDir,
    roles,
    tracing: { enabled: false },
  });
  t.after(() => engine.close());

  const completed = await engine.startTurn({
    ownerId: "owner-mixed",
    threadId: "thread-mixed",
    storyRoot: f.storyRoot,
    objective: "Check Story readiness",
  });

  assert.equal(completed.assistantResponse, "Done.");
  assert.deepEqual(completed.plan, []);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0]!.model.id, "gpt-6.2-sol");
  assert.equal(fake.calls[0]!.options?.reasoning, "medium");
  assert.match(fake.calls[0]!.systemPrompt, /one cohesive Work unit/i);
  assert.match(fake.calls[0]!.systemPrompt, /dispatch a Foundation Work unit.*independently reviews the proposed Foundation before requesting author approval/i);

  // Pure Sol configuration receives the same guidance.
  const solOnlyFixture = await createFixture(t);
  const solOnlyFake = createFakeModelRuntime([solModel], (call) => {
    const lastMessage = call.context.messages.at(-1);
    if (lastMessage?.role === "toolResult") {
      return { text: "Done.", inputTokens: 10, outputTokens: 5, costUsd: 0.001 };
    }
    return {
      toolCalls: [{ name: "complete_turn", arguments: { response: "Done." } }],
      inputTokens: 20,
      outputTokens: 10,
      costUsd: 0.001,
    };
  });
  const solOnlyEngine = new StoryEngine({
    runtime: createPiRuntimeProvider({
      modelRuntime: solOnlyFake.runtime,
      sessionsDir: solOnlyFixture.sessionsDir,
    }),
    checkpointPath: solOnlyFixture.checkpointPath,
    skillsDir: solOnlyFixture.skillsDir,
    roles: {
      planner: { model: "gpt-6.2-sol", thinking: "medium" },
      author: { model: "gpt-6.2-sol", thinking: "medium" },
      reviewer: { model: "gpt-6.2-sol", thinking: "medium" },
    },
    tracing: { enabled: false },
  });
  t.after(() => solOnlyEngine.close());
  await solOnlyEngine.startTurn({
    ownerId: "owner-sol",
    threadId: "thread-sol",
    storyRoot: solOnlyFixture.storyRoot,
    objective: "Check Story readiness",
  });
  assert.match(solOnlyFake.calls[0]!.systemPrompt, /one cohesive Work unit/i);
});

test("suppressed ambient Pi credentials cannot authorize a Turn without owner credentials", async t => {
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const { InMemoryCredentialStore } = await import("@earendil-works/pi-ai");
  const f = await createFixture(t);
  const hostDir = join(f.root, "host-pi");
  await mkdir(hostDir);
  await writeFile(join(hostDir, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "host-file-secret" } }));
  const originalKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "host-env-secret";
  t.after(() => { if (originalKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = originalKey; });
  const credentials = new InMemoryCredentialStore();
  const ownerRuntime = await ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
  const model = ownerRuntime.getModels("openai")[0]!;
  assert.ok(model);
  assert.equal((await ownerRuntime.getAuth(model))?.auth.apiKey, "host-env-secret");
  assert.throws(() => createPiRuntimeProvider({ suppressAmbientHostCredentials: true, sessionsDir: f.sessionsDir, agentDir: hostDir }), /owner ModelRuntime/);
  const engine = new StoryEngine({
    ...f,
    runtime: createPiRuntimeProvider({ suppressAmbientHostCredentials: true, modelRuntime: () => ownerRuntime,
      sessionsDir: f.sessionsDir, agentDir: hostDir }),
    roles: { planner: { model: model.provider + "/" + model.id } },
  });
  t.after(() => engine.close());
  await assert.rejects(engine.startTurn({ ownerId: "owner-empty", threadId: "thread-empty", storyRoot: f.storyRoot, objective: "Check Story" }),
    /No usable Pi credential for owner provider/);
  // Even a stored placeholder must not make an ambient environment key usable.
  await credentials.modify("openai", async () => ({ type: "api_key", key: "" }));
  assert.equal((await ownerRuntime.getAuth(model))?.auth.apiKey, "host-env-secret");
  await assert.rejects(engine.startTurn({ ownerId: "owner-empty", threadId: "thread-placeholder", storyRoot: f.storyRoot, objective: "Check Story" }),
    /No usable Pi credential for owner provider/);
});

test("suppressed ambient Pi credentials permit explicitly supplied owner credentials", async t => {
  const f = await createFixture(t);
  const model = makeModel("openai-codex", "gpt-6.2-sol");
  const fake = createFakeModelRuntime([model], call => call.context.messages.at(-1)?.role === "toolResult"
    ? { text: "Done." } : { toolCalls: [{ name: "complete_turn", arguments: { response: "Done." } }] });
  Object.assign(fake.runtime, {
    listCredentials: async () => [{ providerId: model.provider, type: "oauth" }],
    getAuth: async () => ({ source: "OAuth", auth: { apiKey: "owner-token", baseUrl: "https://owner.example" } }),
  });
  const owners: string[] = [];
  const engine = new StoryEngine({
    ...f,
    runtime: createPiRuntimeProvider({
      suppressAmbientHostCredentials: true,
      modelRuntime: ownerId => { owners.push(ownerId); return fake.runtime; },
      sessionsDir: f.sessionsDir,
    }),
    roles: { planner: { model: model.provider + "/" + model.id } },
  });
  t.after(() => engine.close());
  await engine.startTurn({ ownerId: "owner-explicit", threadId: "thread-explicit", storyRoot: f.storyRoot, objective: "Check Story" });
  assert.deepEqual(owners, ["owner-explicit"]);
  assert.ok(fake.calls.length > 0);
  for (const call of fake.calls) {
    assert.equal(call.options?.apiKey, "owner-token");
    assert.equal(call.model.baseUrl, "https://owner.example");
  }
  const second = await createFixture(t);
  const before = fake.calls.length;
  await assert.rejects(engine.startTurn({ ownerId: "owner-other", threadId: "thread-other", storyRoot: second.storyRoot, objective: "Check Story" }),
    /cannot be shared between owners/);
  assert.equal(fake.calls.length, before, "No provider call for a different owner");
});

test("planner retries invalid controls, retrieves metrics only on demand, and settles a mixed batch exactly once", async (t) => {
  const f = await createFixture(t);
  const model = makeModel("openai-codex", "gpt-6.2-sol");
  const nativeCalls: string[] = [];
  const question = { questions: [{ id: "setting", prompt: "Where should the Story take place?", options: [], allowFreeText: true, allowDelegation: true }], allowDelegateRemaining: true };
  const fake = createFakeModelRuntime([model], (call, index): ScriptedTurn => {
    assert.equal(roleFromTools(call.toolNames), "planner");
    if (index === 0) {
      assert.deepEqual(nativeCalls, ["validate --readiness"]);
      const prompt = JSON.stringify(call.context.messages.find(m => m.role === "user")?.content);
      assert.match(prompt, /Readiness:/);
      assert.doesNotMatch(prompt, /Metrics:|contentFootprint/);
      assert.match(prompt, /metrics/);
      return { toolCalls: [{ name: "dispatch_units", arguments: { units: [] } }] };
    }
    if (index === 1) {
      const rejected = call.context.messages.at(-1);
      assert.equal(rejected?.role, "toolResult");
      assert.equal(rejected.isError, true);
      return { toolCalls: [{ name: "noveltea_narrative", arguments: { subcommand: "metrics", args: [] } }] };
    }
    if (index === 2) {
      const metrics = call.context.messages.at(-1);
      assert.equal(metrics?.role, "toolResult");
      assert.equal(metrics.isError, false);
      assert.match(JSON.stringify(metrics.content), /contentFootprint/);
      return { toolCalls: [
        { name: "read", arguments: { path: "characters/mara.md" } },
        { name: "ask_author", arguments: question },
        { name: "complete_turn", arguments: { response: "Done." } },
        { name: "read", arguments: { path: "missing.md" } },
        { name: "read", arguments: {} },
      ] };
    }
    assert.fail("Accepted mixed control batch must not trigger a follow-up model call");
  });
  const engine = new StoryEngine({
    ...f,
    runtime: createPiRuntimeProvider({ modelRuntime: fake.runtime, sessionsDir: f.sessionsDir }),
    roles: { planner: { model: model.provider + "/" + model.id } },
    tracing: { enabled: false },
    workspaceBackendFactory: async context => {
      const backend = await createLocalWorkspaceBackend(context);
      return { ...backend, async agentNovelteaNarrative(request, options) {
        nativeCalls.push([request.subcommand, ...request.args ?? []].join(" "));
        return backend.agentNovelteaNarrative(request, options);
      }, async novelteaNarrative(request, options) {
        nativeCalls.push([request.subcommand, ...request.args ?? []].join(" "));
        return backend.novelteaNarrative(request, options);
      } };
    },
  });
  t.after(() => engine.close());
  const key = { ownerId: "owner-mixed-control", threadId: "thread-mixed-control" };
  const state = await engine.startTurn({ ...key, storyRoot: f.storyRoot, objective: "Clarify setting" });
  assert.equal(state.pendingAuthorPrompt?.kind, "question_set");
  assert.equal(state.usage.calls, 3);
  assert.equal(state.usage.tokens, 375);
  assert.equal(state.usage.costUsd, 0.006);
  assert.deepEqual(nativeCalls, ["validate --readiness", "metrics"]);
  const checkpoint = await engine.inspectThread(key);
  assert.deepEqual(checkpoint?.pendingAuthorPrompt, state.pendingAuthorPrompt);
  assert.equal(checkpoint?.usage.calls, 3);

  const paths = (await readdir(f.sessionsDir, { recursive: true })).filter(path => path.endsWith(".jsonl"));
  assert.equal(paths.length, 1);
  const entries = (await readFile(join(f.sessionsDir, paths[0]!), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const messages = entries.filter(entry => entry.type === "message").map(entry => entry.message);
  assert.equal(messages.filter(message => message.role === "assistant").length, 3);
  assert.equal(messages.filter(message => message.role === "assistant").at(-1).stopReason, "toolUse");
  const results = messages.filter(message => message.role === "toolResult").slice(-5);
  assert.deepEqual(results.map(result => [result.toolName, result.isError]), [
    ["read", false], ["ask_author", false], ["complete_turn", true], ["read", true], ["read", true],
  ]);
  assert.match(JSON.stringify(results[0].content), /Mara watches the harbr/);
  assert.match(JSON.stringify(results[2].content), /already been recorded/);
});

test("an accepted author question prevents later same-batch Story mutations", async t => {
  const f = await createFixture(t);
  const model = makeModel("openai-codex", "gpt-6.2-sol");
  const fake = createFakeModelRuntime([model], (call, index): ScriptedTurn => {
    if (index === 0) return { toolCalls: [{ name: "dispatch_units", arguments: {
      units: [{ objective: "Clarify setting", skills: ["nt-catalog"], review: "trivial" }],
    } }] };
    assert.equal(index, 1, "No post-control inference");
    assert.equal(roleFromTools(call.toolNames), "author");
    return { toolCalls: [
      { name: "ask_author", arguments: { questions: [{ id: "setting", prompt: "Where should this take place?", options: [], allowFreeText: true, allowDelegation: true }], allowDelegateRemaining: true } },
      { name: "edit", arguments: { path: "characters/mara.md", oldText: "harbr", newText: "harbor" } },
    ] };
  });
  const engine = new StoryEngine({
    ...f,
    runtime: createPiRuntimeProvider({ modelRuntime: fake.runtime, sessionsDir: f.sessionsDir }),
    roles: { planner: { model: model.provider + "/" + model.id }, author: { model: model.provider + "/" + model.id } },
    tracing: { enabled: false },
  });
  t.after(() => engine.close());
  const state = await engine.startTurn({ ownerId: "owner-author-batch", threadId: "thread-author-batch", storyRoot: f.storyRoot, objective: "Clarify setting" });
  assert.equal(state.pendingAuthorPrompt?.kind, "question_set");
  assert.equal(state.usage.calls, 2);
  assert.equal(state.draftSha, null);
  assert.match(await readFile(join(f.storyRoot, "characters/mara.md"), "utf8"), /harbr/);
  assert.equal(f.git("status", "--porcelain"), "");
});

test("Pi session resets on selected methodology revisions or selection changes, including after reopening the provider", async (t) => {
  const f = await createFixture(t);
  const model = makeModel("openai-codex", "gpt-6.2-sol");
  const fake = createFakeModelRuntime([model], (_, index) => ({ text: `Assistant marker ${index}` }));
  const newProvider = () => createPiRuntimeProvider({ modelRuntime: fake.runtime, sessionsDir: f.sessionsDir });
  const run = async (names: (typeof ACTIVE_NOVELTEA_SKILLS)[number][], prompt: string) => {
    const inventory = await resolveInstalledSkills({ skillsDir: f.skillsDir });
    return newProvider().run({
      ownerId: "skill-revision", threadId: "thread", sessionId: "writer-session", role: "author",
      roleConfig: { model: "openai-codex/gpt-6.2-sol" }, prompt, skills: names.map(name => inventory.get(name)),
      tools: [], extensions: [], signal: new AbortController().signal, remainingBudget: {},
    });
  };
  const catalog = join(f.skillsDir, "nt-catalog/SKILL.md");
  const original = await readFile(catalog, "utf8");
  await run(["nt-worldbuilding", "nt-catalog"], "first");
  // Unselected skill changes and ordering differences must not reset a session.
  await writeFile(join(f.skillsDir, "nt-event-design/SKILL.md"), "# Unselected revision");
  await run(["nt-catalog", "nt-worldbuilding"], "second");
  assert.equal(fake.calls[1]!.systemPrompt, fake.calls[0]!.systemPrompt);
  assert.match(JSON.stringify(fake.calls[1]!.context.messages), /Assistant marker 0/);

  await writeFile(catalog, original + "\nNew methodology revision.\n");
  await run(["nt-worldbuilding", "nt-catalog"], "third");
  assert.match(fake.calls[2]!.systemPrompt, /New methodology revision/);
  assert.doesNotMatch(JSON.stringify(fake.calls[2]!.context.messages), /Assistant marker [01]/);
  await run(["nt-catalog", "nt-worldbuilding"], "fourth");
  assert.match(JSON.stringify(fake.calls[3]!.context.messages), /Assistant marker 2/);

  // Reverting the bytes must not resurrect the invalidated first transcript.
  await writeFile(catalog, original);
  await run(["nt-catalog", "nt-worldbuilding"], "fifth");
  assert.doesNotMatch(JSON.stringify(fake.calls[4]!.context.messages), /Assistant marker [0-3]/);
  await run(["nt-catalog"], "sixth");
  assert.doesNotMatch(fake.calls[5]!.systemPrompt, /# nt-worldbuilding/);
  assert.doesNotMatch(JSON.stringify(fake.calls[5]!.context.messages), /Assistant marker [0-4]/);
  // Old JSONL transcripts remain available to the efficiency benchmark, with independent SDK IDs.
  const paths = (await readdir(f.sessionsDir, { recursive: true })).filter(path => path.endsWith(".jsonl"));
  const headers = await Promise.all(paths.map(async path => JSON.parse((await readFile(join(f.sessionsDir, path), "utf8")).split("\n")[0]!)));
  assert.equal(headers.length, 4);
  assert.equal(new Set(headers.map(header => header.id)).size, 4);
});

test("a recovered warm planner branches from the acknowledged decision, not an uncheckpointed Pi transcript tail", async (t) => {
  const f = await createFixture(t);
  const model = makeModel("openai-codex", "gpt-6.2-sol");
  const fake = createFakeModelRuntime([model], (call, index) => {
    const messages = JSON.stringify(call.context.messages);
    if (index === 0) return { toolCalls: [{ name: "ask_author", arguments: {
      questions: [{ id: "q1", prompt: "Which signal?", options: [], allowFreeText: true, allowDelegation: true }], allowDelegateRemaining: true,
    } }] };
    assert.match(messages, /Which signal/);
    assert.equal(messages.split("Foghorn answer").length - 1, 1);
    if (index === 1) return { toolCalls: [{ name: "ask_author", arguments: {
      questions: [{ id: "abandoned", prompt: "Uncheckpointed question sentinel", options: [], allowFreeText: true, allowDelegation: true }], allowDelegateRemaining: true,
    } }] };
    assert.doesNotMatch(messages, /Uncheckpointed question sentinel/);
    return { toolCalls: [{ name: "complete_turn", arguments: { response: "Done." } }] };
  });
  const options = {
    ...f, roles: { planner: { model: "openai-codex/gpt-6.2-sol" } }, tracing: { enabled: false },
  } as const;
  const provider = () => createPiRuntimeProvider({ modelRuntime: fake.runtime, sessionsDir: f.sessionsDir });
  let runCount = 0;
  const original = provider();
  const engine = new StoryEngine({
    ...options, runtime: { async run(request) {
      const result = await original.run(request);
      if (++runCount === 2) throw new Error("Crash after Pi persisted its decision");
      return result;
    } },
  });
  const key = { ownerId: "planner-crash", threadId: "thread" };
  const paused = await engine.startTurn({ ...key, storyRoot: f.storyRoot, objective: "Choose the signal" });
  assert.ok(paused.plannerSessionId);
  await assert.rejects(engine.resumeTurn({ ...key, response: {
    kind: "question_set", answers: [{ kind: "free_text", questionId: "q1", text: "Foghorn answer" }],
  } }), /Crash after Pi persisted/);
  engine.close();
  const reopened = new StoryEngine({ ...options, runtime: provider() });
  t.after(() => reopened.close());
  const done = await reopened.resumeTurn(key);
  assert.equal(done.plannerSessionId, paused.plannerSessionId);
  assert.equal(done.pendingAuthorPrompt, null);
  assert.equal(fake.calls.length, 3);
  const paths = (await readdir(f.sessionsDir, { recursive: true })).filter(path => path.endsWith(".jsonl"));
  assert.equal(paths.length, 1, "Recovery retains the same SDK transcript");
});

test("missing warm review transcript restores initial-review tools and prompt instead of the incremental default", async t => {
  const f = await createFixture(t);
  const model = makeModel("openai-codex", "gpt-6.2-sol");
  const seen: string[] = [];
  const fake = createFakeModelRuntime([model], (_call, i) => i % 2 === 0
    ? { toolCalls: [{ name: "git_diff", arguments: {} }] }
    : { text: "Reviewed." });
  const inventory = await resolveInstalledSkills({ skillsDir: f.skillsDir });
  const makeTool = (mode: string) => ({
    name: "git_diff", label: "Git Diff", description: mode,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() { seen.push(mode); return { content: [{ type: "text" as const, text: mode }], details: undefined }; },
  }) as import("../src/pi-runtime.js").PiRunRequest["tools"][number];
  const provider = createPiRuntimeProvider({ sessionsDir: f.sessionsDir, modelRuntime: () => fake.runtime });
  const run = () => provider.run({
    ownerId: "owner", threadId: "thread", sessionId: "reviewer", role: "reviewer",
    roleConfig: { model: "openai-codex/gpt-6.2-sol" }, skills: [inventory.get("nt-catalog"), inventory.get("nt-narrative-review")],
    prompt: "Incremental review marker", fullPromptFallback: "Initial review marker",
    tools: [makeTool("incremental")], fullPromptFallbackTools: [makeTool("initial")],
    extensions: [], signal: new AbortController().signal, remainingBudget: {},
  });
  await run();
  await run();
  for (const path of (await readdir(f.sessionsDir, { recursive: true })).filter(path => path.endsWith(".jsonl"))) {
    await rm(join(f.sessionsDir, path));
  }
  await run();
  assert.deepEqual(seen, ["initial", "incremental", "initial"]);
  assert.match(JSON.stringify(fake.calls[0]!.context.messages), /Initial review marker/);
  assert.match(JSON.stringify(fake.calls[2]!.context.messages), /Incremental review marker/);
  assert.match(JSON.stringify(fake.calls[4]!.context.messages), /Initial review marker/);
  assert.doesNotMatch(JSON.stringify(fake.calls[4]!.context.messages), /Incremental review marker/);
});
