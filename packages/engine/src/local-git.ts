import { execFile as execFileCallback } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { assertSafeGitRef, isInsideRoot, truncateUtf8Bytes } from "./fs-utils.js";
import { resolveConfinedPath, toPosixRelative } from "./path-confinement.js";
import type {
  GitDiffParams,
  GitDiffResult,
  GitStatusEntry,
  GitStatusResult,
} from "./workspace-backend.js";

const execFile = promisify(execFileCallback);
const GIT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const UNSAFE_STATUS_PATH_CHARS = /[\x00-\x1f\x7f"\\]/;

function formatStatusPath(filePath: string): string {
  return UNSAFE_STATUS_PATH_CHARS.test(filePath) ? JSON.stringify(filePath) : filePath;
}

export function formatGitStatusEntries(entries: readonly GitStatusEntry[]): string {
  return entries
    .map((entry) =>
      entry.originalPath
        ? `${entry.status} ${formatStatusPath(entry.originalPath)} -> ${formatStatusPath(entry.path)}`
        : `${entry.status} ${formatStatusPath(entry.path)}`,
    )
    .join("\n");
}

export interface LocalGitInspector {
  gitStatus(): Promise<GitStatusResult>;
  gitDiff(params?: GitDiffParams): Promise<GitDiffResult>;
}

export interface LocalGitInspectorOptions {
  readonly storyRootReal: string;
  readonly maxDiffBytes: number;
}

function stripStoryPrefixFromGitPath(gitPath: string, storyRelToGit: string): string {
  if (!storyRelToGit) return gitPath;
  const prefix = `${storyRelToGit}/`;
  return gitPath.startsWith(prefix) ? gitPath.slice(prefix.length) : gitPath;
}

export function createLocalGitInspector(
  options: LocalGitInspectorOptions,
): LocalGitInspector {
  const { storyRootReal, maxDiffBytes } = options;

  async function resolveGitContext(): Promise<{
    gitRootReal: string;
    storyRelToGit: string;
  }> {
    const { stdout } = await execFile(
      "git",
      ["rev-parse", "--show-toplevel"],
      { cwd: storyRootReal, encoding: "utf8" },
    );
    const gitRootReal = await realpath(stdout.trim());
    if (!isInsideRoot(gitRootReal, storyRootReal)) {
      throw new Error("Story root is not inside the detected Git repository.");
    }
    return {
      gitRootReal,
      storyRelToGit: toPosixRelative(gitRootReal, storyRootReal),
    };
  }

  return {
    async gitStatus(): Promise<GitStatusResult> {
      const { gitRootReal, storyRelToGit } = await resolveGitContext();
      const pathspec = storyRelToGit || ".";
      const { stdout } = await execFile(
        "git",
        [
          "--literal-pathspecs",
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=all",
          "--",
          pathspec,
        ],
        { cwd: gitRootReal, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER_BYTES },
      );

      const entries: GitStatusEntry[] = [];
      const tokens = stdout.split("\0");
      for (let i = 0; i < tokens.length; i += 1) {
        const record = tokens[i];
        if (!record || record.length < 4) continue;
        const status = record.slice(0, 2);
        const nextPath = stripStoryPrefixFromGitPath(record.slice(3), storyRelToGit);
        const isRenameOrCopy =
          status[0] === "R" ||
          status[0] === "C" ||
          status[1] === "R" ||
          status[1] === "C";
        if (isRenameOrCopy && i + 1 < tokens.length) {
          i += 1;
          const originalPath = stripStoryPrefixFromGitPath(tokens[i]!, storyRelToGit);
          entries.push({ status, path: nextPath, originalPath });
        } else {
          entries.push({ status, path: nextPath });
        }
      }

      return {
        clean: entries.length === 0,
        entries,
        raw: formatGitStatusEntries(entries),
      };
    },

    async gitDiff(params: GitDiffParams = {}): Promise<GitDiffResult> {
      const { gitRootReal, storyRelToGit } = await resolveGitContext();
      const baseSha = params.baseSha ?? null;
      const targetSha = params.targetSha ?? null;

      if (baseSha !== null) assertSafeGitRef(baseSha, "Git baseSha");
      if (targetSha !== null) {
        if (baseSha === null) {
          throw new Error("gitDiff targetSha requires baseSha.");
        }
        assertSafeGitRef(targetSha, "Git targetSha");
      }

      let pathspec = storyRelToGit || ".";
      if (params.path) {
        const confined = await resolveConfinedPath(storyRootReal, params.path, {
          allowRoot: true,
          allowStoryPrefix: true,
        });
        pathspec = confined.relPath
          ? storyRelToGit
            ? `${storyRelToGit}/${confined.relPath}`
            : confined.relPath
          : storyRelToGit || ".";
      }

      const args = ["--literal-pathspecs", "diff"];
      if (params.statOnly) args.push("--stat");
      if (baseSha !== null) args.push(baseSha);
      if (targetSha !== null) args.push(targetSha);
      args.push("--", pathspec);

      const { stdout } = await execFile("git", args, {
        cwd: gitRootReal,
        encoding: "utf8",
        maxBuffer: GIT_MAX_BUFFER_BYTES,
      });

      const capped = truncateUtf8Bytes(
        stdout,
        maxDiffBytes,
        `\n... [git_diff truncated at ${maxDiffBytes} bytes; pass path or statOnly: true to narrow output]`,
      );

      return {
        diff: capped.value,
        truncated: capped.truncated,
        baseSha,
        targetSha,
      };
    },
  };
}
