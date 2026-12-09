import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileSteeringStore } from "./steering-test-store.js";
import {
  ACTIVE_NOVELTEA_SKILLS, StoryEngine, runNovelteaNarrative, createLocalWorkspaceBackend,
  type PiRunRequest, type PiRunResult, type PiRuntimeProvider, type QuestionSetResponseInput, type ThreadInspection, type UnitDispatch,
} from "../src/index.js";

function record(type: string, name: string, fields: string, body: string) {
  return `---\nschema: '0.1'\ntype: ${type}\nid: ${type}.${name}\ntitle: ${name}\nstatus: draft\ndecisions: []\n${fields}---\n${body}\n`;
}

const mara = record("character", "mara", "motivation: Bring the boats home.\n", "Mara watches the harbr.");

async function createStoryFixture(t: TestContext, files: Record<string, string>, nested = false) {
  const root = await mkdtemp(join(tmpdir(), "studio-turn-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storyRoot = nested ? join(root, "repo", "story") : join(root, "story");
  const skillsDir = join(root, "skills");
  await mkdir(storyRoot, { recursive: true });
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = join(storyRoot, relPath);
    await mkdir(join(fullPath, ".."), { recursive: true });
    await writeFile(fullPath, content);
  }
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
  const repoRoot = nested ? join(root, "repo") : storyRoot;
  if (nested) await writeFile(join(repoRoot, "README.md"), "Outside Story\n");
  const gitEnv = { ...process.env };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", env: gitEnv }).trim();
  git("init", "-qb", "thread");
  git("config", "user.name", "Studio Test");
  git("config", "user.email", "studio@example.test");
  git("add", ...(nested ? ["story", "README.md"] : ["."]));
  git("commit", "-qm", "Initial Story");
  const base = git("rev-parse", "HEAD");
  return { git, base, storyRoot, repoRoot, skillsDir, checkpointPath: join(root, "turns.sqlite") };
}

function fixture(t: TestContext, protectedCanon = false, files: Record<string, string> = {}, nested = false) {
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
  }, nested);
}

function emptyFixture(t: TestContext) {
  return createStoryFixture(t, { ".gitkeep": "" });
}

