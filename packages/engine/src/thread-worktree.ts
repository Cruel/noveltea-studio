import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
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

  async function matchesTree(commitSha: string) {
    const tree = await git("rev-parse", "--verify", `${commitSha}^{tree}`);
    return await git("write-tree") === tree &&
      !(await git("diff", "--name-only", "--")) &&
      !(await git("ls-files", "--others", "--exclude-standard"));
  }

  async function snapshotTree(parentSha: string, message: string) {
    await git("add", "-A", "--", ".");
    return git("commit-tree", await git("write-tree"), "-p", parentSha, "-m", message);
  }

  function rescueRef(threadId: string) {
    return `refs/noveltea/rescue/${threadId}/${randomUUID()}`;
  }

  async function updateRefs(...commands: string[]) {
    const transaction = exec("git", ["update-ref", "--stdin"], { cwd });
    transaction.child.stdin?.end(`${commands.join("\n")}\n`);
    await transaction;
  }

  async function readRef(ref: string): Promise<string | null> {
    try {
      return await git("rev-parse", "--verify", "--quiet", ref);
    } catch (error) {
      if ((error as { code?: unknown }).code === 1) return null;
      throw error;
    }
  }

  async function reconcile(expectedSha: string, threadId: string, discardSha?: string) {
    if (await matchesTree(expectedSha)) return null;
    let ref: string | null = null;
    const discardingStagedDraft = discardSha && await matchesTree(discardSha);
    if (!discardingStagedDraft && await git("status", "--porcelain=v1", "--untracked-files=all")) {
      const sha = await snapshotTree(expectedSha, "Rescue interrupted Story edits");
      ref = rescueRef(threadId);
      await git("update-ref", ref, sha, "");
    }
    // The rescue stages new files too, so read-tree can remove them when
    // restoring the checkpoint. It updates the index and worktree, not HEAD.
    await git("read-tree", "--reset", "-u", expectedSha);
    if (!(await matchesTree(expectedSha))) throw new Error("Could not restore the Thread checkpoint tree.");
    return ref;
  }

  async function deleteRefCommands(refs: readonly string[], excludeRef?: string): Promise<string[]> {
    const commands: string[] = [];
    for (const ref of new Set(refs)) {
      if (ref === excludeRef) continue;
      const sha = await readRef(ref);
      if (sha) commands.push(`delete ${ref} ${sha}`);
    }
    return commands;
  }

  return {
    head, assertHead, assertClean, matchesTree, reconcile,
    async snapshotDraft({ baseSha, ref, threadId, objective }: {
      baseSha: string; ref: string; threadId: string; objective: string;
    }) {
      // The dispatch owns this slot. A previous writer attempt may have published
      // a snapshot here without persisting its result to LangGraph.
      const previous = await readRef(ref);
      const sha = await snapshotTree(baseSha, objective);
      if (previous && previous !== sha) {
        await updateRefs(`create ${rescueRef(threadId)} ${previous}`, `update ${ref} ${sha} ${previous}`);
      } else if (!previous) {
        await git("update-ref", ref, sha, "");
      }
      return sha;
    },
    async discardDrafts(refs: readonly string[]) {
      const commands = await deleteRefCommands(refs);
      if (commands.length > 0) await updateRefs(...commands);
    },
    async checkpoint({ branchRef, commitSha, draftRef, draftSha, threadId, pruneDraftRefs = [], signal }: {
      branchRef: string;
      commitSha: string;
      draftRef: string;
      draftSha: string;
      threadId: string;
      pruneDraftRefs?: readonly string[];
      signal?: AbortSignal;
    }) {
      if (await git("rev-list", "--parents", "-n", "1", draftSha) !== `${draftSha} ${commitSha}`) {
        throw new Error("Draft is not a direct child of the expected Thread checkpoint.");
      }
      const actual = await head();
      if (actual.branchRef !== branchRef || (actual.commitSha !== commitSha && actual.commitSha !== draftSha)) {
        throw new Error("Thread HEAD no longer matches the Turn checkpoint.");
      }
      await reconcile(draftSha, threadId);
      // The Git transaction may have completed before LangGraph saved this node's result.
      if (actual.commitSha === draftSha) return;
      if (await git("rev-parse", "--verify", draftRef) !== draftSha) {
        throw new Error("Draft ref no longer points to the verified draft.");
      }
      const commands = [
        `update ${branchRef} ${draftSha} ${commitSha}`,
        `delete ${draftRef} ${draftSha}`,
        ...await deleteRefCommands(pruneDraftRefs, draftRef),
      ];
      // Promote the verified commit object: the index already contains its tree.
      signal?.throwIfAborted();
      await updateRefs(...commands);
    },
  };
}
