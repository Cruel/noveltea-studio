import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);

export async function openThreadWorktree(storyRoot: string) {
  const cwd = await realpath(storyRoot);
  async function git(...args: string[]) {
    return (await exec("git", args, { cwd })).stdout.trim();
  }
  if (await realpath(await git("rev-parse", "--show-toplevel")) !== cwd) {
    throw new Error("storyRoot must be the root of a dedicated Thread worktree.");
  }

  async function head() {
    const branchRef = await git("symbolic-ref", "HEAD");
    if (!branchRef.startsWith("refs/heads/")) throw new Error("Expected a Thread branch.");
    return { branchRef, commitSha: await git("rev-parse", "--verify", "HEAD^{commit}") };
  }

  async function assertHead(branchRef: string, commitSha: string) {
    const actual = await head();
    if (actual.branchRef !== branchRef || actual.commitSha !== commitSha) {
      throw new Error("Thread HEAD no longer matches the Turn checkpoint.");
    }
  }

  async function assertClean() {
    if (await git("status", "--porcelain=v1", "--untracked-files=all")) {
      throw new Error("Expected a clean Thread worktree.");
    }
  }

  async function assertDraftTree(draftSha: string) {
    const tree = await git("rev-parse", "--verify", `${draftSha}^{tree}`);
    if (await git("write-tree") !== tree ||
        await git("diff", "--name-only", "--") ||
        await git("ls-files", "--others", "--exclude-standard")) {
      throw new Error("Thread worktree no longer matches the staged draft.");
    }
  }

  return {
    head, assertHead, assertClean,
    async snapshot(commitSha: string, draftRef: string, objective: string) {
      await git("add", "-A", "--", ".");
      const draftSha = await git("commit-tree", await git("write-tree"), "-p", commitSha, "-m", objective);
      await git("update-ref", draftRef, draftSha, "");
      return draftSha;
    },
    async reconcileDraft(draftSha: string) {
      // The writer normally leaves this exact tree staged. Restore it if the
      // worktree is clean, but never overwrite unexpected changes.
      if (!(await git("status", "--porcelain=v1", "--untracked-files=all"))) {
        await git("read-tree", "--reset", "-u", draftSha);
      }
      await assertDraftTree(draftSha);
    },
    async checkpoint({ branchRef, commitSha, draftRef, draftSha }: {
      branchRef: string; commitSha: string; draftRef: string; draftSha: string;
    }) {
      await assertHead(branchRef, commitSha);
      await assertDraftTree(draftSha);
      if (await git("rev-parse", "--verify", draftRef) !== draftSha ||
          await git("rev-list", "--parents", "-n", "1", draftSha) !== `${draftSha} ${commitSha}`) {
        throw new Error("Draft ref no longer points to the expected direct child of Thread HEAD.");
      }
      // Promote the verified commit object: the index already contains its tree.
      const transaction = exec("git", ["update-ref", "--stdin"], { cwd });
      transaction.child.stdin?.end(`update ${branchRef} ${draftSha} ${commitSha}\ndelete ${draftRef} ${draftSha}\n`);
      await transaction;
    },
  };
}
