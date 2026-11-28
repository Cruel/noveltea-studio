import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  ACTIVE_NOVELTEA_SKILLS, StoryEngine, runNovelteaNarrative,
  type PiRunRequest, type PiRunResult, type PiRuntimeProvider, type QuestionSetResponseInput, type UnitDispatch,
} from "../src/index.js";

function record(type: string, name: string, fields: string, body: string) {
  return `---\nschema: '0.1'\ntype: ${type}\nid: ${type}.${name}\ntitle: ${name}\nstatus: draft\ndecisions: []\n${fields}---\n${body}\n`;
}

const mara = record("character", "mara", "motivation: Bring the boats home.\n", "Mara watches the harbr.");

async function createStoryFixture(t: TestContext, files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "studio-turn-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storyRoot = join(root, "story");
  const skillsDir = join(root, "skills");
  await mkdir(storyRoot, { recursive: true });
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = join(storyRoot, relPath);
    await mkdir(join(fullPath, ".."), { recursive: true });
    await writeFile(fullPath, content);
  }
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

function fixture(t: TestContext, protectedCanon = false, files: Record<string, string> = {}) {
  return createStoryFixture(t, {
    "characters/mara.md": mara,
    "creative-direction/harbor.md": record(
      "creative-direction", "harbor",
      "premise: A watchkeeper races the tide.\ncentral_conflict: The fleet cannot see the fog bank.\n" +
        "genre: Adventure\ntone: Quiet tension\nplayer_experience: Warn the fleet.\nscope: One evening on the quay.\n",
      "Mara keeps watch until the fleet comes home.",
    ).replace("decisions: []", protectedCanon
      ? "decisions:\n  - id: setting\n    statement: Set on the harbor.\n    origin: user\n    authority: user-protected"
      : "decisions: []"),
    ...files,
  });
}

