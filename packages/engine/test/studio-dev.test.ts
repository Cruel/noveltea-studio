import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { ACTIVE_NOVELTEA_SKILLS } from "../src/index.js";

import { forkStudioCheckpoint, requestJson, waitStudioRun, type StudioCheckpoint } from "./studio-test-support.js";

const engineDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const langgraphBin = join(engineDir, "node_modules/.bin/langgraphjs");

async function allocatePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not allocate an ephemeral port.")));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

async function createStudioFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "studio-dev-"));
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
    "---\nschema: '0.1'\ntype: creative-direction\nid: creative-direction.harbor\ntitle: harbor\nstatus: approved\ndecisions:\n  - id: signal\n    statement: Mara signals by flag.\n    origin: user\n    authority: user-protected\npremise: A watchkeeper races the tide.\ncentral_conflict: The fleet cannot see the fog bank.\ngenre: Adventure\ntone: Quiet tension\nplayer_experience: Warn the fleet.\nscope: One evening on the quay.\n---\nMara keeps watch until the fleet comes home.\n",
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

  const configPath = join(root, "studio-config.mjs");
  const runtimeSource = `
const skillsDir = ${JSON.stringify(skillsDir)};
const plannerAnswers = new Map();

async function callTool(tools, name, args) {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(\`Missing tool \${name} in role tools\`);
  const result = await tool.execute(\`call-\${name}\`, args, undefined, undefined, {});
  return result?.content?.[0]?.text ?? "";
}

function parseAnswer(prompt) {
  const responsesMatch = /\\nAuthor responses: ([^\\n]+)/.exec(prompt);
  if (!responsesMatch) return undefined;
  const exchanges = JSON.parse(responsesMatch[1]);
  const last = exchanges.findLast(({ response }) => response?.kind === "question_set");
  return last?.response?.answers?.[0]?.text;
}

export default {
  skillsDir,
  tracing: { enabled: false },
  runtime: {
    async run(request) {
      if (request.role === "planner") {
        const answer = parseAnswer(request.prompt) ?? plannerAnswers.get(request.sessionId);
        if (answer) plannerAnswers.set(request.sessionId, answer);
        if (!answer) {
          await callTool(request.tools, "ask_author", {
            summary: "Choose Mara's signal on the quay.",
            questions: [
              { id: "q1", prompt: "What signal does Mara use?", allowFreeText: true },
            ],
          });
          return { tokens: 10, costUsd: 0.001 };
        }
        const current = await callTool(request.tools, "read", { path: "characters/mara.md" });
        if (current.includes(\`harbor by \${answer}\`)) {
          await callTool(request.tools, "complete_turn", { response: "Done." });
          return { tokens: 10, costUsd: 0.001 };
        }
        await callTool(request.tools, "dispatch_units", {
          units: [
            {
              objective: \`Revise Mara with \${answer}\`,
              skills: ["nt-narrative-composition"],
              review: "standard",
            },
          ],
        });
        return { tokens: 10, costUsd: 0.001 };
      }

      if (request.role === "author") {
        const answer = parseAnswer(request.prompt) ?? "lantern";
        await callTool(request.tools, "edit", {
          path: "characters/mara.md",
          oldText: "Mara watches the harbr.",
          newText: \`Mara watches the harbor by \${answer}.\`,
        });
        await callTool(request.tools, "edit", {
          path: "creative-direction/harbor.md",
          oldText: "Mara signals by flag.",
          newText: \`Mara signals by \${answer}.\`,
        });
        return { tokens: 15, costUsd: 0.002 };
      }

      if (request.role === "reviewer") {
        await callTool(request.tools, "submit_review", {
          verdict: "pass",
          summary: "Editorial check passed.",
          blockers: [], dispositions: [],
          suggestions: [],
        });
        return { tokens: 12, costUsd: 0.001 };
      }

      throw new Error(\`Unexpected role \${request.role}\`);
    },
  },
};
`;
  await symlink(join(engineDir, "node_modules"), join(root, "node_modules"), "dir");
  const manifestPath = join(root, "langgraph.json");
  await writeFile(
    manifestPath,
    JSON.stringify({
      node_version: "22",
      graphs: {
        story: `${relative(root, join(engineDir, "src/studio-graph.ts"))}:graph`,
      },
    }),
    "utf8",
  );
  await writeFile(configPath, runtimeSource, "utf8");
  return { root, storyRoot, configPath, manifestPath, git };
}

