import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { StoryEngine, ACTIVE_NOVELTEA_SKILLS, type PiRunRequest, type PiRuntimeProvider } from "../src/index.js";

function record(type: string, name: string, fields: string, body: string) {
  return `---\nschema: '0.1'\ntype: ${type}\nid: ${type}.${name}\ntitle: ${name}\nstatus: draft\ndecisions: []\n${fields}---\n${body}\n`;
}

const mara = record("character", "mara", "motivation: Bring the boats home.\n", "Mara watches the harbr.");

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "studio-turn-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storyRoot = join(root, "story");
  const skillsDir = join(root, "skills");
  await mkdir(join(storyRoot, "characters"), { recursive: true });
  await writeFile(join(storyRoot, "characters/mara.md"), mara);
  await mkdir(join(storyRoot, "creative-direction"));
  await writeFile(join(storyRoot, "creative-direction/harbor.md"), record(
    "creative-direction", "harbor",
    "premise: A watchkeeper races the tide.\ncentral_conflict: The fleet cannot see the fog bank.\n" +
      "genre: Adventure\ntone: Quiet tension\nplayer_experience: Warn the fleet.\nscope: One evening on the quay.\n",
    "Mara keeps watch until the fleet comes home.",
  ));
  for (const name of ACTIVE_NOVELTEA_SKILLS) {
    await mkdir(join(skillsDir, name), { recursive: true });
    await writeFile(join(skillsDir, name, "SKILL.md"), `# ${name}\n`);
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: storyRoot, encoding: "utf8" }).trim();
  git("init", "-qb", "thread");
  git("config", "user.name", "Studio Test");
  git("config", "user.email", "studio@example.test");
  git("add", ".");
  git("commit", "-qm", "Initial Story");
  const base = git("rev-parse", "HEAD");
  return { git, base, storyRoot, skillsDir, checkpointPath: join(root, "turns.sqlite") };
}

async function tool(request: PiRunRequest, name: string, args: Record<string, unknown> = {}) {
  const match = request.tools.find((candidate) => candidate.name === name);
  assert.ok(match, `Expected tool ${name}`);
  return match.execute("scripted", args, undefined, undefined, {} as Parameters<typeof match.execute>[4]);
}

const roles = {
  planner: { model: "test/planner", thinking: "low" },
  author: { model: "test/author", thinking: "high" },
  reviewer: { model: "test/reviewer", thinking: "medium" },
} as const;

const turn = { ownerId: "owner / opaque", threadId: "thread-1", objective: "Fix the harbor typo" };

function scripted(...steps: ((request: PiRunRequest) => Promise<void>)[]): PiRuntimeProvider {
  return {
    async run(request) {
      assert.equal(request.ownerId, turn.ownerId);
      assert.deepEqual(request.roleConfig, roles[request.role]);
      const step = steps.shift();
      assert.ok(step, "Unexpected Pi session");
      await step(request);
      return { tokens: 7 };
    },
  };
}

const dispatch = (objective: string) => async (request: PiRunRequest) => {
  assert.equal(request.role, "planner");
  assert.ok(!request.tools.some(({ name }) => name === "write"));
  await tool(request, "dispatch_units", { units: [{ objective, skills: ["nt-narrative-composition"] }] });
};
const complete = async (request: PiRunRequest) => { await tool(request, "complete_turn"); };

test("a trivial Work unit checkpoints exactly one clean Thread commit and prunes its draft ref", async (t) => {
  const f = await fixture(t);
  const runtime = scripted(dispatch(turn.objective), async (request) => {
    assert.equal(request.role, "author");
    assert.ok(request.skills.some(({ skillFile }) => skillFile === join(f.skillsDir, "nt-narrative-composition/SKILL.md")));
    await tool(request, "edit", { path: "/story/characters/mara.md", oldText: "harbr", newText: "harbor" });
    assert.equal(f.git("rev-parse", "HEAD"), f.base);
  }, async (request) => {
    assert.equal(f.git("rev-parse", "HEAD^"), f.base);
    assert.equal(f.git("for-each-ref", "refs/noveltea/drafts"), "");
    await complete(request);
  });
  const engine = new StoryEngine({ ...f, runtime, roles });
  try {
    const state = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
    assert.equal(state.commitSha, f.git("rev-parse", "HEAD"));
    assert.equal(state.draftSha, null);
    assert.equal(state.writerSessionId, null);
    assert.equal(state.usage.calls, 3);
    assert.equal(state.usage.tokens, 21);
    assert.equal(f.git("status", "--porcelain"), "");
    assert.equal(await readFile(join(f.storyRoot, "characters/mara.md"), "utf8"), mara.replace("harbr", "harbor"));
  } finally {
    engine.close();
  }
  const reopened = new StoryEngine({ ...f, runtime, roles });
  try {
    const checkpoint = await reopened.graph.getState({ configurable: { thread_id: JSON.stringify([turn.ownerId, turn.threadId]) } });
    assert.deepEqual(checkpoint.next, []);
    assert.equal(checkpoint.values.commitSha, f.git("rev-parse", "HEAD"));
  } finally {
    reopened.close();
  }
});