function emptyFixture(t: TestContext) {
  return createStoryFixture(t, { ".gitkeep": "" });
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
const invalidCharacter = "---\ntype: character\n---\nMissing required metadata.\n";

function scripted(...steps: ((request: PiRunRequest) => Promise<PiRunResult | void>)[]): PiRuntimeProvider {
  return {
    async run(request) {
      assert.equal(request.ownerId, turn.ownerId);
      assert.deepEqual(request.roleConfig, roles[request.role]);
      const step = steps.shift();
      assert.ok(step, "Unexpected Pi session");
      return await step(request) ?? { tokens: 7, costUsd: 1 };
    },
  };
}

const dispatch = (objective: string, milestone?: UnitDispatch["milestone"]) => async (request: PiRunRequest) => {
  assert.equal(request.role, "planner");
  assert.ok(!request.tools.some(({ name }) => name === "write"));
  await tool(request, "dispatch_units", { units: [{ objective, skills: ["nt-narrative-composition"], milestone }] });
};
const complete = async (request: PiRunRequest) => { await tool(request, "complete_turn"); };

const changeProtectedSetting = async (request: PiRunRequest) => {
  await tool(request, "edit", {
    path: "creative-direction/harbor.md",
    oldText: "Set on the harbor.",
    newText: "Set in the mountains.",
  });
};

test("Protected canon changes require explicit approval of the staged draft after restart", async (t) => {
  const f = await fixture(t, true);
  const runtime = scripted(dispatch("Change the setting"), changeProtectedSetting);
  const engine = new StoryEngine({ ...f, runtime, roles });
  const paused = await engine.startTurn({ ...turn, storyRoot: f.storyRoot }).finally(() => engine.close());
  assert.equal(paused.pendingAuthorPrompt?.kind, "protected_canon_approval");
  assert.ok(paused.draftSha);
  assert.equal(paused.pendingAuthorPrompt.draftSha, paused.draftSha);
  assert.equal(f.git("rev-parse", "HEAD"), f.base);
  assert.match(f.git("show", `${paused.draftSha}:creative-direction/harbor.md`), /Set in the mountains/);
  const validation = await runNovelteaNarrative(
    { subcommand: "validate", args: ["--base", f.base, "--summary", "--readiness"] },
    { storyRoot: f.storyRoot },
  );
  assert.equal(validation.exitCode, 1);
  assert.deepEqual(paused.pendingAuthorPrompt.findings, JSON.parse(validation.stdout).summary.protection.findings);
  assert.equal(paused.pendingAuthorPrompt.findings[0]?.decisionId, "creative-direction.harbor#setting");

  const reopened = new StoryEngine({ ...f, runtime: scripted(complete), roles });
  t.after(() => reopened.close());
  const checkpoint = await reopened.graph.getState({ configurable: { thread_id: JSON.stringify([turn.ownerId, turn.threadId]) } });
  assert.deepEqual(checkpoint.next, ["await_author"]);
  assert.deepEqual(checkpoint.values.pendingAuthorPrompt, paused.pendingAuthorPrompt);
  const state = await reopened.resumeTurn({
    ...turn, response: { kind: "protected_canon_approval", decision: "approve", draftSha: paused.draftSha },
  });
  assert.equal(state.commitSha, paused.draftSha);
  assert.equal(f.git("rev-parse", "HEAD^"), f.base);
  assert.equal(f.git("for-each-ref", "refs/noveltea/drafts"), "");
});

test("Protected canon approval cannot carry over to a draft changed by structural repairs", async (t) => {
  const f = await fixture(t, true);
  const runtime = scripted(dispatch("Change the setting and introduce Ivo"), async (request) => {
    await changeProtectedSetting(request);
    await tool(request, "write", { path: "characters/ivo.md", content: invalidCharacter });
  }, async (request) => {
    assert.equal(f.git("rev-parse", "HEAD"), f.base);
    await tool(request, "write", {
      path: "characters/ivo.md",
      content: record("character", "ivo", "motivation: Keep the signal lit.\n", "Ivo tends the lamp."),
    });
  }, complete);
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const first = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.equal(first.pendingAuthorPrompt?.kind, "protected_canon_approval");
  assert.ok(first.draftSha);
  const approve = (draftSha: string) => engine.resumeTurn({
    ...turn, response: { kind: "protected_canon_approval", decision: "approve", draftSha },
  });
  const repaired = await approve(first.draftSha);
  assert.equal(repaired.pendingAuthorPrompt?.kind, "protected_canon_approval");
  assert.ok(repaired.draftSha);
  assert.notEqual(repaired.draftSha, first.draftSha);
  assert.equal(repaired.writerSessionId, first.writerSessionId);
  await assert.rejects(approve(first.draftSha), /draftSha/);
  assert.equal(f.git("rev-parse", "HEAD"), f.base);
  assert.equal((await approve(repaired.draftSha)).commitSha, repaired.draftSha);
});

test("raising a Turn budget still requires explicit approval of a staged Protected canon change", async (t) => {
  const f = await fixture(t, true);
  const runtime = scripted(dispatch("Change the setting"), changeProtectedSetting, complete);
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const paused = await engine.startTurn({ ...turn, storyRoot: f.storyRoot, budget: { maxModelCalls: 2 } });
  assert.deepEqual(paused.pendingAuthorPrompt, { kind: "turn_pause", reason: "budget", limit: "model_calls" });
  assert.ok(paused.draftSha);

  const approval = await engine.resumeTurn({
    ...turn, response: { kind: "continue", budget: { maxModelCalls: 3 } },
  });
  assert.equal(approval.pendingAuthorPrompt?.kind, "protected_canon_approval");
  assert.equal(approval.pendingAuthorPrompt.draftSha, paused.draftSha);
  assert.equal(f.git("rev-parse", "HEAD"), f.base);

  const committed = await engine.resumeTurn({
    ...turn, response: { kind: "protected_canon_approval", decision: "approve", draftSha: paused.draftSha },
  });
  assert.equal(committed.commitSha, paused.draftSha);
  assert.equal(committed.pendingAuthorPrompt, null);
});

test("Question set answers and Studio delegation cannot approve a Protected canon change", async (t) => {
  const responses: QuestionSetResponseInput[] = [
    { kind: "question_set", answers: [{ kind: "free_text", questionId: "setting", text: "Move it to the mountains." }] },
    { kind: "question_set", delegateRemaining: true, delegateFoundationApproval: true },
  ];
  for (const response of responses) {
    await t.test(response.delegateRemaining ? "Studio delegation" : "free-text answer", async (t) => {
      const f = await fixture(t, true);
      const runtime = scripted(async (request) => {
        await tool(request, "ask_author", { questions: [{ id: "setting", prompt: "Where should the Story take place?" }] });
      }, dispatch("Change the setting"), changeProtectedSetting, async (request) => {
        assert.match(request.prompt, /Keep the harbor/);
        assert.equal(f.git("diff", "HEAD"), "");
        assert.match(await readFile(join(f.storyRoot, "creative-direction/harbor.md"), "utf8"), /Set on the harbor/);
        await complete(request);
      });
      const engine = new StoryEngine({ ...f, runtime, roles });
      t.after(() => engine.close());
      const questions = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
      assert.equal(questions.pendingAuthorPrompt?.kind, "question_set");

      const paused = await engine.resumeTurn({ ...turn, response });
      assert.equal(paused.pendingAuthorPrompt?.kind, "protected_canon_approval");
      assert.equal(f.git("rev-parse", "HEAD"), f.base);
      await assert.rejects(engine.resumeTurn({ ...turn, response }));

      const rejected = await engine.resumeTurn({
        ...turn,
        response: {
          kind: "protected_canon_approval", decision: "reject",
          draftSha: paused.pendingAuthorPrompt.draftSha, feedback: "Keep the harbor.",
        },
      });
      assert.equal(rejected.commitSha, f.base);
      assert.equal(rejected.draftSha, null);
      assert.equal(f.git("for-each-ref", "refs/noveltea/drafts", "refs/noveltea/rescue"), "");
    });
  }
});

const bellProse = record("authored-content", "bell",
  "completeness: complete\nevents: [event.bell]\nrevelations: []\n",
  "The bell's clear toll rolls across the bay.");

function milestoneFixture(t: TestContext) {
  const partial = "completeness: partial\nchange: The harbor is warned.\narcs: [arc.warning]\nfulfillment: {any_of: []}\n";
  return fixture(t, false, {
    "arcs/warning.md": record("arc", "warning", "dramatic_question: Can the harbor be warned?\ncharacters: []\n",
      "The tide brings a storm."),
    "events/bell.md": record("event", "bell",
      "completeness: complete\nparticipants: []\narcs: [arc.warning]\nafter: []\n" +
      "prerequisites: {any_of: [{completed: [], not_completed: []}]}\n" +
      "consequences: [The harbor hears the warning.]\nsteps: [{id: ring, branches: [{id: succeed, conditions: [], effects: []}]}]\n",
      "Mara rings the bell."),
    "milestones/opening.md": record("milestone", "opening", partial
      .replace("partial", "complete").replace("any_of: []", "any_of: [[event.bell]]"), "Mara issues the warning."),
    ...Object.fromEntries(["response", "rescue", "return"].map((id) =>
      [`milestones/${id}.md`, record("milestone", id, partial, "The work continues.")])),
  });
}

test("a complete Milestone Work unit passes its scoped minimum with three later Milestones still partial", async (t) => {
  const f = await milestoneFixture(t);
  const milestone = { id: "milestone.opening", stage: "composition" } as const;
  const runtime = scripted(dispatch("Finish the first Milestone", milestone), async (request) => {
    await tool(request, "write", { path: "authored-content/bell.md", content: bellProse });
  }, complete);
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const state = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.equal(state.pendingAuthorPrompt, null);
  assert.deepEqual(state.plan[0]?.milestone, milestone);
  assert.equal(state.plan[0]?.status, "committed");
  assert.equal(state.validationFeedback?.milestoneReadiness?.minimum, "passed");
  const validation = await runNovelteaNarrative(
    { subcommand: "validate", args: ["--summary", "--readiness", "--stage", "composition", "--milestone", milestone.id] },
    { storyRoot: f.storyRoot },
  );
  const readiness = JSON.parse(validation.stdout).summary.readiness;
  assert.equal(readiness.wholeStoryFocus.minimum, "needs-work");
  assert.equal(readiness.clusters[0]?.minimum, "passed");
  for (const id of ["response", "rescue", "return"]) {
    assert.match(f.git("show", `HEAD:milestones/${id}.md`), /completeness: partial/);
  }
});

test("a Milestone readiness gap is repaired in the same session while unverified readiness stays visible", async (t) => {
  const f = await milestoneFixture(t);
  const sessionIds: string[] = [];
  const runtime = scripted(
    dispatch("Prepare the first Milestone for review", { id: "milestone.opening", stage: "review" }),
    async (request) => {
      sessionIds.push(request.sessionId);
      await tool(request, "edit", { path: "events/bell.md", oldText: "Mara rings the bell.", newText: "Mara strikes the bell." });
    },
    async (request) => {
      sessionIds.push(request.sessionId);
      assert.match(request.prompt, /"minimum":"needs-work"/);
      assert.match(request.prompt, /"subjectId":"event.bell"/);
      assert.equal(f.git("rev-parse", "HEAD"), f.base);
      await tool(request, "write", { path: "authored-content/bell.md", content: bellProse });
    },
    complete,
  );
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const state = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.equal(sessionIds.length, 2);
  assert.equal(new Set(sessionIds).size, 1);
  assert.equal(state.pendingAuthorPrompt, null);
  assert.equal(state.validationFeedback?.milestoneReadiness?.minimum, "unverified");
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
  assert.equal(f.git("for-each-ref", "refs/noveltea/drafts", "refs/noveltea/rescue"), "");
});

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

test("structural validation retries three times in one writer session and pauses with the final staged draft", async (t) => {
  const f = await fixture(t);
  const writerSessions: string[] = [];
  const runtime = scripted(
    dispatch("Add a Character"),
    async (request) => {
      writerSessions.push(request.sessionId);
      await tool(request, "write", { path: "characters/ivo.md", content: invalidCharacter });
    },
    ...[1, 2, 3].map((retry) => async (request: PiRunRequest) => {
      assert.equal(request.role, "author");
      writerSessions.push(request.sessionId);
      assert.match(request.prompt, /characters\/ivo\.md/);
      assert.equal(f.git("rev-parse", "HEAD"), f.base);
      await tool(request, "write", { path: "characters/ivo.md", content: invalidCharacter + `Attempt ${retry}\n` });
    }),
    complete,
  );
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const paused = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.equal(paused.pendingAuthorPrompt?.kind, "validation_escalation");
  assert.ok(paused.draftSha);
  assert.equal(paused.pendingAuthorPrompt.draftSha, paused.draftSha);
  assert.ok(paused.pendingAuthorPrompt.diagnostics.some(({ path }) => path === "characters/ivo.md"));
  assert.equal(paused.validationRetryCount, 3);
  assert.equal(paused.pendingAuthorPrompt.canAccept, true);
  assert.equal(writerSessions.length, 4);
  assert.deepEqual(new Set(writerSessions), new Set([paused.writerSessionId]));
  assert.equal(f.git("rev-parse", "HEAD"), f.base);
  assert.equal(f.git("rev-parse", `${paused.draftSha}^`), f.base);
  assert.equal(f.git("show", `${paused.draftSha}:characters/ivo.md`), invalidCharacter + "Attempt 3");
  const checkpoint = await engine.graph.getState({ configurable: { thread_id: JSON.stringify([turn.ownerId, turn.threadId]) } });
  assert.deepEqual(checkpoint.next, ["await_author"]);
  assert.equal(checkpoint.values.draftSha, paused.draftSha);

  const discarded = await engine.resumeTurn({
    ...turn,
    response: { kind: "validation_escalation", decision: "discard", draftSha: paused.draftSha, feedback: "Leave Ivo out." },
  });
  assert.equal(discarded.draftSha, null);
  assert.equal(discarded.commitSha, f.base);
  assert.equal(f.git("status", "--porcelain"), "");
  assert.equal(f.git("for-each-ref", "refs/noveltea/drafts", "refs/noveltea/rescue"), "");
});

test("successive Work units can use all three repairs and still escalate or checkpoint", async (t) => {
  const f = await fixture(t);
  const attempts: string[][] = [[], [], []];
  const steps = attempts.flatMap((sessions, index) => {
    const id = `writer-${index + 1}`;
    const path = `characters/${id}.md`;
    const valid = record("character", id, "motivation: Restore the warning bell.\n", "The apprentice climbs the tower.");
    return [
      dispatch(`Add ${id}`),
      ...[0, 1, 2, 3].map((attempt) => async (request: PiRunRequest) => {
        sessions.push(request.sessionId);
        const content = attempt === 3 && index < 2 ? valid : invalidCharacter;
        await tool(request, "write", { path, content });
      }),
    ];
  });
  const engine = new StoryEngine({ ...f, roles, runtime: scripted(...steps, complete) });
  t.after(() => engine.close());
  const paused = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.equal(paused.pendingAuthorPrompt?.kind, "validation_escalation");
  assert.equal(paused.validationRetryCount, 3);
  assert.deepEqual(attempts.map((sessions) => sessions.length), [4, 4, 4]);
  assert.deepEqual(attempts.map((sessions) => new Set(sessions).size), [1, 1, 1]);
  assert.equal(new Set(attempts.flat()).size, 3);
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "2");
  const { draftSha } = paused.pendingAuthorPrompt;
  const accepted = await engine.resumeTurn({
    ...turn, response: { kind: "validation_escalation", decision: "accept", draftSha },
  });
  assert.equal(accepted.commitSha, draftSha);
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "3");
});

