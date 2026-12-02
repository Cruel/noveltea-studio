import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { chmod, cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { runNovelteaNarrative } from "../src/index.js";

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