test("one focused Work unit can add a draft Character, Event, and Authored Content together", async (t) => {
  const f = await fixture(t);
  const witness = record("character", "ivo", "motivation: Keep the boats clear of the rocks.\n", "Ivo keeps the signal lantern lit.");
  const event = record("event", "signal",
    "participants: [character.mara, character.ivo]\narcs: []\nafter: []\n" +
      "prerequisites: {any_of: [{completed: [], not_completed: []}]}\n" +
      "consequences: [The fleet sees the beacon.]\nsteps: [{id: signal, branches: [{id: light, conditions: [], effects: []}]}]\n",
    "Ivo points out the incoming fleet.",
  );
  const content = record("authored-content", "signal", "events: [event.signal]\nrevelations: []\n", "**Ivo:** The fleet is turning. Raise the lantern!");
  const runtime = scripted(dispatch("Add a witness and a signal scene"), async (request) => {
    await tool(request, "write", { path: "characters/ivo.md", content: witness });
    await tool(request, "write", { path: "events/signal.md", content: event });
    await tool(request, "write", { path: "authored-content/signal.md", content });
  }, complete);
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const state = await engine.startTurn({ ...turn, storyRoot: f.storyRoot, objective: "Add a witness and a signal scene" });
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
  for (const [path, expected] of Object.entries({
    "characters/ivo.md": witness, "events/signal.md": event, "authored-content/signal.md": content,
  })) {
    assert.equal(f.git("show", `${state.commitSha}:${path}`), expected.trim());
  }
});

test("successive Work units replan against their checkpoints and receive fresh Pi sessions", async (t) => {
  const f = await fixture(t);
  const writerSessions: string[] = [];
  const runtime = scripted(async (request) => {
    await tool(request, "dispatch_units", { units: [
      { objective: turn.objective, skills: [] },
      { objective: "Polish the sentence", skills: [] },
    ] });
  }, async (request) => {
    writerSessions.push(request.sessionId);
    await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor" });
  }, async (request) => {
    assert.equal(f.git("rev-parse", "HEAD^"), f.base);
    await dispatch("Polish the sentence")(request);
  }, async (request) => {
    writerSessions.push(request.sessionId);
    await tool(request, "edit", { path: "characters/mara.md", oldText: "watches the harbor", newText: "scans the harbor" });
  }, complete);
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const state = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.equal(new Set(writerSessions).size, 2);
  assert.deepEqual(state.plan.map(({ status }) => status), ["committed", "committed"]);
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "2");
  assert.equal(f.git("for-each-ref", "refs/noveltea/drafts"), "");
});

test("native validation failure leaves an immutable draft without advancing the Thread", async (t) => {
  const f = await fixture(t);
  const invalid = "---\ntype: character\n---\nMissing required metadata.\n";
  const runtime = scripted(dispatch("Add a Character"), async (request) => {
    await tool(request, "write", { path: "characters/ivo.md", content: invalid });
  });
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  await assert.rejects(engine.startTurn({ ...turn, storyRoot: f.storyRoot }), /Draft validation failed/);
  assert.equal(f.git("rev-parse", "HEAD"), f.base);
  const draft = f.git("for-each-ref", "--format=%(objectname)", `refs/noveltea/drafts/${turn.threadId}`);
  assert.equal(f.git("rev-parse", `${draft}^`), f.base);
  assert.equal(f.git("show", `${draft}:characters/ivo.md`), invalid.trim());
  const checkpoint = await engine.graph.getState({ configurable: { thread_id: JSON.stringify([turn.ownerId, turn.threadId]) } });
  assert.equal(checkpoint.values.draftSha, draft);
});

test("ask_author returns a structured pending question without editing the Thread", async (t) => {
  const f = await fixture(t);
  const runtime = scripted(async (request) => {
    await assert.rejects(tool(request, "dispatch_units", { units: [] }));
    await tool(request, "ask_author", { question: "Which harbor?" });
  });
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const state = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.deepEqual(state.pendingAuthorPrompt, { question: "Which harbor?" });
  assert.equal(f.git("rev-parse", "HEAD"), f.base);
  assert.equal(f.git("status", "--porcelain"), "");
});