test("a structural validation escalation cannot accept a draft with an unverified protected record", async (t) => {
  const f = await fixture(t, true);
  const runtime = scripted(
    dispatch("Change the setting"),
    async (request) => {
      await changeProtectedSetting(request);
      await tool(request, "edit", { path: "creative-direction/harbor.md", oldText: "tone: Quiet tension", newText: "invalid: Quiet tension" });
    },
    ...Array.from({ length: 3 }, () => async () => {}),
  );
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const paused = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.equal(paused.pendingAuthorPrompt?.kind, "validation_escalation");
  assert.ok(paused.pendingAuthorPrompt.diagnostics.some(({ code }) => code === "protected-record-unverified"));
  assert.equal(paused.pendingAuthorPrompt.canAccept, false);
  await assert.rejects(engine.resumeTurn({
    ...turn, response: { kind: "validation_escalation", decision: "accept", draftSha: paused.pendingAuthorPrompt.draftSha },
  }), /Invalid option/);
  assert.equal(f.git("rev-parse", "HEAD"), f.base);
});

test("ask_author pauses durably at await_author with a Question set and resumes without replaying Pi", async (t) => {
  const f = await fixture(t);
  const questions = [
    {
      id: "harbor-mood",
      prompt: "What atmosphere fits the harbor?",
      options: [
        { id: "foggy", label: "Fogbound and tense" },
        { id: "bright", label: "Sunlit and brisk" },
      ],
      recommendedOptionId: "foggy",
      recommendation: "Matches Mara's urgent watch.",
    },
    {
      id: "harbor-name",
      prompt: "What should the harbor be called?",
      allowFreeText: true,
    },
    {
      id: "weather-detail",
      prompt: "How fierce should the gale feel?",
      allowDelegation: true,
    },
  ];
  const runtime = scripted(async (request) => {
    await assert.rejects(tool(request, "dispatch_units", { units: [] }));
    await tool(request, "ask_author", { summary: "Clarify harbor details", questions });
  }, async (request) => {
    assert.equal(request.role, "planner");
    assert.match(request.prompt, /foggy/);
    assert.match(request.prompt, /Galewatch Quay/);
    assert.match(request.prompt, /delegate/);
    await dispatch("Update Mara for Galewatch Quay")(request);
  }, async (request) => {
    assert.equal(request.role, "author");
    await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "Galewatch Quay" });
  }, complete);
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const paused = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.equal(paused.pendingAuthorPrompt?.kind, "question_set");
  assert.equal(paused.pendingAuthorPrompt.summary, "Clarify harbor details");
  assert.equal(paused.pendingAuthorPrompt.questions.length, 3);
  assert.equal(paused.usage.calls, 1);
  assert.equal(f.git("rev-parse", "HEAD"), f.base);
  assert.equal(f.git("status", "--porcelain"), "");

  const resumed = await engine.resumeTurn({
    ownerId: turn.ownerId,
    threadId: turn.threadId,
    response: {
      kind: "question_set",
      answers: [
        { kind: "option", questionId: "harbor-mood", optionId: "foggy" },
        { kind: "free_text", questionId: "harbor-name", text: "Galewatch Quay" },
        { kind: "delegate", questionId: "weather-detail" },
      ],
      delegateRemaining: false,
      delegateFoundationApproval: false,
    },
  });
  assert.equal(resumed.pendingAuthorPrompt, null);
  assert.equal(resumed.usage.calls, 4);
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
  assert.match(await readFile(join(f.storyRoot, "characters/mara.md"), "utf8"), /Galewatch Quay/);
});

