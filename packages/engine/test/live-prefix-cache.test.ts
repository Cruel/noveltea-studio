import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createAssistantMessageEventStream,
  type Api,
  type Context,
  type Model,
  type ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { getAgentDir, ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  buildRoleMethodology,
  createLocalWorkspaceBackend,
  createPiRuntimeProvider,
  createPiWorkspaceTools,
  resolveInstalledSkills,
  type InstalledSkill,
  type PiRole,
} from "../src/index.js";
import { createAskAuthorTool } from "../src/author-prompt.js";
import { createSubmitReviewTool, FINAL_REVIEW_LENSES, type ReviewFeedback } from "../src/editorial-review.js";

const enabled = process.env.NT_LIVE_TEST === "1";
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const outputRoot = resolve(process.env.NT_PREFIX_BENCHMARK_DIR ?? join(repoRoot, ".local/efficiency/prefix-cache-65"));
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const providerName = process.env.NT_LIVE_PROVIDER ?? "openai-codex";
const modelId = process.env.NT_LIVE_PREFIX_MODEL ?? "gpt-6-luna";
const thinking = (process.env.NT_LIVE_PREFIX_THINKING ?? "low") as "low" | "medium" | "high";
const skillsDir = process.env.NOVELTEA_SKILLS_DIR ?? process.env.NT_SKILLS_DIR ?? join(homedir(), "dev/noveltea-skills/skills");
const binary = process.env.NOVELTEA_BINARY ?? "noveltea";
const FIXED_PIN = "d6fb90d5424f325932923dc3cd6d23e0dc7e07e2";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function containsPin(repo: string, pin: string): boolean {
  try {
    return git(repo, "rev-parse", "--verify", `${pin}^{commit}`) === pin;
  } catch {
    return false;
  }
}

async function locateFixture(pin: string): Promise<string> {
  const explicit = process.env.NT_BENCHMARK_FOCUSED_REPO;
  if (explicit) {
    assert.ok(containsPin(explicit, pin), `Fixture repository ${explicit} does not contain ${pin}`);
    return resolve(explicit);
  }
  const root = process.env.NT_BENCHMARK_FIXTURE_ROOT ?? join(homedir(), "dev/noveltea-studio/apps/web/.local/studio-git");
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
  throw new Error(`Missing pinned fixture ${pin}; set NT_BENCHMARK_FOCUSED_REPO.`);
}

async function clonePinnedStory(workRoot: string, name: string, source: string, pin: string) {
  const repo = join(workRoot, name);
  git(workRoot, "clone", "--local", "--no-hardlinks", "--no-checkout", source, repo);
  git(repo, "checkout", "-qb", "benchmark", pin);
  git(repo, "remote", "remove", "origin");
  git(repo, "config", "user.name", "Prefix Benchmark");
  git(repo, "config", "user.email", "prefix-benchmark@noveltea.local");
  git(repo, "config", "commit.gpgsign", "false");
  assert.equal(git(repo, "rev-parse", "HEAD"), pin);
  return { repo, storyRoot: join(repo, "story") };
}

interface CallTelemetry {
  readonly label: string;
  readonly callIndex: number;
  readonly sessionIdSent: string | undefined;
  readonly transportSent: string | undefined;
  readonly uncachedInput: number;
  readonly cachedInput: number;
  readonly cacheWrite: number;
  readonly totalInput: number;
  readonly outputTokens: number;
  readonly ttftMs: number | null;
  readonly elapsedMs: number;
  readonly stopReason: string;
  readonly toolCalls: readonly string[];
  readonly readPaths: readonly string[];
}

