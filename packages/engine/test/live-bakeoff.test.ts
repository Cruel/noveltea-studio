import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  StoryEngine,
  createPiRuntimeProvider,
  isLunaModelId,
  resolveInstalledSkills,
  runNovelteaNarrative,
  type PiRunRequest,
  type PiRuntimeProvider,
  type ReviewFeedback,
  type TurnUsage,
} from "../src/index.js";

import { forkStudioCheckpoint, requestJson, waitStudioRun, type StudioCheckpoint } from "./studio-test-support.js";
import { assessNarrative, type NarrativeMetrics } from "./narrative-rubric.js";

const LIVE_ENABLED = process.env.NT_LIVE_TEST === "1";
const LOOPBACK_HOST = "127.0.0.1";
const engineDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(engineDir, "../..");
const langgraphBin = join(engineDir, "node_modules/.bin/langgraphjs");

const DEFAULT_PROVIDER = process.env.NT_LIVE_PROVIDER?.trim() || "openai-codex";
const DEFAULT_MODELS = (process.env.NT_LIVE_MODELS ?? "gpt-6.2-sol,gpt-6-luna")
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean);
const ENABLED_SCENARIOS = new Set(
  (process.env.NT_LIVE_SCENARIOS ?? "focused,autonomous,hitl")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean),
);
const TELEMETRY_DIR = resolve(process.env.NT_LIVE_TELEMETRY_DIR ?? join(repoRoot, ".local/bakeoff"));
const KEEP_STORIES = process.env.NT_LIVE_KEEP_STORIES === "1";
const RUBRIC_MODEL = process.env.NT_LIVE_RUBRIC_MODEL?.trim() || `${DEFAULT_PROVIDER}/gpt-6.2-sol`;
const RUN_ID = new Date().toISOString().replace(/[:.]/g, "-");

/** Historical noveltea-gen autonomous mystery baseline from #1 / #9. */
const NOVELTEA_GEN_BASELINE = {
  wallTimeMs: 44 * 60_000,
  costUsd: 6.48,
  completionRate: 0,
  note: "noveltea-gen baseline: 44 min / $6.48 / 0% completion (0/21 live runs completed)",
} as const;

// Default brief in noveltea-gen/web/test/real-pi-studio-scenario.ts.
const AUTONOMOUS_MYSTERY_PROMPT =
  "Write a concise mystery visual novel about an archivist on a stranded train. You can decide unspecified details.";

const FOCUSED_COLLAB_PROMPT =
  "In this existing harbor mystery Story, add one new Character (a wary ferry deckhand named Tavi), " +
  "add a short pre-choice dialogue Event where Ada talks with Tavi before deciding whether to share the note with Neri, " +
  "and write grounded playable Authored Content for that new Event. " +
  "Preserve all Protected canon decisions untouched and keep both existing Choice Point outcomes (share and hide) reachable. " +
  "Execute directly without asking clarifying questions.";

interface ObservedRunStats {
  readonly roleCalls: Record<string, number>;
  readonly toolCounts: Record<string, number>;
  readonly reviews: ReviewFeedback[];
  readonly finalReviewCalls: number;
  readonly bashExposed: boolean;
  readonly usage: {
    readonly calls: number;
    readonly tokens: number;
    readonly costUsd: number;
  };
}

interface ScenarioTelemetry {
  readonly runId: string;
  readonly scenario: "focused" | "autonomous" | "hitl";
  readonly model: string;
  readonly provider: string;
  readonly thinking: string;
  readonly boundedUnits: boolean;
  readonly passed: boolean;
  readonly error?: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly wallTimeMs: number;
  readonly usage: {
    readonly calls: number;
    readonly tokens: number;
    readonly costUsd: number;
    readonly elapsedMs: number;
  };
  readonly commits: readonly string[];
  readonly recordCount?: number;
  readonly wordCounts?: Record<string, unknown>;
  readonly validation?: Record<string, unknown>;
  readonly editorialReview?: {
    readonly totalSubmitted: number;
    readonly passCount: number;
    readonly reviseCount: number;
    readonly finalReviewLensCount: number;
    readonly verdicts: readonly ReviewFeedback[];
  };
  readonly protectedCanon?: {
    readonly authorizationStatus: string;
    readonly findingsCount: number;
  };
  readonly baselineComparison?: {
    readonly baseline: typeof NOVELTEA_GEN_BASELINE;
    readonly interpretation: string;
    readonly prompt: string;
    readonly wallTimeRatio: number;
    readonly costRatio: number;
  };
  readonly narrativeRubric?: Awaited<ReturnType<typeof assessNarrative>>;
  readonly storyDir?: string;
  readonly details?: Record<string, unknown>;
}

const collectedTelemetry: ScenarioTelemetry[] = [];

function resolveLiveSkillsDir(): string {
  const candidates = [
    process.env.NOVELTEA_SKILLS_DIR,
    process.env.NT_SKILLS_DIR,
    join(homedir(), "dev/noveltea-skills/skills"),
    join(homedir(), ".pi/agent/skills"),
  ].filter((value): value is string => Boolean(value));

  for (const candidate of candidates) {
    if (existsSync(join(candidate, "nt-catalog", "SKILL.md"))) {
      return candidate;
    }
  }
  throw new Error(
    `Could not locate installed noveltea-skills directory (checked: ${candidates.join(", ")}). Set NOVELTEA_SKILLS_DIR.`,
  );
}

async function writeScenarioTelemetry(entry: ScenarioTelemetry): Promise<string> {
  collectedTelemetry.push(entry);
  const runDir = join(TELEMETRY_DIR, RUN_ID);
  await mkdir(runDir, { recursive: true });
  const safeModel = entry.model.replace(/[^a-zA-Z0-9._-]/g, "_");
  const filePath = join(runDir, `${entry.scenario}-${safeModel}.json`);
  await writeFile(filePath, `${JSON.stringify(entry, null, 2)}\n`, "utf8");
  await writeFile(
    join(TELEMETRY_DIR, "latest-summary.json"),
    `${JSON.stringify({ runId: RUN_ID, baseline: NOVELTEA_GEN_BASELINE, scenarios: collectedTelemetry }, null, 2)}\n`,
    "utf8",
  );
  return filePath;
}

