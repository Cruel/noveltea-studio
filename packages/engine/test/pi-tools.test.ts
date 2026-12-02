import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  createLocalWorkspaceBackend,
  createPiWorkspaceTools,
  READ_ONLY_TOOL_NAMES,
  resolveInstalledSkills,
  WRITER_TOOL_NAMES,
} from "../src/index.js";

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

async function executeTool(
  tools: readonly ToolDefinition[],
  name: string,
  params: Record<string, unknown>,
): Promise<string> {
  const tool = tools.find((t) => t.name === name);
  assert.ok(tool, `tool "${name}" not found`);
  const result = await tool.execute(
    "call-1",
    params as never,
    undefined,
    undefined,
    {} as never,
  );
  const first = result.content[0];
  assert.ok(first && first.type === "text", `tool "${name}" did not return text content`);
  return first.text;
}

async function withTempWorkspace(
  fn: (ctx: {
    repoDir: string;
    storyRoot: string;
    attachedSourcesRoot: string;
    headSha: string;
  }) => Promise<void>,
): Promise<void> {
  const tempRoot = await mkdtemp(join(tmpdir(), "nt-pitools-test-"));
  const repoDir = join(tempRoot, "repo");
  const storyRoot = join(repoDir, "story");
  const attachedSourcesRoot = join(tempRoot, "sources");
  try {
    await cp(HARBOR_NOTE_FIXTURE, storyRoot, { recursive: true });
    await mkdir(attachedSourcesRoot, { recursive: true });
    await writeFile(join(attachedSourcesRoot, "notes.md"), "# Raw Draft Notes\n", "utf8");

    await execFile("git", ["init", "-b", "main"], { cwd: repoDir });
    await execFile("git", ["config", "user.name", "NovelTea Test"], { cwd: repoDir });
    await execFile("git", ["config", "user.email", "test@noveltea.local"], { cwd: repoDir });
    await execFile("git", ["add", "."], { cwd: repoDir });
    await execFile("git", ["commit", "-m", "Initial harbor-note"], { cwd: repoDir });
    const { stdout } = await execFile("git", ["rev-parse", "HEAD"], { cwd: repoDir });

    await fn({ repoDir, storyRoot, attachedSourcesRoot, headSha: stdout.trim() });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

test("createPiWorkspaceTools exposes writer and read-only profiles with zero bash tool", async () => {
  await withTempWorkspace(async ({ storyRoot, attachedSourcesRoot }) => {
    const installedSkills = await resolveInstalledSkills({
      skillsDir: join(homedir(), "dev", "noveltea-skills", "skills"),
    });
    const backend = await createLocalWorkspaceBackend({
      storyRoot,
      attachedSourcesRoot,
      installedSkills,
    });

    const writerTools = createPiWorkspaceTools(backend, { profile: "writer" });
    const readOnlyTools = createPiWorkspaceTools(backend, { profile: "read-only" });

    assert.deepEqual(
      writerTools.map((t) => t.name),
      [...WRITER_TOOL_NAMES],
    );
    assert.deepEqual(
      readOnlyTools.map((t) => t.name),
      [...READ_ONLY_TOOL_NAMES],
    );

    assert.ok(!writerTools.some((t) => t.name === "bash"));
    assert.ok(!readOnlyTools.some((t) => t.name === "bash"));
    for (const mutating of ["write", "edit", "move", "delete"]) {
      assert.ok(writerTools.some((t) => t.name === mutating));
      assert.ok(!readOnlyTools.some((t) => t.name === mutating));
    }
  });
});

test("Pi writer and read-only tools execute file, git, skill-read, attachedSources, and noveltea_narrative operations", async () => {
  await withTempWorkspace(async ({ storyRoot, attachedSourcesRoot, headSha }) => {
    const installedSkills = await resolveInstalledSkills({
      skillsDir: join(homedir(), "dev", "noveltea-skills", "skills"),
    });
    const backend = await createLocalWorkspaceBackend({
      storyRoot,
      attachedSourcesRoot,
      installedSkills,
    });

    const writerTools = createPiWorkspaceTools(backend, { profile: "writer" });
    const readOnlyTools = createPiWorkspaceTools(backend, { profile: "read-only" });

    // Writer creates, edits, moves, and inspects Story files
    await executeTool(writerTools, "write", {
      path: "facts/temp-note.md",
      content: "Draft fact text\n",
    });
    await executeTool(writerTools, "move", {
      from: "facts/temp-note.md",
      to: "facts/harbor-bell.md",
    });
    await executeTool(writerTools, "edit", {
      path: "facts/harbor-bell.md",
      oldText: "Draft fact text",
      newText: "The harbor bell rings at dusk.",
    });

    // Read-only reviewer inspects git_status, git_diff, Story files, attachedSources, and installed skills
    const statusText = await executeTool(readOnlyTools, "git_status", {});
    assert.match(statusText, /facts\/harbor-bell\.md/);

    // Filename with embedded newline renders as a single escaped line in Pi git_status
    await writeFile(join(storyRoot, "facts", "split\nname.md"), "Newline test\n", "utf8");
    const newlineStatusText = await executeTool(readOnlyTools, "git_status", {});
    const newlineLines = newlineStatusText.split("\n");
    assert.equal(newlineLines.length, 2);
    assert.ok(newlineLines.some((line) => line.includes('facts/split\\nname.md')));
    await rm(join(storyRoot, "facts", "split\nname.md"));

    const diffText = await executeTool(readOnlyTools, "git_diff", { baseSha: headSha });
    assert.equal(diffText.trim(), ""); // Untracked file won't be in git diff until tracked; test modifying tracked file:

    await executeTool(writerTools, "edit", {
      path: "characters/ada.md",
      oldText: "title: Ada",
      newText: "title: Ada Vance",
    });
    const trackedDiff = await executeTool(readOnlyTools, "git_diff", { baseSha: headSha });
    assert.match(trackedDiff, /Ada Vance/);

    const grepText = await executeTool(readOnlyTools, "grep", { pattern: "Ada Vance" });
    assert.match(grepText, /characters\/ada\.md/);
    const findText = await executeTool(readOnlyTools, "find", { pattern: "ada.md" });
    assert.equal(findText.trim(), "characters/ada.md");
    const lsText = await executeTool(readOnlyTools, "ls", { path: "characters" });
    assert.match(lsText, /ada\.md/);

    const attachedText = await executeTool(readOnlyTools, "read", {
      path: "notes.md",
      scope: "attachedSources",
    });
    assert.match(attachedText, /Raw Draft Notes/);

    const skillText = await executeTool(readOnlyTools, "read", {
      path: installedSkills.get("nt-narrative-review").skillFile,
    });
    assert.match(skillText, /nt-narrative-review/);

    // Cleanup test fact so harbor-note validates cleanly via noveltea_narrative tool
    await executeTool(writerTools, "delete", { path: "facts/harbor-bell.md" });
    const narrativeText = await executeTool(readOnlyTools, "noveltea_narrative", {
      subcommand: "validate",
      args: ["--readiness"],
    });
    assert.match(narrativeText, /"success":true/);

    const narrativeDescription = readOnlyTools.find(tool => tool.name === "noveltea_narrative")!.description;
    assert.match(narrativeDescription, /validate:.*--base.*--position.*--readiness.*--detail/);
    assert.match(narrativeDescription, /readiness:.*--stage.*--view.*--milestone.*--detail/);
    assert.match(narrativeDescription, /metrics:.*route-index.*route.*budget/);
    assert.doesNotMatch(narrativeDescription, /--full|--summary/);
    for (const args of [
      ["--full"], ["--full=true"], ["--help", "--full"], ["--summary"],
      ["--detail", "route"], ["--detail", "route-index", "--id", "a", "--id", "b"],
      ["--detail", "event", "--id", "event.fake"], ["--unknown", "value"],
      ["--detail=route-index", "--position", "position.fake"], ["--", "--full"],
    ]) {
      await assert.rejects(() => executeTool(readOnlyTools, "noveltea_narrative", { subcommand: "metrics", args }), /detail|flag|argument/i);
    }
    for (const [subcommand, args] of [["help", []], ["help", ["validate"]], ["metrics", ["--help"]]] as const) {
      const help = await executeTool(readOnlyTools, "noveltea_narrative", { subcommand, args });
      assert.match(help, /--detail/);
      assert.doesNotMatch(help, /--full|--summary|--project|--test-report|--version/);
    }
    const index = JSON.parse(await executeTool(readOnlyTools, "noveltea_narrative", {
      subcommand: "metrics", args: ["--detail=route-index"],
    }));
    assert.equal(index.detail.selection.status, "matched");
    assert.ok(index.detail.items.length > 0);
    const route = JSON.parse(await executeTool(readOnlyTools, "noveltea_narrative", {
      subcommand: "metrics", args: ["--detail", "route", "--id", index.detail.items[0].id],
    }));
    assert.equal(route.detail.selection.status, "matched");
    assert.equal(route.detail.items.length, 1);
    const trusted = await backend.novelteaNarrative({ subcommand: "validate", args: ["--full"] });
    assert.ok(JSON.parse(trusted.stdout).catalog.records.length > 0);
    const metricsText = await executeTool(readOnlyTools, "noveltea_narrative", {
      subcommand: "metrics",
      args: [],
    });
    assert.equal(JSON.parse(metricsText).success, true);

    // Oversized stderr from noveltea_narrative is bounded in the Pi tool output too
    const noisyBinary = join(storyRoot, "..", "noisy-cli.mjs");
    await writeFile(
      noisyBinary,
      `#!${process.execPath}\nprocess.stdout.write("A".repeat(400));\nprocess.stderr.write("B".repeat(5000));\nprocess.exit(1);\n`,
      "utf8",
    );
    const { chmod } = await import("node:fs/promises");
    await chmod(noisyBinary, 0o755);
    const cappedBackend = await createLocalWorkspaceBackend({
      storyRoot,
      novelteaBinary: noisyBinary,
      maxNarrativeOutputBytes: 512,
    });
    const cappedTools = createPiWorkspaceTools(cappedBackend, { profile: "read-only" });
    const cappedText = await executeTool(cappedTools, "noveltea_narrative", {
      subcommand: "validate",
    });
    assert.ok(Buffer.byteLength(cappedText, "utf8") <= 512);
    assert.match(cappedText, /output truncated/i);

    // Confirm packages/engine has zero Web/HTTP, auth, or React dependencies (ADR 0006)
    const pkgJson = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const allDeps = [
      ...Object.keys(pkgJson.dependencies ?? {}),
      ...Object.keys(pkgJson.devDependencies ?? {}),
    ];
    for (const forbidden of ["react", "react-dom", "better-auth", "@tanstack/react-start", "express", "fastify", "hono"]) {
      assert.ok(!allDeps.includes(forbidden), `engine package must not depend on ${forbidden}`);
    }
  });
});