async function tool(request: PiRunRequest, name: string, args: Record<string, unknown> = {}) {
  if (name === "submit_review" && !("dispositions" in args) && Array.isArray(args.blockers)) {
    const prior = JSON.parse(request.prompt.match(/Previous unresolved findings \(JSON\): (.*)\n/)?.[1] ?? "[]") as { id: string; summary: string }[];
    const summaries = args.blockers as string[];
    args = { ...args, blockers: summaries.filter(summary => !prior.some(f => f.summary === summary)).map(summary => ({
      summary, paths: ["characters/mara.md"], evidence: summary, resolution: summary,
    })), dispositions: prior.map(f => ({ id: f.id, status: summaries.includes(f.summary) ? "unresolved" : "resolved", evidence: "Scripted current-revision check" })) };
  }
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

const dispatch = (objective: string, milestone?: UnitDispatch["milestone"], review = milestone ? "standard" : "trivial") => async (request: PiRunRequest) => {
  assert.equal(request.role, "planner");
  assert.ok(!request.tools.some(({ name }) => name === "write"));
  await tool(request, "dispatch_units", { units: [{ objective, skills: ["nt-narrative-composition"], milestone, review }] });
};
const complete = async (request: PiRunRequest) => { await tool(request, "complete_turn", { response: "Done." }); };
const passReview = async (request: PiRunRequest) => {
  assert.equal(request.role, "reviewer");
  await tool(request, "submit_review", { verdict: "pass", summary: "The draft works.", blockers: [], suggestions: [] });
};

test("an informational question on an empty Story can complete without Foundation or authoring", async t => {
  const f = await emptyFixture(t);
  const response = "A psychological thriller can use uncertainty about memory as its central tension.";
  const engine = new StoryEngine({ ...f, roles, runtime: scripted(async request => {
    assert.equal(request.role, "planner");
    assert.match(request.prompt, /Story has Foundation: false/);
    assert.match(request.prompt, /What makes a psychological thriller/);
    assert.ok(!request.tools.some(tool => tool.name === "write"));
    await tool(request, "complete_turn", { response });
  }) });
  t.after(() => engine.close());
  const state = await engine.startTurn({ ...turn, storyRoot: f.storyRoot,
    objective: "What makes a psychological thriller?", mode: "autonomous" });
  assert.equal(state.assistantResponse, response);
  assert.equal(state.storyHasFoundation, false);
  assert.deepEqual(state.plan, []);
  assert.equal(state.pendingAuthorPrompt, null);
  assert.equal(f.git("rev-parse", "HEAD"), f.base);
  assert.equal((await engine.inspectThread(turn))?.assistantResponse, response);
});

test("Editorial blockers revise the staged draft in the same writer session before one clean commit", async (t) => {
  const f = await fixture(t);
  const objective = "Show why Mara keeps watch for her sister's missing boat during the storm despite the danger on the quay.\nPreserve the rest of her characterization.";
  const path = "characters/mara.md";
  let writerSessionId = "";
  let firstDraft = "";
  const reviewerSessions = new Set<string>();
  const runtime = scripted(
    async (request) => {
      await tool(request, "dispatch_units", { units: [
        { objective, skills: ["nt-character-development"] },
        { title: "Later resolution", objective: "Explain how the fleet returns", skills: ["nt-narrative-composition"] },
      ] });
    },
    async (request) => {
      writerSessionId = request.sessionId;
      await tool(request, "edit", { path, oldText: "Mara watches the harbr.", newText: "Mara watches for the missing fleet." });
    },
    async (request) => {
      assert.equal(request.role, "reviewer");
      assert.notEqual(request.sessionId, writerSessionId);
      reviewerSessions.add(request.sessionId);
      assert.match(request.prompt, /Later resolution/);
      assert.match(request.prompt, /Explain how the fleet returns/);
      assert.match(request.prompt, /deferred/i);
      assert.match(request.prompt, /affected records/i);
      assert.doesNotMatch(request.prompt, /context --kind review/);
      assert.ok(request.skills.some(({ name }) => name === "nt-narrative-review"));
      assert.ok(!request.tools.some(({ name }) => ["bash", "write", "edit", "delete", "move"].includes(name)));
      const diff = await tool(request, "git_diff");
      assert.match(JSON.stringify(diff.content), /\+Mara watches for the missing fleet/);
      const context = await tool(request, "noveltea_narrative", { subcommand: "context", args: ["--kind", "review"] });
      assert.match(JSON.stringify(context.content), /harbor/);
      firstDraft = f.git("for-each-ref", "--format=%(objectname)", "refs/noveltea/drafts");
      assert.ok(request.prompt.includes(`Host native validation for exact target ${firstDraft} (baseline ${f.base};`));
      assert.equal(f.git("rev-parse", "HEAD"), f.base);
      await assert.rejects(tool(request, "submit_review", { verdict: "pending", summary: "Wait", blockers: [], suggestions: [] }));
      await tool(request, "submit_review", {
        verdict: "revise", summary: "Mara needs an immediate motive.", blockers: ["Explain who she is waiting for."], suggestions: [],
      });
    },
    async (request) => {
      assert.equal(request.role, "author");
      assert.equal(request.sessionId, writerSessionId);
      assert.match(request.prompt, /Explain who she is waiting for/);
      await tool(request, "edit", { path, oldText: "the missing fleet", newText: "her sister's missing boat" });
    },
    async (request) => {
      assert.equal(request.role, "reviewer");
      reviewerSessions.add(request.sessionId);
      assert.notEqual(request.sessionId, writerSessionId);
      const diff = await tool(request, "git_diff");
      assert.match(JSON.stringify(diff.content), /her sister's missing boat/);
      assert.match(JSON.stringify(diff.content), /-Mara watches for the missing fleet/);
      assert.doesNotMatch(JSON.stringify((await tool(request, "git_diff", { scope: "full" })).content), /the missing fleet/);
      assert.match(request.prompt, /authoritative/i);
      assert.ok(request.prompt.includes(firstDraft));
      assert.ok(request.prompt.includes(path));
      assert.match(request.prompt, /stale/i);
      const incremental = JSON.stringify((await tool(request, "git_diff", { scope: "incremental" })).content);
      assert.match(incremental, /-Mara watches for the missing fleet/);
      assert.match(incremental, /her sister's missing boat/);
      await assert.rejects(tool(request, "git_diff", { scope: "incremental", baseSha: f.base }));
      assert.match(f.git("show", `${firstDraft}:${path}`), /the missing fleet/);
      assert.equal(f.git("rev-parse", "HEAD"), f.base);
      await tool(request, "submit_review", {
        verdict: "pass", summary: "Mara now has a clear motive.", blockers: [], suggestions: ["Consider naming the boat."],
      });
    },
    complete,
  );
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const state = await engine.startTurn({ ...turn, storyRoot: f.storyRoot, objective });
  assert.equal(state.assistantResponse, "Done.");
  assert.equal(reviewerSessions.size, 1);
  assert.notEqual(state.commitSha, firstDraft);
  assert.deepEqual(state.reviewerFeedback.flatMap(({ suggestions }) => suggestions), ["Consider naming the boat."]);
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
  assert.equal(f.git("log", "-1", "--format=%s"), "Show why Mara keeps watch for her sister's missing boat during the...");
  assert.equal(f.git("log", "-1", "--format=%b"), objective);
  assert.equal(f.git("status", "--porcelain"), "");
  assert.equal(f.git("for-each-ref", "refs/noveltea/drafts"), "");
});

test("Editorial sessions resume after restart but reset across units, Turns, skill revisions, forks and superseded approval checkpoints", async (t) => {
  for (const mode of ["resume", "skill-revision", "fork", "rewind"] as const) {
    await t.test(mode, async (t) => {
      const f = await fixture(t);
      const path = "characters/mara.md";
      let firstSession = "";
      let writerSession = "";
      const edit = (oldText: string, newText: string) => async (request: PiRunRequest) => {
        assert.equal(request.role, "author");
        await tool(request, "edit", { path, oldText, newText });
      };
      const source = new StoryEngine({ ...f, roles, runtime: scripted(
        dispatch("Improve Mara's watch", undefined, "standard"),
        async (request) => {
          writerSession = request.sessionId;
          await edit("harbr", "draft one")(request);
        },
        async (request) => {
          firstSession = request.sessionId;
          await tool(request, "submit_review", {
            verdict: "revise", summary: "Needs a repair", blockers: ["Improve the watch."], suggestions: [],
          });
        },
      ) });
      const paused = await source.startTurn({ ...turn, storyRoot: f.storyRoot, budget: { maxModelCalls: 3 } });
      assert.equal(paused.pendingAuthorPrompt?.kind, "turn_pause");
      assert.equal(paused.reviewerSessionIds.unit?.sessionId, firstSession);
      assert.equal(paused.reviewerSessionIds.unit?.lastReviewedSha, paused.draftSha);
      const inspection = await source.inspectThread(turn);
      assert.ok(inspection?.checkpointId);
      const checkpointId = inspection.checkpointId;
      source.close();

      if (mode === "skill-revision") {
        await writeFile(join(f.skillsDir, "nt-narrative-review", "SKILL.md"), "# New Editorial methodology");
      }
      let resumedSession = "";
      const repairAndReview = (fresh: boolean) => [
        async (request: PiRunRequest) => {
          if (mode === "fork" || (mode === "rewind" && fresh)) assert.notEqual(request.sessionId, writerSession);
          else assert.equal(request.sessionId, writerSession);
          await edit("draft one", "repaired watch")(request);
        },
        async (request: PiRunRequest) => {
          resumedSession = request.sessionId;
          if (fresh) {
            assert.notEqual(resumedSession, firstSession);
            assert.match(request.prompt, /Work unit: Improve Mara's watch/);
            if (mode === "skill-revision") {
              assert.ok(request.prompt.includes(paused.draftSha!));
              assert.match(request.prompt, /stale/);
              assert.ok(request.prompt.includes(path));
            }
            await assert.rejects(tool(request, "git_diff", { scope: "incremental" }));
          } else {
            assert.equal(resumedSession, firstSession);
            assert.ok(request.prompt.includes(paused.draftSha!));
            assert.match(request.prompt, /stale/);
            assert.match(JSON.stringify((await tool(request, "git_diff", { scope: "incremental" })).content), /draft one/);
          }
          await passReview(request);
        },
        complete,
      ];
      const steps = mode === "rewind"
        ? [...repairAndReview(false), ...repairAndReview(true)]
        : repairAndReview(mode !== "resume");
      const runtime = scripted(...steps);
      const engine = new StoryEngine({ ...f, roles, runtime });
      t.after(() => engine.close());
      const response = { kind: "continue" as const, budget: { maxModelCalls: 10 } };
      if (mode === "fork") {
        await engine.forkThread({
          ownerId: turn.ownerId, sourceThreadId: turn.threadId, targetThreadId: "review-fork",
          targetStoryRoot: join(dirname(f.storyRoot), "fork"), checkpointId,
        });
        const done = await engine.resumeTurn({ ownerId: turn.ownerId, threadId: "review-fork", response });
        assert.deepEqual(done.reviewerSessionIds, {});
      } else {
        const done = await engine.resumeTurn({ ...turn, response });
        assert.deepEqual(done.reviewerSessionIds, {});
        if (mode === "rewind") {
          const rewound = await engine.resumeTurn({ ...turn, checkpointId, response });
          assert.deepEqual(rewound.reviewerSessionIds, {});
        }
      }
      assert.ok(resumedSession);
    });
  }
});

test("parallel Editorial lens transcripts obey restart, skill-revision, fork and rewind boundaries", async (t) => {
  for (const mode of ["resume", "skill-revision", "fork", "rewind"] as const) {
    await t.test(mode, async (t) => {
      const f = await fixture(t);
      const path = "characters/mara.md";
      const firstSessions = new Map<string, string>();
      const lens = (request: PiRunRequest) => {
        const name = /Lens: ([^.]+)\./.exec(request.prompt)?.[1];
        assert.ok(name);
        return name;
      };
      const edit = (oldText: string, newText: string) => async (request: PiRunRequest) => {
        await tool(request, "edit", { path, oldText, newText });
      };
      const first = async (request: PiRunRequest) => {
        firstSessions.set(lens(request), request.sessionId);
        await tool(request, "submit_review", {
          verdict: "revise", summary: "Needs a repair", blockers: ["Improve the watch."], suggestions: [],
        });
      };
      const source = new StoryEngine({ ...f, roles, runtime: scripted(
        dispatch("Review the entire Story", undefined, "final"),
        edit("harbr", "draft one"), first, first, first,
      ) });
      const paused = await source.startTurn({ ...turn, storyRoot: f.storyRoot, budget: { maxModelCalls: 5 } });
      assert.equal(paused.pendingAuthorPrompt?.kind, "turn_pause");
      assert.equal(firstSessions.size, 3);
      assert.equal(new Set(firstSessions.values()).size, 3);
      assert.equal(Object.keys(paused.reviewerSessionIds).length, 3);
      for (const session of Object.values(paused.reviewerSessionIds)) {
        assert.equal(session.lastReviewedSha, paused.draftSha);
      }
      const inspection = await source.inspectThread(turn);
      assert.ok(inspection?.checkpointId);
      const checkpointId = inspection.checkpointId;
      source.close();
      if (mode === "skill-revision") {
        await writeFile(join(f.skillsDir, "nt-catalog", "SKILL.md"), "# Updated catalog methodology");
      }
      const round = (fresh: boolean) => {
        const resumedIds = new Set<string>();
        const review = async (request: PiRunRequest) => {
          const previous = firstSessions.get(lens(request));
          assert.ok(previous);
          assert.ok(!resumedIds.has(request.sessionId));
          resumedIds.add(request.sessionId);
          if (fresh) {
            assert.ok(!Array.from(firstSessions.values()).includes(request.sessionId));
            assert.match(request.prompt, /context --kind review/);
            if (mode === "skill-revision") {
              assert.ok(request.prompt.includes(paused.draftSha!));
              assert.match(request.prompt, /stale/);
              assert.ok(request.prompt.includes(path));
            }
            await assert.rejects(tool(request, "git_diff", { scope: "incremental" }));
          } else {
            assert.equal(request.sessionId, previous);
            assert.ok(request.prompt.includes(paused.draftSha!));
            assert.match(request.prompt, /stale/);
            assert.match(JSON.stringify((await tool(request, "git_diff", { scope: "incremental" })).content), /draft one/);
          }
          await passReview(request);
        };
        return [edit("draft one", "repaired watch"), review, review, review, complete];
      };
      const engine = new StoryEngine({ ...f, roles, runtime: scripted(
        ...(mode === "rewind" ? [...round(false), ...round(true)] : round(mode !== "resume")),
      ) });
      t.after(() => engine.close());
      const response = { kind: "continue" as const, budget: { maxModelCalls: 15 } };
      if (mode === "fork") {
        await engine.forkThread({
          ownerId: turn.ownerId, sourceThreadId: turn.threadId, targetThreadId: "parallel-review-fork",
          targetStoryRoot: join(dirname(f.storyRoot), "fork"), checkpointId,
        });
        const done = await engine.resumeTurn({ ownerId: turn.ownerId, threadId: "parallel-review-fork", response });
        assert.deepEqual(done.reviewerSessionIds, {});
      } else {
        const done = await engine.resumeTurn({ ...turn, response });
        assert.deepEqual(done.reviewerSessionIds, {});
        if (mode === "rewind") {
          const rewound = await engine.resumeTurn({ ...turn, checkpointId, response });
          assert.deepEqual(rewound.reviewerSessionIds, {});
        }
      }
    });
  }
});

test("rewinding a historical round-two parallel Send checkpoint starts fresh lenses on its exact revision", async (t) => {
  const f = await fixture(t);
  const path = "characters/mara.md";
  const previousIds = new Set<string>();
  const edit = (oldText: string, newText: string) => async (request: PiRunRequest) => {
    await tool(request, "edit", { path, oldText, newText });
  };
  const block = async (request: PiRunRequest) => {
    previousIds.add(request.sessionId);
    await tool(request, "submit_review", {
      verdict: "revise", summary: "Needs repair", blockers: ["Improve the watch."], suggestions: [],
    });
  };
  const pass = async (request: PiRunRequest) => {
    assert.ok(previousIds.has(request.sessionId));
    await passReview(request);
  };
  const engine = new StoryEngine({ ...f, roles, runtime: scripted(
    dispatch("Final review", undefined, "final"),
    edit("harbr", "first draft"), block, block, block,
    edit("first draft", "repaired draft"), pass, pass, pass, complete,
  ) });
  t.after(() => engine.close());
  const completed = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  const config = { configurable: { thread_id: JSON.stringify([turn.ownerId, turn.threadId]) } };
  let checkpointId: string | undefined;
  let targetSha: string | undefined;
  for await (const checkpoint of engine.graph.getStateHistory(config)) {
    if (checkpoint.next.length === 3 && checkpoint.values.reviewRound === 1 &&
        checkpoint.next.every(node => node === "independent_review")) {
      checkpointId = checkpoint.config.configurable?.checkpoint_id;
      targetSha = checkpoint.values.draftSha;
      break;
    }
  }
  assert.ok(checkpointId);
  assert.ok(targetSha);
  const freshIds = new Set<string>();
  const review = async (request: PiRunRequest) => {
    assert.ok(!previousIds.has(request.sessionId));
    assert.ok(!freshIds.has(request.sessionId));
    freshIds.add(request.sessionId);
    assert.match(request.prompt, /context --kind review/);
    assert.ok(request.prompt.includes(targetSha!));
    assert.match(JSON.stringify((await tool(request, "git_diff")).content), /repaired draft/);
    await assert.rejects(tool(request, "git_diff", { scope: "incremental" }));
    await passReview(request);
  };
  const reopened = new StoryEngine({ ...f, roles, runtime: scripted(review, review, review, complete) });
  t.after(() => reopened.close());
  const rewound = await reopened.resumeTurn({ ...turn, checkpointId });
  assert.equal(freshIds.size, 3);
  assert.equal(rewound.commitSha, completed.commitSha);
  assert.deepEqual(rewound.reviewerSessionIds, {});
  assert.notEqual(rewound.plannerSessionId, completed.plannerSessionId);
});

test("successive reviewed Work units and new Turns never inherit reviewer transcripts", async (t) => {
  const f = await fixture(t);
  const ids = new Set<string>();
  const unit = (oldText: string, newText: string) => [
    dispatch("Clarify the watch", undefined, "standard"),
    async (request: PiRunRequest) => {
      await tool(request, "edit", { path: "characters/mara.md", oldText, newText });
    },
    async (request: PiRunRequest) => {
      assert.ok(!ids.has(request.sessionId));
      ids.add(request.sessionId);
      assert.match(request.prompt, /Work unit: Clarify the watch/);
      await assert.rejects(tool(request, "git_diff", { scope: "incremental" }));
      await passReview(request);
    },
  ];
  const engine = new StoryEngine({ ...f, roles, runtime: scripted(
    ...unit("harbr", "harbor"), ...unit("harbor", "western pier"), complete,
    ...unit("western pier", "eastern pier"), complete,
  ) });
  t.after(() => engine.close());
  const first = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.deepEqual(first.reviewerSessionIds, {});
  const second = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.deepEqual(second.reviewerSessionIds, {});
  assert.equal(ids.size, 3);
});

test("fallback commit subject keeps a complete word ending right before the 72-character boundary", async (t) => {
  const f = await fixture(t);
  // First 69 characters end right at the end of "during" followed by a space.
  const objective = "Show why Mara keeps watch for her missing sister's boat safely during the storm.";
  const engine = new StoryEngine({
    ...f,
    roles,
    runtime: scripted(
      dispatch(objective),
      async (request) => {
        await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor" });
      },
      complete,
    ),
  });
  t.after(() => engine.close());
  await engine.startTurn({ ...turn, storyRoot: f.storyRoot, objective });
  assert.equal(f.git("log", "-1", "--format=%s"), "Show why Mara keeps watch for her missing sister's boat safely during...");
  assert.equal(f.git("log", "-1", "--format=%b"), objective);
});

test("advisory-only Editorial feedback checkpoints the reviewed draft without another writer run", async (t) => {
  const f = await fixture(t);
  const runtime = scripted(
    dispatch("Clarify Mara's lookout duty", undefined, "standard"),
    async (request) => {
      await tool(request, "edit", { path: "characters/mara.md", oldText: "watches the harbr", newText: "watches for returning boats" });
    },
    async (request) => {
      assert.equal(request.role, "reviewer");
      await tool(request, "submit_review", {
        verdict: "pass", summary: "The lookout duty is clear.", blockers: [], suggestions: ["Consider naming the nearest boat."],
      });
    },
    complete,
  );
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const state = await engine.startTurn({ ...turn, storyRoot: f.storyRoot, objective: "Clarify Mara's lookout duty" });
  assert.equal(state.usage.calls, 4);
  assert.deepEqual(state.reviewerFeedback[0]?.suggestions, ["Consider naming the nearest boat."]);
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
});

test("three Editorial review rounds pause on the latest draft and support accept, steer, or discard after restart", async (t) => {
  for (const decision of ["accept", "steer", "discard"] as const) {
    await t.test(decision, async (t) => {
      const f = await fixture(t);
      const objective = "Show why Mara keeps watch for her sister's missing boat during the storm despite the danger on the quay.\nPreserve the rest of her characterization.";
      const path = "characters/mara.md";
      let writerSessionId = "";
      const reviewerSessions = new Set<string>();
      const edit = (oldText: string, newText: string) => async (request: PiRunRequest) => {
        assert.equal(request.role, "author");
        writerSessionId ||= request.sessionId;
        assert.equal(request.sessionId, writerSessionId);
        await tool(request, "edit", { path, oldText, newText });
      };
      const block = (round: number) => async (request: PiRunRequest) => {
        assert.equal(request.role, "reviewer");
        reviewerSessions.add(request.sessionId);
        assert.equal(f.git("rev-parse", "HEAD"), f.base);
        await tool(request, "submit_review", {
          verdict: "revise", summary: "Unclear motivation.", blockers: [`Clarify Mara's motive in draft ${round}.`], suggestions: [],
        });
      };
      const runtime = scripted(
        dispatch(objective, undefined, "standard"), edit("harbr", "draft 1"), block(1),
        edit("draft 1", "draft 2"), block(2), edit("draft 2", "draft 3"), block(3),
      );
      const engine = new StoryEngine({ ...f, runtime, roles });
      const paused = await engine.startTurn({ ...turn, storyRoot: f.storyRoot, objective }).finally(() => engine.close());
      assert.equal(reviewerSessions.size, 1);
      assert.equal(paused.reviewRound, 3);
      assert.ok(paused.draftSha);
      assert.equal(paused.pendingAuthorPrompt?.kind, "editorial_escalation");
      assert.equal(paused.pendingAuthorPrompt.draftSha, paused.draftSha);
      assert.deepEqual(paused.pendingAuthorPrompt.blockers, ["Clarify Mara's motive in draft 3."]);
      assert.match(f.git("diff", f.base, paused.draftSha), /\+Mara watches the draft 3/);
      assert.equal(f.git("rev-parse", "HEAD"), f.base);

      const feedback = "Mara is searching for her sister.";
      const resumed = new StoryEngine({ ...f, roles, runtime: decision === "steer"
        ? scripted(async (request) => {
          assert.ok(request.prompt.includes(feedback));
          await edit("Mara watches the draft 3.", feedback)(request);
        }, passReview, complete)
        : scripted(complete),
      });
      t.after(() => resumed.close());
      const response = decision === "steer" ? { decision, feedback } : { decision };
      const state = await resumed.resumeTurn({ ...turn, response: {
        kind: "editorial_escalation", draftSha: paused.draftSha, ...response,
      } });
      assert.equal(state.pendingAuthorPrompt, null);
      assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), decision === "discard" ? "0" : "1");
      const expected = decision === "accept" ? "Mara watches the draft 3."
        : decision === "steer" ? feedback : "Mara watches the harbr.";
      assert.ok(f.git("show", `HEAD:${path}`).includes(expected));
      assert.equal(f.git("for-each-ref", "refs/noveltea/drafts"), "");
      assert.equal(f.git("status", "--porcelain"), "");
    });
  }
});

test("final Story review runs three read-only lenses in parallel and joins their findings before revision or commit", {
  timeout: 10_000,
}, async (t) => {
  const f = await fixture(t);
  const objective = "Complete the Story and check it as a whole";
  const path = "characters/mara.md";
  const sessionIds = new Map<number, string>();
  let plannerSessionId = "";
  let writerSessionId = "";
  let firstTarget = "";
  const round = (revised: boolean) => {
    const active: PiRunRequest[] = [];
    let release!: () => void;
    const allStarted = new Promise<void>((resolve) => { release = resolve; });
    const review = async (request: PiRunRequest) => {
      assert.equal(request.role, "reviewer");
      assert.notEqual(request.sessionId, writerSessionId);
      assert.notEqual(request.sessionId, plannerSessionId);
      assert.ok(!request.tools.some(({ name }) => ["bash", "write", "edit", "delete", "move"].includes(name)));
      const lens = [/continuity/i, /fairness/i, /pacing/i].findIndex((pattern) => pattern.test(request.prompt));
      assert.ok(lens >= 0, "Expected a distinct Editorial lens");
      if (revised) assert.equal(request.sessionId, sessionIds.get(lens));
      else sessionIds.set(lens, request.sessionId);
      active.push(request);
      if (active.length === 3) release();
      await allStarted;
      assert.equal(f.git("rev-parse", "HEAD"), f.base);
      const expected = revised ? "Mara sees her sister's boat return." : "Mara sees the fleet.";
      const diff = await tool(request, "git_diff", { path });
      assert.ok(JSON.stringify(diff.content).includes(expected));
      if (revised) {
        assert.ok(request.prompt.includes(firstTarget));
        assert.match(request.prompt, /authoritative target Git SHA: [a-f0-9]{40}/i);
        assert.match(request.prompt, /stale/);
        assert.ok(request.prompt.includes(path));
        assert.doesNotMatch(request.prompt, /context --kind review/);
        const incremental = JSON.stringify((await tool(request, "git_diff", { scope: "incremental" })).content);
        assert.match(incremental, /-Mara sees the fleet/);
        assert.match(incremental, /her sister's boat return/);
        assert.equal(incremental, JSON.stringify(diff.content));
        assert.doesNotMatch(JSON.stringify((await tool(request, "git_diff", { scope: "full", path })).content), /-Mara sees the fleet/);
      } else {
        firstTarget = /Authoritative target Git SHA: ([a-f0-9]{40})/.exec(request.prompt)?.[1] ?? "";
        assert.ok(firstTarget);
      }
      const blockers = revised ? [] : [`Resolve blocker from lens ${lens}.`];
      await tool(request, "submit_review", {
        verdict: revised ? "pass" : "revise", summary: `Lens ${lens} verdict`,
        blockers, suggestions: [`Suggestion from lens ${lens}.`],
      });
    };
    return [review, review, review];
  };
  const runtime = scripted(
    async (request) => {
      plannerSessionId = request.sessionId;
      await dispatch(objective, undefined, "final")(request);
    },
    async (request) => {
      writerSessionId = request.sessionId;
      await tool(request, "edit", { path, oldText: "Mara watches the harbr.", newText: "Mara sees the fleet." });
    },
    ...round(false),
    async (request) => {
      assert.equal(request.role, "author");
      assert.equal(request.sessionId, writerSessionId);
      for (const lens of [0, 1, 2]) assert.ok(request.prompt.includes(`Resolve blocker from lens ${lens}.`));
      assert.equal(f.git("rev-parse", "HEAD"), f.base);
      await tool(request, "edit", { path, oldText: "Mara sees the fleet.", newText: "Mara sees her sister's boat return." });
    },
    ...round(true),
    complete,
  );
  const events: import("../src/index.js").TurnEvent[] = [];
  const engine = new StoryEngine({ ...f, runtime: { async run(request) {
    const result = await runtime.run(request);
    return { ...result, tokenBreakdown: { input: 2, cacheRead: 3, cacheWrite: 1, output: 1 } };
  } }, roles, onEvent: event => { events.push(event); } });
  t.after(() => engine.close());
  const state = await engine.startTurn({ ...turn, storyRoot: f.storyRoot, objective, mode: "autonomous" });
  assert.equal(sessionIds.size, 3);
  assert.equal(new Set(sessionIds.values()).size, 3);
  assert.deepEqual(state.reviewerFeedback.flatMap(({ suggestions }) => suggestions), [
    "Suggestion from lens 0.", "Suggestion from lens 1.", "Suggestion from lens 2.",
  ]);
  assert.equal(state.usage.calls, 10);
  assert.equal(state.usage.tokens, 70);
  assert.deepEqual(state.usage.tokenBreakdown, { input: 20, cacheRead: 30, cacheWrite: 10, output: 10 });
  const lastUsage = events.filter(event => event.type === "usage_updated").at(-1);
  assert.deepEqual(lastUsage?.total.tokenBreakdown, state.usage.tokenBreakdown);
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
  assert.equal(f.git("for-each-ref", "refs/noveltea/drafts", "refs/noveltea/rescue"), "");
  assert.equal(f.git("status", "--porcelain"), "");
});

test("read-only final Editorial review sees the whole Turn without a writer or empty commit", async (t) => {
  const f = await fixture(t);
  const path = "characters/mara.md";
  let finalValidations = 0;
  const review = async (request: PiRunRequest) => {
    assert.equal(request.role, "reviewer");
    assert.ok(request.prompt.includes(`Host native validation for exact target ${f.git("rev-parse", "HEAD")} (baseline ${f.base};`));
    assert.match(request.prompt, /"wholeStoryMinima"/);
    assert.equal(finalValidations, 1);
    assert.ok(!request.tools.some(({ name }) => ["write", "edit", "delete", "move"].includes(name)));
    const diff = JSON.stringify((await tool(request, "git_diff")).content);
    assert.match(diff, /Mara watches for returning boats/);
    assert.match(diff, /The fog lifts/);
    const context = await tool(request, "noveltea_narrative", { subcommand: "context", args: ["--kind", "review"] });
    assert.match(JSON.stringify(context.content), /harbor/);
    await passReview(request);
  };
  const runtime = scripted(
    dispatch("Clarify the watch"),
    async (request) => {
      await tool(request, "edit", { path, oldText: "Mara watches the harbr.", newText: "Mara watches for returning boats." });
    },
    dispatch("Add the resolution"),
    async (request) => {
      await tool(request, "edit", { path: "creative-direction/harbor.md", oldText: "Mara keeps watch until the fleet comes home.", newText: "The fog lifts when the fleet comes home." });
    },
    async (request) => {
      await tool(request, "dispatch_units", { units: [{
        objective: "Review the whole Story", skills: ["nt-narrative-composition"], review: "final", reviewOnly: true,
      }] });
    },
    review, review, review,
    async (request) => {
      assert.match(request.prompt, /"reviewOnly":true,"status":"committed"/);
      await complete(request);
    },
  );
  const engine = new StoryEngine({ ...f, runtime, roles, workspaceBackendFactory: async context => {
    const backend = await createLocalWorkspaceBackend(context);
    return { ...backend, async novelteaNarrative(request, options) {
      if (context.step === "validation" && context.unit?.review === "final") finalValidations++;
      return backend.novelteaNarrative(request, options);
    }};
  }});
  t.after(() => engine.close());
  const state = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.equal(state.turnBaseSha, f.base);
  assert.equal(state.reviewerFeedback.length, 3);
  assert.equal(finalValidations, 1);
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "2");
  assert.equal(f.git("for-each-ref", "refs/noveltea/drafts"), "");
  assert.equal(f.git("status", "--porcelain"), "");
});

test("blockers from a read-only final review trigger a bounded repair and whole-Turn re-review", async (t) => {
  const f = await fixture(t);
  const path = "characters/mara.md";
  const directionPath = "creative-direction/harbor.md";
  let firstCommit = "";
  const review = (repaired: boolean) => async (request: PiRunRequest) => {
    assert.equal(request.role, "reviewer");
    const diff = JSON.stringify((await tool(request, "git_diff")).content);
    if (!repaired) assert.match(diff, /Mara watches for returning boats/);
    else assert.doesNotMatch(diff, /Mara watches for returning boats/);
    assert.equal(f.git("rev-parse", "HEAD"), firstCommit);
    if (repaired) {
      assert.match(diff, /The fog lifts/);
      await passReview(request);
    } else {
      assert.doesNotMatch(diff, /The fog lifts/);
      const blockers = request.prompt.includes("Lens: Continuity") ? ["Explain when the fog lifts."] : [];
      await tool(request, "submit_review", {
        verdict: blockers.length ? "revise" : "pass", summary: "Holistic review", blockers, suggestions: [],
      });
    }
  };
  const runtime = scripted(
    dispatch("Clarify the watch"),
    async (request) => {
      await tool(request, "edit", { path, oldText: "Mara watches the harbr.", newText: "Mara watches for returning boats." });
    },
    async (request) => {
      firstCommit = f.git("rev-parse", "HEAD");
      await tool(request, "dispatch_units", { units: [{
        objective: "Review the whole Story", skills: ["nt-narrative-review", "nt-narrative-composition"], review: "final", reviewOnly: true,
      }] });
    },
    review(false), review(false), review(false),
    async (request) => {
      assert.equal(request.role, "author");
      assert.match(request.prompt, /Explain when the fog lifts/);
      assert.match(request.prompt, /Turn objective: Fix the harbor typo/);
      assert.match(request.prompt, /repair assignment/i);
      assert.doesNotMatch(request.prompt, /Review the whole Story/);
      assert.deepEqual(request.skills.map(({ name }) => name), ["nt-catalog", "nt-narrative-composition"]);
      assert.equal(f.git("rev-parse", "HEAD"), firstCommit);
      await tool(request, "edit", { path: directionPath, oldText: "Mara keeps watch until the fleet comes home.", newText: "The fog lifts when the fleet comes home." });
    },
    review(true), review(true), review(true),
    complete,
  );
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const state = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.equal(state.turnBaseSha, f.base);
  assert.equal(state.reviewerFeedback.length, 3);
  assert.ok(state.reviewerFeedback.every(({ verdict }) => verdict === "pass"));
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "2");
  assert.equal(f.git("rev-parse", "HEAD^"), firstCommit);
  assert.equal(f.git("for-each-ref", "refs/noveltea/drafts"), "");
  assert.equal(f.git("status", "--porcelain"), "");
});

test("a read-only final review does not promote an unchanged repair draft", async (t) => {
  const f = await fixture(t);
  const runtime = scripted(
    async (request) => {
      await tool(request, "dispatch_units", { units: [{
        objective: "Review the existing Story", skills: ["nt-narrative-composition"], review: "final", reviewOnly: true,
      }] });
    },
    async (request) => {
      await tool(request, "submit_review", {
        verdict: "revise", summary: "Check the existing motive.", blockers: ["Verify Mara's motive."], suggestions: [],
      });
    },
    passReview, passReview,
    async (request) => {
      assert.equal(request.role, "author");
      assert.match(request.prompt, /Verify Mara's motive/);
      // The existing Story already addresses the finding; no edit is needed.
    },
    passReview,
    complete,
  );
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const state = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.equal(state.commitSha, f.base);
  assert.equal(state.reviewerFeedback.filter(r => r.carriedForward?.reason === "unchanged-tree").length, 2);
  assert.equal(state.usage.calls, 7);
  assert.equal(state.draftSha, null);
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "0");
  assert.equal(f.git("for-each-ref", "refs/noveltea/drafts"), "");
  assert.equal(f.git("status", "--porcelain"), "");
});

test("an isolated knowledge repair retains only the passing non-continuity lenses", async (t) => {
  const f = await fixture(t, false, {
    "facts/warning.md": record("fact", "warning", "initial: true\n", "The harbor has been warned."),
    "events/bell.md": record("event", "bell",
      "completeness: complete\nparticipants: [character.mara]\narcs: []\nafter: []\n" +
      "prerequisites: {any_of: [{completed: [], not_completed: []}]}\n" +
      "consequences: [Mara hears the warning.]\nsteps: [{id: ring, branches: [{id: succeed, conditions: [], effects: []}]}]\n",
      "Mara hears the bell."),
  });
  const runtime = scripted(async (request) => {
    await tool(request, "dispatch_units", { units: [{
      objective: "Review the existing Story", skills: ["nt-narrative-review"], review: "final", reviewOnly: true,
    }] });
  }, ...Array.from({ length: 3 }, () => async (request: PiRunRequest) => {
    if (!request.prompt.includes("Lens: Continuity")) { await passReview(request); return; }
    await tool(request, "submit_review", {
      verdict: "revise", summary: "Missing knowledge.",
      blockers: [{ summary: "Mara should know the warning.", evidence: "Mara hears the bell but receives no knowledge.", resolution: "Add the missing knowledge effect.", paths: ["events/bell.md"] }], dispositions: [],
      suggestions: [],
    });
  }), async (request) => {
    await tool(request, "edit", { path: "events/bell.md", oldText: "effects: []",
      newText: "effects: [{kind: knowledge, character: character.mara, fact: fact.warning, value: knows}]" });
  }, passReview, complete);
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const state = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.equal(state.reviewerFeedback.filter(r => r.carriedForward?.reason === "isolated-knowledge-grant").length, 2);
  assert.equal(state.usage.calls, 7);
  assert.equal(state.plan[0]?.status, "committed");
  assert.match(f.git("show", "HEAD:events/bell.md"), /value: knows/);
});

test("a read-only final review escalates persistent blockers against the latest repair draft", async (t) => {
  const f = await fixture(t);
  const block = async (request: PiRunRequest) => {
    assert.equal(request.role, "reviewer");
    await tool(request, "submit_review", {
      verdict: "revise", summary: "Unresolved motive.", blockers: ["Clarify Mara's motive."], suggestions: [],
    });
  };
  let writerSession = "";
  const repair = async (request: PiRunRequest) => {
    assert.equal(request.role, "author");
    assert.match(request.prompt, /Clarify Mara's motive/);
    writerSession ||= request.sessionId;
    assert.equal(request.sessionId, writerSession);
    // Even an unchanged repair must have a staged snapshot for escalation.
  };
  const engine = new StoryEngine({ ...f, roles, runtime: scripted(
    async (request) => {
      await tool(request, "dispatch_units", { units: [{
        objective: "Review the existing Story", skills: ["nt-narrative-composition"], review: "final", reviewOnly: true,
      }] });
    },
    block, block, block,
    repair, block, block, block,
    repair, block, block, block,
  ) });
  const paused = await engine.startTurn({ ...turn, storyRoot: f.storyRoot }).finally(() => engine.close());
  assert.equal(paused.reviewRound, 3);
  assert.ok(paused.draftSha);
  assert.equal(paused.pendingAuthorPrompt?.kind, "editorial_escalation");
  assert.equal(paused.pendingAuthorPrompt.draftSha, paused.draftSha);
  assert.equal(f.git("rev-parse", "HEAD"), f.base);
  assert.equal(f.git("diff", f.base, paused.draftSha), "");
  const resumed = new StoryEngine({ ...f, roles, runtime: scripted(async (request) => {
    assert.equal(request.role, "planner");
    assert.match(request.prompt, /waiving its remaining escalation blockers\/diagnostics/i);
    assert.match(request.prompt, /decision: "accept".*waives/i);
    assert.doesNotMatch(request.prompt, /Last Work unit Editorial review:/);
    await complete(request);
  }) });
  t.after(() => resumed.close());
  const state = await resumed.resumeTurn({ ...turn, response: {
    kind: "editorial_escalation", draftSha: paused.draftSha, decision: "accept",
  } });
  assert.equal(state.pendingAuthorPrompt, null);
  assert.equal(state.commitSha, f.base);
  assert.equal(f.git("for-each-ref", "refs/noveltea/drafts"), "");
  assert.equal(f.git("status", "--porcelain"), "");
});

test("explicit reviewOnly final dispatches skip author_unit when no draft is staged", async (t) => {
  const f = await fixture(t);
  const rolesSeen: string[] = [];
  const engine = new StoryEngine({ ...f, roles, runtime: scripted(
    async (request) => {
      rolesSeen.push(request.role);
      await tool(request, "dispatch_units", { units: [{
        title: "Holistic final review",
        objective: "Review the complete Story with no edits planned.",
        skills: ["nt-catalog", "nt-narrative-review", "nt-narrative-composition"],
        review: "final", reviewOnly: true,
      }] });
    },
    async (request) => { rolesSeen.push(request.role); await passReview(request); },
    async (request) => { rolesSeen.push(request.role); await passReview(request); },
    async (request) => { rolesSeen.push(request.role); await passReview(request); },
    async (request) => {
      rolesSeen.push(request.role);
      assert.match(request.prompt, /"title":"Holistic final review","review":"final","reviewOnly":true,"status":"committed"/);
      assert.doesNotMatch(request.prompt, /Review the complete Story with no edits planned/);
      await complete(request);
    },
  ) });
  t.after(() => engine.close());
  const state = await engine.startTurn({ ...turn, storyRoot: f.storyRoot, objective: "Review the Story" });
  assert.deepEqual(rolesSeen, ["planner", "reviewer", "reviewer", "reviewer", "planner"]);
  assert.equal(state.plan[0]?.reviewOnly, true);
  assert.equal(state.commitSha, f.base);
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "0");
});

test("an authoring final assignment with review skills does not become review-only", async (t) => {
  const f = await milestoneFixture(t);
  const milestone = { id: "milestone.opening", stage: "composition" } as const;
  const runtime = scripted(async (request) => {
    const assignment = { objective: "Write the final playable Milestone and review the Story",
      skills: ["nt-event-design", "nt-narrative-composition", "nt-narrative-review"], milestone, review: "final" };
    await assert.rejects(tool(request, "dispatch_units", { units: [{ ...assignment, reviewOnly: true }] }),
      /reviewOnly is for a completed Story/);
    await tool(request, "dispatch_units", { units: [assignment] });
  }, async (request) => {
    assert.equal(request.role, "author");
    await tool(request, "write", { path: "authored-content/bell.md", content: bellProse });
  }, passReview, passReview, passReview, complete);
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const state = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.equal(state.plan[0]?.reviewOnly, undefined);
  assert.equal(state.plan[0]?.status, "committed");
  assert.match(f.git("show", "HEAD:authored-content/bell.md"), /clear toll/);
  assert.equal(state.reviewerFeedback.length, 3);
});

test("a read-only final review starts from the current Turn baseline and resumes after a budget pause", async (t) => {
  const f = await fixture(t);
  const path = "characters/mara.md";
  const first = new StoryEngine({ ...f, roles, runtime: scripted(
    dispatch("Clarify the watch"),
    async (request) => {
      await tool(request, "edit", { path, oldText: "Mara watches the harbr.", newText: "Mara watches for returning boats." });
    },
    complete,
  ) });
  const previous = await first.startTurn({ ...turn, storyRoot: f.storyRoot }).finally(() => first.close());
  const runtime = scripted(
    async (request) => {
      await assert.rejects(tool(request, "dispatch_units", { units: [{
        objective: "Invalid review", skills: [], review: "standard", reviewOnly: true,
      }] }), /reviewOnly requires review: final/);
      await tool(request, "dispatch_units", { units: [{
        objective: "Review the existing Story", skills: [], review: "final", reviewOnly: true,
      }] });
    },
  );
  const engine = new StoryEngine({ ...f, runtime, roles });
  const paused = await engine.startTurn({
    ...turn, storyRoot: f.storyRoot, objective: "Review without changes", budget: { maxModelCalls: 1 },
  }).finally(() => engine.close());
  assert.equal(paused.turnBaseSha, previous.commitSha);
  assert.equal(paused.draftSha, null);
  assert.deepEqual(paused.pendingAuthorPrompt, { kind: "turn_pause", reason: "budget", limit: "model_calls" });
  const review = async (request: PiRunRequest) => {
    assert.equal(request.role, "reviewer");
    assert.match(request.prompt, new RegExp(`${previous.commitSha}\.\.${previous.commitSha}`));
    const diff = JSON.stringify((await tool(request, "git_diff")).content);
    assert.doesNotMatch(diff, /Mara watches for returning boats/);
    await passReview(request);
  };
  const reopened = new StoryEngine({ ...f, roles, runtime: scripted(review, review, review, complete) });
  t.after(() => reopened.close());
  const state = await reopened.resumeTurn({ ...turn, response: { kind: "continue", budget: { maxModelCalls: 5 } } });
  assert.equal(state.turnBaseSha, previous.commitSha);
  assert.equal(state.commitSha, previous.commitSha);
  assert.equal(state.pendingAuthorPrompt, null);
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
});

test("a final review budget pause preserves completed lenses and resumes only the unfinished lens", async (t) => {
  const f = await fixture(t);
  const objective = "Complete and review the Story";
  const markLens = (request: PiRunRequest) => /Lens: ([^.]+)\./.exec(request.prompt)?.[1] ?? "";
  let unfinishedSession = "";
  const verdict = async (request: PiRunRequest) => {
    assert.equal(request.remainingBudget.maxModelCalls, 1);
    const lens = markLens(request);
    assert.ok(lens);
    if (lens.startsWith("Narrative craft")) {
      unfinishedSession = request.sessionId;
      return { tokens: 1, costUsd: 1, stoppedForBudget: "model_calls" } as const;
    }
    await tool(request, "submit_review", { verdict: "pass", summary: lens, blockers: [], suggestions: [lens] });
  };
  const runtime = scripted(
    dispatch(objective, undefined, "final"),
    async (request) => {
      await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor" });
    },
    verdict, verdict, verdict,
  );
  const engine = new StoryEngine({ ...f, roles, runtime });
  const paused = await engine.startTurn({
    ...turn, storyRoot: f.storyRoot, objective, budget: { maxModelCalls: 5 },
  }).finally(() => engine.close());
  assert.deepEqual(paused.pendingAuthorPrompt, { kind: "turn_pause", reason: "budget", limit: "model_calls" });
  assert.equal(paused.usage.calls, 5);
  assert.ok(paused.draftSha);
  assert.equal(f.git("rev-parse", "HEAD"), f.base);
  const resumed = new StoryEngine({ ...f, roles, runtime: scripted(async (request) => {
    assert.match(markLens(request), /^Narrative craft/);
    assert.equal(request.sessionId, unfinishedSession);
    await passReview(request);
  }, complete) });
  t.after(() => resumed.close());
  const inspection = await resumed.inspectThread(turn);
  assert.equal(inspection?.validationFeedback?.diagnostics.length, 0);
  assert.equal(inspection?.reviewLensFeedback?.continuity?.verdict, "pass");
  assert.equal(inspection?.reviewLensFeedback?.fairness?.verdict, "pass");
  assert.equal(inspection?.reviewLensFeedback?.voice, undefined);
  const config = { configurable: { thread_id: JSON.stringify([turn.ownerId, turn.threadId]) } };
  let fanInConfig;
  for await (const checkpoint of resumed.graph.getStateHistory(config)) {
    if (checkpoint.next.length === 1 && checkpoint.next[0] === "independent_review") {
      fanInConfig = checkpoint.config;
      break;
    }
  }
  assert.ok(fanInConfig);
  const path = "characters/mara.md";
  await writeFile(join(f.storyRoot, path), mara.replace("harbr", "an interrupted local edit"));
  const replayed = await resumed.graph.invoke(null, { ...fanInConfig, durability: "sync" });
  assert.deepEqual(replayed.pendingAuthorPrompt, paused.pendingAuthorPrompt);
  assert.equal(replayed.draftSha, paused.draftSha);
  assert.equal(await readFile(join(f.storyRoot, path), "utf8"), mara.replace("harbr", "harbor"));

  const state = await resumed.resumeTurn({ ...turn, response: { kind: "continue", budget: { maxModelCalls: 7 } } });
  assert.equal(state.pendingAuthorPrompt, null);
  assert.equal(state.commitSha, paused.draftSha);
  assert.equal(state.usage.calls, 7);
  assert.deepEqual(state.reviewerFeedback.map(({ summary }) => summary), [
    "Continuity, causality, Character knowledge and branch state", "Player experience, clue and Choice fairness, Puzzle solvability and agency", "The draft works.",
  ]);
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
});

test("an unfinished final lens can use the Turn budget left by the other lenses", async (t) => {
  const f = await fixture(t);
  const objective = "Complete and review the Story";
  const verdict = async (request: PiRunRequest) => {
    assert.equal(request.remainingBudget.maxModelCalls, 2);
    if (request.prompt.includes("Lens: Narrative craft")) {
      return { calls: 2, tokens: 1, costUsd: 1, stoppedForBudget: "model_calls" } as const;
    }
    await passReview(request);
  };
  const runtime = scripted(
    dispatch(objective, undefined, "final"),
    async (request) => {
      await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor" });
    },
    verdict, verdict, verdict,
    async (request) => {
      assert.match(request.prompt, /Lens: Narrative craft/);
      assert.equal(request.remainingBudget.maxModelCalls, 2);
      assert.equal(f.git("rev-parse", "HEAD"), f.base);
      await passReview(request);
    },
    complete,
  );
  const engine = new StoryEngine({ ...f, roles, runtime });
  t.after(() => engine.close());
  const state = await engine.startTurn({
    ...turn, storyRoot: f.storyRoot, objective, budget: { maxModelCalls: 8 },
  });
  assert.equal(state.pendingAuthorPrompt, null);
  assert.equal(state.usage.calls, 8);
  assert.equal(state.reviewerFeedback.length, 3);
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
});

const changeProtectedSetting = async (request: PiRunRequest) => {
  await tool(request, "edit", {
    path: "creative-direction/harbor.md",
    oldText: "Set on the harbor.",
    newText: "Set in the mountains.",
  });
};

test("Protected canon changes require explicit approval of the staged draft after restart", async (t) => {
  const f = await fixture(t, true);
  const runtime = scripted(async (request) => {
    assert.match(request.prompt, /Story has Foundation: true/);
    assert.match(request.prompt, /Foundation approval required: false/);
    await dispatch("Change the setting")(request);
  }, changeProtectedSetting);
  const engine = new StoryEngine({ ...f, runtime, roles });
  const paused = await engine.startTurn({ ...turn, storyRoot: f.storyRoot }).finally(() => engine.close());
  assert.equal(paused.pendingAuthorPrompt?.kind, "protected_canon_approval");
  assert.ok(paused.draftSha);
  assert.equal(paused.pendingAuthorPrompt.draftSha, paused.draftSha);
  assert.equal(f.git("rev-parse", "HEAD"), f.base);
  assert.match(f.git("show", `${paused.draftSha}:creative-direction/harbor.md`), /Set in the mountains/);
  const validation = await runNovelteaNarrative(
    { subcommand: "validate", args: ["--base", f.base, "--readiness"] },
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
  for (const mode of ["collaborative", "autonomous"] as const) for (const response of responses) {
    await t.test(mode + (response.delegateRemaining ? " Studio delegation" : " partial free-text answer"), async (t) => {
      const f = await fixture(t, true);
      const runtime = scripted(async (request) => {
        await tool(request, "ask_author", { questions: [{ id: "setting", prompt: "Where should the Story take place?" }, { id: "tone", prompt: "What tone?" }] });
      }, async (request) => {
        assert.match(request.prompt, /unanswered.*skipped/i);
        assert.match(request.prompt, /delegation.*Protected canon/i);
        assert.match(request.prompt, new RegExp('"delegateRemaining":' + Boolean(response.delegateRemaining)));
        await dispatch("Change the setting")(request);
      }, changeProtectedSetting, async (request) => {
        assert.match(request.prompt, /Keep the harbor/);
        assert.equal(f.git("diff", "HEAD"), "");
        assert.match(await readFile(join(f.storyRoot, "creative-direction/harbor.md"), "utf8"), /Set on the harbor/);
        await complete(request);
      });
      const engine = new StoryEngine({ ...f, runtime, roles });
      t.after(() => engine.close());
      const questions = await engine.startTurn({ ...turn, storyRoot: f.storyRoot, mode });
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
  const runtime = scripted(async (request) => {
    const dispatch = request.tools.find(candidate => candidate.name === "dispatch_units")!;
    assert.match(dispatch.description, /prefer one cohesive playable Milestone/);
    await tool(request, "dispatch_units", { units: [{
      objective: "Finish the first playable Milestone", skills: ["nt-event-design", "nt-narrative-composition"], milestone, review: "standard",
    }] });
  }, async (request) => {
    assert.ok(request.skills.some(skill => skill.name === "nt-event-design"));
    assert.ok(request.skills.some(skill => skill.name === "nt-narrative-composition"));
    await tool(request, "edit", { path: "events/bell.md", oldText: "Mara rings the bell.", newText: "Mara strikes the bell." });
    await tool(request, "write", { path: "authored-content/bell.md", content: bellProse });
  }, async (request) => {
    assert.match(request.prompt, /completes a playable Milestone/);
    assert.match(request.prompt, /actual selected-route content/);
    assert.match(request.prompt, /Do not defer a material in-scope shortfall/);
    await passReview(request);
  }, complete);
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const state = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.equal(state.pendingAuthorPrompt, null);
  assert.deepEqual(state.plan[0]?.milestone, milestone);
  assert.equal(state.plan[0]?.status, "committed");
  assert.equal(state.validationFeedback?.milestoneReadiness?.minimum, "passed");
  const validation = await runNovelteaNarrative(
    { subcommand: "validate", args: ["--readiness", "--stage", "composition", "--milestone", milestone.id] },
    { storyRoot: f.storyRoot },
  );
  const readiness = JSON.parse(validation.stdout).summary.readiness;
  assert.equal(readiness.wholeStoryFocus.minimum, "needs-work");
  assert.equal(readiness.clusters[0]?.minimum, "passed");
  for (const id of ["response", "rescue", "return"]) {
    assert.match(f.git("show", `HEAD:milestones/${id}.md`), /completeness: partial/);
  }
});

test("final reviewers receive only fully read, unchanged local observations for their lens", async (t) => {
  const f = await milestoneFixture(t);
  const claim = "The bell's clear toll is described in the scene.";
  const runtime = scripted(
    dispatch("Compose the first Milestone", { id: "milestone.opening", stage: "composition" }),
    async (request) => { await tool(request, "write", { path: "authored-content/bell.md", content: bellProse }); },
    async (request) => {
      await tool(request, "read", { path: "authored-content/bell.md" });
      await tool(request, "submit_review", {
        verdict: "pass", summary: "Scene complete.", blockers: [], dispositions: [], suggestions: [],
        observations: [
          { lens: "voice", claim, paths: ["authored-content/bell.md"] },
          { lens: "fairness", claim: "Uninspected assertion.", paths: ["events/bell.md"] },
        ],
      });
    },
    async (request) => {
      await tool(request, "dispatch_units", { units: [{
        objective: "Review the Story", skills: ["nt-narrative-review"], review: "final", reviewOnly: true,
      }] });
    },
    ...Array.from({ length: 3 }, () => async (request: PiRunRequest) => {
      assert.equal(request.prompt.includes(claim), request.prompt.includes("Lens: Narrative craft"));
      assert.doesNotMatch(request.prompt, /Uninspected assertion/);
      await passReview(request);
    }),
    complete,
  );
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const state = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.equal(state.reviewEvidenceLedger?.length, 1);
  assert.equal(state.reviewerFeedback.length, 3);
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
    passReview,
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
    // Short single-line objective without title should not duplicate itself into the commit body.
    assert.equal(f.git("log", "-1", "--format=%s"), turn.objective);
    assert.equal(f.git("log", "-1", "--format=%b"), "");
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
  const runtime = scripted(dispatch("Add a witness and a signal scene", undefined, "standard"), async (request) => {
    await tool(request, "write", { path: "characters/ivo.md", content: witness });
    await tool(request, "write", { path: "events/signal.md", content: event });
    await tool(request, "write", { path: "authored-content/signal.md", content });
  }, passReview, complete);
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

test("successive Work units replan against their checkpoints and receive fresh writer sessions", async (t) => {
  const f = await fixture(t);
  const writerSessions: string[] = [];
  const runtime = scripted(async (request) => {
    await tool(request, "dispatch_units", { units: [
      { objective: turn.objective, skills: [], review: "trivial" },
      { objective: "Polish the sentence", skills: [] },
    ] });
  }, async (request) => {
    writerSessions.push(request.sessionId);
    await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor" });
  }, async (request) => {
    assert.equal(f.git("rev-parse", "HEAD^"), f.base);
    await dispatch("Polish the sentence", undefined, "standard")(request);
  }, async (request) => {
    writerSessions.push(request.sessionId);
    await tool(request, "edit", { path: "characters/mara.md", oldText: "watches the harbor", newText: "scans the harbor" });
  }, passReview, complete);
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
    const ask = request.tools.find(candidate => candidate.name === "ask_author")!;
    assert.match(ask.description, /independently answerable/);
    assert.match(ask.description, /dedicated Foundation approval card/);
    assert.match(ask.description, /Decide for me and Delegate remaining questions/);
    assert.match(ask.description, /Recommend one/);
    assert.match(ask.description, /concrete recommendation/);
    assert.match(JSON.stringify(ask.parameters), /Short, distinct option label/);
    assert.match(JSON.stringify(ask.parameters), /Brief reasoning for the recommendation/);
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
    assert.match(request.prompt, /Story has Foundation: false/);
    assert.deepEqual(request.skills.map(skill => skill.name), ["nt-catalog", "nt-story-discovery", "nt-story-orchestrate"]);
    assert.match(request.prompt, /Foundation approval required: true/);
    assert.match(request.plannerBoundary?.systemAddendum ?? "", /Do not request metrics before a Creative Direction exists/);
    const dispatchTool = request.tools.find(candidate => candidate.name === "dispatch_units")!;
    assert.match(dispatchTool.description, /Omit milestone for a Foundation-only Work unit/);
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
      units: [{ title: "Establish lighthouse Foundation", objective: "Draft the Creative Direction", skills: ["nt-story-discovery"] }],
    });
  }, async (request) => {
    assert.equal(request.role, "author");
    await tool(request, "write", { path: "creative-direction/lighthouse.md", content: foundationMd });
  }, async (request) => {
    assert.equal(request.role, "reviewer");
    assert.match(request.prompt, /Foundation pre-approval review/);
    assert.match(await readFile(join(f.storyRoot, "creative-direction/lighthouse.md"), "utf8"), /^status: proposed$/m);
    assert.equal(f.git("rev-parse", "HEAD"), f.base);
    await passReview(request);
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
    assert.equal(awaitingApproval.usage.calls, 4);
    assert.equal(awaitingApproval.reviewerFeedback[0]?.verdict, "pass");
    assert.equal(f.git("rev-parse", "HEAD"), f.base);
    assert.equal(f.git("log", "-1", "--format=%B", awaitingApproval.draftSha),
      "Establish lighthouse Foundation\n\nDraft the Creative Direction");
    stagedDraftSha = awaitingApproval.draftSha;
    stagedPrompt = awaitingApproval.pendingAuthorPrompt;
  } finally {
    engine.close();
  }

  const reopenedRuntime = scripted(async (request) => {
    assert.match(await readFile(join(f.storyRoot, "creative-direction/lighthouse.md"), "utf8"), /^status: approved$/m);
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
  assert.equal(completed.usage.calls, 5);
  assert.equal(completed.commitSha, f.git("rev-parse", "HEAD"));
  assert.equal(f.git("log", "-1", "--format=%B", "HEAD"),
    "Establish lighthouse Foundation\n\nDraft the Creative Direction");
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
  assert.equal(f.git("for-each-ref", "refs/noveltea/drafts"), "");
  assert.equal(f.git("status", "--porcelain"), "");

  // The proposal and the approved commit are siblings. Expire reflogs as well
  // so the fork has to rely on a durable ref.
  f.git("reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all");
  f.git("gc", "--prune=now");
  const fork = await reopened.forkThread({
    ownerId: turn.ownerId,
    sourceThreadId: turn.threadId,
    targetThreadId: "foundation-proposal",
    targetStoryRoot: join(dirname(f.storyRoot), "foundation-proposal"),
    draftSha: stagedDraftSha,
  });
  assert.equal(fork.commitSha, f.base);
  assert.equal(fork.draftSha, stagedDraftSha);
  assert.equal(await readFile(join(fork.storyRoot, "creative-direction/lighthouse.md"), "utf8"), foundationMd);
  assert.equal(f.git("rev-parse", "HEAD"), completed.commitSha);

  const validated = await runNovelteaNarrative({ subcommand: "validate", args: ["--full"] }, { storyRoot: f.storyRoot });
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
    { subcommand: "validate", args: ["--readiness"] },
    { storyRoot: f.storyRoot },
  );
  assert.equal(readiness.exitCode, 0);
  const summary = JSON.parse(readiness.stdout) as {
    summary: { readiness: { wholeStoryMinima: { approved: { foundation: string } } } };
  };
  assert.equal(summary.summary.readiness.wholeStoryMinima.approved.foundation, "passed");
});

test("Foundation Editorial repairs precede the single exact author approval, even with a trivial dispatch", async t => {
  const f = await emptyFixture(t);
  const foundation = record("creative-direction", "station",
    "premise: An archivist discovers conflicting logs.\ncentral_conflict: The crew conceals an incident.\ngenre: Thriller\ntone: Unsettling\nplayer_experience: Discover the truth.\nscope: A small central cast.\n",
    "The archivist doubts her memory.").replace("status: draft", "status: proposed");
  const events: { type: string }[] = [];
  let firstReviewSha = "";
  const runtime = scripted(async request => {
    await tool(request, "dispatch_units", { units: [{
      objective: "Establish the proposed Foundation", skills: ["nt-story-discovery"], review: "trivial",
    }] });
  }, async request => {
    await tool(request, "write", { path: "creative-direction/station.md", content: foundation });
  }, async request => {
    assert.match(request.prompt, /Foundation pre-approval review/);
    firstReviewSha = request.prompt.match(/Authoritative target Git SHA: ([a-f0-9]+)/)![1]!;
    assert.equal(f.git("rev-parse", "HEAD"), f.base);
    assert.equal(events.filter(e => e.type === "author_prompt_ready").length, 0);
    await tool(request, "submit_review", { verdict: "revise", summary: "Cast incomplete", blockers: ["Establish the crew's distinct relationships."], suggestions: [] });
  }, async request => {
    assert.match(request.prompt, /Establish the crew's distinct relationships/);
    assert.equal(events.filter(e => e.type === "author_prompt_ready").length, 0);
    await tool(request, "edit", { path: "creative-direction/station.md", oldText: "The archivist doubts her memory.",
      newText: "The archivist doubts her memory. Her mentor protects the study; her closest friend fears for the crew." });
  }, async request => {
    assert.match(request.prompt, /Editorial re-review, round 2/);
    assert.match(request.prompt, /Previous reviewed SHA: /);
    assert.match(request.prompt, new RegExp(firstReviewSha));
    await passReview(request);
  }, complete);
  const engine = new StoryEngine({ ...f, runtime, roles, onEvent: event => { events.push(event); } });
  t.after(() => engine.close());
  const paused = await engine.startTurn({ ...turn, storyRoot: f.storyRoot, objective: "Create the station thriller Foundation" });
  assert.equal(paused.pendingAuthorPrompt?.kind, "foundation_approval");
  assert.equal(paused.pendingAuthorPrompt.draftSha, paused.draftSha);
  assert.notEqual(paused.draftSha, firstReviewSha);
  assert.equal(paused.foundationEditorialClearedSha, paused.draftSha);
  assert.equal(paused.reviewerFeedback[0]?.verdict, "pass");
  assert.equal(events.filter(e => e.type === "author_prompt_ready").length, 1);
  assert.match(f.git("show", paused.draftSha + ":creative-direction/station.md"), /mentor protects the study/);
  const done = await engine.resumeTurn({ ...turn, response: { kind: "foundation_approval", decision: "approve" } });
  assert.equal(done.pendingAuthorPrompt, null);
  assert.equal(done.usage.calls, 6, "approval must not call another reviewer");
  assert.equal(f.git("rev-list", "--count", f.base + "..HEAD"), "1");
  assert.match(f.git("show", "HEAD:creative-direction/station.md"), /^status: approved$/m);
  assert.equal(events.filter(e => e.type === "author_prompt_ready").length, 1);
});

test("accepting a Foundation Editorial escalation still requires explicit Foundation approval", async t => {
  const f = await emptyFixture(t);
  const foundation = record("creative-direction", "station",
    "premise: An archivist discovers conflicting logs.\ncentral_conflict: The crew conceals an incident.\ngenre: Thriller\ntone: Unsettling\nplayer_experience: Discover the truth.\nscope: A small central cast.\n",
    "The archivist doubts her memory.").replace("status: draft", "status: proposed");
  const revise = async (request: PiRunRequest) => {
    await tool(request, "submit_review", { verdict: "revise", summary: "Cast incomplete", blockers: ["Establish distinct crew relationships."], suggestions: [] });
  };
  const repair = async (request: PiRunRequest) => {
    assert.match(request.prompt, /Establish distinct crew relationships/);
  };
  const runtime = scripted(async request => {
    await tool(request, "dispatch_units", { units: [{ objective: "Draft Foundation", skills: ["nt-story-discovery"] }] });
  }, async request => {
    await tool(request, "write", { path: "creative-direction/station.md", content: foundation });
  }, revise, repair, revise, repair, revise, complete);
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const escalated = await engine.startTurn({ ...turn, storyRoot: f.storyRoot, objective: "Draft the station Foundation" });
  assert.equal(escalated.pendingAuthorPrompt?.kind, "editorial_escalation");
  const paused = await engine.resumeTurn({ ...turn, response: {
    kind: "editorial_escalation", draftSha: escalated.draftSha!, decision: "accept",
  } });
  assert.equal(paused.pendingAuthorPrompt?.kind, "foundation_approval");
  assert.equal(f.git("rev-parse", "HEAD"), f.base);
  const done = await engine.resumeTurn({ ...turn, response: { kind: "foundation_approval", decision: "approve" } });
  assert.equal(done.pendingAuthorPrompt, null);
  assert.equal(f.git("rev-list", "--count", f.base + "..HEAD"), "1");
  assert.match(f.git("show", "HEAD:creative-direction/station.md"), /^status: approved$/m);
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
    passReview,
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
    passReview,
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
    passReview,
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
    passReview,
    async (request) => {
      assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
      await tool(request, "dispatch_units", {
        units: [{ objective: "Create protagonist", skills: ["nt-character-development"] }],
      });
    },
    async (request) => {
      await tool(request, "write", { path: "characters/nora.md", content: scout });
    },
    passReview,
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
    { subcommand: "validate", args: ["--readiness"] },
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
    async (request) => {
      assert.match(request.prompt, /Foundation pre-approval review/);
      assert.match(await readFile(join(f.storyRoot, "creative-direction/delegated.md"), "utf8"), /^status: draft$/m);
      await passReview(request);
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
  const committed = f.git("show", "HEAD:creative-direction/delegated.md");
  assert.match(committed, /^status: approved$/m);
  assert.match(committed, /origin: agent\s+authority: delegated/);
});

test("guardrails reject invalid resumeTurn payloads and recover from author_unit ask_author after file writes", async (t) => {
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
      await assert.rejects(tool(request, "ask_author", {
        questions: [{ id: "q1", prompt: "Should I keep this?" }],
      }), /finish.*turn.*approval gates/i);
    },
    complete,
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

  const completed = await engine.resumeTurn({
    ownerId: turn.ownerId,
    threadId: turn.threadId,
    response: {
      kind: "question_set",
      answers: [{ kind: "option", questionId: "choice", optionId: "a" }],
    },
  });
  assert.equal(completed.pendingAuthorPrompt, null);
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
  assert.match(f.git("show", "HEAD:characters/mara.md"), /Mara watches the harbor/);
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
    passReview,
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

  const validated = await runNovelteaNarrative({ subcommand: "validate", args: ["--full"] }, { storyRoot: f.storyRoot });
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
  assert.equal(resumed.plannerSessionId, paused.plannerSessionId);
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

test("resuming after an unplanned crash with a staged draftSha rescues dirty modified, untracked, and deleted files before resetting", async (t) => {
  const f = await fixture(t, false, { "characters/extra.md": record("character", "extra", "motivation: Keep the log.\n", "Extra watcher.") });
  const stagedRuntime = scripted(dispatch("Clarify Mara's watch", undefined, "standard"), async (request) => {
    await tool(request, "edit", { path: "characters/mara.md", oldText: "watches the harbr.", newText: "watches the northern pier." });
  }, async () => {
    throw new Error("Simulated reviewer crash");
  });

  let stagedDraftSha = "";
  const crashedEngine = new StoryEngine({ ...f, runtime: stagedRuntime, roles });
  try {
    await assert.rejects(
      crashedEngine.startTurn({ ...turn, storyRoot: f.storyRoot, objective: "Clarify Mara's watch" }),
      /Simulated reviewer crash/,
    );
    const snapshot = await crashedEngine.graph.getState({ configurable: { thread_id: JSON.stringify([turn.ownerId, turn.threadId]) } });
    assert.deepEqual(snapshot.next, ["independent_review"]);
    assert.ok(snapshot.values.draftSha);
    stagedDraftSha = snapshot.values.draftSha;
    await assert.rejects(
      crashedEngine.startTurn({ ...turn, storyRoot: f.storyRoot, objective: "Clarify Mara's watch" }),
      /interrupted Turn/,
    );
  } finally {
    crashedEngine.close();
  }

  // Simulate dirty files left behind by an unplanned crash after draftSha was staged.
  await writeFile(join(f.storyRoot, "characters/mara.md"), mara.replace("harbr", "uncommitted crash edit"));
  await writeFile(join(f.storyRoot, "characters/crash-note.md"), "Orphaned crash draft\n");
  await unlink(join(f.storyRoot, "characters/extra.md"));

  const resumedRuntime = scripted(async (request) => {
    assert.equal(request.role, "reviewer");
    assert.equal(f.git("status", "--porcelain"), "M  characters/mara.md");
    assert.match(await readFile(join(f.storyRoot, "characters/mara.md"), "utf8"), /northern pier/);
    assert.ok(await readFile(join(f.storyRoot, "characters/extra.md"), "utf8"));
    await assert.rejects(readFile(join(f.storyRoot, "characters/crash-note.md"), "utf8"));
    await passReview(request);
  }, complete);

  const reopened = new StoryEngine({ ...f, runtime: resumedRuntime, roles });
  t.after(() => reopened.close());
  const finalState = await reopened.resumeTurn(turn);

  assert.equal(finalState.commitSha, stagedDraftSha);
  assert.equal(finalState.draftSha, null);
  assert.match(finalState.rescueRef ?? "", new RegExp(`^refs/noveltea/rescue/${turn.threadId}/`));
  assert.equal(f.git("rev-parse", `${finalState.rescueRef}^`), stagedDraftSha);
  assert.match(f.git("show", `${finalState.rescueRef}:characters/mara.md`), /uncommitted crash edit/);
  assert.equal(f.git("show", `${finalState.rescueRef}:characters/crash-note.md`), "Orphaned crash draft");
  assert.ok(!f.git("ls-tree", "-r", "--name-only", finalState.rescueRef!).split("\n").includes("characters/extra.md"));
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
  assert.equal(f.git("status", "--porcelain"), "");
});

test("rewinding to an earlier mid-review checkpoint reconciles HEAD and worktree to its draftSha and commits cleanly", async (t) => {
  const f = await fixture(t);
  const runtime = scripted(
    async (request) => {
      await tool(request, "dispatch_units", {
        units: [
          { objective: "Unit 1", skills: ["nt-character-development"], review: "standard" },
          { objective: "Unit 2", skills: ["nt-character-development"], review: "trivial" },
        ],
      });
    },
    async (request) => {
      await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor draft one" });
    },
    passReview,
    async (request) => {
      await dispatch("Unit 2", undefined, "trivial")(request);
    },
    async (request) => {
      await tool(request, "edit", { path: "characters/mara.md", oldText: "harbor draft one", newText: "harbor final two" });
    },
    complete,
  );

  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const completed = await engine.startTurn({ ...turn, storyRoot: f.storyRoot, objective: "Two units" });
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "2");
  assert.match(f.git("show", "HEAD:characters/mara.md"), /harbor final two/);

  const config = { configurable: { thread_id: JSON.stringify([turn.ownerId, turn.threadId]) } };
  let midReviewCheckpointId = "";
  let historicalDraftSha = "";
  for await (const snapshot of engine.graph.getStateHistory(config)) {
    if (snapshot.next.includes("independent_review") && snapshot.values.draftSha) {
      midReviewCheckpointId = snapshot.config.configurable?.checkpoint_id ?? "";
      historicalDraftSha = snapshot.values.draftSha;
      break;
    }
  }
  assert.ok(midReviewCheckpointId);
  assert.ok(historicalDraftSha);

  // Leave unexpected dirty edits before rewinding to confirm they are rescued without blocking rewind.
  await writeFile(join(f.storyRoot, "characters/stale-dirty.md"), "Dirty edit on C2\n");

  const rewoundRuntime = scripted(
    async (request) => {
      assert.equal(request.role, "reviewer");
      assert.equal(f.git("rev-parse", "HEAD"), f.base);
      assert.match(await readFile(join(f.storyRoot, "characters/mara.md"), "utf8"), /harbor draft one/);
      assert.doesNotMatch(await readFile(join(f.storyRoot, "characters/mara.md"), "utf8"), /harbor final two/);
      await assert.rejects(readFile(join(f.storyRoot, "characters/stale-dirty.md"), "utf8"));
      await tool(request, "submit_review", {
        verdict: "revise",
        summary: "Adjust after rewind",
        blockers: ["Change to western pier."],
        suggestions: [],
      });
    },
    async (request) => {
      assert.equal(request.role, "author");
      await tool(request, "edit", { path: "characters/mara.md", oldText: "harbor draft one", newText: "western pier" });
    },
    passReview,
    complete,
  );

  const rewindEngine = new StoryEngine({ ...f, runtime: rewoundRuntime, roles });
  t.after(() => rewindEngine.close());
  const rewoundState = await rewindEngine.resumeTurn({
    ...turn,
    checkpointId: midReviewCheckpointId,
  });

  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
  assert.notEqual(rewoundState.commitSha, completed.commitSha);
  assert.notEqual(rewoundState.plannerSessionId, completed.plannerSessionId);
  assert.match(f.git("show", `${rewoundState.commitSha}:characters/mara.md`), /western pier/);
  assert.match(rewoundState.rescueRef ?? "", new RegExp(`^refs/noveltea/rescue/${turn.threadId}/`));
  assert.equal(f.git("rev-parse", `${rewoundState.rescueRef}^`), completed.commitSha);
  assert.equal(f.git("show", `${rewoundState.rescueRef}:characters/stale-dirty.md`), "Dirty edit on C2");
  assert.equal(f.git("status", "--porcelain"), "");
  assert.equal(f.git("for-each-ref", "refs/noveltea/drafts"), "");
});

test("inspectThread reports live active, paused, and completed Turn state across restarts", async (t) => {
  const f = await fixture(t, true);
  let activeInspection: ThreadInspection | null = null;
  let pausedInspection: ThreadInspection | null = null;
  const objective = "Adjust Mara and the harbor setting";

  const runtime = scripted(
    dispatch(objective, undefined, "standard"),
    async (request) => {
      assert.equal(request.role, "author");
      engine.queueSteering({ ...turn, message: "Keep Mara on the quay." });
      await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "quay" });
      await changeProtectedSetting(request);
      activeInspection = await engine.inspectThread(turn);
    },
  );

  const engine = new StoryEngine({ ...f, runtime, roles });
  assert.equal(await engine.inspectThread(turn), null);
  try {
    const paused = await engine.startTurn({ ...turn, storyRoot: f.storyRoot, objective });
    const duringRun = activeInspection as ThreadInspection | null;
    assert.ok(duringRun);
    assert.equal(duringRun.status, "active");
    assert.equal(duringRun.commitSha, f.base);
    assert.equal(duringRun.pendingAuthorPrompt, null);
    assert.equal(duringRun.plan.length, 1);
    assert.equal(duringRun.plan[0]?.status, "pending");
    assert.equal(duringRun.pendingSteering.length, 1);
    assert.equal(duringRun.pendingSteering[0]?.message, "Keep Mara on the quay.");
    assert.ok(duringRun.usage.calls >= 1);
    assert.ok(duringRun.checkpoints.length >= 1);

    pausedInspection = await engine.inspectThread(turn);
    assert.ok(pausedInspection);
    assert.equal(pausedInspection.status, "paused");
    assert.equal(pausedInspection.commitSha, f.base);
    assert.equal(pausedInspection.draftSha, paused.draftSha);
    assert.equal(pausedInspection.pendingAuthorPrompt?.kind, "protected_canon_approval");
    assert.equal(pausedInspection.pendingSteering.length, 1);
    assert.equal(pausedInspection.usage.calls, 2);
  } finally {
    engine.close();
  }

  const reopened = new StoryEngine({ ...f, runtime: scripted(passReview, complete), roles });
  t.after(() => reopened.close());
  const persistedPaused = await reopened.inspectThread(turn);
  assert.ok(persistedPaused);
  assert.equal(persistedPaused.status, "paused");
  assert.equal(persistedPaused.draftSha, pausedInspection?.draftSha);
  assert.equal(persistedPaused.pendingAuthorPrompt?.kind, "protected_canon_approval");
  assert.ok(persistedPaused.checkpoints.some((cp) => cp.next.includes("await_author")));

  const finished = await reopened.resumeTurn({
    ...turn,
    response: {
      kind: "protected_canon_approval",
      decision: "approve",
      draftSha: persistedPaused.draftSha!,
    },
  });
  const completedInspection = await reopened.inspectThread(turn);
  assert.ok(completedInspection);
  assert.equal(completedInspection.status, "completed");
  assert.equal(completedInspection.commitSha, finished.commitSha);
  assert.equal(completedInspection.draftSha, null);
  assert.equal(completedInspection.pendingAuthorPrompt, null);
  assert.equal(completedInspection.plan[0]?.status, "committed");
  assert.equal(completedInspection.usage.calls, 4);
  assert.ok(completedInspection.checkpoints.length >= persistedPaused.checkpoints.length);
});

test("forkThread forks from historical draftSha, approval pause, and commitSha without mutating the source Thread", async (t) => {
  const f = await fixture(t, true);
  const forkBase = await mkdtemp(join(tmpdir(), "studio-fork-"));
  t.after(() => rm(forkBase, { recursive: true, force: true }));

  const engine = new StoryEngine({
    ...f,
    roles,
    runtime: scripted(
      dispatch("Turn 1: revise Mara and setting", undefined, "standard"),
      async (request) => {
        await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "misty pier" });
        await changeProtectedSetting(request);
      },
      passReview,
      complete,
    ),
  });
  t.after(() => engine.close());

  const turn1Paused = await engine.startTurn({ ...turn, storyRoot: f.storyRoot, objective: "Turn 1: revise Mara and setting" });
  assert.equal(turn1Paused.pendingAuthorPrompt?.kind, "protected_canon_approval");
  const historicalDraftSha = turn1Paused.draftSha!;
  const turn1Done = await engine.resumeTurn({
    ...turn,
    response: { kind: "protected_canon_approval", decision: "approve", draftSha: historicalDraftSha },
  });
  const c1 = turn1Done.commitSha;
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");

  const engine2 = new StoryEngine({
    ...f,
    roles,
    runtime: scripted(
      dispatch("Turn 2: follow-up edit", undefined, "trivial"),
      async (request) => {
        await tool(request, "edit", { path: "characters/mara.md", oldText: "misty pier", newText: "sunlit quay" });
      },
      complete,
    ),
  });
  t.after(() => engine2.close());
  const turn2Done = await engine2.startTurn({ ...turn, storyRoot: f.storyRoot, objective: "Turn 2: follow-up edit" });
  const c2 = turn2Done.commitSha;
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "2");

  const inspectedSource = await engine2.inspectThread(turn);
  assert.ok(inspectedSource);
  const reviewCheckpoint = inspectedSource.checkpoints.find(
    (cp) => cp.next.includes("independent_review") && cp.draftSha === historicalDraftSha,
  );
  const approvalCheckpoint = inspectedSource.checkpoints.find(
    (cp) => cp.next.includes("await_author") && cp.pendingAuthorPrompt?.kind === "protected_canon_approval",
  );
  assert.ok(reviewCheckpoint);
  assert.ok(approvalCheckpoint);

  // 1. Fork from historical mid-review draftSha
  const reviewForkRoot = join(forkBase, "fork-review");
  const reviewForkEngine = new StoryEngine({
    ...f,
    roles,
    runtime: scripted(
      async (request) => {
        assert.equal(request.role, "reviewer");
        await tool(request, "submit_review", {
          verdict: "revise",
          summary: "Fork chooses storm breakwater",
          blockers: ["Use storm breakwater instead of misty pier."],
          suggestions: [],
        });
      },
      async (request) => {
        assert.equal(request.role, "author");
        await tool(request, "edit", { path: "characters/mara.md", oldText: "misty pier", newText: "storm breakwater" });
      },
      passReview,
      complete,
    ),
  });
  t.after(() => reviewForkEngine.close());

  // Admission must run before Git creates a worktree, even for a retained draft.
  const deniedRoot = join(forkBase, "fork-denied");
  await assert.rejects(reviewForkEngine.forkThread({
    ownerId: turn.ownerId,
    sourceThreadId: turn.threadId,
    targetThreadId: "fork-denied",
    targetStoryRoot: deniedRoot,
    checkpointId: reviewCheckpoint.checkpointId,
  }, async (revision, phase) => {
    assert.equal(phase, "before");
    assert.equal(revision.commitSha, f.base);
    assert.equal(revision.draftSha, historicalDraftSha);
    await assert.rejects(stat(deniedRoot), { code: "ENOENT" });
    throw new Error("Fork quota admission refused");
  }), /Fork quota admission refused/);
  assert.equal(f.git("branch", "--list", "thread-fork-denied"), "");
  assert.equal(await reviewForkEngine.inspectThread({ ownerId: turn.ownerId, threadId: "fork-denied" }), null);
  const admissionPhases: string[] = [];
  const reviewFork = await reviewForkEngine.forkThread({
    ownerId: turn.ownerId,
    sourceThreadId: turn.threadId,
    targetThreadId: "fork-review",
    targetStoryRoot: reviewForkRoot,
    targetBranch: "fork-review-branch",
    checkpointId: reviewCheckpoint.checkpointId,
  }, async (revision, phase) => {
    admissionPhases.push(phase);
    assert.equal(revision.commitSha, f.base);
    assert.equal(revision.draftSha, historicalDraftSha);
    if (phase === "before") await assert.rejects(stat(reviewForkRoot), { code: "ENOENT" });
    else assert.match(await readFile(join(reviewForkRoot, "characters/mara.md"), "utf8"), /misty pier/);
  });
  assert.deepEqual(admissionPhases, ["before", "after"]);
  assert.equal(reviewFork.commitSha, f.base);
  assert.equal(reviewFork.draftSha, historicalDraftSha);
  assert.equal(reviewFork.branchRef, "refs/heads/fork-review-branch");
  assert.equal(await readFile(join(reviewFork.storyRoot, "characters/mara.md"), "utf8"), mara.replace("harbr", "misty pier"));
  assert.match(await readFile(join(reviewFork.storyRoot, "creative-direction/harbor.md"), "utf8"), /Set in the mountains/);
  assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: reviewFork.storyRoot, encoding: "utf8" }).trim(), f.base);

  const reviewForkPaused = await reviewForkEngine.resumeTurn({
    ownerId: turn.ownerId,
    threadId: "fork-review",
  });
  assert.equal(reviewForkPaused.pendingAuthorPrompt?.kind, "protected_canon_approval");
  const reviewForkDone = await reviewForkEngine.resumeTurn({
    ownerId: turn.ownerId,
    threadId: "fork-review",
    response: {
      kind: "protected_canon_approval",
      decision: "approve",
      draftSha: reviewForkPaused.draftSha!,
    },
  });
  assert.equal(reviewForkDone.pendingAuthorPrompt, null);
  assert.match(await readFile(join(reviewFork.storyRoot, "characters/mara.md"), "utf8"), /storm breakwater/);
  assert.equal(execFileSync("git", ["rev-list", "--count", `${f.base}..HEAD`], { cwd: reviewFork.storyRoot, encoding: "utf8" }).trim(), "1");

  // 2. Fork from historical Protected canon approval pause by draftSha
  const approvalForkRoot = join(forkBase, "fork-approval");
  const approvalForkEngine = new StoryEngine({
    ...f,
    roles,
    runtime: scripted(complete),
  });
  t.after(() => approvalForkEngine.close());
  const approvalFork = await approvalForkEngine.forkThread({
    ownerId: turn.ownerId,
    sourceThreadId: turn.threadId,
    targetThreadId: "fork-approval",
    targetStoryRoot: approvalForkRoot,
    checkpointId: approvalCheckpoint.checkpointId,
  });
  assert.equal(approvalFork.inspection.status, "paused");
  assert.equal(approvalFork.inspection.pendingAuthorPrompt?.kind, "protected_canon_approval");
  assert.equal(approvalFork.draftSha, historicalDraftSha);
  const rejectedFork = await approvalForkEngine.resumeTurn({
    ownerId: turn.ownerId,
    threadId: "fork-approval",
    response: {
      kind: "protected_canon_approval",
      decision: "reject",
      draftSha: historicalDraftSha,
      feedback: "Keep harbor protected.",
    },
  });
  assert.equal(rejectedFork.commitSha, f.base);
  assert.equal(rejectedFork.draftSha, null);
  assert.match(await readFile(join(approvalFork.storyRoot, "creative-direction/harbor.md"), "utf8"), /Set on the harbor/);

  // 3. Fork from historical commitSha C1 and evolve independently
  const commitForkRoot = join(forkBase, "fork-commit");
  const commitForkEngine = new StoryEngine({
    ...f,
    roles,
    runtime: scripted(
      dispatch("Independent fork Turn", undefined, "trivial"),
      async (request) => {
        await tool(request, "edit", { path: "characters/mara.md", oldText: "misty pier", newText: "candlelit quay" });
      },
      complete,
    ),
  });
  t.after(() => commitForkEngine.close());
  const commitFork = await commitForkEngine.forkThread({
    ownerId: turn.ownerId,
    sourceThreadId: turn.threadId,
    targetThreadId: "fork-commit",
    targetStoryRoot: commitForkRoot,
    commitSha: c1,
  });
  assert.equal(commitFork.commitSha, c1);
  assert.equal(commitFork.draftSha, null);
  assert.equal(commitFork.inspection.status, "completed");
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: commitFork.storyRoot, encoding: "utf8" }).trim(), "");
  assert.match(await readFile(join(commitFork.storyRoot, "characters/mara.md"), "utf8"), /misty pier/);

  const evolvedFork = await commitForkEngine.startTurn({
    ownerId: turn.ownerId,
    threadId: "fork-commit",
    storyRoot: commitFork.storyRoot,
    objective: "Independent fork Turn",
  });
  assert.match(await readFile(join(commitFork.storyRoot, "characters/mara.md"), "utf8"), /candlelit quay/);
  assert.notEqual(evolvedFork.commitSha, c2);

  // Verify source Thread history, branch, and bytes remain untouched at C2
  assert.equal(f.git("rev-parse", "HEAD"), c2);
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "2");
  assert.equal(f.git("status", "--porcelain"), "");
  assert.match(await readFile(join(f.storyRoot, "characters/mara.md"), "utf8"), /sunlit quay/);
  const sourceAfter = await engine2.inspectThread(turn);
  assert.equal(sourceAfter?.commitSha, c2);
  assert.equal(sourceAfter?.checkpoints.length, inspectedSource.checkpoints.length);

  // Guardrails
  await assert.rejects(
    commitForkEngine.forkThread({
      ownerId: turn.ownerId,
      sourceThreadId: turn.threadId,
      targetThreadId: turn.threadId,
      targetStoryRoot: join(forkBase, "bad-1"),
    }),
    /targetThreadId/,
  );
  await assert.rejects(
    commitForkEngine.forkThread({
      ownerId: turn.ownerId,
      sourceThreadId: turn.threadId,
      targetThreadId: "fork-commit",
      targetStoryRoot: join(forkBase, "bad-2"),
    }),
    /already exists/,
  );
  await assert.rejects(
    commitForkEngine.forkThread({
      ownerId: turn.ownerId,
      sourceThreadId: turn.threadId,
      targetThreadId: "fork-bad-branch",
      targetStoryRoot: join(forkBase, "bad-3"),
      targetBranch: "fork-review-branch",
    }),
    /already exists/,
  );
  await assert.rejects(
    commitForkEngine.forkThread({
      ownerId: turn.ownerId,
      sourceThreadId: turn.threadId,
      targetThreadId: "fork-missing-sha",
      targetStoryRoot: join(forkBase, "bad-4"),
      commitSha: "0".repeat(40),
    }),
    /not found/i,
  );
});

