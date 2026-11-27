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
          "-c",
          "core.quotepath=false",
          "status",
          "--porcelain=v1",
          "--untracked-files=all",
          "--",
          pathspec,
        ],
        { cwd: gitRootReal, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER_BYTES },
      );

      const entries: GitStatusEntry[] = [];
      for (const line of stdout.split("\n")) {
        if (line.length < 4) continue;
        const status = line.slice(0, 2);
        const body = line.slice(3);
        const arrowIdx = body.indexOf(" -> ");
        if (arrowIdx !== -1) {
          const originalPath = stripStoryPrefixFromGitPath(
            body.slice(0, arrowIdx),
            storyRelToGit,
          );
          const nextPath = stripStoryPrefixFromGitPath(
            body.slice(arrowIdx + 4),
            storyRelToGit,
          );
          entries.push({ status, path: nextPath, originalPath });
        } else {
          entries.push({
            status,
            path: stripStoryPrefixFromGitPath(body, storyRelToGit),
          });
        }
      }

      return {
        clean: entries.length === 0,
        entries,
        raw: stdout.trimEnd(),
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
