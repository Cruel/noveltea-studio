import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { chmod, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { createLocalWorkspaceBackend, createDockerWorkspaceBackend, createPiWorkspaceTools, resolveInstalledSkills, buildRoleMethodology, runNovelteaNarrative, type NovelteaNarrativeRequest } from "../src/index.js";

const execFile = promisify(execFileCallback);
const HARBOR_NOTE_FIXTURE = join(
  homedir(),
  "dev",
  "noveltea-skills",
  "skills",
  "nt-catalog",
  "examples",
  "harbor-note",
);

async function withTempStoryRepo(
  fn: (ctx: { repoDir: string; storyRoot: string; headSha: string }) => Promise<void>,
): Promise<void> {
  const repoDir = await mkdtemp(join(tmpdir(), "nt-narrative-test-"));
  const storyRoot = join(repoDir, "story");
  try {
    await cp(HARBOR_NOTE_FIXTURE, storyRoot, { recursive: true });
    await execFile("git", ["init", "-b", "main"], { cwd: repoDir });
    await execFile("git", ["config", "user.name", "NovelTea Test"], { cwd: repoDir });
    await execFile("git", ["config", "user.email", "test@noveltea.local"], { cwd: repoDir });
    await execFile("git", ["add", "."], { cwd: repoDir });
    await execFile("git", ["commit", "-m", "Initial harbor-note story"], { cwd: repoDir });
    const { stdout } = await execFile("git", ["rev-parse", "HEAD"], { cwd: repoDir });
    await fn({ repoDir, storyRoot, headSha: stdout.trim() });
  } finally {
    await rm(repoDir, { recursive: true, force: true });
  }
}

test("runNovelteaNarrative runs validate --readiness, --milestone, and --position against real CLI", async () => {
  await withTempStoryRepo(async ({ storyRoot, headSha }) => {
    const summaryRes = await runNovelteaNarrative(
      {
        subcommand: "validate",
        args: [
          "--readiness",
          "--stage",
          "composition",
          "--milestone",
          "milestone.note-decided",
          "--position",
          "narrative-position.after-share",
          "--base",
          headSha,
        ],
      },
      { storyRoot },
    );

    assert.equal(summaryRes.exitCode, 0);
    assert.equal(summaryRes.truncated, false);
    const payload = JSON.parse(summaryRes.stdout) as {
      success: boolean;
      summary?: {
        readiness?: { clusters?: Array<{ id: string; minimum: string }> };
        coverage?: { positions?: Array<{ id: string }> };
      };
    };
    assert.equal(payload.success, true);
    assert.ok(
      payload.summary?.readiness?.clusters?.some(
        (c) => c.id === "milestone.note-decided" && c.minimum === "passed",
      ),
    );
    assert.ok(
      payload.summary?.coverage?.positions?.some(
        (p) => p.id === "narrative-position.after-share",
      ),
    );
  });
});

test("runNovelteaNarrative runs Story-wide context --kind review, metrics word counts, readiness, and help", async () => {
  await withTempStoryRepo(async ({ storyRoot }) => {
    const contextRes = await runNovelteaNarrative(
      { subcommand: "context", args: ["--kind", "review"] },
      { storyRoot },
    );
    assert.equal(contextRes.exitCode, 0);
    const contextJson = JSON.parse(contextRes.stdout) as {
      success: boolean;
      manifest?: { taskKind?: string; files?: unknown[] };
    };
    assert.equal(contextJson.success, true);
    assert.equal(contextJson.manifest?.taskKind, "review");
    assert.ok((contextJson.manifest?.files?.length ?? 0) > 0);

    const metricsRes = await runNovelteaNarrative(
      { subcommand: "metrics" },
      { storyRoot },
    );
    assert.equal(metricsRes.exitCode, 0);
    const metricsJson = JSON.parse(metricsRes.stdout) as {
      success: boolean;
      metrics?: {
        contentFootprint?: {
          totalWordCount?: number;
          authoredContent?: Array<{ wordCount?: number }>;
        };
        routeBounds?: { observedWordCount?: { min: number; max: number } };
      };
    };
    assert.equal(metricsJson.success, true);
    assert.ok((metricsJson.metrics?.contentFootprint?.totalWordCount ?? 0) > 0);
    assert.ok((metricsJson.metrics?.routeBounds?.observedWordCount?.max ?? 0) > 0);

    const readinessRes = await runNovelteaNarrative(
      { subcommand: "readiness", args: [] },
      { storyRoot },
    );
    assert.equal(readinessRes.exitCode, 0);
    assert.equal((JSON.parse(readinessRes.stdout) as { success: boolean }).success, true);

    const helpRes = await runNovelteaNarrative({ subcommand: "help" }, { storyRoot });
    assert.equal(helpRes.exitCode, 0);
    assert.match(helpRes.stdout, /narrative validate/);

    const flagHelpRes = await runNovelteaNarrative(
      { subcommand: "validate", args: ["--help"] },
      { storyRoot },
    );
    assert.equal(flagHelpRes.exitCode, 0);
    assert.match(flagHelpRes.stdout, /--full/);
  });
});

test("runNovelteaNarrative strips harmless leading story root args and duplicate host flags", async () => {
  await withTempStoryRepo(async ({ storyRoot }) => {
    for (const prefix of ["story", "./story", "/story", "story/"]) {
      const res = await runNovelteaNarrative(
        {
          subcommand: "validate",
          args: ["--no-daemon", "--json", prefix],
        },
        { storyRoot },
      );
      assert.equal(res.exitCode, 0, `expected exit 0 for prefix ${prefix}`);
      assert.equal((JSON.parse(res.stdout) as { success: boolean }).success, true);
    }
  });
});

test("runNovelteaNarrative rejects coverage, --project, --test-report, path-like args, and unsafe --base refs", async () => {
  await withTempStoryRepo(async ({ storyRoot }) => {
    await assert.rejects(
      () =>
        runNovelteaNarrative(
          { subcommand: "coverage" as never },
          { storyRoot },
        ),
      /subcommand|coverage/i,
    );

    for (const badArgs of [
      ["--project", "/tmp/other"],
      ["--project=/tmp/other"],
      ["--test-report", "suite.json"],
      ["--test-report=suite.json"],
      ["coverage"],
      ["../other-story", "--readiness"],
      ["/etc/passwd"],
      ["--full", "extra-positional"],
      ["--", "other-story"],
      ["--base", "main"],
      ["--base", "HEAD~1"],
      ["--base", "--full"],
      ["--summary"],
      ["--base=origin/main"],
      ["--position", "../escape"],
    ]) {
      await assert.rejects(
        () => runNovelteaNarrative({ subcommand: "validate", args: badArgs }, { storyRoot }),
        `expected rejection for args: ${JSON.stringify(badArgs)}`,
      );
    }

    // Valid HEAD ref is permitted
    const headRes = await runNovelteaNarrative(
      { subcommand: "validate", args: ["--base", "HEAD"] },
      { storyRoot },
    );
    assert.equal(headRes.exitCode, 0);
  });
});

test("runNovelteaNarrative truncates oversized full JSON responses with a compact-flag hint", async () => {
  await withTempStoryRepo(async ({ storyRoot }) => {
    const res = await runNovelteaNarrative(
      { subcommand: "validate", args: ["--full"] },
      { storyRoot, maxOutputBytes: 1024 },
    );
    assert.equal(res.exitCode, 0);
    assert.equal(res.truncated, true);
    assert.match(res.stdout, /--full/);
    assert.doesNotMatch(res.stdout, /--position/);
    assert.ok(Buffer.byteLength(res.stdout, "utf8") <= 1024);
    assert.ok(Buffer.byteLength(res.output, "utf8") <= 1024);
  });
});

test("runNovelteaNarrative enforces a single output byte budget across stdout and stderr", async () => {
  await withTempStoryRepo(async ({ repoDir, storyRoot }) => {
    const noisyBinary = join(repoDir, "noisy-noveltea.mjs");
    await writeFile(
      noisyBinary,
      `#!${process.execPath}\n` +
        `process.stdout.write("S".repeat(600));\n` +
        `process.stderr.write("E".repeat(4000));\n` +
        `process.exit(1);\n`,
      "utf8",
    );
    await chmod(noisyBinary, 0o755);

    const res = await runNovelteaNarrative(
      { subcommand: "validate" },
      { storyRoot, binary: noisyBinary, maxOutputBytes: 512 },
    );
    assert.equal(res.exitCode, 1);
    assert.equal(res.truncated, true);
    assert.ok(Buffer.byteLength(res.output, "utf8") <= 512);
    assert.ok(
      Buffer.byteLength(res.stdout, "utf8") + Buffer.byteLength(res.stderr, "utf8") <= 512,
    );
    assert.match(res.output, /output truncated/i);
  });
});

test("native validation ignores inherited Git repository overrides", async () => {
  await withTempStoryRepo(async ({ storyRoot, headSha }) => {
    const names = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX"];
    const previous = names.map((name) => [name, process.env[name]] as const);
    for (const name of names) process.env[name] = "/nonexistent/bogus-git-context";
    try {
      const result = await runNovelteaNarrative({ subcommand: "validate", args: ["--base", headSha] }, { storyRoot });
      assert.equal(result.exitCode, 0, result.output);
      assert.equal(JSON.parse(result.stdout).success, true);
    } finally {
      // Restore before the fixture cleanup and before another test starts.
      for (const [name, value] of previous) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    }
  });
});

test("truncated narrative output suggests only flags supported by the invoked subcommand", async () => {
  await withTempStoryRepo(async ({ storyRoot }) => {
    for (const [subcommand, args, expected, forbidden] of [
      ["validate", ["--full"], /--full/, /--position/],
      ["readiness", ["--full"], /--full/, /--position/],
      ["context", ["--kind", "review"], /--id.*--position/, /--full/],
      ["validate", [], /compact output still exceeds/, /re-run without --full/],
      ["metrics", ["--full"], /--full/, /--position/],
      ["help", [], /output truncated/, /re-run without --full|re-run with --position/],
    ] as const) {
      const res = await runNovelteaNarrative({ subcommand, args }, { storyRoot, maxOutputBytes: 512 });
      assert.equal(res.exitCode, 0, res.output);
      assert.equal(res.truncated, true, subcommand);
      const notice = res.output.slice(res.output.lastIndexOf("... [output truncated"));
      assert.match(notice, expected);
      assert.doesNotMatch(notice, forbidden);
    }
    const compact = await runNovelteaNarrative({ subcommand: "metrics", args: [] }, { storyRoot });
    assert.equal(compact.exitCode, 0, compact.output);
    assert.equal(JSON.parse(compact.stdout).success, true);
  });
});

// The same agent contract must work on the local and Docker host-dispatched
// paths; the transport cannot execute native CLI or raw shell operations.
test("every agent detail selector preserves native evidence in local and sandboxed backends", async () => {
  await withTempStoryRepo(async ({ storyRoot, headSha }) => {
    const skills = await resolveInstalledSkills({ skillsDir: join(homedir(), "dev/noveltea-skills/skills") });
    const local = await createLocalWorkspaceBackend({ storyRoot, installedSkills: skills });
    const docker = await createDockerWorkspaceBackend({
      storyRoot, installedSkills: skills, step: "reviewer", ownerId: "owner", threadId: "thread",
    }, {
      async acquire() { assert.fail("Native narrative queries must not acquire a file lease"); },
      async execute() { assert.fail("Native narrative queries must not execute a sandbox RPC"); },
      async renew() { assert.fail("Unexpected lease renewal"); },
      async dispose() { assert.fail("Unexpected lease disposal"); },
    });
    try {
      const validate = JSON.parse((await local.novelteaNarrative({ subcommand: "validate", args: ["--full", "--base", headSha] })).stdout);
      const metrics = JSON.parse((await local.novelteaNarrative({ subcommand: "metrics", args: ["--full"] })).stdout);
      const readiness = JSON.parse((await local.novelteaNarrative({ subcommand: "readiness", args: ["--full", "--milestone", "milestone.note-decided"] })).stdout);
      const catalog = validate.catalog, coverage = catalog.coverage;
      const route = metrics.metrics.routes[0];
      const routeIndex = metrics.metrics.routes.map(({ id, status, wordCount, narrativeMinutes, explorationMinutes, totalMinutes, durationIssues }: Record<string, unknown>) =>
        ({ id, status, wordCount, narrativeMinutes, explorationMinutes, totalMinutes,
          ...(Array.isArray(durationIssues) ? {
            durationIssueCodes: [...new Set(durationIssues.map(issue => issue.code))].sort(),
          } : {}) }));
      const requests: Array<{ request: NovelteaNarrativeRequest; rows: unknown[] }> = [
        { request: { subcommand: "metrics", args: ["--detail", "route-index"] }, rows: routeIndex },
        { request: { subcommand: "metrics", args: ["--detail", "route-index", "--id", "event.find-note"] }, rows: routeIndex.filter((_: unknown, i: number) => metrics.metrics.routes[i].completedEvents.includes("event.find-note")) },
        { request: { subcommand: "metrics", args: ["--id", route.chosenBranches[0], "--detail", "route-index"] }, rows: routeIndex.filter((_: unknown, i: number) => metrics.metrics.routes[i].chosenBranches.includes(route.chosenBranches[0])) },
        { request: { subcommand: "metrics", args: ["--detail", "route", "--id", route.id] }, rows: [route] },
        { request: { subcommand: "metrics", args: ["--detail", "budget"] }, rows: metrics.metrics.budgetFindings },
        { request: { subcommand: "validate", args: ["--detail", "event", "--id", "event.find-note"] }, rows: coverage.eventProgress.filter((r: { id: string }) => r.id === "event.find-note") },
        { request: { subcommand: "validate", args: ["--detail", "milestone-routes", "--id", "milestone.note-decided"] }, rows: coverage.milestoneRoutes },
        { request: { subcommand: "validate", args: ["--detail", "puzzle", "--id", "puzzle.verify-note"] }, rows: coverage.puzzleSolutions },
        { request: { subcommand: "validate", args: ["--base", headSha, "--detail", "impact-index"] }, rows: [] },
        { request: { subcommand: "readiness", args: ["--milestone", "milestone.note-decided", "--detail", "obligations"] }, rows: readiness.readiness.clusters[0].findings },
        { request: { subcommand: "readiness", args: ["--detail", "outstanding"] }, rows: readiness.readiness.outstanding },
      ];
      for (const backend of [local, docker]) {
        for (const { request, rows } of requests) {
          const res = await backend.agentNovelteaNarrative(request);
          assert.equal(res.exitCode, 0, res.output);
          assert.equal(res.truncated, false);
          const parsed = JSON.parse(res.stdout);
          assert.equal(parsed.protocolVersion, 1);
          assert.equal(parsed.detail.selection.status, "matched");
          assert.equal(parsed.detail.selection.truncated, false);
          assert.equal(parsed.detail.selection.count, rows.length);
          assert.deepEqual(parsed.detail.items, rows);
          assert.equal(parsed.detail.contractRevision, catalog.contractRevision);
          assert.ok(!parsed.catalog && !parsed.metrics && !parsed.readiness && !parsed.summary);
          if (request.args?.includes("impact-index")) {
            assert.equal(parsed.detail.protection.base, headSha);
            assert.deepEqual(parsed.detail.changed, []);
            assert.deepEqual(parsed.detail.moved, []);
          }
          if (request.args?.includes("route")) assert.equal(parsed.detail.catalogSourceRevision, metrics.metrics.catalogSourceRevision);
          if (request.args?.includes("event")) {
            assert.deepEqual(parsed.detail.branchProgress, coverage.branchProgress.filter((r: { event: string }) => r.event === "event.find-note"));
            assert.deepEqual(parsed.detail.unverifiedBranches, []);
          }
        }
        for (const args of [
          ["--detail", "route-index", "--id", "../../outside"],
          ["--detail", "route-index", "--id", "event.note#step/.."],
          ["--detail", "route", "--id", route.chosenBranches[0]],
        ]) await assert.rejects(backend.agentNovelteaNarrative({ subcommand: "metrics", args }), /path-like|branch IDs/);
        const combined = await backend.agentNovelteaNarrative({ subcommand: "validate", args: ["--base", headSha, "--readiness", "--detail", "outstanding"] });
        assert.equal(combined.exitCode, 0, combined.output);
        assert.equal(JSON.parse(combined.stdout).detail.protection.base, headSha);
        const missing = await backend.agentNovelteaNarrative({ subcommand: "validate", args: ["--detail", "event", "--id", "event.missing"] });
        assert.equal(missing.exitCode, 1);
        assert.equal(JSON.parse(missing.stdout).detail.selection.status, "no-match");
        const full = await backend.novelteaNarrative({ subcommand: "validate", args: ["--full"] });
        assert.ok(JSON.parse(full.stdout).catalog.records.length > 0);
        for (const request of [
          { subcommand: "validate", args: ["--full"] },
          { subcommand: "metrics", args: ["--full=false"] },
          { subcommand: "readiness", args: ["--help", "--full"] },
          { subcommand: "help", args: ["validate", "--full"] },
        ] as const) {
          await assert.rejects(backend.agentNovelteaNarrative(request), /trusted host.*--detail/);
        }
      }

      // Protect a decision at a verified baseline, then attempt a change. The
      // targeted result must preserve every protection finding and the status.
      const direction = join(storyRoot, "creative-direction/note.md");
      const original = await readFile(direction, "utf8");
      const protectedText = original.replace("origin: agent", "origin: user").replace("authority: delegated", "authority: user-protected");
      await writeFile(direction, protectedText);
      await execFile("git", ["add", "."], { cwd: storyRoot });
      await execFile("git", ["commit", "-m", "Protect setting"], { cwd: storyRoot });
      const base = (await execFile("git", ["rev-parse", "HEAD"], { cwd: storyRoot })).stdout.trim();
      await writeFile(direction, protectedText.replace("one harbor watch post", "two harbor watch posts"));
      const trusted = await local.novelteaNarrative({ subcommand: "validate", args: ["--full", "--base", base] });
      const full = JSON.parse(trusted.stdout);
      assert.notEqual(trusted.exitCode, 0);
      assert.ok(full.catalog.protection.findings.length > 0);
      const impacted = full.catalog.protection.impact.affected[0]?.id ?? "creative-direction.harbor-note";
      for (const backend of [local, docker]) {
        const request = { subcommand: "validate", args: ["--base", base, "--detail", "impact", "--id", impacted] } as const;
        const selected = await backend.agentNovelteaNarrative(request);
        const parsed = JSON.parse(selected.stdout);
        assert.equal(selected.exitCode, trusted.exitCode);
        assert.deepEqual(parsed.diagnostics, full.diagnostics);
        assert.deepEqual(parsed.detail.protection.findings, full.catalog.protection.findings);
        assert.equal(parsed.detail.protection.base, base);
        assert.deepEqual(parsed.detail.authorization, full.catalog.authorization);
        assert.deepEqual(parsed.detail.items, full.catalog.protection.impact.affected.filter((r: { id: string }) => r.id === impacted));
        // Artificial budget forces omission of detailed evidence but never
        // returns an invalid JSON fragment or a successful gate.
        const bounded = await backend.agentNovelteaNarrative(request, { maxOutputBytes: 512 });
        const incomplete = JSON.parse(bounded.output);
        assert.ok(bounded.truncated && Buffer.byteLength(bounded.output) <= 512);
        assert.equal(incomplete.success, false);
        assert.equal(incomplete.studioOutput.complete, false);
        assert.equal(incomplete.nativeExitCode, trusted.exitCode);
        if (!incomplete.studioOutput.authorityEvidenceOmitted) {
          assert.deepEqual(incomplete.diagnostics, full.diagnostics);
          assert.deepEqual(incomplete.protection.findings, full.catalog.protection.findings);
        }
        assert.doesNotMatch(bounded.output, /--full|--summary/);
      }
    } finally {
      await docker.dispose?.();
    }
  });
});

test("oversized agent JSON preserves complete safety evidence and provides targeted recovery without a partial document", async () => {
  await withTempStoryRepo(async ({ repoDir, storyRoot }) => {
    const native = {
      success: false, exitCode: 1, protocolVersion: 1,
      diagnostics: [{ code: "protected-decision-changed", message: "Approval required" }],
      detail: {
        selection: { kind: "impact", id: "event.changed", status: "matched", count: 1, total: 1, truncated: false },
        protection: { base: "a".repeat(40), findings: [{ id: "protected-decision" }] },
        authorization: { status: "approval-required" },
        items: [{ witness: "very long ".repeat(2000) }],
      },
    };
    const binary = join(repoDir, "large-cli.mjs");
    await writeFile(binary, `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(JSON.stringify(native))});\nprocess.exit(1);\n`);
    await chmod(binary, 0o755);
    const backend = await createLocalWorkspaceBackend({ storyRoot, novelteaBinary: binary, maxNarrativeOutputBytes: 2048 });
    const result = await backend.agentNovelteaNarrative({ subcommand: "validate", args: ["--base", "HEAD", "--detail", "impact", "--id", "event.changed"] });
    const incomplete = JSON.parse(result.output);
    assert.equal(result.truncated, true);
    assert.equal(result.exitCode, 1);
    assert.ok(Buffer.byteLength(result.output) <= 2048);
    assert.equal(incomplete.studioOutput.complete, false);
    assert.equal(incomplete.studioOutput.authorityEvidenceOmitted, false);
    assert.deepEqual(incomplete.diagnostics, native.diagnostics);
    assert.deepEqual(incomplete.protection, native.detail.protection);
    assert.deepEqual(incomplete.authorization, native.detail.authorization);
    assert.deepEqual(incomplete.nativeSelection, native.detail.selection);
    assert.ok(!incomplete.detail);
    assert.match(incomplete.studioOutput.recovery, /record ID/);
  });
});

test("installed role prompts, schema, help and compact report hints advertise scoped evidence only", async () => {
  const skills = await resolveInstalledSkills({ skillsDir: join(homedir(), "dev/noveltea-skills/skills") });
  await withTempStoryRepo(async ({ storyRoot }) => {
    const backend = await createLocalWorkspaceBackend({ storyRoot, installedSkills: skills });
    for (const role of ["planner", "author", "reviewer"] as const) {
      const methodology = await buildRoleMethodology(role, skills.list());
      assert.match(methodology.fullPrompt, /scoped detail queries/);
      assert.match(methodology.fullPrompt, /Explicit host execution contract/);
      assert.match(methodology.fullPrompt, /do not run the portable standalone workflow/);
      assert.doesNotMatch(methodology.fullPrompt, /## Protected revisions: request, proposal, confirmation/);
      assert.doesNotMatch(methodology.fullPrompt, /--full|--summary/);
      const tools = createPiWorkspaceTools(backend, { profile: role === "author" ? "writer" : "read-only" });
      const narrative = tools.find(t => t.name === "noveltea_narrative")!;
      assert.doesNotMatch(JSON.stringify(narrative.parameters) + narrative.description, /--full|--summary/);
    }
    // Skill references explicitly prohibit the old path; negative guidance is
    // intentional, not an advertisement for full reports.
    const authority = await backend.read({ path: "skill://nt-catalog/references/authority-and-validation.md" });
    assert.match(authority.content, /Execution ownership/);
    const cli = await backend.read({ path: "skill://nt-catalog/references/cli-reference.md" });
    assert.match(cli.content, /Never rely on `--full`/);
    assert.match(cli.content, /--detail route-index/);
    for (const subcommand of ["validate", "readiness", "metrics"] as const) {
      const res = await backend.agentNovelteaNarrative({ subcommand });
      assert.equal(res.exitCode, 0, res.output);
      assert.doesNotMatch(res.stdout, /--full|--summary/);
      assert.match(res.stdout, /--detail/);
    }
  });
});