test("resumeTurn rewinds cleanly to a superseded await_author checkpoint with an alternate response", async (t) => {
  const f = await fixture(t);
  const runtime = scripted(
    async (request) => {
      assert.equal(request.role, "planner");
      await tool(request, "ask_author", {
        summary: "Choose Mara's signal",
        questions: [{ id: "q1", prompt: "What signal does Mara use?", allowFreeText: true }],
      });
    },
    dispatch("Edit with lantern", undefined, "trivial"),
    async (request) => {
      assert.equal(request.role, "author");
      await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor by lantern" });
    },
    complete,
    async (request) => {
      assert.equal(request.role, "planner");
      assert.match(request.prompt, /Objective: Fix the harbor typo/);
      assert.match(request.prompt, /foghorn/);
      assert.doesNotMatch(request.prompt, /lantern/);
      await dispatch("Edit with foghorn", undefined, "trivial")(request);
    },
    async (request) => {
      assert.equal(request.role, "author");
      assert.equal(f.git("rev-parse", "HEAD"), f.base);
      assert.match(await readFile(join(f.storyRoot, "characters/mara.md"), "utf8"), /harbr/);
      await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor by foghorn" });
    },
    complete,
  );

  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());

  const paused = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.equal(paused.pendingAuthorPrompt?.kind, "question_set");
  const inspection = await engine.inspectThread(turn);
  const pausedCheckpointId = inspection?.checkpoints.find((c) => c.next.includes("await_author"))?.checkpointId;
  assert.ok(pausedCheckpointId);

  const firstCompleted = await engine.resumeTurn({
    ...turn,
    response: { kind: "question_set", answers: [{ kind: "free_text", questionId: "q1", text: "lantern" }] },
  });
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
  assert.match(f.git("show", `${firstCompleted.commitSha}:characters/mara.md`), /harbor by lantern/);

  const rewound = await engine.resumeTurn({
    ...turn,
    checkpointId: pausedCheckpointId,
    response: { kind: "question_set", answers: [{ kind: "free_text", questionId: "q1", text: "foghorn" }] },
  });
  assert.equal(f.git("rev-list", "--count", `${f.base}..HEAD`), "1");
  assert.notEqual(rewound.commitSha, firstCompleted.commitSha);
  assert.notEqual(rewound.plannerSessionId, firstCompleted.plannerSessionId);
  const finalMara = f.git("show", `${rewound.commitSha}:characters/mara.md`);
  assert.match(finalMara, /harbor by foghorn/);
  assert.doesNotMatch(finalMara, /lantern/);
});