test("author_unit can exit cleanly without writes via ask_author and resume through intake_and_plan", async (t) => {
  const f = await fixture(t);
  const runtime = scripted(dispatch(turn.objective), async (request) => {
    assert.equal(request.role, "author");
    await tool(request, "ask_author", {
      questions: [
        {
          id: "spelling",
          prompt: "Should harbor use US or UK spelling?",
          options: [
            { id: "us", label: "harbor" },
            { id: "uk", label: "harbour" },
          ],
        },
      ],
    });
  }, async (request) => {
    assert.equal(request.role, "planner");
    assert.match(request.prompt, /uk/);
    await dispatch("Use UK spelling for harbour")(request);
  }, async (request) => {
    assert.equal(request.role, "author");
    await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbour" });
  }, complete);
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const paused = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.equal(paused.pendingAuthorPrompt?.kind, "question_set");
  assert.equal(paused.draftSha, null);
  assert.equal(paused.usage.calls, 2);
  assert.equal(f.git("rev-parse", "HEAD"), f.base);
  assert.equal(f.git("for-each-ref", "refs/noveltea/drafts"), "");

  const resumed = await engine.resumeTurn({
    ownerId: turn.ownerId,
    threadId: turn.threadId,
    response: {
      kind: "question_set",
      answers: [{ kind: "option", questionId: "spelling", optionId: "uk" }],
      delegateRemaining: false,
      delegateFoundationApproval: false,
    },
  });
  assert.equal(resumed.pendingAuthorPrompt, null);
  assert.equal(resumed.usage.calls, 5);
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
  assert.match(await readFile(join(f.storyRoot, "characters/mara.md"), "utf8"), /watches the harbour/);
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

test("new-Story Baseline discovery stages Foundation across restart and approves while preserving decision authority", async (t) => {
  const f = await emptyFixture(t);
  const foundationMd = [
    "---",
    "schema: '0.1'",
    "type: creative-direction",
    "id: creative-direction.lighthouse",
    "title: Lighthouse Signal",
    "status: proposed",
    "decisions:",
    "  - id: setting",
    "    statement: Set in a coastal lighthouse during an autumn gale.",
    "    origin: user",
    "    authority: user-protected",
    "  - id: foghorn-clue",
    "    statement: The foghorn hides a coded distress rhythm.",
    "    origin: agent",
    "    authority: user-protected",
    "  - id: pacing-proposal",
    "    statement: Keep the investigation balanced between dialogue and inspection.",
    "    origin: agent",
    "    authority: delegated",
    "  - id: tone-default",
    "    statement: Quiet maritime suspense with restrained narration.",
    "    origin: agent",
    "    authority: delegated",
    "premise: A lighthouse keeper decodes a foghorn signal before landfall.",
    "central_conflict: The incoming ship ignores the warning unless the keeper proves foul play.",
    "genre: Mystery",
    "tone: Quiet maritime suspense",
    "player_experience: Uncover the signal before landfall.",
    "scope: One stormy night.",
    "---",
    "The lighthouse stands above the shoals as the fog closes in.",
    "",
  ].join("\n");

  const discoveryRuntime = scripted(async (request) => {
    assert.equal(request.role, "planner");
    await tool(request, "ask_author", {
      summary: "Establish the Story foundation",
      questions: [
        {
          id: "genre",
          prompt: "Which genre fits best?",
          options: [
            { id: "mystery", label: "Maritime mystery" },
            { id: "romance", label: "Coastal romance" },
          ],
          recommendedOptionId: "mystery",
        },
        {
          id: "setting",
          prompt: "Where does the Story take place?",
          allowFreeText: true,
        },
        {
          id: "tone",
          prompt: "What tone should the Story strike?",
          allowDelegation: true,
        },
        {
          id: "pacing",
          prompt: "How should dialogue vs exploration be balanced?",
          allowDelegation: true,
        },
      ],
    });
  }, async (request) => {
    assert.equal(request.role, "planner");
    assert.match(request.prompt, /coastal lighthouse/);
    assert.match(request.prompt, /delegateRemaining/);
    await tool(request, "dispatch_units", {
      units: [{ objective: "Draft the Creative Direction", skills: ["nt-story-discovery"] }],
    });
  }, async (request) => {
    assert.equal(request.role, "author");
    await tool(request, "write", { path: "creative-direction/lighthouse.md", content: foundationMd });
  });

  let stagedDraftSha = "";
  let stagedPrompt: unknown;
  const engine = new StoryEngine({ ...f, runtime: discoveryRuntime, roles });
  try {
    const asked = await engine.startTurn({
      ...turn,
      storyRoot: f.storyRoot,
      objective: "Start a new coastal mystery Story",
    });
    assert.equal(asked.pendingAuthorPrompt?.kind, "question_set");
    assert.equal(asked.draftSha, null);

    const awaitingApproval = await engine.resumeTurn({
      ownerId: turn.ownerId,
      threadId: turn.threadId,
      response: {
        kind: "question_set",
        answers: [
          { kind: "option", questionId: "genre", optionId: "mystery" },
          { kind: "free_text", questionId: "setting", text: "A coastal lighthouse during an autumn gale" },
          { kind: "delegate", questionId: "tone" },
        ],
        delegateRemaining: true,
      },
    });
    assert.equal(awaitingApproval.pendingAuthorPrompt?.kind, "foundation_approval");
    assert.ok(awaitingApproval.draftSha);
    assert.equal(awaitingApproval.pendingAuthorPrompt.draftSha, awaitingApproval.draftSha);
    assert.equal(awaitingApproval.pendingAuthorPrompt.foundationPath, "creative-direction/lighthouse.md");
    assert.equal(awaitingApproval.pendingAuthorPrompt.foundationId, "creative-direction.lighthouse");
    assert.equal(awaitingApproval.pendingAuthorPrompt.decisions.length, 4);
    assert.equal(awaitingApproval.usage.calls, 3);
    assert.equal(f.git("rev-parse", "HEAD"), f.base);
    stagedDraftSha = awaitingApproval.draftSha;
    stagedPrompt = awaitingApproval.pendingAuthorPrompt;
  } finally {
    engine.close();
  }

  // Simulate full process restart with fresh StoryEngine / SqliteSaver and only post-commit Pi call.
  const reopenedRuntime = scripted(async (request) => {
    assert.equal(request.role, "planner");
    assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
    await complete(request);
  });
  const reopened = new StoryEngine({ ...f, runtime: reopenedRuntime, roles });
  t.after(() => reopened.close());

  const persisted = await reopened.graph.getState({
    configurable: { thread_id: JSON.stringify([turn.ownerId, turn.threadId]) },
  });
  assert.deepEqual(persisted.next, ["await_author"]);
  assert.equal(persisted.values.draftSha, stagedDraftSha);
  assert.deepEqual(persisted.values.pendingAuthorPrompt, stagedPrompt);

  const completed = await reopened.resumeTurn({
    ownerId: turn.ownerId,
    threadId: turn.threadId,
    response: {
      kind: "foundation_approval",
      decision: "approve",
      acceptedDecisionIds: ["pacing-proposal"],
      note: "Sounds good, and lock in the balanced pacing proposal.",
    },
  });
  assert.equal(completed.pendingAuthorPrompt, null);
  assert.equal(completed.draftSha, null);
  assert.equal(completed.usage.calls, 4);
  assert.equal(completed.commitSha, f.git("rev-parse", "HEAD"));
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
  assert.equal(f.git("for-each-ref", "refs/noveltea/drafts"), "");
  assert.equal(f.git("status", "--porcelain"), "");

  const validated = await runNovelteaNarrative({ subcommand: "validate" }, { storyRoot: f.storyRoot });
  assert.equal(validated.exitCode, 0);
  const full = JSON.parse(validated.stdout) as {
    catalog: {
      records: Array<{
        path: string;
        metadata: {
          status: string;
          decisions: Array<{ id: string; origin: string; authority: string }>;
        };
      }>;
    };
  };
  const cd = full.catalog.records.find((r) => r.path === "creative-direction/lighthouse.md");
  assert.ok(cd);
  assert.equal(cd.metadata.status, "approved");
  assert.deepEqual(
    cd.metadata.decisions.map(({ id, origin, authority }) => ({ id, origin, authority })),
    [
      { id: "setting", origin: "user", authority: "user-protected" },
      { id: "foghorn-clue", origin: "agent", authority: "user-protected" },
      { id: "pacing-proposal", origin: "agent", authority: "user-protected" },
      { id: "tone-default", origin: "agent", authority: "delegated" },
    ],
  );
  const readiness = await runNovelteaNarrative(
    { subcommand: "validate", args: ["--summary", "--readiness"] },
    { storyRoot: f.storyRoot },
  );
  assert.equal(readiness.exitCode, 0);
  const summary = JSON.parse(readiness.stdout) as {
    summary: { readiness: { wholeStoryMinima: { approved: { foundation: string } } } };
  };
  assert.equal(summary.summary.readiness.wholeStoryMinima.approved.foundation, "passed");
});

test("rejecting or giving feedback on Foundation approval revises draftSha and commits once when approved", async (t) => {
  const f = await emptyFixture(t);
  const draftV1 = [
    "---",
    "schema: '0.1'",
    "type: creative-direction",
    "id: creative-direction.outpost",
    "title: Coastal Lighthouse",
    "status: proposed",
    "decisions:",
    "  - id: setting",
    "    statement: Set in a coastal lighthouse.",
    "    origin: user",
    "    authority: user-protected",
    "  - id: tone-default",
    "    statement: Quiet suspense.",
    "    origin: agent",
    "    authority: delegated",
    "premise: A watchkeeper investigates a strange signal.",
    "central_conflict: The storm isolates the station before help arrives.",
    "genre: Mystery",
    "tone: Quiet suspense",
    "player_experience: Uncover the source of the signal.",
    "scope: One winter night.",
    "---",
    "A lone lighthouse overlooks the black sea.",
    "",
  ].join("\n");

  const runtime = scripted(
    async (request) => {
      assert.equal(request.role, "planner");
      await tool(request, "dispatch_units", {
        units: [{ objective: "Draft initial Creative Direction", skills: ["nt-story-discovery"] }],
      });
    },
    async (request) => {
      assert.equal(request.role, "author");
      await tool(request, "write", { path: "creative-direction/outpost.md", content: draftV1 });
    },
    async (request) => {
      assert.equal(request.role, "planner");
      assert.match(request.prompt, /mountain weather station/);
      await tool(request, "dispatch_units", {
        units: [{ objective: "Revise setting to mountain weather station", skills: ["nt-story-discovery"] }],
      });
    },
    async (request) => {
      assert.equal(request.role, "author");
      await tool(request, "edit", {
        path: "creative-direction/outpost.md",
        oldText: "title: Coastal Lighthouse",
        newText: "title: Alpine Weather Station",
      });
      await tool(request, "edit", {
        path: "creative-direction/outpost.md",
        oldText: "Set in a coastal lighthouse.",
        newText: "Set in a mountain weather station.",
      });
      await tool(request, "edit", {
        path: "creative-direction/outpost.md",
        oldText: "A lone lighthouse overlooks the black sea.",
        newText: "A lone weather station clings to the snowy ridge.",
      });
    },
    async (request) => {
      assert.equal(request.role, "planner");
      assert.match(request.prompt, /solar-powered/);
      await tool(request, "dispatch_units", {
        units: [{ objective: "Make station solar-powered", skills: ["nt-story-discovery"] }],
      });
    },
    async (request) => {
      assert.equal(request.role, "author");
      await tool(request, "edit", {
        path: "creative-direction/outpost.md",
        oldText: "A lone weather station clings to the snowy ridge.",
        newText: "A solar-powered weather station clings to the snowy ridge.",
      });
    },
    complete,
  );

  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());

  const firstPause = await engine.startTurn({
    ...turn,
    storyRoot: f.storyRoot,
    objective: "Create a mysterious isolated-outpost Story",
  });
  assert.equal(firstPause.pendingAuthorPrompt?.kind, "foundation_approval");
  assert.equal(firstPause.pendingAuthorPrompt.foundationTitle, "Coastal Lighthouse");
  assert.ok(firstPause.draftSha);
  assert.equal(f.git("rev-parse", "HEAD"), f.base);

  const secondPause = await engine.resumeTurn({
    ownerId: turn.ownerId,
    threadId: turn.threadId,
    response: {
      kind: "foundation_approval",
      decision: "revise",
      feedback: "Move the setting to a mountain weather station.",
    },
  });
  assert.equal(secondPause.pendingAuthorPrompt?.kind, "foundation_approval");
  assert.equal(secondPause.pendingAuthorPrompt.foundationTitle, "Alpine Weather Station");
  assert.ok(secondPause.draftSha && secondPause.draftSha !== firstPause.draftSha);
  assert.equal(f.git("rev-parse", `${secondPause.draftSha}^`), f.base);
  assert.equal(f.git("rev-parse", "HEAD"), f.base);

  const thirdPause = await engine.resumeTurn({
    ownerId: turn.ownerId,
    threadId: turn.threadId,
    response: {
      kind: "foundation_approval",
      decision: "reject",
      feedback: "Make the weather station solar-powered.",
    },
  });
  assert.equal(thirdPause.pendingAuthorPrompt?.kind, "foundation_approval");
  assert.ok(thirdPause.draftSha && thirdPause.draftSha !== secondPause.draftSha);
  assert.equal(f.git("rev-parse", `${thirdPause.draftSha}^`), f.base);
  assert.equal(f.git("rev-parse", "HEAD"), f.base);

  const finished = await engine.resumeTurn({
    ownerId: turn.ownerId,
    threadId: turn.threadId,
    response: { kind: "foundation_approval", decision: "approve" },
  });
  assert.equal(finished.pendingAuthorPrompt, null);
  assert.equal(finished.draftSha, null);
  assert.equal(finished.commitSha, f.git("rev-parse", "HEAD"));
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
  assert.equal(f.git("for-each-ref", "refs/noveltea/drafts"), "");
  assert.equal(f.git("status", "--porcelain"), "");

  const committedText = await readFile(join(f.storyRoot, "creative-direction/outpost.md"), "utf8");
  assert.match(committedText, /^status: approved$/m);
  assert.match(committedText, /solar-powered weather station/);
  assert.match(committedText, /authority: delegated/);
});

test("explicit unattended delegation skips Foundation approval while validating with noveltea CLI", async (t) => {
  const f = await emptyFixture(t);
  const draftFoundation = [
    "---",
    "schema: '0.1'",
    "type: creative-direction",
    "id: creative-direction.unattended",
    "title: Unattended Harbor",
    "status: draft",
    "decisions:",
    "  - id: premise-choice",
    "    statement: Autonomous harbor mystery.",
    "    origin: agent",
    "    authority: delegated",
    "premise: A harbor pilot traces a missing buoy.",
    "central_conflict: The fog conceals the salvage vessel.",
    "genre: Mystery",
    "tone: Brisk",
    "player_experience: Solve the harbor disappearance.",
    "scope: Short mystery.",
    "---",
    "The missing buoy drifts beyond the breakwater.",
    "",
  ].join("\n");
  const scout = record("character", "nora", "motivation: Find the missing buoy.\n", "Nora charts the outer shoals.");

  const runtime = scripted(
    async (request) => {
      assert.equal(request.role, "planner");
      assert.match(request.prompt, /Foundation approval required: false/);
      await tool(request, "dispatch_units", {
        units: [
          { objective: "Write Creative Direction", skills: ["nt-story-discovery"] },
          { objective: "Create protagonist", skills: ["nt-character-development"] },
        ],
      });
    },
    async (request) => {
      await tool(request, "write", { path: "creative-direction/unattended.md", content: draftFoundation });
    },
    async (request) => {
      assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
      await tool(request, "dispatch_units", {
        units: [{ objective: "Create protagonist", skills: ["nt-character-development"] }],
      });
    },
    async (request) => {
      await tool(request, "write", { path: "characters/nora.md", content: scout });
    },
    complete,
  );

  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const state = await engine.startTurn({
    ...turn,
    storyRoot: f.storyRoot,
    objective: "Generate unattended Story foundation and protagonist",
    mode: "autonomous",
    requireFoundationApproval: false,
  });
  assert.equal(state.pendingAuthorPrompt, null);
  assert.equal(state.draftSha, null);
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "2");
  assert.equal(f.git("for-each-ref", "refs/noveltea/drafts"), "");
  const validated = await runNovelteaNarrative(
    { subcommand: "validate", args: ["--summary", "--readiness"] },
    { storyRoot: f.storyRoot },
  );
  assert.equal(validated.exitCode, 0);
});

