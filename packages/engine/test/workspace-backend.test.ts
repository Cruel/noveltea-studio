import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  createLocalWorkspaceBackend,
  resolveInstalledSkills,
} from "../src/index.js";

const execFile = promisify(execFileCallback);

async function withTempWorktree(
  fn: (ctx: {
    tempRoot: string;
    repoDir: string;
    storyRoot: string;
    attachedSourcesRoot: string;
    initialSha: string;
  }) => Promise<void>,
): Promise<void> {
  const tempRoot = await mkdtemp(join(tmpdir(), "nt-workspace-test-"));
  const originRepoDir = join(tempRoot, "origin-repo");
  const worktreeDir = join(tempRoot, "thread-worktree");
  const storyRoot = join(worktreeDir, "story");
  const attachedSourcesRoot = join(tempRoot, "attached-sources");
  try {
    await mkdir(join(originRepoDir, "story", "characters"), { recursive: true });
    await mkdir(attachedSourcesRoot, { recursive: true });
    await writeFile(
      join(originRepoDir, "story", "characters", "ada.md"),
      "---\nid: character.ada\n---\nAda watches the pier.\n",
      "utf8",
    );
    await writeFile(join(originRepoDir, "README.md"), "Outside story root\n", "utf8");
    await writeFile(
      join(attachedSourcesRoot, "manuscript.txt"),
      "Chapter 1: The fog rolled in over the dock.\n",
      "utf8",
    );

    await execFile("git", ["init", "-b", "main"], { cwd: originRepoDir });
    await execFile("git", ["config", "user.name", "NovelTea Test"], { cwd: originRepoDir });
    await execFile("git", ["config", "user.email", "test@noveltea.local"], { cwd: originRepoDir });
    await execFile("git", ["add", "."], { cwd: originRepoDir });
    await execFile("git", ["commit", "-m", "Initial story commit"], { cwd: originRepoDir });
    await execFile(
      "git",
      ["worktree", "add", "-b", "thread/test", worktreeDir, "main"],
      { cwd: originRepoDir },
    );
    const { stdout } = await execFile("git", ["rev-parse", "HEAD"], { cwd: worktreeDir });

    await fn({
      tempRoot,
      repoDir: worktreeDir,
      storyRoot,
      attachedSourcesRoot,
      initialSha: stdout.trim(),
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

test("LocalWorkspaceToolBackend creates, reads, edits, searches, moves, and deletes Story files", async () => {
  await withTempWorktree(async ({ storyRoot }) => {
    const backend = await createLocalWorkspaceBackend({ storyRoot });

    // Write automatically creates nested parent directories
    const writeRes = await backend.write({
      path: "world-entitys/dock.md",
      content: "---\nid: world-entity.dock\n---\nThe timber dock groans in the tide.\n",
    });
    assert.equal(writeRes.path, "world-entitys/dock.md");
    assert.equal(writeRes.created, true);

    // Move fixes a directory typo cleanly without bash
    const moveRes = await backend.move({
      from: "world-entitys/dock.md",
      to: "world-entities/dock.md",
    });
    assert.equal(moveRes.to, "world-entities/dock.md");

    // Edit updates file text in place
    const editRes = await backend.edit({
      path: "world-entities/dock.md",
      oldText: "groans in the tide",
      newText: "creaks beneath fresh snow",
    });
    assert.equal(editRes.replacements, 1);

    // Read verifies updated content and supports /story prefix
    const readRes = await backend.read({ path: "/story/world-entities/dock.md" });
    assert.match(readRes.content, /creaks beneath fresh snow/);

    // Grep, find, and ls inspect canonical Story files
    const grepRes = await backend.grep({ pattern: "fresh snow" });
    assert.equal(grepRes.matches.length, 1);
    assert.equal(grepRes.matches[0]?.path, "world-entities/dock.md");

    const findRes = await backend.find({ pattern: "*.md" });
    assert.deepEqual(findRes.entries, ["characters/ada.md", "world-entities/dock.md"]);

    const lsRes = await backend.ls({ path: "world-entities" });
    assert.deepEqual(lsRes.entries, [{ name: "dock.md", type: "file" }]);

    // Delete removes obsolete file and empty typo directory
    const delFileRes = await backend.delete({ path: "world-entities/dock.md" });
    assert.equal(delFileRes.deleted, true);
    const delDirRes = await backend.delete({ path: "world-entitys", recursive: true });
    assert.equal(delDirRes.deleted, true);

    const afterFind = await backend.find();
    assert.deepEqual(afterFind.entries, ["characters/ada.md"]);
  });
});

test("LocalWorkspaceToolBackend rejects path traversal, external absolute paths, and symlink escapes across every operation", async () => {
  await withTempWorktree(async ({ tempRoot, repoDir, storyRoot }) => {
    const secretFile = join(tempRoot, "secret.txt");
    const outsideDir = join(tempRoot, "outside-dir");
    await writeFile(secretFile, "SECRET_CONTENT\n", "utf8");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "nested.txt"), "OUTSIDE_NESTED\n", "utf8");

    await symlink(secretFile, join(storyRoot, "escape-link.md"));
    await symlink(outsideDir, join(storyRoot, "escape-dir"));

    const backend = await createLocalWorkspaceBackend({ storyRoot });

    for (const badPath of [
      "../README.md",
      "characters/../../README.md",
      "/etc/passwd",
      secretFile,
      "/story/../README.md",
      ".git/HEAD",
      "escape-link.md",
      "escape-dir/nested.txt",
    ]) {
      await assert.rejects(() => backend.read({ path: badPath }), `read should reject ${badPath}`);
      await assert.rejects(
        () => backend.write({ path: badPath, content: "pwned" }),
        `write should reject ${badPath}`,
      );
      await assert.rejects(
        () => backend.edit({ path: badPath, oldText: "a", newText: "b" }),
        `edit should reject ${badPath}`,
      );
      await assert.rejects(
        () => backend.delete({ path: badPath }),
        `delete should reject ${badPath}`,
      );
      await assert.rejects(
        () => backend.move({ from: badPath, to: "characters/moved.md" }),
        `move(from) should reject ${badPath}`,
      );
      await assert.rejects(
        () => backend.move({ from: "characters/ada.md", to: badPath }),
        `move(to) should reject ${badPath}`,
      );
    }

    // Writing a brand-new file through an escaping directory symlink is also rejected
    await assert.rejects(
      () => backend.write({ path: "escape-dir/new-file.md", content: "escape" }),
    );
    await assert.rejects(() => backend.ls({ path: "../" }));
    await assert.rejects(() => backend.ls({ path: "escape-dir" }));
    await assert.rejects(() => backend.find({ path: "escape-dir" }));
    await assert.rejects(() => backend.grep({ pattern: "SECRET", path: "escape-dir" }));

    // Searching from Story root never leaks symlinked external content
    const grepAll = await backend.grep({ pattern: "SECRET_CONTENT" });
    assert.equal(grepAll.matches.length, 0);
    const grepOutside = await backend.grep({ pattern: "OUTSIDE_NESTED" });
    assert.equal(grepOutside.matches.length, 0);
    const findAll = await backend.find();
    assert.deepEqual(findAll.entries, ["characters/ada.md"]);

    // Outside files remain untouched
    assert.equal(await readFile(secretFile, "utf8"), "SECRET_CONTENT\n");
    assert.equal(await readFile(join(repoDir, "README.md"), "utf8"), "Outside story root\n");
  });
});

test("LocalWorkspaceToolBackend enforces file size and file count caps", async () => {
  await withTempWorktree(async ({ storyRoot }) => {
    const backend = await createLocalWorkspaceBackend({
      storyRoot,
      maxFileBytes: 64,
      maxFileCount: 2,
    });

    await assert.rejects(
      () => backend.write({ path: "characters/too-big.md", content: "x".repeat(100) }),
      /size|limit|bytes/i,
    );

    // Existing ada.md = 1 file; writing a 2nd succeeds, 3rd exceeds maxFileCount=2
    await backend.write({ path: "characters/ben.md", content: "Ben.\n" });
    await assert.rejects(
      () => backend.write({ path: "characters/cora.md", content: "Cora.\n" }),
      /count|limit/i,
    );
    // Overwriting an existing file does not violate maxFileCount
    await backend.write({ path: "characters/ben.md", content: "Ben updated.\n" });
  });
});

test("LocalWorkspaceToolBackend isolates read-only attachedSources and allows host-resolved skill reads", async () => {
  await withTempWorktree(async ({ storyRoot, attachedSourcesRoot }) => {
    const installedSkills = await resolveInstalledSkills({
      skillsDir: join(homedir(), "dev", "noveltea-skills", "skills"),
    });
    const backend = await createLocalWorkspaceBackend({
      storyRoot,
      attachedSourcesRoot,
      installedSkills,
    });

    const sourceLs = await backend.ls({ scope: "attachedSources" });
    assert.deepEqual(sourceLs.entries, [{ name: "manuscript.txt", type: "file" }]);

    const sourceRead = await backend.read({
      path: "manuscript.txt",
      scope: "attachedSources",
    });
    assert.match(sourceRead.content, /fog rolled in/);

    const sourceGrep = await backend.grep({
      pattern: "Chapter 1",
      scope: "attachedSources",
    });
    assert.equal(sourceGrep.matches.length, 1);
    assert.equal(sourceGrep.matches[0]?.path, "manuscript.txt");

    // attachedSources cannot escape or read Story files via traversal
    await assert.rejects(() =>
      backend.read({ path: "../repo/story/characters/ada.md", scope: "attachedSources" }),
    );

    // Reading exact installed skill path works read-only
    const skillPath = installedSkills.get("nt-catalog").skillFile;
    const skillRead = await backend.read({ path: skillPath });
    assert.match(skillRead.content, /nt-catalog/);
    const logical = "skill://nt-catalog/SKILL.md";
    assert.equal((await backend.read({ path: logical })).content, skillRead.content);
    for (const path of ["skill://unknown/SKILL.md", "skill://nt-catalog/../nt-worldbuilding/SKILL.md",
      "skill://nt-catalog/references/../SKILL.md", installedSkills.get("nt-catalog").rootDir + "/references/../SKILL.md"]) {
      await assert.rejects(() => backend.read({ path }));
    }
    await assert.rejects(() => backend.read({ path: logical, scope: "attachedSources" }));
    await assert.rejects(() => backend.write({ path: logical, content: "overwrite" }));
    await assert.rejects(() => backend.edit({ path: logical, oldText: "nt-catalog", newText: "changed" }));
    await assert.rejects(() => backend.delete({ path: logical }));
    await assert.rejects(() => backend.move({ from: logical, to: "scratch.md" }));
    await assert.rejects(() => backend.move({ from: "characters/ada.md", to: logical }));

    // Writing to an installed skill path is rejected
    await assert.rejects(() => backend.write({ path: skillPath, content: "overwrite" }));
  });
});

test("LocalWorkspaceToolBackend reports working-tree and commit-to-commit Story git_status and git_diff", async () => {
  await withTempWorktree(async ({ repoDir, storyRoot, initialSha }) => {
    const backend = await createLocalWorkspaceBackend({ storyRoot });

    const initialStatus = await backend.gitStatus();
    assert.equal(initialStatus.clean, true);
    assert.deepEqual(initialStatus.entries, []);

    // Modify a file inside /story and one outside /story
    await backend.edit({
      path: "characters/ada.md",
      oldText: "Ada watches the pier.",
      newText: "Ada watches the lantern on the pier.",
    });
    await backend.write({
      path: "facts/lantern.md",
      content: "---\nid: fact.lantern\n---\nThe harbor lantern is lit.\n",
    });
    await writeFile(join(repoDir, "README.md"), "Changed outside story\n", "utf8");

    const dirtyStatus = await backend.gitStatus();
    assert.equal(dirtyStatus.clean, false);
    assert.ok(dirtyStatus.entries.some((e) => e.path.endsWith("characters/ada.md")));
    assert.ok(dirtyStatus.entries.some((e) => e.path.endsWith("facts/lantern.md")));
    // Changes outside /story are not included in Story git_status
    assert.ok(!dirtyStatus.entries.some((e) => e.path.includes("README.md")));

    const workingDiff = await backend.gitDiff({ baseSha: initialSha });
    assert.match(workingDiff.diff, /lantern on the pier/);
    assert.match(workingDiff.diff, /diff --git a\/characters\/ada.md b\/characters\/ada.md/);
    assert.doesNotMatch(workingDiff.diff, /[ab]\/story\/characters/);
    const stat = await backend.gitDiff({ baseSha: initialSha, statOnly: true });
    assert.match(stat.diff, /characters\/ada.md/);
    assert.doesNotMatch(stat.diff, /story\/characters/);
    assert.ok(!workingDiff.diff.includes("Changed outside story"));

    // Commit Story changes and verify commit-to-commit diff
    await execFile("git", ["add", "story"], { cwd: repoDir });
    await execFile("git", ["commit", "-m", "Update Ada and add lantern"], { cwd: repoDir });
    const { stdout: secondShaRaw } = await execFile("git", ["rev-parse", "HEAD"], { cwd: repoDir });
    const secondSha = secondShaRaw.trim();

    const commitDiff = await backend.gitDiff({
      baseSha: initialSha,
      targetSha: secondSha,
    });
    assert.match(commitDiff.diff, /lantern on the pier/);
    assert.match(commitDiff.diff, /The harbor lantern is lit/);

    // Unsafe refs are rejected
    await assert.rejects(() => backend.gitDiff({ baseSha: "--exec=id" }));
    await assert.rejects(() => backend.gitDiff({ baseSha: "main" }));
  });
});

test("LocalWorkspaceToolBackend rejects attachedSources overlapping or nested with storyRoot", async () => {
  await withTempWorktree(async ({ repoDir, storyRoot }) => {
    const nestedInsideStory = join(storyRoot, "nested-sources");
    await mkdir(nestedInsideStory, { recursive: true });
    const symlinkToStory = join(repoDir, "story-alias");
    await symlink(storyRoot, symlinkToStory);

    // Identical root
    await assert.rejects(
      () => createLocalWorkspaceBackend({ storyRoot, attachedSourcesRoot: storyRoot }),
      /isolated|overlap|nested/i,
    );
    // attachedSources nested inside storyRoot
    await assert.rejects(
      () => createLocalWorkspaceBackend({ storyRoot, attachedSourcesRoot: nestedInsideStory }),
      /isolated|overlap|nested/i,
    );
    // storyRoot nested inside attachedSources
    await assert.rejects(
      () => createLocalWorkspaceBackend({ storyRoot, attachedSourcesRoot: repoDir }),
      /isolated|overlap|nested/i,
    );
    // Symlink alias resolving to storyRoot
    await assert.rejects(
      () => createLocalWorkspaceBackend({ storyRoot, attachedSourcesRoot: symlinkToStory }),
      /isolated|overlap|nested/i,
    );
  });
});

test("LocalWorkspaceToolBackend enforces literal Git pathspecs in gitDiff", async () => {
  await withTempWorktree(async ({ storyRoot, initialSha }) => {
    const backend = await createLocalWorkspaceBackend({ storyRoot });

    await backend.edit({
      path: "characters/ada.md",
      oldText: "Ada watches the pier.",
      newText: "Ada watches the foghorn.",
    });

    // Exact literal path shows the diff
    const exactDiff = await backend.gitDiff({
      baseSha: initialSha,
      path: "characters/ada.md",
    });
    assert.match(exactDiff.diff, /foghorn/);

    // Glob / pathspec wildcards must be treated literally and not match characters/ada.md
    const globDiff = await backend.gitDiff({
      baseSha: initialSha,
      path: "characters/*.md",
    });
    assert.equal(globDiff.diff.trim(), "");

    const magicDiff = await backend.gitDiff({
      baseSha: initialSha,
      path: ":(glob)characters/*.md",
    });
    assert.equal(magicDiff.diff.trim(), "");
  });
});

test("LocalWorkspaceToolBackend bounds grep and find traversal by maxFileCount and clamps result limits", async () => {
  await withTempWorktree(async ({ storyRoot }) => {
    // Seed 5 files directly in storyRoot (1 existing ada.md + 4 more)
    for (const name of ["b.md", "c.md", "d.md", "e.md"]) {
      await writeFile(join(storyRoot, "characters", name), `match-line ${name}\nmatch-line-2 ${name}\n`, "utf8");
    }

    const backend = await createLocalWorkspaceBackend({
      storyRoot,
      maxFileCount: 2,
      maxGrepMatches: 100,
      maxFindResults: 2,
    });

    // Traversal stops at maxFileCount=2 even when caller asks for a huge limit
    const findRes = await backend.find({ maxResults: 9999 });
    assert.equal(findRes.entries.length, 2);
    assert.equal(findRes.truncated, true);

    const grepCappedByFiles = await backend.grep({ pattern: "match-line", maxMatches: 9999 });
    // At most 2 files visited regardless of filesystem directory order
    assert.ok(new Set(grepCappedByFiles.matches.map((m) => m.path)).size <= 2);
    assert.equal(grepCappedByFiles.truncated, true);

    // With higher file count, caller maxMatches is still clamped to host maxGrepMatches=3
    const matchCappedBackend = await createLocalWorkspaceBackend({
      storyRoot,
      maxFileCount: 20,
      maxGrepMatches: 3,
      maxFindResults: 2,
    });
    const grepClamped = await matchCappedBackend.grep({ pattern: "match-line", maxMatches: 9999 });
    assert.equal(grepClamped.matches.length, 3);
    assert.equal(grepClamped.truncated, true);

    const findClamped = await matchCappedBackend.find({ maxResults: 9999 });
    assert.equal(findClamped.entries.length, 2);
    assert.equal(findClamped.truncated, true);
  });
});

test("LocalWorkspaceToolBackend bounds traversal work across wide and empty directories via maxVisitedEntries", async () => {
  await withTempWorktree(async ({ storyRoot }) => {
    for (let i = 0; i < 30; i += 1) {
      await mkdir(join(storyRoot, `empty-${String(i).padStart(2, "0")}`), { recursive: true });
    }
    const wideDir = join(storyRoot, "wide");
    await mkdir(wideDir, { recursive: true });
    for (let i = 0; i < 20; i += 1) {
      await writeFile(
        join(wideDir, `file-${String(i).padStart(2, "0")}.md`),
        `wide-match-${i}\n`,
        "utf8",
      );
    }

    const backend = await createLocalWorkspaceBackend({
      storyRoot,
      maxFileCount: 50,
      maxVisitedEntries: 10,
    });

    const findRes = await backend.find();
    assert.equal(findRes.truncated, true);
    assert.ok(findRes.entries.length <= 10);

    const findWideRes = await backend.find({ path: "wide" });
    assert.equal(findWideRes.truncated, true);
    assert.equal(findWideRes.entries.length, 10);

    const grepRes = await backend.grep({ pattern: "wide-match", path: "wide" });
    assert.equal(grepRes.truncated, true);
    assert.equal(grepRes.matches.length, 10);
  });
});

test("LocalWorkspaceToolBackend gitStatus handles filenames containing ' -> ', newlines, and true renames accurately", async () => {
  await withTempWorktree(async ({ repoDir, storyRoot }) => {
    const backend = await createLocalWorkspaceBackend({ storyRoot });

    // Ordinary untracked file whose name literally contains " -> "
    await backend.write({
      path: "facts/alpha -> beta.md",
      content: "Not a rename.\n",
    });
    // Ordinary untracked file whose name contains an embedded newline
    await writeFile(join(storyRoot, "facts", "line1\nline2.md"), "Newline name.\n", "utf8");
    // Actual Git rename of a tracked file
    await execFile("git", ["mv", "story/characters/ada.md", "story/characters/ada-renamed.md"], {
      cwd: repoDir,
    });

    const status = await backend.gitStatus();
    assert.equal(status.clean, false);

    const literalEntry = status.entries.find((e) => e.path === "facts/alpha -> beta.md");
    assert.ok(literalEntry, `expected literal arrow filename entry in ${JSON.stringify(status.entries)}`);
    assert.equal(literalEntry.originalPath, undefined);

    const newlineEntry = status.entries.find((e) => e.path === "facts/line1\nline2.md");
    assert.ok(newlineEntry, `expected newline filename entry in ${JSON.stringify(status.entries)}`);
    assert.equal(newlineEntry.originalPath, undefined);

    const renameEntry = status.entries.find((e) => e.path === "characters/ada-renamed.md");
    assert.ok(renameEntry, `expected rename entry in ${JSON.stringify(status.entries)}`);
    assert.equal(renameEntry.originalPath, "characters/ada.md");
    assert.match(renameEntry.status, /^R/);

    // Line-delimited formatted output escapes embedded newlines so each entry stays one line
    const rawLines = status.raw.split("\n");
    assert.equal(rawLines.length, status.entries.length);
    assert.ok(rawLines.some((line) => line.includes('facts/line1\\nline2.md')));
  });
});