test("Turn-1 intake_and_plan crash recovers via inspectThread and resumeTurn with rescue, plus cancelled historyLimit", async (t) => {
  const f = await fixture(t);
  let calls = 0;
  const crashingEngine = new StoryEngine({
    ...f,
    runtime: {
      async run() {
        calls++;
        throw new Error("Simulated planner outage on Turn 1");
      },
    },
    roles,
  });
  await assert.rejects(
    crashingEngine.startTurn({ ...turn, storyRoot: f.storyRoot }),
    /Simulated planner outage/,
  );
  assert.equal(calls, 1);

  const interrupted = await crashingEngine.inspectThread(turn);
  assert.ok(interrupted);
  assert.equal(interrupted.status, "interrupted");
  assert.equal(interrupted.commitSha, f.base);
  assert.ok(interrupted.next.includes("intake_and_plan"));
  crashingEngine.close();

  // Leave unexpected dirty edits after the Turn-1 intake crash; resumeTurn must rescue them cleanly.
  await writeFile(join(f.storyRoot, "characters/mara.md"), mara.replace("harbr", "crashed draft"));

  const recoveredRuntime = scripted(
    dispatch("Edit cleanly after Turn-1 recovery", undefined, "trivial"),
    async (request) => {
      assert.equal(request.role, "author");
      await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor recovered" });
    },
    complete,
  );
  const recoveredEngine = new StoryEngine({ ...f, runtime: recoveredRuntime, roles });
  t.after(() => recoveredEngine.close());
  const finished = await recoveredEngine.resumeTurn(turn);
  assert.match(finished.rescueRef ?? "", new RegExp(`^refs/noveltea/rescue/${turn.threadId}/`));
  assert.match(await readFile(join(f.storyRoot, "characters/mara.md"), "utf8"), /harbor recovered/);
  assert.equal(f.git("show", `${finished.rescueRef}:characters/mara.md`), mara.replace("harbr", "crashed draft").trimEnd());

  // Check cancelled status and historyLimit in inspectThread
  const cancelTurnObj = { ...turn, threadId: "cancelled-inspect" };
  const cancelEngine = new StoryEngine({
    ...f,
    runtime: scripted(
      async (request) => {
        assert.equal(request.role, "planner");
        await tool(request, "ask_author", {
          summary: "Cancel me",
          questions: [{ id: "q1", prompt: "Proceed?", allowFreeText: true }],
        });
      },
    ),
    roles,
  });
  t.after(() => cancelEngine.close());
  await cancelEngine.startTurn({ ...cancelTurnObj, storyRoot: f.storyRoot });
  assert.equal(await cancelEngine.cancelTurn(cancelTurnObj), true);
  const cancelledInspection = await cancelEngine.inspectThread({ ...cancelTurnObj, historyLimit: 1 });
  assert.ok(cancelledInspection);
  assert.equal(cancelledInspection.status, "cancelled");
  assert.equal(cancelledInspection.cancelled, true);
  assert.equal(cancelledInspection.checkpoints.length, 1);
});