test("delegating Foundation approval via a Question set response skips the subsequent Foundation pause", async (t) => {
  const f = await emptyFixture(t);
  const draftFoundation = [
    "---",
    "schema: '0.1'",
    "type: creative-direction",
    "id: creative-direction.delegated",
    "title: Delegated Run",
    "status: draft",
    "decisions:",
    "  - id: premise-choice",
    "    statement: Delegated premise.",
    "    origin: agent",
    "    authority: delegated",
    "premise: A courier delivers a locked case across town.",
    "central_conflict: Two factions claim ownership of the case.",
    "genre: Thriller",
    "tone: Taut",
    "player_experience: Decide who receives the case.",
    "scope: Single afternoon.",
    "---",
    "Rain drums against the courier's satchel.",
    "",
  ].join("\n");

  const runtime = scripted(
    async (request) => {
      await tool(request, "ask_author", {
        questions: [{ id: "direction", prompt: "Any constraints before drafting?" }],
      });
    },
    async (request) => {
      assert.match(request.prompt, /Foundation approval required: false/);
      await tool(request, "dispatch_units", {
        units: [{ objective: "Write Creative Direction", skills: ["nt-story-discovery"] }],
      });
    },
    async (request) => {
      await tool(request, "write", { path: "creative-direction/delegated.md", content: draftFoundation });
    },
    complete,
  );

  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const paused = await engine.startTurn({
    ...turn,
    storyRoot: f.storyRoot,
    objective: "Start a courier thriller",
  });
  assert.equal(paused.pendingAuthorPrompt?.kind, "question_set");

  const completed = await engine.resumeTurn({
    ownerId: turn.ownerId,
    threadId: turn.threadId,
    response: {
      kind: "question_set",
      answers: [{ kind: "delegate", questionId: "direction" }],
      delegateRemaining: true,
      delegateFoundationApproval: true,
    },
  });
  assert.equal(completed.pendingAuthorPrompt, null);
  assert.equal(completed.requireFoundationApproval, false);
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
});