function createObservedModelRuntime(base: ModelRuntime, getLabel: (context: Context) => string) {
  const calls: CallTelemetry[] = [];
  let seq = 0;

  const proxy = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "streamSimple") {
        return (model: Model<Api>, context: Context, streamOptions?: ModelsSimpleStreamOptions) => {
          const callIndex = ++seq;
          const label = getLabel(context);
          const started = performance.now();
          let firstEventAt: number | null = null;
          const source = target.streamSimple(model, context, streamOptions);
          const wrapped = createAssistantMessageEventStream();
          void (async () => {
            try {
              for await (const event of source) {
                if (firstEventAt === null && event.type !== "start") {
                  firstEventAt = performance.now();
                }
                wrapped.push(event);
              }
              const finalMsg = await source.result();
              const elapsedMs = Math.round(performance.now() - started);
              const ttftMs = firstEventAt !== null ? Math.round(firstEventAt - started) : null;
              const u = finalMsg.usage;
              const uncachedInput = (u?.input ?? 0) + (u?.cacheWrite ?? 0);
              const cachedInput = u?.cacheRead ?? 0;
              const toolCallBlocks = finalMsg.content.filter((b) => b.type === "toolCall");
              const readPaths = toolCallBlocks
                .filter((b) => b.name === "read")
                .map((b) => String((b.arguments as { path?: unknown })?.path ?? ""));
              calls.push({
                label,
                callIndex,
                sessionIdSent: streamOptions?.sessionId,
                transportSent: streamOptions?.transport,
                uncachedInput,
                cachedInput,
                cacheWrite: u?.cacheWrite ?? 0,
                totalInput: uncachedInput + cachedInput,
                outputTokens: u?.output ?? 0,
                ttftMs,
                elapsedMs,
                stopReason: finalMsg.stopReason,
                toolCalls: toolCallBlocks.map((b) => b.name),
                readPaths,
              });
              wrapped.end(finalMsg);
            } catch (error) {
              wrapped.end({
                role: "assistant",
                content: [],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: {
                  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: "error",
                errorMessage: error instanceof Error ? error.message : String(error),
                timestamp: Date.now(),
              });
            }
          })();
          return wrapped;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return { runtime: proxy, calls };
}

function isRedundantPreloadedSkillRead(readPath: string, preloadedNames: readonly string[]): boolean {
  const normalized = readPath.replace(/\\/g, "/");
  return preloadedNames.some((name) =>
    normalized === `skill://${name}/SKILL.md` || normalized.endsWith(`/${name}/SKILL.md`),
  );
}

function summarizeCalls(calls: readonly CallTelemetry[], preloadedNames: readonly string[]) {
  const uncachedInput = calls.reduce((s, c) => s + c.uncachedInput, 0);
  const cachedInput = calls.reduce((s, c) => s + c.cachedInput, 0);
  const outputTokens = calls.reduce((s, c) => s + c.outputTokens, 0);
  const peakContext = calls.reduce((m, c) => Math.max(m, c.totalInput), 0);
  const ttfts = calls.map((c) => c.ttftMs).filter((v): v is number => v !== null);
  const avgTtftMs = ttfts.length ? Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length) : null;
  const redundantSkillReads = calls.flatMap((c) =>
    c.readPaths.filter((p) => isRedundantPreloadedSkillRead(p, preloadedNames)),
  );
  const cacheMissCalls = calls.filter((c) => c.cachedInput === 0).length;
  return {
    modelCalls: calls.length,
    uncachedInput,
    cachedInput,
    outputTokens,
    peakContext,
    avgTtftMs,
    cacheMissCalls,
    redundantSkillReads,
  };
}

async function roleCorpusStats(role: PiRole, skills: readonly InstalledSkill[]) {
  const m = await buildRoleMethodology(role, skills);
  return {
    role,
    coreSkills: m.coreSkills,
    specialistSkills: m.specialistSkills,
    primedPrefixBytes: Buffer.byteLength(m.primedPrefix, "utf8"),
    specialistSuffixBytes: Buffer.byteLength(m.specialistSuffix, "utf8"),
    fullPromptBytes: Buffer.byteLength(m.fullPrompt, "utf8"),
  };
}

test(
  "live controlled prefix-cache verification: same-role cross-session hits and alternating growing histories vs unique-session baseline",
  { skip: !enabled, timeout: 15 * 60_000 },
  async (t) => {
    const sourceRepo = await locateFixture(FIXED_PIN);
    const workRoot = await mkdtemp(join(tmpdir(), "nt-live-prefix-65-"));
    t.after(() => rm(workRoot, { recursive: true, force: true }));
    await mkdir(outputRoot, { recursive: true });

    const inventory = await resolveInstalledSkills({ skillsDir });
    const baseModelRuntime = await ModelRuntime.create({
      authPath: join(getAgentDir(), "auth.json"),
      refreshOnCreate: false,
    });
    t.after(() => baseModelRuntime.settleCredentialWrites?.().catch(() => {}));

    const fullModel = `${providerName}/${modelId}`;
    const reviewerSkills = [inventory.get("nt-catalog"), inventory.get("nt-narrative-review")];
    const authorSkills = [inventory.get("nt-catalog"), inventory.get("nt-character-development")];
    const reviewerCorpus = await roleCorpusStats("reviewer", reviewerSkills);
    const authorCorpus = await roleCorpusStats("author", authorSkills);

    const arms = [];

    for (const mode of ["session", "shared"] as const) {
      // Unique ownerId per arm guarantees strict cache isolation between baseline and treatment.
      const armOwnerId = `live-prefix-65-${mode}-${randomUUID()}`;
      const armSessionsDir = join(workRoot, `sessions-${mode}`);
      await mkdir(armSessionsDir, { recursive: true });

      let activeLabel = "init";
      const observed = createObservedModelRuntime(baseModelRuntime, (context) => {
        const firstUser = context.messages.find((m) => m.role === "user");
        const text = firstUser ? JSON.stringify(firstUser.content) : "";
        for (const [lensName, lensDesc] of Object.entries(FINAL_REVIEW_LENSES)) {
          if (text.includes(lensDesc)) return `expA:${lensName}`;
        }
        return activeLabel;
      });
      const piProvider = createPiRuntimeProvider({
        modelRuntime: observed.runtime,
        sessionsDir: armSessionsDir,
        defaultProvider: providerName,
        defaultModel: fullModel,
        defaultThinking: thinking,
        codexPromptCache: mode,
      });

      // --- Experiment A: 3 independent Reviewer sessions (R1 primes; R2 and R3 run concurrently) ---
      const revFixture = await clonePinnedStory(workRoot, `rev-${mode}`, sourceRepo, FIXED_PIN);
      const revWorkspace = await createLocalWorkspaceBackend({
        storyRoot: revFixture.storyRoot,
        installedSkills: inventory,
        novelteaBinary: binary,
      });

      const expAStart = performance.now();
      const expABefore = observed.calls.length;
      const lensEntries = Object.entries(FINAL_REVIEW_LENSES) as Array<[keyof typeof FINAL_REVIEW_LENSES, string]>;
      const runLens = async ([lensName, lensDesc]: [string, string]) => {
        const reviews: ReviewFeedback[] = [];
        const sessionId = `rev-${lensName}-${randomUUID()}`;
        activeLabel = `expA:${lensName}`;
        await piProvider.run({
          ownerId: armOwnerId,
          threadId: `thread-expA-${lensName}`,
          sessionId,
          role: "reviewer",
          roleConfig: { model: fullModel, thinking },
          skills: reviewerSkills,
          tools: [
            ...createPiWorkspaceTools(revWorkspace, {
              profile: "read-only",
              gitDiffRange: { baseSha: FIXED_PIN, targetSha: FIXED_PIN },
            }),
            createSubmitReviewTool((review) => {
              reviews.push(review);
            }),
          ],
          extensions: [],
          prompt:
            `Focused review check on pinned Story revision ${FIXED_PIN}.\n` +
            `Lens: ${lensDesc}.\n` +
            `First call find to list the Story files, read creative-direction and one relevant character or event file, then submit exactly one concise verdict using submit_review.`,
          signal: AbortSignal.timeout(4 * 60_000),
          remainingBudget: { maxModelCalls: 12 },
        });
        assert.equal(reviews.length, 1, `Expected 1 verdict for ${mode}/${lensName}`);
        return { lens: lensName, verdict: reviews[0]!.verdict, blockers: reviews[0]!.blockers.length };
      };

      // Prime with first lens, then run remaining two lenses concurrently to test both warm reuse and concurrency.
      const firstLensResult = await runLens(lensEntries[0]!);
      const concurrentLensResults = await Promise.all([runLens(lensEntries[1]!), runLens(lensEntries[2]!)]);
      const expAActiveMs = Math.round(performance.now() - expAStart);
      const expACalls = observed.calls.slice(expABefore);
      assert.equal(git(revFixture.repo, "status", "--porcelain"), "", "Read-only reviewers must not modify Story");

      // --- Experiment B: Alternating growing Author histories (A1 -> A2 -> B1 -> A3 -> B2 -> C1) with real tool execution ---
      const expBStart = performance.now();
      const expBBefore = observed.calls.length;
      const authorWorkspaces = await Promise.all(
        ["A", "B", "C"].map(async (agent) => {
          const clone = await clonePinnedStory(workRoot, `author-${mode}-${agent}`, sourceRepo, FIXED_PIN);
          const ws = await createLocalWorkspaceBackend({
            storyRoot: clone.storyRoot,
            installedSkills: inventory,
            novelteaBinary: binary,
          });
          return { agent, ...clone, ws, sessionId: `author-${agent}-${randomUUID()}` };
        }),
      );

      const runAuthorStep = async (
        agentIndex: number,
        stepName: string,
        instruction: string,
      ) => {
        const target = authorWorkspaces[agentIndex]!;
        activeLabel = `expB:${stepName}`;
        await piProvider.run({
          ownerId: armOwnerId,
          threadId: `thread-expB-${target.agent}`,
          sessionId: target.sessionId,
          role: "author",
          roleConfig: { model: fullModel, thinking },
          skills: authorSkills,
          tools: [
            ...createPiWorkspaceTools(target.ws, { profile: "writer" }),
            createAskAuthorTool(() => {
              throw new Error("Author must not ask_author during this scripted edit step.");
            }),
          ],
          extensions: [],
          prompt: instruction,
          signal: AbortSignal.timeout(4 * 60_000),
          remainingBudget: { maxModelCalls: 8 },
        });
      };

      await runAuthorStep(
        0,
        "A1",
        "Inspect the Story with `find` and `read` the character file(s). Reply briefly with the protagonist's ID and title; do not modify files yet.",
      );
      await runAuthorStep(
        0,
        "A2",
        "Using `read` on the creative-direction file, summarize the premise in one sentence and run `noveltea_narrative` with subcommand `validate` (no extra args). Reply concisely.",
      );
      await runAuthorStep(
        1,
        "B1",
        "Independent fresh session B: call `find` to list all Story files, read one character file, and reply with its file path and character title.",
      );
      await runAuthorStep(
        0,
        "A3",
        "Continue session A: run `git_status` and confirm both the protagonist ID from step 1 and whether validation exited 0 in step 2. Reply in two concise lines.",
      );
      await runAuthorStep(
        1,
        "B2",
        "Continue session B: run `noveltea_narrative` with subcommand `validate` and reply with the exit status and record count.",
      );
      await runAuthorStep(
        2,
        "C1",
        "Independent fresh session C: call `ls` at the Story root and `read` the creative-direction file, then reply with its title.",
      );

      const expBActiveMs = Math.round(performance.now() - expBStart);
      const expBCalls = observed.calls.slice(expBBefore);

      arms.push({
        mode,
        ownerId: armOwnerId,
        experimentA: {
          activeWallTimeMs: expAActiveMs,
          verdicts: [firstLensResult, ...concurrentLensResults],
          summary: summarizeCalls(expACalls, reviewerSkills.map((s) => s.name)),
          calls: expACalls,
        },
        experimentB: {
          activeWallTimeMs: expBActiveMs,
          summary: summarizeCalls(expBCalls, authorSkills.map((s) => s.name)),
          calls: expBCalls,
        },
      });
    }

    const report = {
      schemaVersion: 1,
      runId,
      model: fullModel,
      thinking,
      fixedPin: FIXED_PIN,
      studioRevision: git(repoRoot, "rev-parse", "HEAD"),
      skillsRevision: git(skillsDir, "rev-parse", "HEAD"),
      roleCorpora: { reviewer: reviewerCorpus, author: authorCorpus },
      arms,
    };

    const outPath = join(outputRoot, `${runId}.json`);
    await writeFile(outPath, JSON.stringify(report, null, 2) + "\n");
    console.log(`[prefix-cache-65] report=${outPath}`);
    for (const arm of arms) {
      console.log(
        `[prefix-cache-65] arm=${arm.mode}` +
          ` expA(calls=${arm.experimentA.summary.modelCalls}, uncached=${arm.experimentA.summary.uncachedInput}, cached=${arm.experimentA.summary.cachedInput}, peak=${arm.experimentA.summary.peakContext}, avgTtftMs=${arm.experimentA.summary.avgTtftMs}, activeMs=${arm.experimentA.activeWallTimeMs}, redundantReads=${arm.experimentA.summary.redundantSkillReads.length})` +
          ` expB(calls=${arm.experimentB.summary.modelCalls}, uncached=${arm.experimentB.summary.uncachedInput}, cached=${arm.experimentB.summary.cachedInput}, peak=${arm.experimentB.summary.peakContext}, avgTtftMs=${arm.experimentB.summary.avgTtftMs}, activeMs=${arm.experimentB.activeWallTimeMs}, redundantReads=${arm.experimentB.summary.redundantSkillReads.length})`,
      );
    }

    // Verify correctness and zero redundant reads of already-preloaded SKILL.md files.
    const sharedArm = arms.find((a) => a.mode === "shared")!;
    assert.equal(sharedArm.experimentA.summary.redundantSkillReads.length, 0, "Reviewer must not re-read preloaded SKILL.md");
    assert.equal(sharedArm.experimentB.summary.redundantSkillReads.length, 0, "Author must not re-read preloaded SKILL.md");
    assert.ok(sharedArm.experimentA.summary.cachedInput > 0, "Expected live cross-session prefix cache hits in Experiment A");
    assert.ok(sharedArm.experimentB.summary.cachedInput > 0, "Expected live alternating-history cache hits in Experiment B");
  },
);