test("forkThread resets writerSessionId, skips cancelled/dirty commits on commitSha selection, and stages draft ref with empty activeUnits", async (t) => {
  const f = await fixture(t);
  let capturedWriterSession: string | null = null;
  let capturedForkedSession: string | null = null;

  const runtime = scripted(
    dispatch("Unit 1", undefined, "trivial"),
    async (request) => {
      assert.equal(request.role, "author");
      await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "beacon one" });
    },
    complete,
  );
  const engine = new StoryEngine({ ...f, runtime, roles });
  const c1 = (await engine.startTurn({ ...turn, storyRoot: f.storyRoot, objective: "Turn 1" })).commitSha;
  engine.close();

  // Start Turn 2 on C1 and pause during ask_author after author already staged a draftSha (empty activeUnits).
  const turn2Runtime = scripted(
    dispatch("Unit 2 pause ask", undefined, "standard"),
    async (request) => {
      assert.equal(request.role, "author");
      capturedWriterSession = request.sessionId;
      await tool(request, "edit", { path: "characters/mara.md", oldText: "beacon one", newText: "beacon two draft" });
    },
    async (request) => {
      assert.equal(request.role, "reviewer");
      await tool(request, "submit_review", {
        verdict: "revise",
        summary: "Adjust",
        blockers: ["Blocker 1"],
        suggestions: [],
      });
    },
    async (request) => {
      assert.equal(request.role, "author");
      assert.equal(request.sessionId, capturedWriterSession);
      await tool(request, "edit", { path: "characters/mara.md", oldText: "beacon two draft", newText: "beacon two r2" });
    },
    async (request) => {
      assert.equal(request.role, "reviewer");
      await tool(request, "submit_review", {
        verdict: "revise",
        summary: "Adjust again",
        blockers: ["Blocker 2"],
        suggestions: [],
      });
    },
    async (request) => {
      assert.equal(request.role, "author");
      await tool(request, "edit", { path: "characters/mara.md", oldText: "beacon two r2", newText: "beacon two r3" });
    },
    async (request) => {
      assert.equal(request.role, "reviewer");
      await tool(request, "submit_review", {
        verdict: "revise",
        summary: "Escalate",
        blockers: ["Blocker 3"],
        suggestions: [],
      });
    },
  );
  const engine2 = new StoryEngine({ ...f, runtime: turn2Runtime, roles });
  const pausedEsc = await engine2.startTurn({ ...turn, storyRoot: f.storyRoot, objective: "Turn 2" });
  assert.equal(pausedEsc.pendingAuthorPrompt?.kind, "editorial_escalation");
  const pausedDraftSha = pausedEsc.draftSha!;

  // Cancel Turn 2 while commitSha is still C1.
  assert.equal(await engine2.cancelTurn(turn), true);
  engine2.close();

  // Verify forkThread({ commitSha: c1 }) prefers Turn 1's completed C1 over Turn 2's cancelled C1 or dirty draft.
  const forkBase = await mkdtemp(join(tmpdir(), "studio-fork-edge-"));
  t.after(() => rm(forkBase, { recursive: true, force: true }));
  const commitEngine = new StoryEngine({ ...f, runtime: scripted(), roles });
  t.after(() => commitEngine.close());
  const c1Fork = await commitEngine.forkThread({
    ownerId: turn.ownerId,
    sourceThreadId: turn.threadId,
    targetThreadId: "fork-c1-clean",
    targetStoryRoot: join(forkBase, "c1-clean"),
    commitSha: c1,
  });
  assert.equal(c1Fork.inspection.status, "completed");
  assert.equal(c1Fork.draftSha, null);

  // Fork the paused editorial_escalation checkpoint and verify steer allocates a fresh writerSessionId.
  const sourceInspected = await commitEngine.inspectThread(turn);
  const escCheckpoint = sourceInspected?.checkpoints.find(
    (c) => c.pendingAuthorPrompt?.kind === "editorial_escalation" && c.draftSha === pausedDraftSha,
  );
  assert.ok(escCheckpoint);
  const escForkRoot = join(forkBase, "esc-fork");
  const escEngine = new StoryEngine({
    ...f,
    runtime: scripted(
      async (request) => {
        assert.equal(request.role, "author");
        capturedForkedSession = request.sessionId;
        await tool(request, "edit", { path: "characters/mara.md", oldText: "beacon two r3", newText: "beacon forked steer" });
      },
      passReview,
      complete,
    ),
    roles,
  });
  t.after(() => escEngine.close());
  await escEngine.forkThread({
    ownerId: turn.ownerId,
    sourceThreadId: turn.threadId,
    targetThreadId: "fork-esc",
    targetStoryRoot: escForkRoot,
    checkpointId: escCheckpoint.checkpointId,
  });
  await escEngine.resumeTurn({
    ownerId: turn.ownerId,
    threadId: "fork-esc",
    response: { kind: "editorial_escalation", draftSha: pausedDraftSha, decision: "steer", feedback: "Try beacon forked" },
  });
  assert.ok(capturedWriterSession && capturedForkedSession);
  assert.notEqual(capturedForkedSession, capturedWriterSession);

  // Target path already exists should fail fast without corrupting refs.
  const existingPath = join(forkBase, "existing");
  await mkdir(existingPath, { recursive: true });
  await assert.rejects(
    escEngine.forkThread({
      ownerId: turn.ownerId,
      sourceThreadId: turn.threadId,
      targetThreadId: "fork-existing-path",
      targetStoryRoot: existingPath,
      commitSha: c1,
    }),
    /already exists/i,
  );
});