test("guardrails reject invalid resumeTurn payloads and author_unit ask_author after file writes", async (t) => {
  const f = await fixture(t);
  const runtime = scripted(
    async (request) => {
      await tool(request, "ask_author", {
        questions: [
          {
            id: "choice",
            prompt: "Pick an option",
            options: [{ id: "a", label: "Option A" }],
            allowFreeText: false,
            allowDelegation: false,
          },
        ],
        allowDelegateRemaining: false,
      });
    },
    dispatch(turn.objective),
    async (request) => {
      await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor" });
      await tool(request, "ask_author", {
        questions: [{ id: "q1", prompt: "Should I keep this?" }],
      });
    },
  );
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());

  await assert.rejects(
    engine.resumeTurn({
      ownerId: turn.ownerId,
      threadId: "nonexistent-thread",
      response: { kind: "question_set", answers: [] },
    }),
    /not paused/,
  );

  const paused = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.equal(paused.pendingAuthorPrompt?.kind, "question_set");

  await assert.rejects(
    engine.resumeTurn({
      ownerId: turn.ownerId,
      threadId: turn.threadId,
      response: {
        kind: "question_set",
        answers: [{ kind: "option", questionId: "choice", optionId: "missing" }],
      },
    }),
    /Unknown optionId/,
  );

  await assert.rejects(
    engine.resumeTurn({
      ownerId: turn.ownerId,
      threadId: turn.threadId,
      response: {
        kind: "question_set",
        answers: [{ kind: "free_text", questionId: "choice", text: "Custom" }],
      },
    }),
    /Free-text answers are not allowed/,
  );

  await assert.rejects(
    engine.startTurn({ ...turn, storyRoot: f.storyRoot }),
    /call resumeTurn/,
  );

  await assert.rejects(
    engine.resumeTurn({
      ownerId: turn.ownerId,
      threadId: turn.threadId,
      response: {
        kind: "question_set",
        answers: [{ kind: "option", questionId: "choice", optionId: "a" }],
      },
    }),
    /cannot call ask_author after modifying/,
  );
});

test("Foundation approval handles CRLF YAML, flow decisions with braces/text, and concurrent resumeTurn locking", async (t) => {
  const f = await emptyFixture(t);
  const crlfFlowFoundation = [
    "---",
    "schema: '0.1'",
    "type: creative-direction",
    "id: creative-direction.crlf",
    "title: CRLF Station",
    "status: 'proposed'",
    "decisions:",
    "  - { id: user-rule, statement: \"Keep {braces} and authority: delegated literal.\", origin: user, authority: user-protected }",
    "  - { id: accept-me, statement: \"Mention authority: delegated in prose.\", origin: agent, authority: delegated }",
    "  - { id: stay-delegated, statement: \"Leave this default delegated.\", origin: agent, authority: delegated }",
    "premise: A signal operator tracks a drifting buoy.",
    "central_conflict: The beacon repeats an impossible timestamp.",
    "genre: Mystery",
    "tone: Dry",
    "player_experience: Decode the beacon.",
    "scope: Short mystery.",
    "---",
    "Wind rattles the antenna mast.",
    "",
  ].join("\r\n");

  let releasePlanner!: () => void;
  let notifyPlannerStarted!: () => void;
  const plannerStarted = new Promise<void>((resolve) => { notifyPlannerStarted = resolve; });
  const runtime = scripted(
    async (request) => {
      await tool(request, "dispatch_units", {
        units: [{ objective: "Draft CRLF Foundation", skills: ["nt-story-discovery"] }],
      });
    },
    async (request) => {
      await tool(request, "write", { path: "creative-direction/crlf.md", content: crlfFlowFoundation });
    },
    async (request) => {
      notifyPlannerStarted();
      await new Promise<void>((done) => { releasePlanner = done; });
      await complete(request);
    },
  );

  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const paused = await engine.startTurn({
    ...turn,
    storyRoot: f.storyRoot,
    objective: "Draft CRLF Foundation",
  });
  assert.equal(paused.pendingAuthorPrompt?.kind, "foundation_approval");

  const firstResume = engine.resumeTurn({
    ownerId: turn.ownerId,
    threadId: turn.threadId,
    response: {
      kind: "foundation_approval",
      decision: "approve",
      acceptedDecisionIds: ["accept-me"],
    },
  });
  // Second concurrent resumeTurn must fail immediately even before getState/realpath resolves.
  await assert.rejects(
    engine.resumeTurn({
      ownerId: turn.ownerId,
      threadId: turn.threadId,
      response: { kind: "foundation_approval", decision: "approve" },
    }),
    /already running/,
  );
  await plannerStarted;
  releasePlanner();
  const done = await firstResume;
  assert.equal(done.pendingAuthorPrompt, null);
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");

  const validated = await runNovelteaNarrative({ subcommand: "validate" }, { storyRoot: f.storyRoot });
  assert.equal(validated.exitCode, 0);
  const full = JSON.parse(validated.stdout) as {
    catalog: {
      records: Array<{
        path: string;
        metadata: {
          status: string;
          decisions: Array<{ id: string; statement: string; origin: string; authority: string }>;
        };
      }>;
    };
  };
  const cd = full.catalog.records.find((r) => r.path === "creative-direction/crlf.md");
  assert.ok(cd);
  assert.equal(cd.metadata.status, "approved");
  assert.deepEqual(cd.metadata.decisions, [
    {
      id: "user-rule",
      statement: "Keep {braces} and authority: delegated literal.",
      origin: "user",
      authority: "user-protected",
    },
    {
      id: "accept-me",
      statement: "Mention authority: delegated in prose.",
      origin: "agent",
      authority: "user-protected",
    },
    {
      id: "stay-delegated",
      statement: "Leave this default delegated.",
      origin: "agent",
      authority: "delegated",
    },
  ]);
});

