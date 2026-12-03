import { repositorySubprocessEnv } from "./subprocess-env.js";
import { studioGitCommitEnv } from "./studio-git-identity.js";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** Non-cone pattern anchored to a literal Story directory. Cone mode
 * includes root files and ancestor siblings, which are not Story content. */
export function sparseStoryPattern(directory: string) {
  if (!directory || directory.split('/').some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git' || /[\\\x00-\x1f\x7f]/.test(p)))
    throw new Error('Invalid sparse Story directory.');
  return '/' + directory.replace(/[\\*?\[\]]/g, '\\$&') + '/**';
}

export async function openThreadWorktree(storyRoot: string) {
  const realStoryRoot = await realpath(storyRoot);
  const cwd = await realpath((await exec("git", ["rev-parse", "--show-toplevel"], {
    cwd: realStoryRoot,
    env: repositorySubprocessEnv(),
  })).stdout.trim());
  const storyRelative = relative(cwd, realStoryRoot);
  const storyPath = storyRelative.split(sep).join("/") || ".";
  async function git(...args: string[]) {
    const commit = args[0] === "commit-tree";
    const env = repositorySubprocessEnv();
    return (await exec("git", commit ? ["-c", "commit.gpgsign=false", ...args] : args,
      { cwd, env: commit ? studioGitCommitEnv(env) : env })).stdout.trim();
  }
  const outsidePathspec = [".", `:(exclude,literal)${storyPath}`];

  // The Thread owns the repository index and branch, not just the catalog.
  // Refuse unrelated edits rather than including them in a draft or resetting them.
  async function assertOutsideClean() {
    if (storyRelative && await git("status", "--porcelain=v1", "--untracked-files=all",
      "--ignore-submodules=none", "--no-renames", "--", ...outsidePathspec)) {
      throw new Error("Thread worktree has changes outside the Story.");
    }
  }

  async function assertOutsideUnchanged(from: string, to: string) {
    if (storyRelative && await git("diff", "--name-only", "--no-renames", "--ignore-submodules=none",
      from, to, "--", ...outsidePathspec)) {
      throw new Error("Thread checkpoint changes files outside the Story.");
    }
  }

  async function stageStory() {
    await assertOutsideClean();
    await git("--literal-pathspecs", "add", "-A", "--", storyPath);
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
    await assertOutsideUnchanged((await head()).commitSha, parentSha);
    await stageStory();
    return git("commit-tree", await git("write-tree"), "-p", parentSha, "-m", message);
  }

  function rescueRef(threadId: string) {
    return `refs/noveltea/rescue/${threadId}/${randomUUID()}`;
  }

  function historyRef(sha: string) {
    return `refs/noveltea/history/${sha}`;
  }

  async function updateRefs(...commands: string[]) {
    const transaction = exec("git", ["update-ref", "--stdin"], { cwd, env: repositorySubprocessEnv() });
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

  async function verifyCommit(ref: string) {
    return git("rev-parse", "--verify", `${ref}^{commit}`);
  }

  async function assertDirectParent(childSha: string, parentSha: string) {
    if (await git("rev-list", "--parents", "-n", "1", childSha) !== `${childSha} ${parentSha}`) {
      throw new Error("Draft is not a direct child of the expected Thread checkpoint.");
    }
  }

  async function resolveForkBranch(targetBranch: string) {
    const branchName = targetBranch.startsWith("refs/heads/")
      ? targetBranch.slice("refs/heads/".length)
      : targetBranch;
    try {
      await git("check-ref-format", "--branch", branchName);
    } catch {
      throw new Error(`Invalid target branch name: "${targetBranch}".`);
    }
    const branchRef = `refs/heads/${branchName}`;
    if (await readRef(branchRef)) {
      throw new Error(`Target branch "${branchName}" already exists.`);
    }
    return { branchName, branchRef };
  }

  async function prepareTargetWorktreePath(targetStoryRoot: string) {
    const resolvedStory = resolve(targetStoryRoot);
    let resolvedTarget = resolvedStory;
    if (storyRelative) {
      for (const _part of storyRelative.split(sep)) resolvedTarget = dirname(resolvedTarget);
      if (resolve(resolvedTarget, storyRelative) !== resolvedStory) {
        throw new Error("Target Story root must preserve the repository-relative Story path.");
      }
    }
    try {
      await lstat(resolvedTarget);
      throw new Error(`Target worktree path already exists: ${resolvedTarget}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
    await mkdir(dirname(resolvedTarget), { recursive: true });
    return resolvedTarget;
  }

  async function rescueDirtyWorktree(parentSha: string, threadId: string): Promise<string | null> {
    if (!(await git("status", "--porcelain=v1", "--untracked-files=all"))) {
      return null;
    }
    await assertOutsideUnchanged((await head()).commitSha, parentSha);
    await stageStory();
    const tree = await git("write-tree");
    const parentTree = await git("rev-parse", "--verify", `${parentSha}^{tree}`);
    if (tree === parentTree) {
      return null;
    }
    const sha = await git("commit-tree", tree, "-p", parentSha, "-m", "Rescue interrupted Story edits");
    const ref = rescueRef(threadId);
    await git("update-ref", ref, sha, "");
    return ref;
  }

  async function reconcile(
    expectedSha: string,
    threadId: string,
    options: {
      branchRef?: string;
      commitSha?: string;
      discardSha?: string;
    } = {},
  ) {
    const { branchRef, commitSha, discardSha } = options;
    const actual = await head();
    if (branchRef && actual.branchRef !== branchRef) {
      throw new Error("Thread HEAD no longer matches the Turn checkpoint.");
    }
    const verifiedExpected = await verifyCommit(expectedSha);
    const verifiedCommit = commitSha ? await verifyCommit(commitSha) : undefined;
    await assertOutsideClean();
    await assertOutsideUnchanged(actual.commitSha, verifiedExpected);
    if (verifiedCommit) await assertOutsideUnchanged(actual.commitSha, verifiedCommit);
    if ((!verifiedCommit || actual.commitSha === verifiedCommit) && await matchesTree(verifiedExpected)) {
      return null;
    }
    let ref: string | null = null;
    const discarding = Boolean(discardSha && await matchesTree(discardSha));
    if (verifiedCommit && actual.commitSha !== verifiedCommit) {
      if (!(await matchesTree(actual.commitSha)) && !discarding) {
        ref = await rescueDirtyWorktree(actual.commitSha, threadId);
      }
      // Rewinding can remove the old tip and its ancestors from the Thread branch.
      await updateRefs(
        `update ${historyRef(actual.commitSha)} ${actual.commitSha}`,
        `update ${branchRef ?? actual.branchRef} ${verifiedCommit} ${actual.commitSha}`,
      );
    } else if (!discarding) {
      ref = await rescueDirtyWorktree(verifiedExpected, threadId);
    }
    // The rescue stages new files too, so read-tree can remove them when
    // restoring the checkpoint. It updates the index and worktree, not HEAD.
    await git("read-tree", "--reset", "-u", verifiedExpected);
    if (!(await matchesTree(verifiedExpected))) throw new Error("Could not restore the Thread checkpoint tree.");
    return ref;
  }

  async function readDraftRefs(refs: readonly string[]) {
    const drafts = new Map<string, string>();
    for (const ref of new Set(refs)) {
      const sha = await readRef(ref);
      if (sha) drafts.set(ref, sha);
    }
    return drafts;
  }

  function releaseDraftCommands(drafts: ReadonlyMap<string, string>, checkpointSha?: string | null): string[] {
    const retained = new Set(drafts.values());
    if (checkpointSha) retained.add(checkpointSha);
    // Release the mutable slots and retain their commits in one Git transaction.
    return [
      ...Array.from(retained, (sha) => `update ${historyRef(sha)} ${sha}`),
      ...Array.from(drafts, ([ref, sha]) => `delete ${ref} ${sha}`),
    ];
  }

  return {
    head, assertHead, assertClean, matchesTree, reconcile, verifyCommit,
    async changedPaths(from: string, to: string): Promise<string[]> {
      const { stdout } = await exec("git", [
        "--literal-pathspecs", "diff", "--name-only", "-z", "--no-renames",
        ...(storyRelative ? [`--relative=${storyPath}`] : ["--relative"]),
        from, to, "--", storyPath,
      ], { cwd, env: repositorySubprocessEnv(), maxBuffer: 16 * 1024 * 1024 });
      return stdout.split("\0").filter(Boolean);
    },
    async readMarkdownSnapshot(revision: string) {
      if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(revision)) throw new Error("Expected immutable Git revision.");
      const { stdout } = await exec("git", ["--literal-pathspecs", "ls-tree", "-r", "-l", "-z",
        revision, "--", storyPath], { cwd, env: repositorySubprocessEnv(), maxBuffer: 16 * 1024 * 1024 });
      const result = new Map<string, { mode: string; content: string }>();
      let bytes = 0;
      for (const line of stdout.split("\0").filter(Boolean)) {
        const tab = line.indexOf("\t");
        const [mode, type, oid, size] = line.slice(0, tab).trim().split(/\s+/);
        const path = line.slice(tab + 1);
        if (!path.endsWith(".md")) continue;
        if (tab < 0 || type !== "blob" || !mode || !["100644", "100755"].includes(mode) ||
          !oid || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(oid) || !size || !/^\d+$/.test(size))
          throw new Error("Unsupported Markdown tree entry.");
        bytes += Number(size);
        if (bytes > 16 * 1024 * 1024) throw new Error("Review impact proof exceeds safe read budget.");
        const { stdout: content } = await exec("git", ["cat-file", "blob", oid],
          { cwd, env: repositorySubprocessEnv(), maxBuffer: 16 * 1024 * 1024 });
        if (Buffer.byteLength(content) !== Number(size)) throw new Error("Non-UTF-8 Markdown source.");
        result.set(storyRelative ? path.slice(storyPath.length + 1) : path, { mode, content });
      }
      return result;
    },
    async snapshotDraft({ baseSha, ref, threadId, message }: {
      baseSha: string; ref: string; threadId: string; message: string;
    }) {
      // The dispatch owns this slot. A previous writer attempt may have published
      // a snapshot here without persisting its result to LangGraph.
      const previous = await readRef(ref);
      const sha = await snapshotTree(baseSha, message);
      if (previous && previous !== sha) {
        await updateRefs(
          `create ${rescueRef(threadId)} ${previous}`,
          `update ${historyRef(previous)} ${previous}`,
          `update ${ref} ${sha} ${previous}`,
        );
      } else if (!previous) {
        await git("update-ref", ref, sha, "");
      }
      return sha;
    },
    async releaseDrafts(refs: readonly string[], checkpointSha: string | null) {
      const commands = releaseDraftCommands(await readDraftRefs(refs), checkpointSha);
      if (commands.length > 0) await updateRefs(...commands);
    },
    async checkpoint({ branchRef, commitSha, draftRef, draftSha, threadId, pruneDraftRefs = [], skipEmpty = false, signal }: {
      branchRef: string;
      commitSha: string;
      draftRef: string;
      draftSha: string;
      threadId: string;
      pruneDraftRefs?: readonly string[];
      skipEmpty?: boolean;
      signal?: AbortSignal;
    }): Promise<{ rescueRef: string | null; commitSha: string }> {
      await assertDirectParent(draftSha, commitSha);
      const actual = await head();
      if (actual.branchRef !== branchRef) {
        throw new Error("Thread HEAD no longer matches the Turn checkpoint.");
      }
      const drafts = await readDraftRefs([draftRef, ...pruneDraftRefs]);
      // The Git transaction may have completed before LangGraph saved this node's result.
      if (actual.commitSha === draftSha) {
        const rescueRef = await reconcile(draftSha, threadId, { branchRef, commitSha: draftSha });
        await updateRefs(...releaseDraftCommands(drafts, draftSha));
        return { rescueRef, commitSha: draftSha };
      }
      const rescueRef = await reconcile(draftSha, threadId, { branchRef, commitSha });
      const existingDraftSha = drafts.get(draftRef);
      // A rewind can select a verified snapshot from before the slot was reused.
      if (existingDraftSha && existingDraftSha !== draftSha &&
        await readRef(historyRef(draftSha)) !== draftSha) {
        throw new Error("Draft ref no longer points to the verified draft.");
      }
      // A repair requested by a review-only unit may leave the Story unchanged.
      const unchanged = skipEmpty && await matchesTree(commitSha);
      const commands = [
        unchanged ? `verify ${branchRef} ${commitSha}` : `update ${branchRef} ${draftSha} ${commitSha}`,
        ...releaseDraftCommands(drafts, draftSha),
      ];
      // Promote the verified commit object: the index already contains its tree.
      signal?.throwIfAborted();
      await updateRefs(...commands);
      return { rescueRef, commitSha: unchanged ? commitSha : draftSha };
    },
    async forkWorktree({
      targetStoryRoot,
      targetBranch,
      commitSha,
      draftSha,
      targetThreadId,
      draftStep,
      beforeCheckout,
    }: {
      targetStoryRoot: string;
      targetBranch: string;
      commitSha: string;
      draftSha?: string | null;
      targetThreadId: string;
      draftStep?: string;
      beforeCheckout?: (revision: { commitSha: string; draftSha: string | null }) => Promise<void>;
    }) {
      const verifiedCommit = await verifyCommit(commitSha);
      const verifiedDraft = draftSha ? await verifyCommit(draftSha) : null;
      if (verifiedDraft) {
        await assertDirectParent(verifiedDraft, verifiedCommit);
        await assertOutsideUnchanged(verifiedCommit, verifiedDraft);
      }
      const { branchName, branchRef } = await resolveForkBranch(targetBranch);
      const resolvedTarget = await prepareTargetWorktreePath(targetStoryRoot);
      await beforeCheckout?.({ commitSha: verifiedCommit, draftSha: verifiedDraft });
      const sparse = await git("config", "--bool", "core.sparseCheckout").catch(() => "") === "true";
      await git("worktree", "add", ...(sparse ? ["--no-checkout"] : []), "-b", branchName, resolvedTarget, verifiedCommit);
      const realTargetRoot = await realpath(resolvedTarget);
      const draftRefs: string[] = [];
      const rollback = async () => {
        await git("worktree", "remove", "--force", realTargetRoot).catch(() => undefined);
        if (verifiedDraft && draftRefs[0]) {
          await git("update-ref", "-d", draftRefs[0], verifiedDraft).catch(() => undefined);
        }
        await git("branch", "-D", branchName).catch(() => undefined);
      };
      let targetStory: string;
      try {
        if (sparse) {
          await exec("git", ["sparse-checkout", "set", "--no-cone", "--", sparseStoryPattern(storyRelative)], { cwd: realTargetRoot, env: repositorySubprocessEnv() });
          await exec("git", ["reset", "--hard", verifiedCommit], { cwd: realTargetRoot, env: repositorySubprocessEnv() });
        }
        targetStory = resolve(realTargetRoot, storyRelative);
        if (await realpath(targetStory) !== targetStory) {
          throw new Error("Target Story root must not resolve outside its checked-out catalog path.");
        }
        if (verifiedDraft) {
          const targetWorktree = await openThreadWorktree(targetStory);
          await targetWorktree.reconcile(verifiedDraft, targetThreadId, {
            branchRef,
            commitSha: verifiedCommit,
          });
          const stepId = draftStep ?? randomUUID();
          const ref = `refs/noveltea/drafts/${targetThreadId}/${stepId}`;
          await git("update-ref", ref, verifiedDraft, "");
          draftRefs.push(ref);
        }
      } catch (error) {
        await rollback();
        throw error;
      }
      return {
        storyRoot: targetStory,
        branchRef,
        commitSha: verifiedCommit,
        draftSha: verifiedDraft,
        draftRefs,
        rollback,
      };
    },
  };
}