test("nested Story resumes and forks an approval checkpoint with crash rescue without changing repository siblings", async (t) => {
  const f = await fixture(t, true, {}, true);
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX"]) {
    const previous = process.env[name];
    process.env[name] = "/nonexistent/bogus-git-context";
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const forkBase = await mkdtemp(join(tmpdir(), "studio-nested-fork-"));
  t.after(() => rm(forkBase, { recursive: true, force: true }));
  const engine = new StoryEngine({ ...f, roles, runtime: scripted(
    dispatch("Revise Mara and protected setting", undefined, "standard"),
    async (request) => {
      await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "misty pier" });
      await changeProtectedSetting(request);
    },
    async (request) => {
      const status = await tool(request, "git_status");
      assert.match(JSON.stringify(status.content), /characters\/mara.md/);
      const diff = await tool(request, "git_diff", { path: "characters/mara.md" });
      assert.match(JSON.stringify(diff.content), /misty pier/);
      await passReview(request);
    },
    complete,
  ) });
  t.after(() => engine.close());
  const paused = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.equal(paused.pendingAuthorPrompt?.kind, "protected_canon_approval");
  assert.ok(paused.draftSha);
  const targetStoryRoot = join(forkBase, "fork", "story");
  const forkEngine = new StoryEngine({ ...f, roles, runtime: scripted(complete) });
  t.after(() => forkEngine.close());
  const fork = await forkEngine.forkThread({
    ownerId: turn.ownerId, sourceThreadId: turn.threadId, targetThreadId: "nested-fork", targetStoryRoot,
  });
  assert.equal(fork.storyRoot, targetStoryRoot);
  assert.equal(fork.inspection.status, "paused");
  const sourceSnapshot = await engine.graph.getState({ configurable: { thread_id: JSON.stringify([turn.ownerId, turn.threadId]) } });
  const forkSnapshot = await forkEngine.graph.getState({ configurable: { thread_id: JSON.stringify([turn.ownerId, "nested-fork"]) } });
  const sourceInterrupts = sourceSnapshot.tasks.flatMap((task) => task.interrupts);
  assert.ok(sourceInterrupts.length > 0, "Expected persisted LangGraph approval interrupt");
  assert.deepEqual(forkSnapshot.tasks.flatMap((task) => task.interrupts), sourceInterrupts);
  assert.equal(await readFile(join(forkBase, "fork", "README.md"), "utf8"), "Outside Story\n");
  await forkEngine.resumeTurn({
    ownerId: turn.ownerId, threadId: "nested-fork",
    response: { kind: "protected_canon_approval", decision: "reject", draftSha: paused.draftSha, feedback: "Keep harbor protected." },
  });
  assert.match(await readFile(join(targetStoryRoot, "characters/mara.md"), "utf8"), /harbr/);
  await writeFile(join(f.storyRoot, "characters/crash.md"), "Crash edit\n");
  await writeFile(join(f.repoRoot, "README.md"), "Unrelated staged edit\n");
  f.git("add", "README.md");
  const response = { kind: "protected_canon_approval", decision: "approve", draftSha: paused.draftSha } as const;
  await assert.rejects(engine.resumeTurn({ ...turn, response }), /outside the Story/i);
  assert.equal(f.git("show", ":README.md"), "Unrelated staged edit");
  assert.equal(await readFile(join(f.storyRoot, "characters/crash.md"), "utf8"), "Crash edit\n");
  f.git("restore", "--staged", "--worktree", "README.md");
  const done = await engine.resumeTurn(turn);
  assert.equal(done.pendingAuthorPrompt, null);
  assert.ok(done.rescueRef);
  assert.equal(f.git("show", `${done.rescueRef}:story/characters/crash.md`), "Crash edit");
  assert.equal(f.git("show", "HEAD:README.md"), "Outside Story");
  assert.equal(f.git("diff", "--name-only", f.base, "HEAD", "--", "README.md"), "");
  assert.equal(f.git("status", "--porcelain"), "");
});