function wrapObservingRuntime(
  inner: PiRuntimeProvider,
  hooks: { onRunStart?: (request: PiRunRequest) => void } = {},
): { readonly runtime: PiRuntimeProvider; readonly stats: () => ObservedRunStats } {
  const roleCalls: Record<string, number> = {};
  const toolCounts: Record<string, number> = {};
  const reviews: ReviewFeedback[] = [];
  let finalReviewCalls = 0;
  let bashExposed = false;
  let calls = 0;
  let tokens = 0;
  let costUsd = 0;

  const runtime: PiRuntimeProvider = {
    async run(request) {
      roleCalls[request.role] = (roleCalls[request.role] ?? 0) + 1;
      if (request.role === "reviewer" && request.prompt.includes("Lens:")) {
        finalReviewCalls++;
      }
      if (request.tools.some((tool) => tool.name === "bash")) {
        bashExposed = true;
      }
      hooks.onRunStart?.(request);

      const wrappedTools = request.tools.map((tool) => ({
        ...tool,
        execute: async (...args: Parameters<typeof tool.execute>) => {
          toolCounts[tool.name] = (toolCounts[tool.name] ?? 0) + 1;
          const result = await tool.execute(...args);
          if (tool.name === "submit_review" && args[1] && typeof args[1] === "object") {
            const candidate = args[1] as Partial<ReviewFeedback>;
            if (candidate.verdict === "pass" || candidate.verdict === "revise") {
              reviews.push({
                verdict: candidate.verdict,
                summary: String(candidate.summary ?? ""),
                blockers: Array.isArray(candidate.blockers) ? candidate.blockers.map(String) : [],
                suggestions: Array.isArray(candidate.suggestions) ? candidate.suggestions.map(String) : [],
              });
            }
          }
          return result;
        },
      }));

      const result = await inner.run({ ...request, tools: wrappedTools });
      calls += result.calls ?? 1;
      tokens += result.tokens ?? 0;
      costUsd += result.costUsd ?? 0;
      return result;
    },
  };

  return {
    runtime,
    stats: () => ({
      roleCalls: { ...roleCalls },
      toolCounts: { ...toolCounts },
      reviews: [...reviews],
      finalReviewCalls,
      bashExposed,
      usage: { calls, tokens, costUsd },
    }),
  };
}

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function initGitStory(storyRoot: string, message = "Initial Story"): Promise<string> {
  gitIn(storyRoot, "init", "-qb", "thread");
  gitIn(storyRoot, "config", "user.name", "Milestone 0 Bakeoff");
  gitIn(storyRoot, "config", "user.email", "bakeoff@noveltea.local");
  gitIn(storyRoot, "add", "-A");
  gitIn(storyRoot, "commit", "-qm", message);
  return gitIn(storyRoot, "rev-parse", "HEAD");
}