test("replaying commit_checkpoint adopts an already-promoted draft without another commit", async (t) => {
  const f = await fixture(t);
  const runtime = scripted(dispatch(turn.objective), async (request) => {
    await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor" });
  }, complete);
  const config = { configurable: { thread_id: "promotion-replay" } };
  const engine = new StoryEngine({ ...f, runtime, roles });
  try {
    const staged = await engine.graph.invoke({ turn: { ...turn, storyRoot: f.storyRoot } }, {
      ...config, interruptBefore: ["commit_checkpoint"],
    });
    assert.ok(staged.draftSha);
    const ref = f.git("for-each-ref", "--format=%(refname)", `refs/noveltea/drafts/${turn.threadId}`);
    // Simulate the completed Git transaction whose LangGraph result was lost.
    f.git("update-ref", "refs/heads/thread", staged.draftSha, f.base);
    f.git("update-ref", "-d", ref, staged.draftSha);
  } finally {
    engine.close();
  }
  const reopened = new StoryEngine({ ...f, runtime, roles });
  t.after(() => reopened.close());
  const state = await reopened.graph.invoke(null, config);
  assert.equal(state.commitSha, f.git("rev-parse", "HEAD"));
  assert.equal(state.draftSha, null);
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
  assert.equal(f.git("for-each-ref", "refs/noveltea/drafts"), "");
  assert.equal(f.git("status", "--porcelain"), "");
});

test("restarting an interrupted writer rescues its partial edits before re-running the Work unit", async (t) => {
  const f = await fixture(t);
  const runtime = scripted(dispatch(turn.objective), async (request) => {
    await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "partial" });
    await tool(request, "write", { path: "characters/partial.md", content: "Unfinished Character" });
    throw new Error("Writer interrupted");
  }, async (request) => {
    assert.equal(f.git("status", "--porcelain"), "");
    const rescue = f.git("for-each-ref", "--format=%(objectname)", "refs/noveltea/rescue");
    assert.equal(f.git("rev-parse", `${rescue}^`), f.base);
    assert.match(f.git("show", `${rescue}:characters/mara.md`), /watches the partial/);
    assert.equal(f.git("show", `${rescue}:characters/partial.md`), "Unfinished Character");
    await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor" });
  }, complete);
  const engine = new StoryEngine({ ...f, runtime, roles });
  try {
    await assert.rejects(engine.startTurn({ ...turn, storyRoot: f.storyRoot }), /Writer interrupted/);
    assert.equal(f.git("rev-parse", "HEAD"), f.base);
  } finally {
    engine.close();
  }
  const reopened = new StoryEngine({ ...f, runtime, roles });
  t.after(() => reopened.close());
  const state = await reopened.graph.invoke(null, { configurable: { thread_id: JSON.stringify([turn.ownerId, turn.threadId]) } });
  assert.equal(state.commitSha, f.git("rev-parse", "HEAD"));
  assert.equal(f.git("status", "--porcelain"), "");
});

test("replaying a writer after snapshot creation prunes its draft without touching another Work unit's ref", async (t) => {
  const f = await fixture(t);
  const config = { configurable: { thread_id: "snapshot-replay" }, durability: "sync" as const };
  const runtime = scripted(dispatch(turn.objective), async (request) => {
    await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor" });
  }, complete);
  const otherRef = `refs/noveltea/drafts/${turn.threadId}/another-work-unit`;
  let orphan = "";
  const engine = new StoryEngine({ ...f, runtime, roles });
  try {
    const dispatched = await engine.graph.invoke({ turn: { ...turn, storyRoot: f.storyRoot } }, {
      ...config, interruptBefore: ["author_unit"],
    });
    const step = dispatched.activeUnits[0]?.draftStep;
    assert.ok(step);
    // Reproduce the Git state after snapshot(), with the graph still waiting to run author_unit.
    await writeFile(join(f.storyRoot, "characters/mara.md"), mara.replace("harbr", "interrupted draft"));
    f.git("add", ".");
    orphan = f.git("commit-tree", f.git("write-tree"), "-p", f.base, "-m", turn.objective);
    f.git("update-ref", `refs/noveltea/drafts/${turn.threadId}/${step}`, orphan);
    f.git("update-ref", otherRef, f.base);
  } finally {
    engine.close();
  }
  const reopened = new StoryEngine({ ...f, runtime, roles });
  t.after(() => reopened.close());
  const state = await reopened.graph.invoke(null, config);
  assert.equal(state.commitSha, f.git("rev-parse", "HEAD"));
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
  assert.equal(f.git("for-each-ref", "--format=%(refname)", "refs/noveltea/drafts"), otherRef);
  assert.equal(f.git("rev-parse", otherRef), f.base);
  assert.ok(f.git("for-each-ref", "--format=%(objectname)", "refs/noveltea/rescue").split("\n").includes(orphan));
  assert.equal(f.git("status", "--porcelain"), "");
});