test("Steering queued during a Work unit changes the next plan and is delivered once", async (t) => {
  const f = await fixture(t);
  const message = "Call the harbor Galewatch Quay.";
  let steering!: ReturnType<StoryEngine["queueSteering"]>;
  const runtime = scripted(dispatch(turn.objective), async (request) => {
    steering = engine.queueSteering({ ...turn, message });
    assert.equal(steering.status, "pending");
    assert.doesNotMatch(request.prompt, /Galewatch Quay/);
    await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor" });
  }, async (request) => {
    assert.equal(steering.status, "delivered");
    assert.match(request.prompt, /Galewatch Quay/);
    await dispatch("Name the harbor")(request);
  }, async (request) => {
    await tool(request, "edit", { path: "characters/mara.md", oldText: "the harbor", newText: "Galewatch Quay" });
  }, async (request) => {
    assert.doesNotMatch(request.prompt, /Galewatch Quay/);
    await complete(request);
  });
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const state = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.match(f.git("show", `${state.commitSha}:characters/mara.md`), /watches Galewatch Quay/);
  assert.deepEqual(state.plan.map(({ status }) => status), ["committed", "committed"]);
});

test("requestPause during writing stages the draft and resumes at the next node after reopening", async (t) => {
  const f = await fixture(t);
  const runtime = scripted(dispatch(turn.objective), async (request) => {
    assert.equal(engine.requestPause(turn), true);
    assert.equal(request.signal.aborted, false);
    await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor" });
  }, complete);
  const engine = new StoryEngine({ ...f, runtime, roles });
  let paused;
  try {
    paused = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
    assert.deepEqual(paused.pendingAuthorPrompt, { kind: "turn_pause", reason: "requested" });
    assert.deepEqual((await engine.graph.getState({
      configurable: { thread_id: JSON.stringify([turn.ownerId, turn.threadId]) },
    })).next, ["await_author"]);
    assert.equal(paused.commitSha, f.base);
    assert.ok(paused.draftSha);
    assert.match(f.git("show", `${paused.draftSha}:characters/mara.md`), /watches the harbor/);
    assert.equal(f.git("rev-parse", "HEAD"), f.base);
  } finally {
    engine.close();
  }
  const reopened = new StoryEngine({ ...f, runtime, roles });
  t.after(() => reopened.close());
  const resumed = await reopened.resumeTurn(turn);
  assert.equal(resumed.pendingAuthorPrompt, null);
  assert.equal(resumed.commitSha, paused.draftSha);
  assert.equal(resumed.draftSha, null);
  assert.equal(f.git("status", "--porcelain"), "");
});

test("cancelTurn aborts an active Pi write and rescues partial edits without moving the Thread", { timeout: 5_000 }, async (t) => {
  const f = await fixture(t);
  let didStartWriting!: (signal: AbortSignal) => void;
  const writing = new Promise<AbortSignal>((resolve) => { didStartWriting = resolve; });
  const runtime = scripted(dispatch(turn.objective), async (request) => {
    await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "unfinished draft" });
    const write = tool(request, "write", { path: "characters/partial.md", content: "Unfinished Character" });
    didStartWriting(request.signal);
    // A provider waits for any tool already in flight before settling.
    await write;
    if (!request.signal.aborted) {
      await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve(), { once: true }));
    }
    request.signal.throwIfAborted();
  });
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const running = engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  const signal = await Promise.race([writing, running.then(() => assert.fail("No active writer"))]);
  const cancelling = engine.cancelTurn(turn);
  assert.equal(signal.aborted, true);
  assert.equal(await cancelling, true);
  const cancelled = await running;
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.pendingAuthorPrompt, null);
  assert.equal(cancelled.draftSha, null);
  assert.equal(cancelled.commitSha, f.base);
  assert.equal(f.git("rev-parse", "HEAD"), f.base);
  assert.match(cancelled.rescueRef ?? "", /^refs\/noveltea\/rescue\//);
  assert.match(f.git("show", `${cancelled.rescueRef}:characters/mara.md`), /watches the unfinished draft/);
  assert.equal(f.git("show", `${cancelled.rescueRef}:characters/partial.md`), "Unfinished Character");
  assert.equal(f.git("status", "--porcelain"), "");
  assert.equal(await engine.cancelTurn(turn), false);
});

for (const { limit, budget, raised } of [
  { limit: "model_calls", budget: { maxModelCalls: 4 }, raised: { maxModelCalls: 6 } },
  { limit: "tokens", budget: { maxTokens: 28 }, raised: { maxTokens: 42 } },
  { limit: "cost", budget: { maxCostUsd: 4 }, raised: { maxCostUsd: 6 } },
] as const) {
  test(`${limit} budget preserves a committed Work unit and the next draft until the author raises the ceiling`, async (t) => {
    const f = await fixture(t);
    const runtime = scripted(dispatch(turn.objective), async (request) => {
      await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor" });
    }, dispatch("Polish the sentence"), async (request) => {
      await tool(request, "edit", { path: "characters/mara.md", oldText: "watches", newText: "scans" });
    }, complete);
    const engine = new StoryEngine({ ...f, runtime, roles });
    t.after(() => engine.close());
    const paused = await engine.startTurn({ ...turn, storyRoot: f.storyRoot, budget });
    assert.deepEqual(paused.pendingAuthorPrompt, { kind: "turn_pause", reason: "budget", limit });
    assert.deepEqual(paused.plan.map(({ status }) => status), ["committed", "pending"]);
    assert.equal(paused.commitSha, f.git("rev-parse", "HEAD"));
    assert.match(f.git("show", `${paused.commitSha}:characters/mara.md`), /watches the harbor/);
    assert.ok(paused.draftSha);
    assert.match(f.git("show", `${paused.draftSha}:characters/mara.md`), /scans the harbor/);
    assert.deepEqual((await engine.graph.getState({
      configurable: { thread_id: JSON.stringify([turn.ownerId, turn.threadId]) },
    })).next, ["await_author"]);
    const unchanged = await engine.resumeTurn(turn);
    assert.deepEqual(unchanged.pendingAuthorPrompt, paused.pendingAuthorPrompt);
    const resumed = await engine.resumeTurn({ ...turn, response: { kind: "continue", budget: raised } });
    assert.equal(resumed.pendingAuthorPrompt, null);
    assert.equal(resumed.commitSha, paused.draftSha);
    assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "2");
    assert.equal(f.git("status", "--porcelain"), "");
  });
}

