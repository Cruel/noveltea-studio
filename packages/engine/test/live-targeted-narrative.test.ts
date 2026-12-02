import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { getAgentDir, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createLocalWorkspaceBackend, createPiWorkspaceTools, createPiRuntimeProvider, resolveInstalledSkills, runNovelteaNarrative, type NovelteaNarrativeRequest } from "../src/index.js";
import { createSubmitReviewTool, type ReviewFeedback } from "../src/editorial-review.js";

const PIN = "6f3b066fc94eedc08e038725d5a516c17686297f";
const BASE = "3ac59198b5087ca5fd338075f7f0a036eb6b70a1";
const EVENT = "event.evidence-payoff-choice";
const MILESTONE = "milestone.evidence-payoff-choice";
const enabled = process.env.NT_LIVE_TARGETED_NARRATIVE === "1";

const measure = (text: string) => ({ bytes: Buffer.byteLength(text), estimatedTokens: Math.ceil(text.length / 4) });

test("live Story5 reviewers retrieve exact pacing and progression evidence without full reports", { skip: !enabled, timeout: 240_000 }, async t => {
  const repo = process.env.NT_TARGETED_STORY_REPO;
  assert.ok(repo, "Set NT_TARGETED_STORY_REPO to a disposable checkout of the Story5 pin");
  const storyRoot = join(repo, "story5");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  assert.equal(git("rev-parse", "HEAD"), PIN);
  assert.equal(git("status", "--porcelain", "--", "story5"), "");
  const binary = process.env.NOVELTEA_BINARY ?? "noveltea";
  const skills = await resolveInstalledSkills({ skillsDir: process.env.NOVELTEA_SKILLS_DIR ?? join(homedir(), "dev/noveltea-skills/skills") });
  const backend = await createLocalWorkspaceBackend({ storyRoot, installedSkills: skills, novelteaBinary: binary });
  const dir = await mkdtemp(join(tmpdir(), "nt66-live-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outputDir = resolve(process.env.NT_TARGETED_BENCHMARK_DIR ?? join(process.cwd(), "../../.local/targeted-narrative-66"));
  await mkdir(outputDir, { recursive: true });
  const modelRuntime = await ModelRuntime.create({ authPath: join(getAgentDir(), "auth.json"), refreshOnCreate: false });
  t.after(() => modelRuntime.settleCredentialWrites?.().catch(() => {}));
  const model = process.env.NT_TARGETED_MODEL ?? "openai-codex/gpt-6-luna";
  const runtime = createPiRuntimeProvider({ modelRuntime, sessionsDir: join(dir, "sessions"), defaultModel: model, defaultThinking: "low" });
  const reviewerSkills = [skills.get("nt-catalog"), skills.get("nt-narrative-review")];

  // Trusted references are computed only by the harness, never supplied to the model.
  const full = async (request: NovelteaNarrativeRequest) => {
    const res = await runNovelteaNarrative(request, { storyRoot, binary, maxOutputBytes: 16 * 1024 * 1024 });
    assert.equal(res.exitCode, 0, res.output);
    assert.equal(res.truncated, false);
    return { report: JSON.parse(res.stdout), ...measure(res.stdout) };
  };
  const metrics = await full({ subcommand: "metrics", args: ["--full"] });
  const validation = await full({ subcommand: "validate", args: ["--full", "--base", BASE] });
  const readiness = await full({ subcommand: "readiness", args: ["--full", "--stage", "composition", "--view", "design", "--milestone", MILESTONE] });
  const routes = metrics.report.metrics.routes.filter((r: { completedEvents: string[] }) => r.completedEvents.includes(EVENT));
  const route = routes[0];
  const expectedBudget = metrics.report.metrics.budgetFindings.find((r: { routeId: string }) => r.routeId === route.id);
  const event = validation.report.catalog.coverage.eventProgress.find((r: { id: string }) => r.id === EVENT);
  const impact = validation.report.catalog.protection.impact.affected.find((r: { id: string }) => r.id === EVENT);
  const results: unknown[] = [];
  const ownerId = "nt66-" + randomUUID();
  async function review(label: string, prompt: string, expected: string[], requiredKinds: string[], baseline: { bytes: number; estimatedTokens: number }) {
    const calls: Array<{ request: NovelteaNarrativeRequest; bytes: number; estimatedTokens: number; exitCode?: number; error?: string }> = [];
    const reviews: ReviewFeedback[] = [];
    const tools = createPiWorkspaceTools(backend, { profile: "read-only" }).map(tool => {
      if (tool.name !== "noveltea_narrative") return tool;
      return { ...tool, async execute(...params: Parameters<typeof tool.execute>) {
        const request = params[1] as NovelteaNarrativeRequest;
        try {
          const result = await tool.execute(...params);
          const text = result.content.map(item => item.type === "text" ? item.text : "").join("");
          const parsed = JSON.parse(text);
          calls.push({ request, ...measure(text), exitCode: parsed.exitCode });
          return result;
        } catch (error) {
          calls.push({ request, bytes: 0, estimatedTokens: 0, error: String(error) });
          throw error;
        }
      } };
    });
    const usage = await runtime.run({
      ownerId, threadId: label, sessionId: randomUUID(), role: "reviewer", roleConfig: { model, thinking: "low" },
      skills: reviewerSkills, tools: [...tools, createSubmitReviewTool(result => reviews.push(result))], extensions: [],
      prompt: `This is a read-only, focused Editorial evidence check of pinned Story revision ${PIN}. ${prompt} Use actual native evidence, not guesses. Submit one concise verdict using submit_review; include all requested exact facts in summary. Do not modify files. Distinguish structural evidence from playtesting and author consent.`,
      signal: AbortSignal.timeout(110_000), remainingBudget: { maxModelCalls: 12 },
    });
    const bytes = calls.reduce((total, row) => total + row.bytes, 0);
    const estimatedTokens = calls.reduce((total, row) => total + row.estimatedTokens, 0);
    const score = { label, usage, baseline, bytes, estimatedTokens, calls, reviews };
    results.push(score);
    console.log(JSON.stringify(score));
    await writeFile(join(outputDir, "latest.json"), JSON.stringify({ pin: PIN, base: BASE, model, results }, null, 2));
    assert.equal(reviews.length, 1);
    for (const value of expected) assert.ok(reviews[0]!.summary.replace(/(\d),(?=\d{3}\b)/g, "$1").includes(value), `Missing ${value}: ${reviews[0]!.summary}`);
    for (const kind of requiredKinds) assert.ok(calls.some(row => row.request.args?.includes(kind)), `Missing selector ${kind}`);
    assert.ok(calls.every(row => !row.error && row.exitCode === 0 && !row.request.args?.some(arg => /--full|--summary/.test(arg))), "Unexpected tool error or prohibited request");
    assert.ok(bytes < baseline.bytes && estimatedTokens < baseline.estimatedTokens);
    assert.equal(git("status", "--porcelain", "--", "story5"), "");
  }
  await review("pacing", `Find the exact number of witnessed routes containing ${EVENT}. For the lexicographically first route fingerprint, retrieve its full selected route row, report its fingerprint, word count, total duration bounds and disposition branch, and retrieve the exact budget finding for that fingerprint (report its code). Use targeted metrics evidence; the route index alone is not enough.`,
    [String(routes.length), route.id, String(route.wordCount), String(route.totalMinutes.min_minutes), String(route.totalMinutes.max_minutes), route.chosenBranches.find((id: string) => id.includes("disposition-before-purge")), expectedBudget.code],
    ["route-index", "route", "budget"], { bytes: metrics.bytes, estimatedTokens: metrics.estimatedTokens });
  await review("progression", `For ${EVENT} and ${MILESTONE}, retrieve the Event witness and branch-progress table, the Milestone alternatives, and the changed/affected evidence against base ${BASE} (both the index and this exact affected row). Check composition/design readiness with --detail obligations --stage composition --view design --milestone (no --id filter: a passed Milestone may have no obligations). Do not combine --position with any --detail query. Report the Event's witness IDs, each disposition branch ID, number of Milestone alternatives, exact affected-row reason, base SHA, Protected canon status and readiness minimum. Do not conflate those with independent review or authorization.`,
    [...event.witness, "preserve-private-copy", "disclose-bounded-finding", "entrust-source-record", impact.reason, BASE, "checked", "passed"],
    ["event", "milestone-routes", "impact-index", "impact", "obligations"],
    { bytes: validation.bytes + readiness.bytes, estimatedTokens: validation.estimatedTokens + readiness.estimatedTokens });
});