async function createWorkspaceDir(t: TestContext, label: string): Promise<string> {
  if (KEEP_STORIES) {
    const dir = join(TELEMETRY_DIR, "stories", `${RUN_ID}-${label}`);
    await mkdir(dir, { recursive: true });
    return dir;
  }
  const dir = await mkdtemp(join(tmpdir(), `nt-bakeoff-${label}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function createHarborFixture(root: string, skillsDir: string): Promise<{ storyRoot: string; initialSha: string }> {
  const storyRoot = join(root, "story");
  const harborExample = join(skillsDir, "nt-catalog/examples/harbor-note");
  await cp(harborExample, storyRoot, { recursive: true });

  const cdPath = join(storyRoot, "creative-direction/note.md");
  const cdContent = [
    "---",
    "schema: '0.1'",
    "type: creative-direction",
    "id: creative-direction.harbor-note",
    "title: Harbor Note",
    "status: approved",
    "decisions:",
    "  - id: compact-setting",
    "    statement: The mystery takes place at one harbor watch post.",
    "    origin: user",
    "    authority: user-protected",
    "  - id: preserve-endings",
    "    statement: Keep both share and hide outcomes for show-note reachable.",
    "    origin: user",
    "    authority: user-protected",
    "premise: A watchkeeper finds a note warning of a false shipping signal.",
    "central_conflict: Whether to trust the warning before a vessel departs.",
    "genre: Mystery",
    "tone: Quiet, urgent",
    "player_experience: Read a clue and decide whether to share it.",
    "scope: A brief dialogue-led visual novel.",
    "main_arc: arc.warn-harbor",
    "---",
    "",
    "# Harbor Note",
    "",
    "A watchkeeper at one harbor watch post decides whether to trust an urgent warning before a vessel departs.",
    "",
  ].join("\n");
  await writeFile(cdPath, cdContent, "utf8");

  const initialSha = await initGitStory(storyRoot, "Initial Harbor Note baseline");
  const check = await runNovelteaNarrative(
    { subcommand: "validate", args: ["--base", initialSha, "--summary"] },
    { storyRoot },
  );
  assert.equal(check.exitCode, 0, `Harbor fixture baseline must validate cleanly: ${check.output}`);
  return { storyRoot, initialSha };
}

async function collectStoryMarkdownFiles(storyRoot: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  async function walk(dir: string, relPrefix: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const fullPath = join(dir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(fullPath, relPath);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        files.set(relPath, await readFile(fullPath, "utf8"));
      }
    }
  }
  await walk(storyRoot, "");
  return files;
}

function rolesForModel(provider: string, modelId: string) {
  const spec = modelId.includes("/") ? modelId : `${provider}/${modelId}`;
  const thinking = isLunaModelId(modelId) ? ("high" as const) : ("medium" as const);
  return {
    spec,
    thinking,
    boundedUnits: isLunaModelId(modelId),
    roles: {
      planner: { model: spec, thinking },
      author: { model: spec, thinking },
      reviewer: { model: spec, thinking },
    },
  };
}

async function allocatePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, LOOPBACK_HOST, () => {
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

for (const modelId of DEFAULT_MODELS) {
  const skipFocused = !LIVE_ENABLED
    ? "Set NT_LIVE_TEST=1 to run the live Milestone 0 bake-off suite."
    : !ENABLED_SCENARIOS.has("focused")
      ? "Skipped via NT_LIVE_SCENARIOS."
      : false;

  test(
    `live bake-off [focused collaborative edit] on ${modelId}`,
    { skip: skipFocused, timeout: 10 * 60_000 },
    async (t) => {
      const skillsDir = resolveLiveSkillsDir();
      await resolveInstalledSkills({ skillsDir });
      const modelCfg = rolesForModel(DEFAULT_PROVIDER, modelId);
      const workRoot = await createWorkspaceDir(t, `focused-${modelId}`);
      const { storyRoot, initialSha } = await createHarborFixture(workRoot, skillsDir);
      const sessionsDir = join(workRoot, "pi-sessions");
      const checkpointPath = join(workRoot, "turns.sqlite");

      const observer = wrapObservingRuntime(
        createPiRuntimeProvider({
          sessionsDir,
          defaultProvider: DEFAULT_PROVIDER,
          defaultModel: modelCfg.spec,
          defaultThinking: modelCfg.thinking,
          boundedSingleStageUnits: modelCfg.boundedUnits,
        }),
      );

      const engine = new StoryEngine({
        runtime: observer.runtime,
        checkpointPath,
        skillsDir,
        roles: modelCfg.roles,
        tracing: { enabled: false },
      });
      t.after(() => engine.close());

      const startedAt = new Date().toISOString();
      const t0 = performance.now();
      let passed = false;
      let errorMessage: string | undefined;
      let telemetryValidation: Record<string, unknown> | undefined;
      let telemetryWordCounts: Record<string, unknown> | undefined;
      let recordCount: number | undefined;
      let authStatus = "unknown";
      let findingsCount = -1;
      let finalState: Awaited<ReturnType<StoryEngine["startTurn"]>> | undefined;

      try {
        let state = await engine.startTurn({
          ownerId: "bakeoff-owner",
          threadId: `focused-${modelId.replace(/[^a-zA-Z0-9_-]/g, "-")}`,
          storyRoot,
          objective: FOCUSED_COLLAB_PROMPT,
          mode: "collaborative",
          requireFoundationApproval: false,
          budget: { maxWallTimeMs: 8 * 60_000, maxModelCalls: 80, maxCostUsd: 2.0 },
        });
        if (state.pendingAuthorPrompt?.kind === "question_set") {
          state = await engine.resumeTurn({
            ownerId: "bakeoff-owner",
            threadId: `focused-${modelId.replace(/[^a-zA-Z0-9_-]/g, "-")}`,
            response: {
              kind: "question_set",
              answers: [],
              delegateRemaining: true,
              note: "Proceed directly with your best creative choices while preserving all Protected canon decisions and both endings.",
            },
          });
        }
        finalState = state;

        assert.equal(state.cancelled, false);
        assert.equal(
          state.pendingAuthorPrompt,
          null,
          `Expected focused edit to complete cleanly without pause, got ${JSON.stringify(state.pendingAuthorPrompt)}`,
        );
        assert.equal(observer.stats().bashExposed, false, "bash tool must never be exposed");
        assert.equal(gitIn(storyRoot, "status", "--porcelain"), "", "Worktree must be clean after Turn");

        const commits = gitIn(storyRoot, "log", "--format=%h %s").split("\n").filter(Boolean);
        assert.ok(commits.length >= 2, `Expected at least 1 new commit on Thread branch, got ${commits.length}`);

        const val = await runNovelteaNarrative(
          { subcommand: "validate", args: ["--base", initialSha, "--summary", "--readiness"] },
          { storyRoot, maxOutputBytes: 4 * 1024 * 1024 },
        );
        assert.equal(val.exitCode, 0, `Expected native validate exit 0, got ${val.exitCode}: ${val.output}`);
        const valJson = JSON.parse(val.stdout) as {
          diagnostics: unknown[];
          summary: {
            recordCount: number;
            authorization: { status: string };
            protection: { status: string; findings: unknown[] };
            coverage: { statusCounts: Record<string, unknown> };
            readiness: { wholeStoryMinima: Record<string, unknown>; wholeStoryFocus: Record<string, unknown> };
          };
        };
        assert.equal(valJson.diagnostics.length, 0);
        assert.equal(valJson.summary.authorization.status, "unchanged");
        assert.equal(valJson.summary.protection.findings.length, 0);
        recordCount = valJson.summary.recordCount;
        authStatus = valJson.summary.authorization.status;
        findingsCount = valJson.summary.protection.findings.length;
        telemetryValidation = {
          exitCode: val.exitCode,
          diagnosticsCount: valJson.diagnostics.length,
          coverage: valJson.summary.coverage.statusCounts,
          wholeStoryMinima: valJson.summary.readiness.wholeStoryMinima,
          wholeStoryFocus: valJson.summary.readiness.wholeStoryFocus,
        };

        const metricsRes = await runNovelteaNarrative({ subcommand: "metrics" }, { storyRoot });
        if (metricsRes.exitCode === 0) {
          const parsedMetrics = JSON.parse(metricsRes.stdout) as {
            metrics?: { contentFootprint?: Record<string, unknown>; routeBounds?: Record<string, unknown> };
          };
          telemetryWordCounts = {
            contentFootprint: parsedMetrics.metrics?.contentFootprint,
            routeBounds: parsedMetrics.metrics?.routeBounds,
          };
        }

        const files = await collectStoryMarkdownFiles(storyRoot);
        const allText = [...files.values()].join("\n");
        assert.match(allText, /tavi/i, "Expected new character Tavi in Story files");
        const charFiles = [...files.keys()].filter((p) => p.startsWith("characters/"));
        const eventFiles = [...files.keys()].filter((p) => p.startsWith("events/"));
        const authoredFiles = [...files.keys()].filter((p) => p.startsWith("authored-content/"));
        assert.ok(charFiles.length >= 3, `Expected >= 3 characters (Ada, Neri, Tavi), got ${charFiles.length}`);
        assert.ok(eventFiles.length >= 3, `Expected >= 3 events, got ${eventFiles.length}`);
        assert.ok(authoredFiles.length >= 2, `Expected new Authored Content file, got ${authoredFiles.length}`);
        const showNote = files.get("choice-points/show-note.md") ?? "";
        assert.match(showNote, /\bshare\b/);
        assert.match(showNote, /\bhide\b/);

        const obs = observer.stats();
        assert.ok(obs.reviews.length >= 1, "Expected independent Editorial review to run");
        assert.ok(
          obs.reviews.some((r) => r.verdict === "pass" && r.blockers.length === 0),
          "Expected passing Editorial review verdict",
        );
        passed = true;
      } catch (error) {
        errorMessage = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        const obs = observer.stats();
        const commits = existsSync(join(storyRoot, ".git"))
          ? gitIn(storyRoot, "log", "--format=%h %s").split("\n").filter(Boolean)
          : [];
        const telemetryPath = await writeScenarioTelemetry({
          runId: RUN_ID,
          scenario: "focused",
          model: modelId,
          provider: DEFAULT_PROVIDER,
          thinking: modelCfg.thinking,
          boundedUnits: modelCfg.boundedUnits,
          passed,
          ...(errorMessage ? { error: errorMessage } : {}),
          startedAt,
          finishedAt: new Date().toISOString(),
          wallTimeMs: Math.round(performance.now() - t0),
          usage: finalState?.usage ?? { ...obs.usage, elapsedMs: Math.round(performance.now() - t0) },
          commits,
          recordCount,
          wordCounts: telemetryWordCounts,
          validation: telemetryValidation,
          editorialReview: {
            totalSubmitted: obs.reviews.length,
            passCount: obs.reviews.filter((r) => r.verdict === "pass").length,
            reviseCount: obs.reviews.filter((r) => r.verdict === "revise").length,
            finalReviewLensCount: obs.finalReviewCalls,
            verdicts: obs.reviews,
          },
          protectedCanon: {
            authorizationStatus: authStatus,
            findingsCount,
          },
          ...(KEEP_STORIES ? { storyDir: storyRoot } : {}),
        });
        console.log(`[bakeoff] focused/${modelId} passed=${passed} telemetry=${telemetryPath}`);
      }
    },
  );

  const skipAutonomous = !LIVE_ENABLED
    ? "Set NT_LIVE_TEST=1 to run the live Milestone 0 bake-off suite."
    : !ENABLED_SCENARIOS.has("autonomous")
      ? "Skipped via NT_LIVE_SCENARIOS."
      : false;

  test(
    `live bake-off [full autonomous mystery Story] on ${modelId}`,
    { skip: skipAutonomous, timeout: 30 * 60_000 },
    async (t) => {
      const skillsDir = resolveLiveSkillsDir();
      await resolveInstalledSkills({ skillsDir });
      const modelCfg = rolesForModel(DEFAULT_PROVIDER, modelId);
      const workRoot = await createWorkspaceDir(t, `autonomous-${modelId}`);
      const storyRoot = join(workRoot, "story");
      await mkdir(storyRoot, { recursive: true });
      await writeFile(join(storyRoot, ".gitkeep"), "", "utf8");
      const initialSha = await initGitStory(storyRoot, "Empty Story baseline");
      const sessionsDir = join(workRoot, "pi-sessions");
      const checkpointPath = join(workRoot, "turns.sqlite");

      const observer = wrapObservingRuntime(
        createPiRuntimeProvider({
          sessionsDir,
          defaultProvider: DEFAULT_PROVIDER,
          defaultModel: modelCfg.spec,
          defaultThinking: modelCfg.thinking,
          boundedSingleStageUnits: modelCfg.boundedUnits,
        }),
      );

      const engine = new StoryEngine({
        runtime: observer.runtime,
        checkpointPath,
        skillsDir,
        roles: modelCfg.roles,
        tracing: { enabled: false },
      });
      t.after(() => engine.close());

      const startedAt = new Date().toISOString();
      const t0 = performance.now();
      let passed = false;
      let errorMessage: string | undefined;
      let telemetryValidation: Record<string, unknown> | undefined;
      let telemetryWordCounts: Record<string, unknown> | undefined;
      let narrativeRubric: ScenarioTelemetry["narrativeRubric"];
      let recordCount: number | undefined;
      let finalState: Awaited<ReturnType<StoryEngine["startTurn"]>> | undefined;
      let generationWallTimeMs: number | undefined;

      try {
        const state = await engine.startTurn({
          ownerId: "bakeoff-owner",
          threadId: `autonomous-${modelId.replace(/[^a-zA-Z0-9_-]/g, "-")}`,
          storyRoot,
          objective: AUTONOMOUS_MYSTERY_PROMPT,
          mode: "autonomous",
          requireFoundationApproval: false,
          budget: { maxWallTimeMs: 25 * 60_000, maxModelCalls: 240, maxCostUsd: 5.5 },
        });
        finalState = state;
        generationWallTimeMs = Math.round(performance.now() - t0);

        assert.equal(state.cancelled, false);
        assert.equal(
          state.pendingAuthorPrompt,
          null,
          `Expected autonomous mystery Story to complete unattended, paused with ${JSON.stringify(state.pendingAuthorPrompt)}`,
        );
        assert.equal(observer.stats().bashExposed, false, "bash tool must never be exposed");
        assert.equal(gitIn(storyRoot, "status", "--porcelain"), "", "Worktree must be clean after Turn");

        const commits = gitIn(storyRoot, "log", "--format=%h %s").split("\n").filter(Boolean);
        assert.ok(commits.length >= 3, `Expected multiple clean Work-unit commits, got ${commits.length}`);

        const val = await runNovelteaNarrative(
          { subcommand: "validate", args: ["--base", initialSha, "--summary", "--readiness"] },
          { storyRoot, maxOutputBytes: 4 * 1024 * 1024 },
        );
        assert.equal(val.exitCode, 0, `Expected native validate exit 0, got ${val.exitCode}: ${val.output}`);
        const valJson = JSON.parse(val.stdout) as {
          diagnostics: unknown[];
          summary: {
            recordCount: number;
            coverage: { statusCounts: Record<string, unknown> };
            readiness: {
              wholeStoryMinima: {
                design: {
                  foundation: string;
                  architecture: string;
                  interactive: string;
                  composition: string;
                  review: string;
                };
              };
              wholeStoryFocus: Record<string, unknown>;
            };
          };
        };
        assert.equal(valJson.diagnostics.length, 0);
        const design = valJson.summary.readiness.wholeStoryMinima.design;
        assert.equal(design.foundation, "passed", `Expected foundation passed, got ${design.foundation}`);
        assert.equal(design.architecture, "passed", `Expected architecture passed, got ${design.architecture}`);
        assert.equal(design.interactive, "passed", `Expected interactive passed, got ${design.interactive}`);
        assert.equal(design.composition, "passed", `Expected composition passed, got ${design.composition}`);
        recordCount = valJson.summary.recordCount;
        telemetryValidation = {
          exitCode: val.exitCode,
          diagnosticsCount: valJson.diagnostics.length,
          coverage: valJson.summary.coverage.statusCounts,
          wholeStoryMinima: valJson.summary.readiness.wholeStoryMinima,
          wholeStoryFocus: valJson.summary.readiness.wholeStoryFocus,
        };

        const metricsRes = await runNovelteaNarrative(
          { subcommand: "metrics" }, { storyRoot, maxOutputBytes: 4 * 1024 * 1024 },
        );
        assert.equal(metricsRes.exitCode, 0, `metrics failed: ${metricsRes.output}`);
        assert.equal(metricsRes.truncated, false, "Expected complete native route metrics");
        const { metrics } = JSON.parse(metricsRes.stdout) as { metrics: NarrativeMetrics };
        telemetryWordCounts = {
          contentFootprint: metrics.contentFootprint,
          routeCount: metrics.routes.length,
          routeBounds: metrics.routeBounds,
        };
        assert.ok(
          (metrics.contentFootprint?.totalWordCount ?? 0) >= 400,
          `Expected substantive playable prose (>= 400 words), got ${metrics.contentFootprint?.totalWordCount}`,
        );
        assert.ok(
          metrics.routes.length >= 2,
          `Expected branching Story with >= 2 routes, got ${metrics.routes.length}`,
        );

        const files = await collectStoryMarkdownFiles(storyRoot);
        for (const requiredDir of [
          "creative-direction/",
          "arcs/",
          "milestones/",
          "characters/",
          "events/",
          "authored-content/",
        ]) {
          assert.ok(
            [...files.keys()].some((p) => p.startsWith(requiredDir)),
            `Expected canonical records under ${requiredDir}`,
          );
        }
        assert.ok(
          [...files.keys()].some((p) => p.startsWith("choice-points/") || p.startsWith("puzzles/")),
          "Expected at least one Choice Point or Puzzle",
        );

        // Multi-lens final Editorial review must have executed and passed all 3 lenses.
        const obs = observer.stats();
        assert.ok(obs.finalReviewCalls >= 3, `Expected 3-lens final review fan-out, got ${obs.finalReviewCalls}`);
        assert.equal(state.reviewerFeedback.length, 3, "Expected final TurnState to retain all 3 final-review lens verdicts");
        for (const feedback of state.reviewerFeedback) {
          assert.equal(feedback.verdict, "pass");
          assert.equal(feedback.blockers.length, 0);
        }

        narrativeRubric = await assessNarrative({
          runtime: createPiRuntimeProvider({ sessionsDir: join(workRoot, "rubric-sessions"), defaultProvider: DEFAULT_PROVIDER }),
          roleConfig: { model: RUBRIC_MODEL, thinking: "high" },
          storyRoot, skillsDir, commitSha: state.commitSha, metrics, files,
        });
        assert.deepEqual(narrativeRubric.failures, []);
        passed = true;
      } catch (error) {
        errorMessage = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        const wallTimeMs = Math.round(performance.now() - t0);
        const obs = observer.stats();
        const commits = existsSync(join(storyRoot, ".git"))
          ? gitIn(storyRoot, "log", "--format=%h %s").split("\n").filter(Boolean)
          : [];
        const usage = finalState?.usage ?? { ...obs.usage, elapsedMs: wallTimeMs };
        const telemetryPath = await writeScenarioTelemetry({
          runId: RUN_ID,
          scenario: "autonomous",
          model: modelId,
          provider: DEFAULT_PROVIDER,
          thinking: modelCfg.thinking,
          boundedUnits: modelCfg.boundedUnits,
          passed,
          ...(errorMessage ? { error: errorMessage } : {}),
          startedAt,
          finishedAt: new Date().toISOString(),
          wallTimeMs,
          usage,
          commits,
          recordCount,
          wordCounts: telemetryWordCounts,
          validation: telemetryValidation,
          narrativeRubric,
          editorialReview: {
            totalSubmitted: obs.reviews.length,
            passCount: obs.reviews.filter((r) => r.verdict === "pass").length,
            reviseCount: obs.reviews.filter((r) => r.verdict === "revise").length,
            finalReviewLensCount: obs.finalReviewCalls,
            verdicts: obs.reviews,
          },
          baselineComparison: {
            baseline: NOVELTEA_GEN_BASELINE,
            interpretation: "Directional only. Same author prompt with a different engine and completion outcomes. Ratios use generation time and cost, excluding certification.",
            prompt: AUTONOMOUS_MYSTERY_PROMPT,
            wallTimeRatio: Number(((generationWallTimeMs ?? wallTimeMs) / NOVELTEA_GEN_BASELINE.wallTimeMs).toFixed(3)),
            costRatio: Number((usage.costUsd / NOVELTEA_GEN_BASELINE.costUsd).toFixed(3)),
          },
          ...(KEEP_STORIES ? { storyDir: storyRoot } : {}),
        });
        console.log(
          `[bakeoff] autonomous/${modelId} passed=${passed} wall=${(wallTimeMs / 1000).toFixed(1)}s cost=$${usage.costUsd.toFixed(4)} telemetry=${telemetryPath}`,
        );
      }
    },
  );
}

const skipHitl = !LIVE_ENABLED
  ? "Set NT_LIVE_TEST=1 to run the live Milestone 0 bake-off suite."
  : !ENABLED_SCENARIOS.has("hitl")
    ? "Skipped via NT_LIVE_SCENARIOS."
    : false;

test(
  "live bake-off [HITL Foundation + Protected canon approval, Steering, and rewind/fork in langgraphjs dev]",
  { skip: skipHitl, timeout: 12 * 60_000 },
  async (t) => {
    const skillsDir = resolveLiveSkillsDir();
    await resolveInstalledSkills({ skillsDir });
    const distEntry = join(engineDir, "dist/index.js");
    execFileSync("pnpm", ["--filter", "@noveltea/engine", "build"], { cwd: repoRoot, stdio: "inherit" });

    const hitlModelId = process.env.NT_LIVE_HITL_MODEL?.trim() || DEFAULT_MODELS[0] || "gpt-6.2-sol";
    const modelCfg = rolesForModel(DEFAULT_PROVIDER, hitlModelId);
    const workRoot = await createWorkspaceDir(t, "hitl-studio");
    const studioStoryRoot = join(workRoot, "studio-story");
    await mkdir(studioStoryRoot, { recursive: true });
    await writeFile(join(studioStoryRoot, ".gitkeep"), "", "utf8");
    await initGitStory(studioStoryRoot, "Initial empty Story");

    const sessionsDir = join(workRoot, "pi-sessions");
    const configPath = join(workRoot, "studio-live-config.mjs");
    const manifestPath = join(workRoot, "langgraph.json");
    const manifest = JSON.parse(await readFile(join(engineDir, "langgraph.json"), "utf8"));
    delete manifest.env;
    manifest.graphs.story = relative(workRoot, join(engineDir, manifest.graphs.story));
    await writeFile(manifestPath, JSON.stringify(manifest));
    await symlink(join(engineDir, "node_modules"), join(workRoot, "node_modules"), "dir");

    await writeFile(
      configPath,
      `
import { createPiRuntimeProvider } from ${JSON.stringify(distEntry)};

export default {
  skillsDir: ${JSON.stringify(skillsDir)},
  tracing: { enabled: false },
  roles: ${JSON.stringify(modelCfg.roles)},
  runtime: createPiRuntimeProvider({
    sessionsDir: ${JSON.stringify(sessionsDir)},
    defaultProvider: ${JSON.stringify(DEFAULT_PROVIDER)},
    defaultModel: ${JSON.stringify(modelCfg.spec)},
    defaultThinking: ${JSON.stringify(modelCfg.thinking)},
    boundedSingleStageUnits: ${JSON.stringify(modelCfg.boundedUnits)},
  }),
};
`,
      "utf8",
    );

    const startedAt = new Date().toISOString();
    const t0 = performance.now();
    let passed = false;
    let errorMessage: string | undefined;
    let details: Record<string, unknown> = {};
    const hitlUsage = { calls: 0, tokens: 0, costUsd: 0, elapsedMs: 0 };
    function countUsage(usage: TurnUsage, baseline?: TurnUsage) {
      for (const metric of Object.keys(hitlUsage) as Array<keyof TurnUsage>) {
        hitlUsage[metric] += usage[metric] - (baseline?.[metric] ?? 0);
      }
    }

    const port = await allocatePort();
    const baseUrl = `http://${LOOPBACK_HOST}:${port}`;
    let serverLogs = "";
    const child = spawn(
      langgraphBin,
      ["dev", "--no-browser", "--no-reload", "--host", LOOPBACK_HOST, "--port", String(port), "--config", manifestPath],
      {
        cwd: workRoot,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          NOVELTEA_STUDIO_CONFIG: configPath,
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
      serverLogs += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      serverLogs += String(chunk);
    });
    t.after(() => stopChildProcess(child, () => spawnError));

    try {
      // Part A: Live langgraphjs dev — Foundation approval, checkpoint rewind, and Protected canon approval.
      await waitForServerOk(baseUrl, child, () => spawnError, () => serverLogs);
      const assistants = await requestJson<Array<{ assistant_id: string; graph_id: string }>>(
        `${baseUrl}/assistants/search`,
        { method: "POST", body: JSON.stringify({}) },
      );
      assert.equal(assistants.length, 1);
      assert.equal(assistants[0]?.graph_id, "story");
      const assistantId = assistants[0]!.assistant_id;

      const thread = await requestJson<{ thread_id: string }>(`${baseUrl}/threads`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      const studioThreadId = thread.thread_id;

      await waitStudioRun(baseUrl, studioThreadId, {
        assistant_id: assistantId,
        input: {
          turn: {
            ownerId: "bakeoff-owner",
            threadId: "studio-live-thread",
            storyRoot: studioStoryRoot,
            objective:
              "Create ONLY the Creative Direction record (creative-direction/*.md) for a short mystery set in a coastal observatory, including at least one user-origin user-protected decision for the setting and one delegated agent decision. Use review: trivial for the Foundation unit, and complete the Turn once the Creative Direction is approved and committed.",
            mode: "collaborative",
            requireFoundationApproval: true,
          },
        },
      });

      let studioState = await requestJson<{
        next: string[];
        values: {
          commitSha?: string;
          draftSha?: string | null;
          usage: TurnUsage;
          pendingAuthorPrompt?: {
            kind: string;
            draftSha?: string;
            foundationPath?: string;
            decisions?: Array<{ id: string; origin: string; authority: string }>;
            findings?: unknown[];
          } | null;
        };
      }>(`${baseUrl}/threads/${studioThreadId}/state`);

      if (studioState.values.pendingAuthorPrompt?.kind === "question_set") {
        await waitStudioRun(baseUrl, studioThreadId, {
          assistant_id: assistantId,
          command: {
            resume: {
              kind: "question_set",
              answers: [],
              delegateRemaining: true,
              delegateFoundationApproval: false,
              note: "The setting is strictly a coastal observatory (mark that decision origin: user, authority: user-protected). Draft the Creative Direction now for my approval.",
            },
          },
        });
        studioState = await requestJson(`${baseUrl}/threads/${studioThreadId}/state`);
      }

      assert.ok(studioState.next.includes("await_author"), `Expected pause at await_author, got ${studioState.next}`);
      assert.equal(
        studioState.values.pendingAuthorPrompt?.kind,
        "foundation_approval",
        `Expected foundation_approval prompt, got ${JSON.stringify(studioState.values.pendingAuthorPrompt)}`,
      );
      const foundationPrompt = studioState.values.pendingAuthorPrompt!;
      const firstFoundationDraftSha = foundationPrompt.draftSha!;

      const history = await requestJson<
        Array<{
          checkpoint: { checkpoint_id: string; checkpoint_ns: string };
          next: string[];
          values: { pendingAuthorPrompt?: { kind: string; draftSha?: string } | null };
        }>
      >(`${baseUrl}/threads/${studioThreadId}/history`);
      const foundationCheckpoint = history.find(
        (entry) =>
          entry.next.includes("await_author") &&
          entry.values.pendingAuthorPrompt?.kind === "foundation_approval",
      );
      assert.ok(foundationCheckpoint, "Expected history to contain the foundation_approval checkpoint");

      // Approve the initial coastal observatory Foundation.
      const firstDecisionId = foundationPrompt.decisions?.[0]?.id;
      await waitStudioRun(baseUrl, studioThreadId, {
        assistant_id: assistantId,
        command: {
          resume: {
            kind: "foundation_approval",
            decision: "approve",
            acceptedDecisionIds: firstDecisionId ? [firstDecisionId] : [],
          },
        },
      });
      const approvedState = await requestJson<{
        next: string[];
        values: { commitSha: string; usage: TurnUsage };
      }>(`${baseUrl}/threads/${studioThreadId}/state`);
      assert.deepEqual(approvedState.next, []);
      countUsage(approvedState.values.usage);
      const approvedCommitCount = Number(gitIn(studioStoryRoot, "rev-list", "--count", "HEAD"));
      assert.equal(approvedCommitCount, 2, "Expected exactly 1 clean commit after Foundation approval");
      const foundationPath = foundationPrompt.foundationPath!;
      assert.match(await readFile(join(studioStoryRoot, foundationPath), "utf8"), /status:\s*approved/);

      // Rewind in langgraphjs dev back to the foundation_approval checkpoint and request a revision instead!
      const rewoundFork = await requestJson<{
        checkpoint: StudioCheckpoint;
      }>(`${baseUrl}/threads/${studioThreadId}/state`, {
        method: "POST",
        body: JSON.stringify({
          checkpoint: foundationCheckpoint.checkpoint,
          values: null,
        }),
      });
      await waitStudioRun(baseUrl, studioThreadId, {
        assistant_id: assistantId,
        checkpoint: rewoundFork.checkpoint,
        command: {
          resume: {
            kind: "foundation_approval",
            decision: "revise",
            feedback:
              "Change the setting from a coastal observatory to an alpine weather station (keep it origin: user, authority: user-protected) and keep everything else compact.",
          },
        },
      });

      let revisedPause = await requestJson<{
        next: string[];
        values: {
          pendingAuthorPrompt?: {
            kind: string;
            draftSha?: string;
            foundationPath?: string;
            decisions?: Array<{ id: string }>;
          } | null;
        };
      }>(`${baseUrl}/threads/${studioThreadId}/state`);
      if (revisedPause.values.pendingAuthorPrompt?.kind === "question_set") {
        await waitStudioRun(baseUrl, studioThreadId, {
          assistant_id: assistantId,
          command: {
            resume: {
              kind: "question_set",
              answers: [],
              delegateRemaining: true,
              delegateFoundationApproval: false,
              note: "Use an alpine weather station as the sole user-protected setting decision and delegate everything else. Draft the revised Creative Direction now for approval.",
            },
          },
        });
        revisedPause = await requestJson(`${baseUrl}/threads/${studioThreadId}/state`);
      }
      assert.ok(revisedPause.next.includes("await_author"));
      assert.equal(revisedPause.values.pendingAuthorPrompt?.kind, "foundation_approval");
      assert.notEqual(revisedPause.values.pendingAuthorPrompt?.draftSha, firstFoundationDraftSha);

      const revisedDecisionId = revisedPause.values.pendingAuthorPrompt?.decisions?.[0]?.id;
      await waitStudioRun(baseUrl, studioThreadId, {
        assistant_id: assistantId,
        command: {
          resume: {
            kind: "foundation_approval",
            decision: "approve",
            acceptedDecisionIds: revisedDecisionId ? [revisedDecisionId] : [],
          },
        },
      });
      const rewoundDone = await requestJson<{
        next: string[];
        values: { usage: TurnUsage };
      }>(`${baseUrl}/threads/${studioThreadId}/state`);
      assert.deepEqual(rewoundDone.next, []);
      countUsage(rewoundDone.values.usage, studioState.values.usage);
      assert.equal(gitIn(studioStoryRoot, "rev-list", "--count", "HEAD"), "2");
      const revisedCdFiles = await collectStoryMarkdownFiles(studioStoryRoot);
      const revisedCdText = [...revisedCdFiles.entries()]
        .filter(([p]) => p.startsWith("creative-direction/"))
        .map(([, body]) => body)
        .join("\n");
      assert.match(revisedCdText, /alpine|weather station/i, "Rewound revision must replace setting with alpine weather station");

      // Fork the very checkpoint used to rewind, even after its draft lost
      // the active ref and the source Thread moved on to a new Foundation.
      const rewoundCommit = gitIn(studioStoryRoot, "rev-parse", "HEAD");
      gitIn(studioStoryRoot, "reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all");
      gitIn(studioStoryRoot, "gc", "--prune=now");
      const forkStoryRoot = join(workRoot, "forked-story");
      const fork = await forkStudioCheckpoint({
        baseUrl, assistantId, sourceThreadId: studioThreadId, checkpoint: rewoundFork.checkpoint,
        sourceStoryRoot: studioStoryRoot, targetStoryRoot: forkStoryRoot,
        resume: {
          kind: "foundation_approval",
          decision: "approve",
          acceptedDecisionIds: firstDecisionId ? [firstDecisionId] : [],
        },
      });
      assert.equal(fork.draftSha, firstFoundationDraftSha);
      const forkDone = await requestJson<{
        next: string[];
        values: { storyRoot: string; commitSha: string; usage: TurnUsage };
      }>(`${baseUrl}/threads/${fork.threadId}/state`);
      assert.deepEqual(forkDone.next, []);
      countUsage(forkDone.values.usage, studioState.values.usage);
      assert.equal(forkDone.values.storyRoot, forkStoryRoot);
      assert.equal(gitIn(forkStoryRoot, "rev-parse", "HEAD"), forkDone.values.commitSha);
      assert.equal(
        gitIn(forkStoryRoot, "rev-parse", "HEAD^{tree}"),
        gitIn(studioStoryRoot, "rev-parse", `${approvedState.values.commitSha}^{tree}`),
      );
      assert.equal(gitIn(studioStoryRoot, "rev-parse", "HEAD"), rewoundCommit);
      assert.equal(gitIn(studioStoryRoot, "status", "--porcelain"), "");

      // Turn 2 in langgraphjs dev: deliberate Protected canon modification must pause at protected_canon_approval.
      const thread2 = await requestJson<{ thread_id: string }>(`${baseUrl}/threads`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      await waitStudioRun(baseUrl, thread2.thread_id, {
        assistant_id: assistantId,
        input: {
          turn: {
            ownerId: "bakeoff-owner",
            threadId: "studio-protected-thread",
            storyRoot: studioStoryRoot,
            objective:
              "Edit the Creative Direction file directly to change the user-protected setting decision statement to a desert radio outpost so the host Protected canon approval gate can review the staged diff. Use review: trivial and execute the edit directly without asking questions.",
            mode: "autonomous",
            requireFoundationApproval: false,
          },
        },
      });
      const protectedPause = await requestJson<{
        next: string[];
        values: {
          pendingAuthorPrompt?: {
            kind: string;
            draftSha?: string;
            findings?: unknown[];
          } | null;
        };
      }>(`${baseUrl}/threads/${thread2.thread_id}/state`);
      assert.ok(protectedPause.next.includes("await_author"));
      assert.equal(
        protectedPause.values.pendingAuthorPrompt?.kind,
        "protected_canon_approval",
        `Expected protected_canon_approval, got ${JSON.stringify(protectedPause.values.pendingAuthorPrompt)}`,
      );
      assert.ok((protectedPause.values.pendingAuthorPrompt?.findings?.length ?? 0) >= 1);
      const protectedDraftSha = protectedPause.values.pendingAuthorPrompt!.draftSha!;
      await waitStudioRun(baseUrl, thread2.thread_id, {
        assistant_id: assistantId,
        command: {
          resume: {
            kind: "protected_canon_approval",
            draftSha: protectedDraftSha,
            decision: "approve",
          },
        },
      });
      const protectedDone = await requestJson<{
        next: string[];
        values: { usage: TurnUsage };
      }>(`${baseUrl}/threads/${thread2.thread_id}/state`);
      assert.deepEqual(protectedDone.next, []);
      assert.equal(gitIn(studioStoryRoot, "rev-list", "--count", "HEAD"), "3");
      countUsage(protectedDone.values.usage);

      // The public Steering queue is exercised through StoryEngine.
      const steerRoot = join(workRoot, "steer-fixture");
      await mkdir(steerRoot, { recursive: true });
      const { storyRoot: steerStoryRoot } = await createHarborFixture(steerRoot, skillsDir);
      const steerCheckpointPath = join(workRoot, "steer.sqlite");
      let steeringRecord: { status: string; message: string } | undefined;
      let queuedSteering = false;

      const steerObserver = wrapObservingRuntime(
        createPiRuntimeProvider({
          sessionsDir: join(workRoot, "steer-sessions"),
          defaultProvider: DEFAULT_PROVIDER,
          defaultModel: modelCfg.spec,
          defaultThinking: modelCfg.thinking,
          boundedSingleStageUnits: true,
        }),
        {
          onRunStart(request) {
            if (!queuedSteering && request.role === "author") {
              queuedSteering = true;
              steeringRecord = steerEngine.queueSteering({
                ownerId: "bakeoff-owner",
                threadId: "steer-thread",
                message: "In the second Work unit, make sure the new character sheet mentions a brass pocket compass.",
              });
            }
          },
        },
      );
      const steerEngine = new StoryEngine({
        runtime: steerObserver.runtime,
        checkpointPath: steerCheckpointPath,
        skillsDir,
        roles: modelCfg.roles,
        tracing: { enabled: false },
      });
      t.after(() => steerEngine.close());

      const steerState = await steerEngine.startTurn({
        ownerId: "bakeoff-owner",
        threadId: "steer-thread",
        storyRoot: steerStoryRoot,
        objective:
          "Complete this in TWO separate sequential Work units (each with review: trivial): " +
          "(1) Add one sentence to characters/ada.md noting her wool watch coat. " +
          "(2) Create a new draft character characters/tavi.md for a ferry deckhand.",
        mode: "autonomous",
        requireFoundationApproval: false,
        budget: { maxWallTimeMs: 5 * 60_000, maxModelCalls: 40, maxCostUsd: 1.5 },
      });
      countUsage(steerState.usage);
      assert.equal(steerState.pendingAuthorPrompt, null);
      assert.ok(queuedSteering, "Expected Steering to be queued while Work unit 1 was active");
      assert.equal(steeringRecord?.status, "delivered", "Queued Steering must drain at the next intake_and_plan boundary");
      const steerFiles = await collectStoryMarkdownFiles(steerStoryRoot);
      const taviContent = [...steerFiles.entries()]
        .filter(([p]) => p.startsWith("characters/") && /tavi/i.test(p))
        .map(([, body]) => body)
        .join("\n");
      assert.match(taviContent, /compass/i, "Expected delivered boundary Steering to appear in Tavi's character sheet");

      details = {
        hitlModel: hitlModelId,
        foundationApprovalVerified: true,
        studioRewindVerified: true,
        protectedCanonApprovalVerified: true,
        boundarySteeringStatus: steeringRecord?.status,
        forkSourceCheckpointId: rewoundFork.checkpoint.checkpoint_id,
        forkDraftSha: fork.draftSha,
        forkCommitSha: forkDone.values.commitSha,
      };
      passed = true;
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      const telemetryPath = await writeScenarioTelemetry({
        runId: RUN_ID,
        scenario: "hitl",
        model: hitlModelId,
        provider: DEFAULT_PROVIDER,
        thinking: modelCfg.thinking,
        boundedUnits: modelCfg.boundedUnits,
        passed,
        ...(errorMessage ? { error: errorMessage } : {}),
        startedAt,
        finishedAt: new Date().toISOString(),
        wallTimeMs: Math.round(performance.now() - t0),
        usage: hitlUsage,
        commits: existsSync(join(studioStoryRoot, ".git"))
          ? gitIn(studioStoryRoot, "log", "--format=%h %s").split("\n").filter(Boolean)
          : [],
        details,
        ...(KEEP_STORIES ? { storyDir: workRoot } : {}),
      });
      console.log(`[bakeoff] hitl/${hitlModelId} passed=${passed} telemetry=${telemetryPath}`);
    }
  },
);