// Upgrade contract: a historical checkpoint with three pending Send tasks
// must re-run every lens against the fork, not the source Thread/worktree.
test("fork checkpoint compatibility replays parallel Editorial lenses against the forked Story", async (t) => {
  const f = await fixture(t);
  const path = "characters/mara.md";
  const source = new StoryEngine({ ...f, roles, runtime: scripted(
    dispatch("Final review", undefined, "final"),
    async (request) => { await tool(request, "edit", { path, oldText: "harbr", newText: "original draft" }); },
    passReview, passReview, passReview, complete,
  ) });
  t.after(() => source.close());
  const completed = await source.startTurn({ ...turn, storyRoot: f.storyRoot });
  const inspection = await source.inspectThread(turn);
  const checkpoint = inspection?.checkpoints.find((cp) =>
    cp.next.length === 3 && cp.next.every((node) => node === "independent_review"));
  assert.ok(checkpoint, "Expected the historical parallel Send checkpoint");
  assert.ok(checkpoint.draftSha);
  const forkBase = await mkdtemp(join(tmpdir(), "studio-parallel-fork-"));
  t.after(() => rm(forkBase, { recursive: true, force: true }));
  const targetStoryRoot = join(forkBase, "fork");
  const lensNames = new Set<string>();
  const reviewer = async (request: PiRunRequest) => {
    const lens = /Lens: ([^.]+)\./.exec(request.prompt)?.[1];
    assert.ok(lens);
    lensNames.add(lens);
    assert.equal(request.threadId, "parallel-fork");
    const diff = await tool(request, "git_diff", { path });
    assert.match(JSON.stringify(diff.content), /original draft/);
    await passReview(request);
  };
  const forkEngine = new StoryEngine({ ...f, roles, runtime: scripted(reviewer, reviewer, reviewer, complete) });
  t.after(() => forkEngine.close());
  const fork = await forkEngine.forkThread({
    ownerId: turn.ownerId, sourceThreadId: turn.threadId, targetThreadId: "parallel-fork",
    targetStoryRoot, checkpointId: checkpoint.checkpointId,
  });
  assert.equal(fork.inspection.next.length, 3);
  // A source-only modification makes incorrect Send rebinding observable.
  await writeFile(join(f.storyRoot, path), mara.replace("harbr", "source-only edit"));
  const result = await forkEngine.resumeTurn({ ownerId: turn.ownerId, threadId: "parallel-fork" });
  assert.equal(lensNames.size, 3);
  assert.equal(result.commitSha, checkpoint.draftSha);
  assert.equal(f.git("rev-parse", "HEAD"), completed.commitSha);
  assert.match(await readFile(join(f.storyRoot, path), "utf8"), /source-only edit/);
  assert.match(await readFile(join(targetStoryRoot, path), "utf8"), /original draft/);
});

for (const backend of ["MemorySaver", "SqliteSaver", "PostgresSaver"] as const) {
  test(`injected ${backend} preserves a paused Thread and forks its checkpoint`, {
    skip: backend === "PostgresSaver" && !process.env.DATABASE_URL ? "DATABASE_URL not configured" : false,
  }, async (t) => {
    const { MemorySaver } = await import("@langchain/langgraph");
    const { SqliteSaver } = await import("@langchain/langgraph-checkpoint-sqlite");
    const { PostgresSaver } = await import("@langchain/langgraph-checkpoint-postgres");
    const { randomUUID } = await import("node:crypto");
    const f = await fixture(t);
    const thread = { ...turn, threadId: `checkpointer-${randomUUID()}` };
    const targetThreadId = `${thread.threadId}-fork`;
    const checkpointer = backend === "MemorySaver" ? new MemorySaver()
      : backend === "SqliteSaver" ? SqliteSaver.fromConnString(f.checkpointPath)
        : PostgresSaver.fromConnString(process.env.DATABASE_URL!);
    if (checkpointer instanceof SqliteSaver) t.after(() => checkpointer.db.close());
    if (checkpointer instanceof PostgresSaver) {
      t.after(async () => {
        try {
          for (const id of [thread.threadId, targetThreadId]) {
            await checkpointer.deleteThread(JSON.stringify([thread.ownerId, id]));
          }
        } finally { await checkpointer.end(); }
      });
      await checkpointer.setup();
    }
    const events: import("../src/index.js").TurnEvent[] = [];
    const runtime = scripted(dispatch(thread.objective), async (request) => {
      engine.requestPause(thread);
      await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor" });
    });
    const engine = new StoryEngine({ runtime, roles, skillsDir: f.skillsDir, checkpointer,
      onEvent: (event) => { events.push(event); } });
    try {
      const paused = await engine.startTurn({ ...thread, storyRoot: f.storyRoot });
      assert.ok(paused.pendingAuthorPrompt);
      assert.ok(events.some((event) => event.type === "author_prompt_ready" && event.prompt.kind === "turn_pause"));
      assert.equal(events.at(-1)?.type, "turn_settled");
    } finally { engine.close(); }
    const reopened = new StoryEngine({ runtime: scripted(complete), roles, skillsDir: f.skillsDir, checkpointer });
    t.after(() => reopened.close());
    const inspection = await reopened.inspectThread(thread);
    assert.equal(inspection?.status, "paused");
    const fork = await reopened.forkThread({
      ownerId: thread.ownerId, sourceThreadId: thread.threadId, targetThreadId,
      targetStoryRoot: join(dirname(f.storyRoot), "fork"), checkpointId: inspection!.checkpointId!,
    });
    assert.equal(fork.inspection.status, "paused");
    const done = await reopened.resumeTurn({ ownerId: thread.ownerId, threadId: fork.threadId });
    assert.equal(done.pendingAuthorPrompt, null);
    assert.notEqual(done.commitSha, f.base);
    assert.equal((await reopened.inspectThread(thread))?.status, "paused");
  });
}

test("custom async Steering store requeues a failed planner and delivers across engine restarts", async (t) => {
  const f = await fixture(t);
  const path = join(dirname(f.storyRoot), "steering.json");
  await writeFile(path, "[]");
  const { store, read: readEntries } = fileSteeringStore(path, turn);
  const message = "Keep the harbor quiet.";
  let plannerId = "";
  const engine: StoryEngine<typeof store> = new StoryEngine({ ...f, roles, steeringStore: store,
    runtime: scripted(async request => {
      plannerId = request.sessionId;
      await dispatch(turn.objective)(request);
    }, async (request) => {
      const entry = await engine.queueSteering({ ...turn, message });
      assert.equal(entry.status, "pending");
      await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor" });
    }, async (request) => {
      assert.equal(request.sessionId, plannerId);
      assert.match(request.prompt, /Keep the harbor quiet/);
      assert.equal((await readEntries())[0]?.status, "delivered");
      throw new Error("Planner interrupted");
    }),
  });
  try {
    await assert.rejects(engine.startTurn({ ...turn, storyRoot: f.storyRoot }), /Planner interrupted/);
    assert.equal((await readEntries())[0]?.status, "pending");
  } finally { engine.close(); }
  const reopened = new StoryEngine({ ...f, roles, steeringStore: fileSteeringStore(path, turn).store,
    runtime: scripted(async (request) => {
      assert.equal(request.sessionId, plannerId);
      assert.match(request.prompt, /Keep the harbor quiet/);
      await complete(request);
    }),
  });
  t.after(() => reopened.close());
  assert.equal((await reopened.inspectThread(turn))?.pendingSteering[0]?.message, message);
  await reopened.resumeTurn(turn);
  assert.equal((await readEntries())[0]?.status, "delivered");
  assert.deepEqual((await reopened.inspectThread(turn))?.pendingSteering, []);
  assert.equal((await readEntries())[0]?.deliveryId, null);
});

test("injected backend, hierarchical Role profiles and typed events cover a full reviewed Turn", async (t) => {
  const { createLocalWorkspaceBackend, resolveRoleProfile } = await import("../src/index.js");
  type Event = import("../src/index.js").TurnEvent;
  const f = await fixture(t, false, {}, true);
  const events: Event[] = [];
  const steps: string[] = [];
  const nativeSteps: string[] = [];
  const scopes: string[] = [];
  const profiles = {
    default: { model: "test/default", thinking: "medium" },
    author: { model: "test/base" },
    "author:nt-narrative-composition": { model: "openai-codex/gpt-6-luna", thinking: "low" },
    reviewer: { model: "test/reviewer" },
    "reviewer:continuity": { model: "test/continuity" },
  } as const;
  assert.deepEqual(resolveRoleProfile("author:nt-catalog", profiles), profiles.author);
  assert.deepEqual(resolveRoleProfile("planner", profiles), profiles.default);
  let plans = 0;
  const engine = new StoryEngine({
    ...f, roleProfiles: profiles,
    onEvent(event) {
      events.push(event);
      // Payload is detached from execution state; failure is non-fatal.
      if (event.type === "unit_dispatched") {
        (event.unit as { objective: string }).objective = "observer mutation";
        throw new Error("Disconnected listener");
      }
    },
    workspaceBackendFactory: async (context) => {
      assert.equal(context.threadId, turn.threadId);
      assert.equal(context.storyRoot, f.storyRoot);
      steps.push(context.step);
      const backend = await createLocalWorkspaceBackend(context);
      return {
        ...backend,
        async novelteaNarrative(request, options) {
          nativeSteps.push(context.step);
          return backend.novelteaNarrative(request, options);
        },
      };
    },
    runtime: {
      async run(request) {
        scopes.push(request.roleScope!);
        if (request.role === "planner") {
          assert.deepEqual(request.roleConfig, profiles.default);
          assert.equal("boundedSingleStageUnits" in request, false);
          if (plans++ === 0) await dispatch(turn.objective, undefined, "final")(request);
          else await complete(request);
        } else if (request.role === "author") {
          assert.equal(request.roleConfig.model, "openai-codex/gpt-6-luna");
          assert.equal(request.roleConfig.thinking, "low");
          assert.doesNotMatch(request.prompt, /observer mutation/);
          await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor" });
        } else {
          assert.deepEqual(request.roleConfig, request.roleScope === "reviewer:continuity" ? profiles["reviewer:continuity"] : profiles.reviewer);
          await passReview(request);
        }
        return { tokens: 7, costUsd: 1 };
      },
    },
  });
  t.after(() => engine.close());
  const result = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.equal(result.pendingAuthorPrompt, null);
  assert.deepEqual(new Set(steps), new Set(["planner", "author", "validation", "reviewer"]));
  assert.ok(nativeSteps.includes("planner"));
  assert.ok(nativeSteps.includes("validation"));
  assert.ok(scopes.includes("author:nt-narrative-composition"));
  assert.ok(scopes.includes("reviewer:continuity"));
  assert.equal(events[0]?.type, "turn_started");
  assert.deepEqual(events.at(-1), { type: "turn_settled", ownerId: turn.ownerId, threadId: turn.threadId, status: "completed" });
  const draft = events.find((event) => event.type === "draft_snapshotted");
  const commit = events.find((event) => event.type === "checkpoint_committed");
  assert.ok(draft && commit);
  assert.deepEqual(draft.changedPaths, ["characters/mara.md"]);
  assert.deepEqual(commit.changedPaths, ["characters/mara.md"]);
  assert.equal(commit.commitSha, result.commitSha);
  assert.equal(draft.draftSha, commit.commitSha);
  assert.deepEqual(events.filter((event) => event.type === "review_lens_completed").map((event) => event.lens).sort(), ["continuity", "fairness", "voice"]);
  const eventTypes = events.map((event) => event.type);
  const ordered = ["unit_dispatched", "draft_snapshotted", "validation_completed", "review_lens_completed", "review_completed", "checkpoint_committed"] as const;
  assert.deepEqual(ordered.map((type) => eventTypes.indexOf(type)), ordered.map((type) => eventTypes.indexOf(type)).sort((a, b) => a - b));
  assert.ok(ordered.every((type) => eventTypes.includes(type)));
  const usages = events.filter(event => event.type === "usage_updated");
  assert.equal(usages.reduce((sum, event) => sum + event.delta.tokens, 0), result.usage.tokens);
  let runningTokens = 0;
  for (const event of usages) {
    runningTokens += event.delta.tokens;
    assert.equal(event.total.tokens, runningTokens);
  }
  assert.equal(usages.at(-1)?.total.calls, result.usage.calls);
  assert.equal(events.filter((event) => event.type === "node_started").length, events.filter((event) => event.type === "node_completed").length);
});