test("wall-time budget interrupts Pi, stages its partial draft, and resumes the same Work unit", { timeout: 10_000 }, async (t) => {
  const f = await fixture(t);
  let interruptedSession: string;
  const runtime = scripted(dispatch(turn.objective), async (request) => {
    await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor" });
  }, dispatch("Polish the sentence"), async (request) => {
    interruptedSession = request.sessionId;
    await tool(request, "edit", { path: "characters/mara.md", oldText: "watches", newText: "scans" });
    if (!request.signal.aborted) {
      await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve(), { once: true }));
    }
    request.signal.throwIfAborted();
  }, async (request) => {
    assert.equal(request.sessionId, interruptedSession);
    await tool(request, "edit", { path: "characters/mara.md", oldText: "the harbor", newText: "the fogbound harbor" });
  }, complete);
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const paused = await engine.startTurn({ ...turn, storyRoot: f.storyRoot, budget: { maxWallTimeMs: 1_500 } });
  assert.deepEqual(paused.pendingAuthorPrompt, { kind: "turn_pause", reason: "budget", limit: "wall_time" });
  assert.deepEqual(paused.plan.map(({ status }) => status), ["committed", "pending"]);
  assert.equal(paused.commitSha, f.git("rev-parse", "HEAD"));
  assert.match(f.git("show", `${paused.commitSha}:characters/mara.md`), /watches the harbor/);
  assert.ok(paused.draftSha);
  assert.match(f.git("show", `${paused.draftSha}:characters/mara.md`), /scans the harbor/);
  const resumed = await engine.resumeTurn({
    ...turn, response: { kind: "continue", budget: { maxWallTimeMs: 9_000 } },
  });
  assert.equal(resumed.pendingAuthorPrompt, null);
  assert.match(f.git("show", `${resumed.commitSha}:characters/mara.md`), /scans the fogbound harbor/);
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "2");
  assert.equal(f.git("for-each-ref", "refs/noveltea/drafts", "refs/noveltea/rescue"), "");
});

test("a provider can pause an incomplete Work unit at its remaining model-call allowance", async (t) => {
  const f = await fixture(t);
  const runtime = scripted(dispatch(turn.objective), async (request) => {
    assert.equal(request.remainingBudget.maxModelCalls, 2);
    await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor" });
    return { calls: 2, tokens: 9, stoppedForBudget: "model_calls" };
  }, async (request) => {
    assert.equal(request.role, "author");
    assert.equal(request.remainingBudget.maxModelCalls, 3);
    await tool(request, "edit", { path: "characters/mara.md", oldText: "watches", newText: "scans" });
  }, complete);
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const paused = await engine.startTurn({ ...turn, storyRoot: f.storyRoot, budget: { maxModelCalls: 3 } });
  assert.deepEqual(paused.pendingAuthorPrompt, { kind: "turn_pause", reason: "budget", limit: "model_calls" });
  assert.equal(paused.usage.calls, 3);
  assert.equal(paused.usage.tokens, 16);
  const resumed = await engine.resumeTurn({
    ...turn, response: { kind: "continue", budget: { maxModelCalls: 6 } },
  });
  assert.match(f.git("show", `${resumed.commitSha}:characters/mara.md`), /scans the harbor/);
  assert.equal(resumed.usage.calls, 5);
});

test("cancelTurn can stop a budget-paused Turn after reopening and rescues its staged draft", async (t) => {
  const f = await fixture(t);
  const runtime = scripted(dispatch(turn.objective), async (request) => {
    await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor" });
  });
  const engine = new StoryEngine({ ...f, runtime, roles });
  try {
    await engine.startTurn({ ...turn, storyRoot: f.storyRoot, budget: { maxModelCalls: 2 } });
  } finally {
    engine.close();
  }
  const reopened = new StoryEngine({ ...f, runtime, roles });
  t.after(() => reopened.close());
  assert.equal(await reopened.cancelTurn(turn), true);
  await assert.rejects(reopened.resumeTurn(turn), /Thread is not paused/);
  assert.equal(f.git("rev-parse", "HEAD"), f.base);
  assert.equal(f.git("for-each-ref", "refs/noveltea/drafts"), "");
  const rescue = f.git("for-each-ref", "--format=%(refname)", "refs/noveltea/rescue");
  assert.match(f.git("show", `${rescue}:characters/mara.md`), /watches the harbor/);
  assert.equal(f.git("status", "--porcelain"), "");
});

test("a budget pause on replay reconciles unexpected worktree edits before awaiting the author", async (t) => {
  const f = await fixture(t);
  const engine = new StoryEngine({ ...f, runtime: scripted(dispatch(turn.objective)), roles });
  t.after(() => engine.close());
  const config = { configurable: { thread_id: "replay-budget" }, durability: "sync" as const };
  await engine.graph.invoke({ turn: { ...turn, storyRoot: f.storyRoot, budget: { maxModelCalls: 1 } } }, {
    ...config, interruptBefore: ["author_unit"],
  });
  const unexpected = mara.replace("harbr", "unexpected partial draft");
  await writeFile(join(f.storyRoot, "characters/mara.md"), unexpected);
  const paused = await engine.graph.invoke(null, config);
  assert.deepEqual(paused.pendingAuthorPrompt, { kind: "turn_pause", reason: "budget", limit: "model_calls" });
  assert.equal(f.git("rev-parse", "HEAD"), f.base);
  assert.equal(await readFile(join(f.storyRoot, "characters/mara.md"), "utf8"), mara);
  const rescue = f.git("for-each-ref", "--format=%(refname)", "refs/noveltea/rescue");
  assert.equal(f.git("show", `${rescue}:characters/mara.md`), unexpected.trim());
});

test("the wall-time budget bounds native draft validation and preserves its draft", { timeout: 10_000 }, async (t) => {
  const f = await fixture(t);
  const novelteaBinary = join(f.storyRoot, "..", "delayed-noveltea");
  await writeFile(novelteaBinary, [
    "#!/bin/sh",
    'case " $* " in',
    '  *" --base "*)',
    '    if [ ! -f "$0.started" ]; then',
    '      touch "$0.started"',
    "      exec sleep 30",
    "    fi",
    "    ;;",
    "esac",
    'exec noveltea "$@"',
    "",
  ].join("\n"), { mode: 0o700 });
  const runtime = scripted(dispatch(turn.objective), async (request) => {
    await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor" });
  }, complete);
  const engine = new StoryEngine({ ...f, runtime, roles, novelteaBinary });
  t.after(() => engine.close());
  const paused = await engine.startTurn({
    ...turn, storyRoot: f.storyRoot, budget: { maxWallTimeMs: 1_500 },
  });
  assert.deepEqual(paused.pendingAuthorPrompt, { kind: "turn_pause", reason: "budget", limit: "wall_time" });
  assert.equal(await readFile(`${novelteaBinary}.started`, "utf8"), "");
  assert.equal(f.git("rev-parse", "HEAD"), f.base);
  assert.match(f.git("show", `${paused.draftSha}:characters/mara.md`), /watches the harbor/);
  const resumed = await engine.resumeTurn({
    ...turn, response: { kind: "continue", budget: { maxWallTimeMs: 9_000 } },
  });
  assert.equal(resumed.commitSha, paused.draftSha);
  assert.equal(f.git("status", "--porcelain"), "");
});
