import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openThreadWorktree } from "../src/thread-worktree.js";

for (const configured of [false, true]) {
  test(`draft and rescue commits use ${configured ? 'configured' : 'default'} Studio identity without host Git configuration`, async t => {
    const root = await mkdtemp(join(tmpdir(), "studio-git-identity-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const keys = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "STUDIO_GIT_AUTHOR_NAME", "STUDIO_GIT_AUTHOR_EMAIL", "EMAIL"];
    const previous = new Map(keys.map(key => [key, process.env[key]]));
    t.after(() => { for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
    for (const key of keys) delete process.env[key];
    process.env.GIT_CONFIG_GLOBAL = "/dev/null";
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    git("init", "-qb", "main");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-qm", "Initial");
    const base = git("rev-parse", "HEAD");
    const name = configured ? "Custom Studio" : "NovelTea Studio";
    const email = configured ? "custom@example.test" : "studio@noveltea.dev";
    if (configured) {
      process.env.STUDIO_GIT_AUTHOR_NAME = name;
      process.env.STUDIO_GIT_AUTHOR_EMAIL = email;
      // Even inherited author/committer overrides must not leak into Studio commits.
      process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = "Ambient identity";
      process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = "ambient@example.test";
    }
    const worktree = await openThreadWorktree(root);
    await writeFile(join(root, "story.md"), "Draft\n");
    const draft = await worktree.snapshotDraft({ baseSha: base, ref: "refs/noveltea/drafts/test", threadId: "test", message: "Draft" });
    assert.equal(git("show", "-s", "--format=%an%n%ae%n%cn%n%ce", draft), [name, email, name, email].join("\n"));
    await writeFile(join(root, "story.md"), "Interrupted edits\n");
    const rescue = await worktree.reconcile(base, "test");
    assert.ok(rescue);
    assert.equal(git("show", "-s", "--format=%an%n%ae%n%cn%n%ce", rescue), [name, email, name, email].join("\n"));
    assert.equal(git("show", rescue + ":story.md"), "Interrupted edits");
    assert.equal(git("rev-parse", "HEAD"), base);
  });
}