async function stopChildProcess(child: ChildProcess, spawnFailed: () => Error | null): Promise<void> {
  if (spawnFailed() || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolveExit) => {
    child.once("exit", () => resolveExit());
    child.once("error", () => resolveExit());
  });
  const pid = child.pid;
  if (pid) {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
  } else {
    child.kill("SIGTERM");
  }
  const forceTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      if (pid) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      } else {
        child.kill("SIGKILL");
      }
    }
  }, 3000);
  forceTimer.unref();
  await exited;
  clearTimeout(forceTimer);
}

async function waitForServerOk(
  baseUrl: string,
  child: ChildProcess,
  spawnFailed: () => Error | null,
  logs: () => string,
): Promise<void> {
  const deadline = Date.now() + 25_000;
  let lastError = "";
  while (Date.now() < deadline) {
    const spawnErr = spawnFailed();
    if (spawnErr) {
      throw new Error(`Failed to spawn langgraphjs dev: ${spawnErr.message}\n${logs()}`);
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`langgraphjs dev exited early (code=${child.exitCode}, signal=${child.signalCode}):\n${logs()}`);
    }
    try {
      const response = await fetch(`${baseUrl}/ok`);
      if (response.ok) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/ok (${lastError}):\n${logs()}`);
}

test("langgraphjs dev serves the production 6-node Story graph with pause, resume, rewind, and draft fork", async (t) => {
  const manifest = JSON.parse(await readFile(join(engineDir, "langgraph.json"), "utf8")) as {
    graphs: Record<string, string>;
  };
  assert.deepEqual(manifest.graphs, { story: "./src/studio-graph.ts:graph" });

  const f = await createStudioFixture(t);
  const port = await allocatePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let output = "";

  const child = spawn(
    langgraphBin,
    ["dev", "--no-browser", "--no-reload", "--host", "127.0.0.1", "--port", String(port), "--config", f.manifestPath],
    {
      cwd: f.root,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        NOVELTEA_STUDIO_CONFIG: f.configPath,
        LANGSMITH_TRACING: "false",
        LANGSMITH_TRACING_V2: "false",
        LANGCHAIN_TRACING_V2: "false",
        LANGCHAIN_TRACING: "false",
        TRACE_TO_LANGSMITH: "false",
      },
    },
  );
  let spawnError: Error | null = null;
  child.once("error", (err) => {
    spawnError = err;
  });
  child.stdout?.on("data", (chunk) => {
    output += String(chunk);
  });
  child.stderr?.on("data", (chunk) => {
    output += String(chunk);
  });
  t.after(() => stopChildProcess(child, () => spawnError));

  await waitForServerOk(baseUrl, child, () => spawnError, () => output);

  const assistants = await requestJson<Array<{ assistant_id: string; graph_id: string }>>(
    `${baseUrl}/assistants/search`,
    { method: "POST", body: JSON.stringify({}) },
  );
  assert.equal(assistants.length, 1);
  assert.equal(assistants[0]?.graph_id, "story");
  const assistantId = assistants[0]!.assistant_id;

  const drawable = await requestJson<{ nodes: Array<{ id: string }> }>(
    `${baseUrl}/assistants/${assistantId}/graph`,
  );
  const nodeIds = new Set(drawable.nodes.map((node) => node.id));
  for (const expected of [
    "intake_and_plan",
    "await_author",
    "author_unit",
    "merge_and_validate",
    "independent_review",
    "commit_checkpoint",
  ]) {
    assert.ok(nodeIds.has(expected), `Expected Studio graph to include ${expected}, got ${[...nodeIds].join(", ")}`);
  }
  assert.ok(!nodeIds.has("agent") && !nodeIds.has("tools"), "Studio graph must not include demo nodes");

  const thread = await requestJson<{ thread_id: string }>(`${baseUrl}/threads`, {
    method: "POST",
    body: JSON.stringify({}),
  });
  const threadId = thread.thread_id;

  await waitStudioRun(baseUrl, threadId, {
    assistant_id: assistantId,
    input: {
      turn: {
        ownerId: "local-owner",
        threadId: "studio-thread",
        storyRoot: f.storyRoot,
        objective: "Revise Mara character sheet",
      },
    },
  });

  const pausedState = await requestJson<{
    next: string[];
    values: { pendingAuthorPrompt?: { kind: string } | null };
  }>(`${baseUrl}/threads/${threadId}/state`);
  assert.ok(pausedState.next.includes("await_author"), `Expected pause at await_author, got ${pausedState.next}`);
  assert.equal(pausedState.values.pendingAuthorPrompt?.kind, "question_set");

  const history = await requestJson<Array<{
    checkpoint: { checkpoint_id: string; checkpoint_ns: string };
    next: string[];
    values: { pendingAuthorPrompt?: { kind: string } | null };
  }>>(`${baseUrl}/threads/${threadId}/history`);
  const pausedCheckpointEntry = history.find(
    (entry) => entry.next.includes("await_author") && entry.values.pendingAuthorPrompt?.kind === "question_set",
  );
  assert.ok(pausedCheckpointEntry, "Expected history to contain the await_author checkpoint");

  await waitStudioRun(baseUrl, threadId, {
    assistant_id: assistantId,
    command: {
      resume: {
        kind: "question_set",
        answers: [{ kind: "free_text", questionId: "q1", text: "lantern" }],
      },
    },
  });

  async function approveProtectedCanon() {
    const state = await requestJson<{
      checkpoint: StudioCheckpoint;
      next: string[];
      values: { draftSha: string; pendingAuthorPrompt: { kind: string } };
    }>(`${baseUrl}/threads/${threadId}/state`);
    assert.deepEqual(state.next, ["await_author"]);
    assert.equal(state.values.pendingAuthorPrompt.kind, "protected_canon_approval");
    const resume = { kind: "protected_canon_approval", decision: "approve", draftSha: state.values.draftSha } as const;
    await waitStudioRun(baseUrl, threadId, { assistant_id: assistantId, command: { resume } });
    return { checkpoint: state.checkpoint, draftSha: state.values.draftSha, resume };
  }
  const staged = await approveProtectedCanon();

  const completedState = await requestJson<{
    next: string[];
    values: { pendingAuthorPrompt?: { kind: string } | null };
  }>(`${baseUrl}/threads/${threadId}/state`);
  assert.deepEqual(completedState.next, []);
  assert.equal(completedState.values.pendingAuthorPrompt, null);
  assert.match(await readFile(join(f.storyRoot, "characters/mara.md"), "utf8"), /harbor by lantern/);
  assert.equal(f.git("rev-list", "--count", "HEAD"), "2");
  assert.equal(f.git("status", "--porcelain"), "");

  const forked = await requestJson<{
    checkpoint: { checkpoint_id: string; checkpoint_ns: string };
  }>(`${baseUrl}/threads/${threadId}/state`, {
    method: "POST",
    body: JSON.stringify({
      checkpoint: pausedCheckpointEntry.checkpoint,
      values: null,
    }),
  });

  await waitStudioRun(baseUrl, threadId, {
    assistant_id: assistantId,
    checkpoint: forked.checkpoint,
    command: {
      update: { plannerSessionId: null, plannerContext: null, writerSessionId: null },
      resume: {
        kind: "question_set",
        answers: [{ kind: "free_text", questionId: "q1", text: "foghorn" }],
      },
    },
  });

  await approveProtectedCanon();
  const rewoundState = await requestJson<{
    next: string[];
    values: { pendingAuthorPrompt?: { kind: string } | null };
  }>(`${baseUrl}/threads/${threadId}/state`);
  assert.deepEqual(rewoundState.next, []);
  assert.equal(rewoundState.values.pendingAuthorPrompt, null);
  const finalMara = await readFile(join(f.storyRoot, "characters/mara.md"), "utf8");
  assert.match(finalMara, /harbor by foghorn/);
  assert.doesNotMatch(finalMara, /lantern/);
  assert.equal(f.git("rev-list", "--count", "HEAD"), "2");
  assert.equal(f.git("status", "--porcelain"), "");

  const rewoundSha = f.git("rev-parse", "HEAD");
  f.git("reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all");
  f.git("gc", "--prune=now");
  const targetStoryRoot = join(f.root, "forked-story");
  const fork = await forkStudioCheckpoint({
    baseUrl, assistantId, sourceThreadId: threadId, checkpoint: staged.checkpoint,
    sourceStoryRoot: f.storyRoot, targetStoryRoot, resume: staged.resume,
  });
  const forkState = await requestJson<{
    next: string[];
    values: { storyRoot: string; commitSha: string };
  }>(`${baseUrl}/threads/${fork.threadId}/state`);
  assert.deepEqual(forkState.next, []);
  assert.equal(forkState.values.storyRoot, targetStoryRoot);
  assert.equal(forkState.values.commitSha, staged.draftSha);
  assert.match(await readFile(join(targetStoryRoot, "characters/mara.md"), "utf8"), /harbor by lantern/);
  assert.equal(f.git("rev-parse", "HEAD"), rewoundSha);
  assert.equal(await readFile(join(f.storyRoot, "characters/mara.md"), "utf8"), finalMara);
});