for (const crashAt of ["planner", "following-author", "settlement"] as const) {
  test(`durable Steering recovers after SIGKILL during ${crashAt}`, async (t) => {
    const f = await fixture(t);
    const path = join(dirname(f.storyRoot), "steering-crash.json");
    await writeFile(path, "[]");
    const { store, read } = fileSteeringStore(path, turn);
    const message = "Rename the harbor to the quay.";
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { StoryEngine } from "./src/index.ts";
      import { fileSteeringStore } from "./test/steering-test-store.ts";
      const { f, path, turn, roles, crashAt, message } = JSON.parse(process.argv[1]);
      const { store, read } = fileSteeringStore(path, turn);
      if (crashAt === "settlement") {
        const settle = store.settleDelivery.bind(store);
        store.settleDelivery = async (key, deliveryId) => {
          if (deliveryId && (await read())[0]?.deliveryId === deliveryId) {
            process.kill(process.pid, "SIGKILL");
          }
          return settle(key, deliveryId);
        };
      }
      let planner = 0, author = 0;
      async function tool(req, name, args = {}) {
        const match = req.tools.find(t => t.name === name);
        assert.ok(match);
        await match.execute("scripted", args, undefined, undefined, {});
      }
      const engine = new StoryEngine({ ...f, roles, steeringStore: store, runtime: {
        async run(req) {
          if (req.role === "planner") {
            if (planner++ === 0) {
              await tool(req, "dispatch_units", { units: [{ objective: "Fix typo", skills: ["nt-narrative-composition"], review: "trivial" }] });
            } else {
              assert.match(req.prompt, /Rename the harbor to the quay/);
              const item = (await read())[0];
              assert.equal(item.status, "delivered");
              assert.ok(item.deliveryId);
              if (crashAt === "planner") process.kill(process.pid, "SIGKILL");
              if (crashAt === "settlement") await tool(req, "complete_turn", { response: "Done." });
              else await tool(req, "dispatch_units", { units: [{ objective: "Rename harbor", skills: ["nt-narrative-composition"], review: "trivial" }] });
            }
          } else if (author++ === 0) {
            await engine.queueSteering({ ...turn, message });
            await tool(req, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor" });
          } else {
            assert.equal(crashAt, "following-author");
            process.kill(process.pid, "SIGKILL");
          }
          return { tokens: 7, costUsd: 1 };
        },
      } });
      await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
      throw new Error("Expected abrupt process termination");
    `, JSON.stringify({ f: { storyRoot: f.storyRoot, skillsDir: f.skillsDir, checkpointPath: f.checkpointPath },
      path, turn, roles, crashAt, message })], {
      cwd: process.cwd(), encoding: "utf8", timeout: 30_000,
    });
    assert.equal(child.signal, "SIGKILL", child.stderr);
    assert.equal(child.status, null);
    const before = (await read())[0]!;
    assert.equal(before.status, "delivered");
    assert.ok(before.deliveryId);
    const edit = async (request: PiRunRequest) => {
      await tool(request, "edit", { path: "characters/mara.md", oldText: "harbor", newText: "quay" });
    };
    const noDuplicate = async (request: PiRunRequest) => {
      assert.doesNotMatch(request.prompt, /Rename the harbor to the quay/);
      await complete(request);
    };
    const runtime = crashAt === "planner"
      ? scripted(async (request) => {
        assert.match(request.prompt, /Rename the harbor to the quay/);
        assert.notEqual((await read())[0]?.deliveryId, before.deliveryId);
        await dispatch("Rename harbor")(request);
      }, edit, noDuplicate)
      : crashAt === "following-author" ? scripted(edit, noDuplicate) : scripted(noDuplicate);
    const reopened = new StoryEngine({ ...f, roles, steeringStore: store, runtime });
    t.after(() => reopened.close());
    assert.equal((await reopened.inspectThread(turn))?.status, crashAt === "settlement" ? "completed" : "interrupted");
    const result = crashAt === "settlement"
      ? await reopened.startTurn({ ...turn, storyRoot: f.storyRoot, objective: "New independent Turn" })
      : await reopened.resumeTurn(turn);
    assert.equal(result.pendingAuthorPrompt, null);
    assert.match(f.git("show", `${result.commitSha}:characters/mara.md`),
      crashAt === "settlement" ? /Mara watches the harbor/ : /Mara watches the quay/);
    assert.deepEqual(await read(), [{ ...before, deliveryId: null }]);
    assert.deepEqual((await reopened.inspectThread(turn))?.pendingSteering, []);
  });
}

for (const outcome of ["success", "error", "abort"] as const) {
  test(`author step disposes its backend once before snapshot or on ${outcome}`, async t => {
    const { createLocalWorkspaceBackend } = await import("../src/index.js");
    const f = await fixture(t);
    let disposeCount = 0;
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    let snapshotObserved = false;
    const engine = new StoryEngine({
      ...f, roles,
      workspaceBackendFactory: async context => {
        const backend = await createLocalWorkspaceBackend(context);
        return context.step === "author" ? { ...backend, async dispose() {
          disposeCount++;
          assert.equal(f.git("for-each-ref", "--format=%(objectname)", "refs/noveltea/drafts"), "");
          // Simulate a sandbox flushing its last writes while being torn down.
          if (outcome === "success") await backend.edit({ path: "characters/mara.md", oldText: "harbr", newText: "harbor" });
        } } : backend;
      },
      onEvent(event) {
        if (event.type === "draft_snapshotted") snapshotObserved = disposeCount === 1;
      },
      runtime: scripted(dispatch(turn.objective), async request => {
        started();
        if (outcome === "error") throw new Error("writer failure");
        if (outcome === "abort") {
          if (!request.signal.aborted) await new Promise<void>(resolve => request.signal.addEventListener("abort", () => resolve(), { once: true }));
          request.signal.throwIfAborted();
        }
      }, complete),
    });
    t.after(() => engine.close());
    const running = engine.startTurn({ ...turn, storyRoot: f.storyRoot });
    if (outcome === "error") await assert.rejects(running, /writer failure/);
    else {
      if (outcome === "abort") { await ready; await engine.cancelTurn(turn); }
      await running;
    }
    assert.equal(disposeCount, 1);
    assert.equal(snapshotObserved, outcome === "success");
    if (outcome === "success") assert.match(f.git("show", "HEAD:characters/mara.md"), /harbor/);
  });
}

test("planner retains one session across Work units, delivering only new author exchanges and progress", async (t) => {
  const f = await fixture(t);
  let plannerId = "";
  const runtime = scripted(
    async request => {
      plannerId = request.sessionId;
      assert.match(request.prompt, /Objective: Fix the harbor typo/);
      await tool(request, "ask_author", { questions: [{ id: "q", prompt: "Which name?", allowFreeText: true }] });
    },
    async request => {
      assert.equal(request.sessionId, plannerId);
      assert.match(request.prompt, /Galewatch/);
      await tool(request, "dispatch_units", { units: [
        { objective: "Correct spelling", skills: ["nt-catalog"], review: "trivial" },
        { objective: "Unchanged future plan sentinel", skills: ["nt-catalog"], review: "trivial" },
      ] });
    },
    async request => {
      assert.notEqual(request.sessionId, plannerId);
      await tool(request, "edit", { path: "characters/mara.md", oldText: "harbr", newText: "harbor" });
    },
    async request => {
      assert.equal(request.sessionId, plannerId);
      assert.match(request.prompt, /Correct spelling/);
      assert.match(request.prompt, /characters\/mara\.md/);
      assert.doesNotMatch(request.prompt, /Galewatch|Unchanged future plan sentinel|Objective: Fix the harbor typo/);
      await dispatch("Finish the name")(request);
    },
    async request => {
      await tool(request, "edit", { path: "characters/mara.md", oldText: "harbor", newText: "Galewatch" });
    },
    async request => {
      assert.equal(request.sessionId, plannerId);
      assert.match(request.prompt, /Finish the name/);
      assert.doesNotMatch(request.prompt, /Correct spelling|Galewatch/);
      await complete(request);
    },
  );
  const engine = new StoryEngine({ ...f, runtime, roles });
  const paused = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  assert.equal(paused.plannerSessionId, plannerId);
  engine.close();
  const reopened = new StoryEngine({ ...f, runtime, roles });
  t.after(() => reopened.close());
  const done = await reopened.resumeTurn({ ...turn, response: { kind: "question_set", answers: [{ kind: "free_text", questionId: "q", text: "Galewatch" }] } });
  assert.equal(done.plannerSessionId, plannerId);
  assert.equal(done.plan.length, 2);
});

test("Thread forks and new Turns start a fresh planner with full context, leaving the source session intact", async (t) => {
  const f = await fixture(t);
  let sourceSession = "";
  let forkSession = "";
  const runtime = scripted(
    async request => {
      sourceSession = request.sessionId;
      await tool(request, "ask_author", { questions: [{ id: "name", prompt: "Which name?", allowFreeText: true }] });
    },
    async request => {
      assert.notEqual(request.sessionId, sourceSession);
      forkSession = request.sessionId;
      assert.match(request.prompt, /Objective: Fix the harbor typo/);
      assert.match(request.prompt, /Fork name/);
      await complete(request);
    },
    async request => {
      assert.equal(request.sessionId, sourceSession);
      assert.match(request.prompt, /Source name/);
      assert.doesNotMatch(request.prompt, /Fork name|Objective: Fix the harbor typo/);
      await complete(request);
    },
    async request => {
      assert.notEqual(request.sessionId, sourceSession);
      assert.notEqual(request.sessionId, forkSession);
      assert.match(request.prompt, /Objective: New Turn objective/);
      assert.doesNotMatch(request.prompt, /Source name|Fork name/);
      await complete(request);
    },
  );
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  const paused = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  const fork = await engine.forkThread({
    ownerId: turn.ownerId, sourceThreadId: turn.threadId, targetThreadId: "planner-fork",
    targetStoryRoot: join(dirname(f.storyRoot), "planner-fork"),
  });
  const forkState = await engine.graph.getState({ configurable: { thread_id: JSON.stringify([turn.ownerId, fork.threadId]) } });
  assert.equal(forkState.values.plannerSessionId, null);
  assert.equal(forkState.values.plannerContext, null);
  const answer = (text: string): QuestionSetResponseInput => ({
    kind: "question_set", answers: [{ kind: "free_text", questionId: "name", text }],
  });
  const forkDone = await engine.resumeTurn({ ownerId: turn.ownerId, threadId: fork.threadId, response: answer("Fork name") });
  assert.equal(forkDone.plannerSessionId, forkSession);
  const sourceDone = await engine.resumeTurn({ ...turn, response: answer("Source name") });
  assert.equal(sourceDone.plannerSessionId, paused.plannerSessionId);
  const next = await engine.startTurn({ ...turn, objective: "New Turn objective", storyRoot: f.storyRoot });
  assert.notEqual(next.plannerSessionId, paused.plannerSessionId);
});

test("changing selected planner methodology invalidates the warm session and reconstructs the full Turn context", async (t) => {
  const f = await fixture(t);
  const ask = (id: string) => (request: PiRunRequest) => tool(request, "ask_author", {
    questions: [{ id, prompt: "What should happen?", allowFreeText: true }],
  });
  const answer = (id: string, text: string): QuestionSetResponseInput => ({
    kind: "question_set", answers: [{ kind: "free_text", questionId: id, text }],
  });
  let initialSession = "";
  const runtime = scripted(
    async request => { initialSession = request.sessionId; await ask("first")(request); },
    async request => {
      assert.equal(request.sessionId, initialSession);
      assert.match(request.prompt, /First answer/);
      await ask("second")(request);
    },
    async request => {
      assert.notEqual(request.sessionId, initialSession);
      assert.match(request.prompt, /Objective: Fix the harbor typo/);
      assert.match(request.prompt, /First answer/);
      assert.match(request.prompt, /Second answer/);
      assert.match(request.plannerBoundary?.systemAddendum ?? "", /Revised methodology/);
      assert.equal(request.plannerBoundary?.previousId, null);
      await complete(request);
    },
  );
  const engine = new StoryEngine({ ...f, runtime, roles });
  const first = await engine.startTurn({ ...turn, storyRoot: f.storyRoot });
  // An unselected skill revision does not invalidate the planner.
  await writeFile(join(f.skillsDir, "nt-event-design", "SKILL.md"), "# Unselected revision");
  const second = await engine.resumeTurn({ ...turn, response: answer("first", "First answer") });
  assert.equal(second.plannerSessionId, first.plannerSessionId);
  engine.close();
  await writeFile(join(f.skillsDir, "nt-catalog", "SKILL.md"), "# Revised methodology");
  const reopened = new StoryEngine({ ...f, runtime, roles });
  t.after(() => reopened.close());
  const done = await reopened.resumeTurn({ ...turn, response: answer("second", "Second answer") });
  assert.notEqual(done.plannerSessionId, first.plannerSessionId);
  assert.notEqual(done.plannerContext?.fingerprint, first.plannerContext?.fingerprint);
});

test("a budget pause during a methodology reset cannot revive the invalidated planner", async (t) => {
  const f = await fixture(t);
  const skillPath = join(f.skillsDir, "nt-catalog", "SKILL.md");
  const original = await readFile(skillPath, "utf8");
  let initialSession = "";
  const runtime = scripted(async request => {
    initialSession = request.sessionId;
    await tool(request, "ask_author", {
      questions: [{ id: "first", prompt: "What should happen?", allowFreeText: true }],
    });
  }, async request => {
    assert.notEqual(request.sessionId, initialSession);
    assert.equal(request.plannerBoundary?.previousId, null);
    return { tokens: 7, costUsd: 1, stoppedForBudget: "model_calls" };
  }, async request => {
    assert.notEqual(request.sessionId, initialSession);
    assert.equal(request.plannerBoundary?.previousId, null);
    assert.match(request.prompt, /Objective: Fix the harbor typo/);
    assert.match(request.prompt, /First answer/);
    await complete(request);
  });
  const engine = new StoryEngine({ ...f, runtime, roles });
  t.after(() => engine.close());
  await engine.startTurn({ ...turn, storyRoot: f.storyRoot, budget: { maxModelCalls: 2 } });
  await writeFile(skillPath, "# Revised methodology");
  const paused = await engine.resumeTurn({ ...turn, response: {
    kind: "question_set", answers: [{ kind: "free_text", questionId: "first", text: "First answer" }],
  } });
  assert.equal(paused.plannerSessionId, null);
  assert.equal(paused.plannerContext, null);
  assert.equal(paused.pendingAuthorPrompt?.kind, "turn_pause");
  await writeFile(skillPath, original);
  const completed = await engine.resumeTurn({
    ...turn, response: { kind: "continue", budget: { maxModelCalls: 5 } },
  });
  assert.equal(completed.pendingAuthorPrompt, null);
  assert.notEqual(completed.plannerSessionId, initialSession);
});
