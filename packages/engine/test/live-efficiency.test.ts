import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { StoryEngine, createPiRuntimeProvider, runNovelteaNarrative, createLocalWorkspaceBackend, createPiWorkspaceTools, resolveInstalledSkills,
  type PiRuntimeProvider, type TurnEvent, type TurnState, type ReviewFeedback, type QuestionAnswer, type FoundationApprovalPrompt } from "../src/index.js";
import { aggregateTranscripts, phases, readTranscripts, type ComparableScorecard } from "./benchmark-scorecard.js";

import { createSubmitReviewTool, FINAL_REVIEW_LENSES, REVIEW_PROCEDURES, type ReviewLens } from "../src/editorial-review.js";
import { buildRoleMethodology } from "../src/pi-methodology.js";

const enabled = process.env.NT_LIVE_TEST === "1";
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const outputRoot = resolve(process.env.NT_BENCHMARK_DIR ?? join(repoRoot, ".local/efficiency"));
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const provider = process.env.NT_LIVE_PROVIDER ?? "openai-codex";
const phase = process.env.NT_BENCHMARK_PHASE;
const skillsDir = process.env.NOVELTEA_SKILLS_DIR ?? process.env.NT_SKILLS_DIR ?? join(homedir(), "dev/noveltea-skills/skills");
const binary = process.env.NOVELTEA_BINARY ?? "noveltea";
const scenarios = [
  { scenario: "focused", model: "gpt-6-luna", thinking: "high", mode: "collaborative",
    pin: "d6fb90d5424f325932923dc3cd6d23e0dc7e07e2",
    objective: "Added a conversation that happens between two characters." },
  { scenario: "final-review", model: "gpt-6.2-sol", thinking: "medium", mode: "autonomous",
    pin: "c3157355b9d88de5164789661b5ab354e607323e",
    objective: "Independently perform the final holistic Editorial review of this complete Story. Dispatch a read-only final review first, then make only focused repairs for any reported blockers. Preserve Protected canon and all existing playable routes." },
  ...(["gpt-6-luna", "gpt-6.2-sol"] as const).flatMap(model =>
    (["collaborative", "autonomous"] as const).map(mode => ({
      scenario: "discovery", model, thinking: model === "gpt-6-luna" ? "high" as const : "medium" as const, mode,
      pin: null, objective: "I want a new sci-fi psychological thriller story",
    }))),
] as const;
const responseScenarios = scenarios.filter(config => config.scenario === "discovery").map(config => ({
  ...config, scenario: "discovery-response" as const,
  objective: config.objective + ". For this Turn, establish only the Creative Direction; do not develop downstream Work units.",
}));

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
// Snapshot revision provenance before any live work; a concurrent commit must not relabel a run.
const studioRevision = enabled ? git(repoRoot, "rev-parse", "HEAD") : null;
const skillsRevision = enabled ? git(skillsDir, "rev-parse", "HEAD") : null;

function containsPin(repo: string, pin: string): boolean {
  try { return git(repo, "rev-parse", "--verify", pin + "^{commit}") === pin; }
  catch { return false; }
}
async function locateFixture(pin: string, explicit: string | undefined): Promise<string> {
  if (explicit) {
    assert.ok(containsPin(explicit, pin), `Fixture repository ${explicit} does not contain ${pin}`);
    return resolve(explicit);
  }
  const root = process.env.NT_BENCHMARK_FIXTURE_ROOT ??
    join(homedir(), "dev/noveltea-studio/apps/web/.local/studio-git");
  for (const kind of ["managed", "remotes"]) {
    const dir = join(root, kind);
    if (!existsSync(dir)) continue;
    for (const owner of await readdir(dir)) {
      for (const id of await readdir(join(dir, owner))) {
        const repo = join(dir, owner, id, "repo");
        if (containsPin(repo, pin)) return repo;
      }
    }
  }
  throw new Error(`Missing pinned fixture ${pin}; set NT_BENCHMARK_FOCUSED_REPO or NT_BENCHMARK_REVIEW_REPO to a local Git repository containing it.`);
}

async function prepareStory(workRoot: string, pin: string | null, source?: string) {
  const repo = join(workRoot, "repo");
  if (pin) {
    // Local clone copies all objects (including unadvertised historical objects), not the index or working files.
    git(workRoot, "clone", "--local", "--no-hardlinks", "--no-checkout", source!, repo);
    git(repo, "checkout", "-qb", "benchmark", pin);
    git(repo, "remote", "remove", "origin");
  } else {
    await mkdir(join(repo, "story"), { recursive: true });
    git(repo, "init", "-qb", "benchmark");
    await writeFile(join(repo, "story/.gitkeep"), "");
    git(repo, "add", "-A");
    // Stable empty baseline SHA across machines and phases.
    execFileSync("git", ["-c", "user.name=Studio Benchmark", "-c", "user.email=benchmark@noveltea.local",
      "-c", "commit.gpgsign=false", "commit", "-qm", "Empty Story benchmark baseline"], {
      cwd: repo, env: { ...process.env, GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" },
    });
  }
  git(repo, "config", "user.name", "Studio Benchmark");
  git(repo, "config", "user.email", "benchmark@noveltea.local");
  git(repo, "config", "commit.gpgsign", "false");
  const baseSha = git(repo, "rev-parse", "HEAD");
  if (pin) assert.equal(baseSha, pin);
  return { repo, storyRoot: join(repo, "story"), baseSha };
}

async function validation(storyRoot: string, baseSha: string) {
  const result = await runNovelteaNarrative({ subcommand: "validate", args: ["--base", baseSha, "--readiness"] },
    { storyRoot, binary, maxOutputBytes: 4 * 1024 * 1024 });
  assert.ok(!result.truncated && [0, 1].includes(result.exitCode), "Native validation failed: " + result.output);
  const report = JSON.parse(result.stdout);
  return { exitCode: result.exitCode, diagnostics: report.diagnostics, summary: report.summary };
}

for (const config of [...scenarios, ...responseScenarios]) {
  const label = `${config.scenario}-${config.model}-${config.mode}`;
  test(`fixed revision benchmark: ${label}`, { skip: !enabled || (config.scenario === "discovery-response" && phase !== "phase3"), timeout: 45 * 60_000 }, async (t) => {
    assert.ok(phase && (phases as readonly string[]).includes(phase), "Set NT_BENCHMARK_PHASE=baseline|phase1|phase2|phase3");
    const model = `${provider}/${config.model}`;
    const runDir = join(outputRoot, phase, runId);
    await mkdir(runDir, { recursive: true });
    const workRoot = await mkdtemp(join(tmpdir(), "nt-efficiency-"));
    t.after(() => rm(workRoot, { recursive: true, force: true }));
    const sessionsDir = join(workRoot, "pi-sessions");
    await mkdir(sessionsDir);
    const events: TurnEvent[] = [];
    const runtime = createPiRuntimeProvider({ sessionsDir, defaultProvider: provider, defaultModel: model, defaultThinking: config.thinking });
    let calls = 0;
    const observer: PiRuntimeProvider = { async run(request) {
      const result = await runtime.run(request);
      calls += result.calls ?? 1;
      return result;
    }};
    let fixture: Awaited<ReturnType<typeof prepareStory>> | undefined;
    let engine: StoryEngine | undefined;
    let state: TurnState | undefined;
    let activeWallTimeMs = 0;
    let passed = false;
    let error: string | undefined;
    let quality: Awaited<ReturnType<typeof validation>> | undefined;
    let initialQuality: typeof quality;
    let diff: object | undefined;
    let discoveryEvidence: object | undefined;
    const startedAt = new Date().toISOString();
    const roles = { default: { model, thinking: config.thinking } };
    try {
      const source = config.pin ? await locateFixture(config.pin, config.scenario === "focused"
        ? process.env.NT_BENCHMARK_FOCUSED_REPO : process.env.NT_BENCHMARK_REVIEW_REPO) : undefined;
      fixture = await prepareStory(workRoot, config.pin, source);
      if (config.pin) {
        assert.match(git(fixture.repo, "grep", "-n", "user-protected", config.pin, "--", "story"), /user-protected/);
        initialQuality = await validation(fixture.storyRoot, fixture.baseSha);
      }
      engine = new StoryEngine({ runtime: observer, checkpointPath: join(workRoot, "turn.sqlite"),
        roleProfiles: roles, skillsDir, novelteaBinary: binary, tracing: { enabled: false }, onEvent: event => events.push(event) });
      const key = { ownerId: "efficiency-benchmark", threadId: "benchmark" };
      async function timed<T>(invoke: () => Promise<T>): Promise<T> {
        const t0 = performance.now();
        try { return await invoke(); }
        finally { activeWallTimeMs += Math.round(performance.now() - t0); }
      }
      state = await timed(() => engine!.startTurn({ ...key, storyRoot: fixture!.storyRoot,
        objective: config.objective, mode: config.mode, requireFoundationApproval: true,
        budget: { maxWallTimeMs: 40 * 60_000 } }));
      // Replay the historical edit's author direction without relying on model-generated question IDs.
      // Never approve Protected canon or Foundation changes in a benchmark.
      if (config.scenario === "focused") {
        while (state.pendingAuthorPrompt?.kind === "question_set") {
          state = await timed(() => engine!.resumeTurn({ ...key, response: {
            kind: "question_set", answers: [], delegateRemaining: true, delegateFoundationApproval: false,
            note: "Keep the existing premise, tone, one-archive setting, Nia as sole protagonist, both investigation paths and all Protected canon. Add Mara as a supporting archive colleague and a brief Nia–Mara conversation before the existing choice. Delegate the remaining creative details.",
          } }));
        }
      }
      assert.equal(state.cancelled, false);
      const { repo, baseSha, storyRoot } = fixture;
      const finalSha = git(repo, "rev-parse", "HEAD");
      if (config.scenario === "discovery-response") {
        const prompt = state.pendingAuthorPrompt;
        assert.equal(prompt?.kind, "question_set");
        assert.ok(prompt.questions.every(q => q.options.every(o => !/^(recommend\b|delegate\b|decide for me\b|(?:describe|specify) another\b)/i.test(o.label.trim()))),
          "Question options must not duplicate Studio delegation");
        const explicit = prompt.questions.find(q => q.allowFreeText) ?? prompt.questions.find(q => q.options.length);
        const delegated = prompt.questions.find(q => q.id !== explicit?.id && q.allowDelegation);
        assert.ok(explicit && delegated && prompt.questions.length >= 3,
          "Need distinct explicit, delegated and skipped questions for this replay");
        const answers: QuestionAnswer[] = [
          explicit.allowFreeText
            ? { kind: "free_text", questionId: explicit.id, text: "On a sealed research station, a communications technician finds two conflicting copies of their own distress call and must establish which is real before lockdown. Make the mystery fair, with a resolution supported by evidence." }
            : { kind: "option", questionId: explicit.id, optionId: explicit.options[0]!.id },
          { kind: "delegate", questionId: delegated.id },
        ];
        const delegateFoundationApproval = config.mode === "autonomous";
        const response = { kind: "question_set" as const, answers, delegateRemaining: false, delegateFoundationApproval,
          note: "Leave the unanswered questions skipped; do not interpret them as delegation. Establish only the Creative Direction for this Turn." };
        state = await timed(() => engine!.resumeTurn({ ...key, response }));
        assert.deepEqual(state.authorResponses[0]?.response, response);
        discoveryEvidence = { prompt, response, nextPrompt: state.pendingAuthorPrompt };
        if (!delegateFoundationApproval) {
          assert.equal(state.pendingAuthorPrompt?.kind, "foundation_approval", "Expected dedicated Foundation approval");
          const approvedProposals = new Set<string>();
          while (state.pendingAuthorPrompt?.kind === "foundation_approval") {
            const approval: FoundationApprovalPrompt = state.pendingAuthorPrompt;
            // A substantive Editorial repair legitimately requires consent to the new proposal.
            // Never blindly approve an identical proposal or a Protected canon change.
            const proposal = JSON.stringify([approval.foundationId, approval.direction, approval.decisions]);
            assert.ok(!approvedProposals.has(proposal), "Foundation approval repeated without a change to the proposal");
            approvedProposals.add(proposal);
            assert.equal(approval?.kind, "foundation_approval", "Expected dedicated Foundation approval");
            assert.equal(git(repo, "rev-parse", "HEAD"), baseSha, "Foundation must not commit before approval");
            assert.ok(approval.decisions.some(d => d.origin === "agent" && d.authority === "delegated"));
            assert.ok(approval.decisions.some(d => d.origin === "user" && d.authority === "user-protected"));
            state = await timed(() => engine!.resumeTurn({ ...key, response: {
              kind: "foundation_approval", decision: "approve", acceptedDecisionIds: [],
            } }));
          }
        }
        assert.equal(state.pendingAuthorPrompt, null);
        assert.equal(state.cancelled, false);
        assert.notEqual(git(repo, "rev-parse", "HEAD"), baseSha);
        assert.equal(git(repo, "status", "--porcelain"), "");
        quality = await validation(storyRoot, baseSha);
        assert.equal(quality.exitCode, 0);
        const full = await runNovelteaNarrative({ subcommand: "validate", args: ["--full"] }, { storyRoot, binary });
        assert.equal(full.exitCode, 0);
        assert.equal(full.truncated, false);
        const records = JSON.parse(full.stdout).catalog.records as { metadata: { type: string; status: string; decisions: { origin: string; authority: string }[] } }[];
        const directions = records.filter(r => r.metadata.type === "creative-direction");
        assert.equal(directions.length, 1);
        const direction = directions[0]!;
        assert.ok(direction.metadata.decisions.some(d => d.origin === "agent" && d.authority === "delegated"));
        assert.ok(direction.metadata.decisions.some(d => d.origin === "user" && d.authority === "user-protected"));
        if (!delegateFoundationApproval) assert.equal(direction.metadata.status, "approved");
        assert.equal(events.some(e => e.type === "author_prompt_ready" && e.prompt.kind === "protected_canon_approval"), false);
        if (delegateFoundationApproval) assert.equal(events.some(e => e.type === "author_prompt_ready" && e.prompt.kind === "foundation_approval"), false);
        discoveryEvidence = { ...discoveryEvidence, direction: direction.metadata, completedResponses: state.authorResponses };
      } else if (config.scenario === "discovery") {
        assert.equal(state.pendingAuthorPrompt?.kind, "question_set", "Underspecified Baseline discovery must pause for questions in both modes");
        assert.equal(finalSha, baseSha, "Discovery must not commit before initial author direction");
      } else {
        assert.equal(state.pendingAuthorPrompt, null, "Benchmark unexpectedly paused; no Protected canon approval is granted");
        assert.equal(git(repo, "status", "--porcelain"), "");
        quality = await validation(storyRoot, baseSha);
        assert.equal(quality.exitCode, 0);
        assert.equal(quality.summary.protection.status, "checked");
        assert.equal(quality.summary.protection.base, baseSha);
        assert.equal(quality.summary.authorization.status, "unchanged");
        assert.equal(quality.summary.protection.findings.length, 0);
        if (config.scenario === "focused") assert.notEqual(finalSha, baseSha, "Focused edit must produce a committed change");
        else {
          const first = events.find(event => event.type === "unit_dispatched");
          assert.ok(first?.type === "unit_dispatched" && first.unit.review === "final" && first.unit.reviewOnly,
            "Final review must begin with a read-only final Work unit");
          const rounds = events.filter(event => event.type === "review_completed");
          assert.ok(rounds.length, "Expected independent Editorial review");
          assert.ok(rounds.at(-1)?.feedback.every(review => review.verdict === "pass"), "Final Editorial review did not pass");
          if (rounds[0]!.feedback.some(review => review.blockers.length)) {
            assert.ok(rounds.length > 1 && finalSha !== baseSha, "Reported blockers require committed repair and re-review");
          }
        }
      }
      passed = true;
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
      throw cause;
    } finally {
      engine?.close();
      if (fixture) {
        const { repo, baseSha } = fixture;
        const finalSha = git(repo, "rev-parse", "HEAD");
        diff = { finalSha, commits: git(repo, "log", "--format=%H %s", baseSha + "..HEAD").split("\n").filter(Boolean),
          changedPaths: git(repo, "diff", "--name-status", baseSha, finalSha).split("\n").filter(Boolean),
          numstat: git(repo, "diff", "--numstat", baseSha, finalSha),
          clean: !git(repo, "status", "--porcelain") };
        // Preserve local prose/record evidence before removing the disposable Story clone.
        await writeFile(join(runDir, label + ".diff"), execFileSync("git", ["diff", "--binary", baseSha], { cwd: repo }));
        if (!quality && config.pin && !git(repo, "status", "--porcelain")) {
          try { quality = await validation(fixture.storyRoot, baseSha); } catch { /* preserve original failure */ }
        }
      }
      let metrics = aggregateTranscripts([]);
      let cliFailures: string[] = [];
      let telemetryError: string | undefined;
      try {
        const transcripts = await readTranscripts(sessionsDir);
        metrics = aggregateTranscripts(transcripts);
        cliFailures = transcripts.flatMap(entries => entries.flatMap(entry => {
          const message = entry.message;
          if (message?.toolName !== "noveltea_narrative") return [];
          const output = (message.content ?? []).map(c => c.text ?? "").join("\n");
          return message.isError || /^\s*\{\s*"success"\s*:\s*false/.test(output) || /^noveltea exited with code [1-9]/.test(output)
            ? [output.slice(0, 4000)] : [];
        }));
      }
      catch (cause) { telemetryError = String(cause); }
      const report = {
        schemaVersion: 1, runId, phase, scenario: config.scenario, model, mode: config.mode,
        thinking: config.thinking, objective: config.objective, baseSha: fixture?.baseSha ?? config.pin ?? "unavailable",
        passed: passed && !telemetryError && metrics.modelCalls > 0 &&
          (phase !== "phase3" || (metrics.postControlCalls === 0 && metrics.cliErrors === 0)), error, telemetryError, startedAt, activeWallTimeMs,
        metrics, cliFailures, runtimeReportedCalls: calls, engineUsage: state?.usage, studioRevision, skillsRevision,
        cliVersion: (() => { try { return execFileSync(binary, ["--version"], { encoding: "utf8" }).trim(); } catch { return null; } })(),
        diff, initialQuality, quality,
        protectedCanon: quality?.summary?.protection ?? (config.pin ? null : { status: "not-applicable-empty-baseline" }),
        discoveryEvidence,
        pendingAuthorPrompt: state?.pendingAuthorPrompt, authorResponses: state?.authorResponses,
        reviews: events.filter(event => event.type === "review_completed" || event.type === "review_lens_completed"),
        units: events.filter(event => event.type === "unit_dispatched").map(event => event.unit),
      } satisfies ComparableScorecard & Record<string, unknown>;
      const path = join(runDir, label + ".json");
      await writeFile(path, JSON.stringify(report, null, 2) + "\n");
      console.log(`[efficiency] ${label} passed=${report.passed} scorecard=${path}`);
      if (passed) {
        assert.ifError(telemetryError);
        assert.ok(metrics.modelCalls > 0, "Expected persisted Pi transcript usage");
        if (phase === "phase3") {
          assert.equal(metrics.postControlCalls, 0);
          assert.equal(metrics.cliErrors, 0);
        }
      }
    }
  });
}

// This is deliberately a test-only comparison, not a configurable production review depth.
// Both arms receive the same pinned snapshot, objective, model, tools and skill methodology.
test("phase3 controlled holistic versus three-lens final review", {
  skip: !enabled || phase !== "phase3", timeout: 45 * 60_000,
}, async t => {
  const config = scenarios.find(s => s.scenario === "final-review")!;
  assert.ok(config.pin);
  const source = await locateFixture(config.pin, process.env.NT_BENCHMARK_REVIEW_REPO);
  const workRoot = await mkdtemp(join(tmpdir(), "nt-review-experiment-"));
  t.after(() => rm(workRoot, { recursive: true, force: true }));
  const { repo, storyRoot, baseSha } = await prepareStory(workRoot, config.pin, source);
  const inventory = await resolveInstalledSkills({ skillsDir });
  const skills = [inventory.get("nt-catalog"), inventory.get("nt-narrative-review")];
  const workspace = await createLocalWorkspaceBackend({ storyRoot, installedSkills: inventory, novelteaBinary: binary });
  const model = `${provider}/${config.model}`;
  const prompt = `Review the entire Story independently using nt-narrative-review.
Turn objective: ${config.objective}
Authoritative target Git SHA: ${baseSha}.
Use noveltea_narrative context --kind review for whole-Story context.
Inspect actual authored prose and evidence required by the assigned procedure. Cite specific record IDs or paths and explain defects. Submit exactly one verdict with submit_review, with structured blockers and empty dispositions for this initial review. Reserve blockers for defects that must be fixed; put optional improvements in suggestions.`;
  const arms = [];
  for (const [name, lenses] of [
    ["holistic", [null]],
    ["specialized", Object.entries(FINAL_REVIEW_LENSES)],
  ] as const) {
    const armRoot = join(workRoot, name);
    await mkdir(armRoot);
    const runtime = createPiRuntimeProvider({ sessionsDir: armRoot, defaultProvider: provider, defaultModel: model, defaultThinking: config.thinking });
    const start = performance.now();
    const results = await Promise.all(lenses.map(async lens => {
      const reviews: ReviewFeedback[] = [];
      const id = randomUUID();
      const lensName = lens?.[0] ?? "holistic";
      try {
        const usage = await runtime.run({
          ownerId: "review-experiment", threadId: lensName, role: "reviewer",
          sessionId: id, roleConfig: { model, thinking: config.thinking }, skills,
          methodology: await buildRoleMethodology("reviewer", skills, lens ? REVIEW_PROCEDURES[lens[0] as ReviewLens] : undefined),
          extensions: [], remainingBudget: { maxWallTimeMs: 15 * 60_000 },
          signal: AbortSignal.timeout(15 * 60_000),
          tools: [...createPiWorkspaceTools(workspace, { profile: "read-only", gitDiffRange: { baseSha, targetSha: baseSha } }),
            createSubmitReviewTool(review => reviews.push(review), { lens: lens ? lens[0] as ReviewLens : undefined, revision: baseSha })],
          prompt: prompt + (lens ? `\nLens: ${lens[1]}. Use only your preloaded procedure; report significant incidental defects without repeating other lenses.` : "\nCover continuity, branch knowledge, clue/choice/puzzle fairness, voice, pacing and setting together."),
        });
        return { lens: lensName, usage, reviews, passed: reviews.length === 1 && !usage.stoppedForBudget };
      } catch (cause) {
        return { lens: lensName, reviews, passed: false, error: String(cause) };
      }
    }));
    const activeWallTimeMs = Math.round(performance.now() - start);
    const metrics = aggregateTranscripts(await readTranscripts(armRoot));
    arms.push({ name, activeWallTimeMs, metrics, results, passed: results.every(r => r.passed) &&
      metrics.modelCalls > 0 && metrics.postControlCalls === 0 && metrics.cliErrors === 0 });
    assert.equal(git(repo, "rev-parse", "HEAD"), baseSha);
    assert.equal(git(repo, "status", "--porcelain"), "", "Read-only experiment must not modify Story");
  }
  const runDir = join(outputRoot, "phase3", runId, "review-experiment");
  await mkdir(runDir, { recursive: true });
  const path = join(runDir, "result.json");
  await writeFile(path, JSON.stringify({ schemaVersion: 1, runId, phase, baseSha, model, thinking: config.thinking,
    studioRevision, skillsRevision,
    objective: config.objective, arms }, null, 2) + "\n");
  console.log(`[efficiency] controlled review comparison=${path}`);
  assert.ok(arms.every(arm => arm.passed), "Both review arms must submit complete valid verdicts");
});
