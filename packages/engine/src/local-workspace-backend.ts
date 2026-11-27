import { execFile as execFileCallback } from "node:child_process";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { assertSafeGitRef, isInsideRoot, truncateUtf8Bytes } from "./fs-utils.js";
import {
  runNovelteaNarrative,
  type NovelteaNarrativeRequest,
  type NovelteaNarrativeResult,
} from "./noveltea-narrative.js";
import type { InstalledSkillInventory } from "./skills.js";
import type {
  DeleteFileParams,
  DeleteFileResult,
  EditFileParams,
  EditFileResult,
  FindParams,
  FindResult,
  GitDiffParams,
  GitDiffResult,
  GitStatusEntry,
  GitStatusResult,
  GrepMatch,
  GrepParams,
  GrepResult,
  LsEntry,
  LsParams,
  LsResult,
  MoveFileParams,
  MoveFileResult,
  ReadFileParams,
  ReadFileResult,
  WorkspaceReadScope,
  WorkspaceToolBackend,
  WriteFileParams,
  WriteFileResult,
} from "./workspace-backend.js";

const execFile = promisify(execFileCallback);

export interface LocalWorkspaceBackendOptions {
  readonly storyRoot: string;
  readonly attachedSourcesRoot?: string;
  readonly installedSkills?: InstalledSkillInventory;
  readonly novelteaBinary?: string;
  readonly maxFileBytes?: number;
  readonly maxFileCount?: number;
  readonly maxReadLines?: number;
  readonly maxReadBytes?: number;
  readonly maxDiffBytes?: number;
  readonly maxNarrativeOutputBytes?: number;
}

const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;
const DEFAULT_MAX_FILE_COUNT = 2_000;
const DEFAULT_MAX_READ_LINES = 500;
const DEFAULT_MAX_READ_BYTES = 48 * 1024;
const DEFAULT_MAX_DIFF_BYTES = 64 * 1024;
const DEFAULT_MAX_GREP_MATCHES = 200;
const DEFAULT_MAX_FIND_RESULTS = 1_000;
const GIT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;

interface ResolvedConfinedPath {
  readonly absPath: string;
  readonly relPath: string;
  readonly exists: boolean;
  readonly isSymlink: boolean;
}

function toPosixRelative(rootDir: string, targetPath: string): string {
  const rel = relative(rootDir, targetPath);
  return rel === "" ? "" : rel.split(sep).join(posix.sep);
}

function parseRelativeSegments(
  rawPath: string,
  allowRoot: boolean,
  allowStoryPrefix: boolean,
): string[] {
  if (typeof rawPath !== "string" || rawPath.includes("\0") || rawPath.includes("\\")) {
    throw new Error(`Invalid workspace path: ${String(rawPath)}`);
  }

  let candidate = rawPath;
  if (allowStoryPrefix) {
    if (candidate === "/story" || candidate === "/story/") {
      candidate = "";
    } else if (candidate.startsWith("/story/")) {
      candidate = candidate.slice("/story/".length);
    }
  }

  if (candidate.startsWith("/")) {
    throw new Error(`Absolute external path is not permitted: ${rawPath}`);
  }

  while (candidate.startsWith("./")) {
    candidate = candidate.slice(2);
  }
  if (candidate.endsWith("/") && candidate.length > 1) {
    candidate = candidate.slice(0, -1);
  }

  if (candidate === "" || candidate === ".") {
    if (!allowRoot) {
      throw new Error("A file or directory path inside the confined root is required.");
    }
    return [];
  }

  const segments = candidate.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || segment.startsWith(".")) {
      throw new Error(`Path segment "${segment}" is not permitted: ${rawPath}`);
    }
  }
  return segments;
}

async function resolveConfinedPath(
  rootReal: string,
  rawPath: string,
  options: {
    allowRoot: boolean;
    allowStoryPrefix: boolean;
    rejectTargetSymlink?: boolean;
  },
): Promise<ResolvedConfinedPath> {
  const segments = parseRelativeSegments(rawPath, options.allowRoot, options.allowStoryPrefix);
  let currentPath = rootReal;
  let exists = true;
  let isSymlink = false;

  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    const isLast = i === segments.length - 1;
    currentPath = join(currentPath, segment);

    let entryStat;
    try {
      entryStat = await lstat(currentPath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        exists = false;
        // Append remaining non-existent segments under the verified existing ancestor
        for (let j = i + 1; j < segments.length; j += 1) {
          currentPath = join(currentPath, segments[j]!);
        }
        break;
      }
      throw err;
    }

    if (entryStat.isSymbolicLink()) {
      if (isLast) isSymlink = true;
      let resolvedLink: string;
      try {
        resolvedLink = await realpath(currentPath);
      } catch {
        throw new Error(`Symlink target cannot be verified inside confined root: ${rawPath}`);
      }
      if (!isInsideRoot(rootReal, resolvedLink)) {
        throw new Error(`Symlink escapes confined root: ${rawPath}`);
      }
      if (options.rejectTargetSymlink) {
        throw new Error(`Symlinks are not permitted for mutating operations: ${rawPath}`);
      }
      currentPath = resolvedLink;
    }
  }

  if (!isInsideRoot(rootReal, currentPath)) {
    throw new Error(`Resolved path escapes confined root: ${rawPath}`);
  }

  return {
    absPath: currentPath,
    relPath: segments.join("/"),
    exists,
    isSymlink,
  };
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/__DOUBLE_STAR__/g, ".*");
  return new RegExp(`^${escaped}$`);
}

function matchesFindPattern(relPath: string, pattern: string): boolean {
  const matcher = globToRegExp(pattern);
  if (pattern.includes("/")) {
    return matcher.test(relPath);
  }
  const baseName = posix.basename(relPath);
  return matcher.test(baseName) || matcher.test(relPath);
}

async function collectRegularFiles(
  rootReal: string,
  dirPath: string,
  out: string[],
): Promise<void> {
  const entries = await readdir(dirPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const absEntry = join(dirPath, entry.name);
    const entryStat = await lstat(absEntry);
    if (entryStat.isSymbolicLink()) {
      // Never traverse symlinks during recursive scans so external links never leak
      continue;
    }
    if (entryStat.isDirectory()) {
      await collectRegularFiles(rootReal, absEntry, out);
    } else if (entryStat.isFile()) {
      out.push(toPosixRelative(rootReal, absEntry));
    }
  }
}

function stripStoryPrefixFromGitPath(gitPath: string, storyRelToGit: string): string {
  if (!storyRelToGit) return gitPath;
  const prefix = `${storyRelToGit}/`;
  return gitPath.startsWith(prefix) ? gitPath.slice(prefix.length) : gitPath;
}

export async function createLocalWorkspaceBackend(
  options: LocalWorkspaceBackendOptions,
): Promise<WorkspaceToolBackend> {
  const storyRootReal = await realpath(resolve(options.storyRoot));
  const storyRootStat = await stat(storyRootReal);
  if (!storyRootStat.isDirectory()) {
    throw new Error(`storyRoot must be an existing directory: ${options.storyRoot}`);
  }

  let attachedSourcesReal: string | null = null;
  if (options.attachedSourcesRoot) {
    attachedSourcesReal = await realpath(resolve(options.attachedSourcesRoot));
    const attachedStat = await stat(attachedSourcesReal);
    if (!attachedStat.isDirectory()) {
      throw new Error(
        `attachedSourcesRoot must be an existing directory: ${options.attachedSourcesRoot}`,
      );
    }
  }

  const installedSkills = options.installedSkills ?? null;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxFileCount = options.maxFileCount ?? DEFAULT_MAX_FILE_COUNT;
  const maxReadLines = options.maxReadLines ?? DEFAULT_MAX_READ_LINES;
  const maxReadBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;
  const maxDiffBytes = options.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;

  function resolveReadScopeRoot(scope: WorkspaceReadScope = "story"): {
    rootReal: string;
    allowStoryPrefix: boolean;
  } {
    if (scope === "attachedSources") {
      if (!attachedSourcesReal) {
        throw new Error("No attachedSources root is configured for this workspace.");
      }
      return { rootReal: attachedSourcesReal, allowStoryPrefix: false };
    }
    return { rootReal: storyRootReal, allowStoryPrefix: true };
  }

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

  async function readSlice(
    absPath: string,
    displayPath: string,
    offset?: number,
    limit?: number,
  ): Promise<ReadFileResult> {
    const entryStat = await stat(absPath);
    if (!entryStat.isFile()) {
      throw new Error(`Path is not a regular file: ${displayPath}`);
    }
    if (entryStat.size > maxFileBytes) {
      throw new Error(
        `File "${displayPath}" (${entryStat.size} bytes) exceeds max file size limit (${maxFileBytes} bytes).`,
      );
    }

    const rawContent = await readFile(absPath, "utf8");
    const lines = rawContent.split("\n");
    const totalLines = lines.length;
    const startLine = Math.max(1, Math.floor(offset ?? 1));
    const lineLimit = Math.max(1, Math.min(Math.floor(limit ?? maxReadLines), maxReadLines));
    const slicedLines = lines.slice(startLine - 1, startLine - 1 + lineLimit);
    const endLine = slicedLines.length === 0 ? startLine : startLine + slicedLines.length - 1;
    let content = slicedLines.join("\n");
    let truncated = endLine < totalLines;

    const byteCapped = truncateUtf8Bytes(
      content,
      maxReadBytes,
      `\n... [read truncated at ${maxReadBytes} bytes; pass offset/limit to read remaining lines]`,
    );
    if (byteCapped.truncated) {
      content = byteCapped.value;
      truncated = true;
    }

    return {
      path: displayPath,
      content,
      totalLines,
      startLine,
      endLine,
      truncated,
    };
  }

  return {
    hasAttachedSources: attachedSourcesReal !== null,
    installedSkills,

    async read(params: ReadFileParams): Promise<ReadFileResult> {
      // Permit exact host-resolved installed skill file reads when scope is story/default
      if (
        (params.scope === undefined || params.scope === "story") &&
        installedSkills !== null
      ) {
        const allowedSkillPath = installedSkills.resolveAllowedReadPath(params.path);
        if (allowedSkillPath !== null) {
          return readSlice(allowedSkillPath, allowedSkillPath, params.offset, params.limit);
        }
      }

      const { rootReal, allowStoryPrefix } = resolveReadScopeRoot(params.scope);
      const resolved = await resolveConfinedPath(rootReal, params.path, {
        allowRoot: false,
        allowStoryPrefix,
      });
      if (!resolved.exists) {
        throw new Error(`File not found: ${params.path}`);
      }
      return readSlice(resolved.absPath, resolved.relPath, params.offset, params.limit);
    },

    async write(params: WriteFileParams): Promise<WriteFileResult> {
      const byteLength = Buffer.byteLength(params.content, "utf8");
      if (byteLength > maxFileBytes) {
        throw new Error(
          `Write exceeds max file size limit (${byteLength} > ${maxFileBytes} bytes): ${params.path}`,
        );
      }

      const resolved = await resolveConfinedPath(storyRootReal, params.path, {
        allowRoot: false,
        allowStoryPrefix: true,
        rejectTargetSymlink: true,
      });

      if (resolved.exists) {
        const existingStat = await lstat(resolved.absPath);
        if (existingStat.isDirectory()) {
          throw new Error(`Cannot overwrite directory with file: ${resolved.relPath}`);
        }
      } else {
        const existingFiles: string[] = [];
        await collectRegularFiles(storyRootReal, storyRootReal, existingFiles);
        if (existingFiles.length + 1 > maxFileCount) {
          throw new Error(
            `Write exceeds max Story file count limit (${maxFileCount}): ${resolved.relPath}`,
          );
        }
      }

      await mkdir(dirname(resolved.absPath), { recursive: true });
      await writeFile(resolved.absPath, params.content, "utf8");

      return {
        path: resolved.relPath,
        bytesWritten: byteLength,
        created: !resolved.exists,
      };
    },

    async edit(params: EditFileParams): Promise<EditFileResult> {
      if (!params.oldText) {
        throw new Error("edit requires a non-empty oldText string.");
      }

      const resolved = await resolveConfinedPath(storyRootReal, params.path, {
        allowRoot: false,
        allowStoryPrefix: true,
        rejectTargetSymlink: true,
      });
      if (!resolved.exists) {
        throw new Error(`File not found: ${params.path}`);
      }
      const existingStat = await lstat(resolved.absPath);
      if (!existingStat.isFile()) {
        throw new Error(`Path is not a regular file: ${resolved.relPath}`);
      }

      const original = await readFile(resolved.absPath, "utf8");
      const parts = original.split(params.oldText);
      const occurrences = parts.length - 1;
      if (occurrences === 0) {
        throw new Error(`oldText was not found in ${resolved.relPath}.`);
      }
      if (occurrences > 1 && !params.replaceAll) {
        throw new Error(
          `oldText matched ${occurrences} times in ${resolved.relPath}; provide more context or set replaceAll: true.`,
        );
      }

      const updated = params.replaceAll
        ? parts.join(params.newText)
        : original.replace(params.oldText, () => params.newText);
      const byteLength = Buffer.byteLength(updated, "utf8");
      if (byteLength > maxFileBytes) {
        throw new Error(
          `Edited file exceeds max file size limit (${byteLength} > ${maxFileBytes} bytes): ${resolved.relPath}`,
        );
      }

      await writeFile(resolved.absPath, updated, "utf8");
      return {
        path: resolved.relPath,
        replacements: params.replaceAll ? occurrences : 1,
        bytesWritten: byteLength,
      };
    },

    async move(params: MoveFileParams): Promise<MoveFileResult> {
      const source = await resolveConfinedPath(storyRootReal, params.from, {
        allowRoot: false,
        allowStoryPrefix: true,
        rejectTargetSymlink: true,
      });
      if (!source.exists) {
        throw new Error(`Source path not found: ${params.from}`);
      }

      const destination = await resolveConfinedPath(storyRootReal, params.to, {
        allowRoot: false,
        allowStoryPrefix: true,
        rejectTargetSymlink: true,
      });
      if (destination.exists && !params.overwrite) {
        throw new Error(
          `Destination path already exists (pass overwrite: true to replace): ${destination.relPath}`,
        );
      }

      await mkdir(dirname(destination.absPath), { recursive: true });
      await rename(source.absPath, destination.absPath);
      return { from: source.relPath, to: destination.relPath };
    },

    async delete(params: DeleteFileParams): Promise<DeleteFileResult> {
      const target = await resolveConfinedPath(storyRootReal, params.path, {
        allowRoot: false,
        allowStoryPrefix: true,
        rejectTargetSymlink: true,
      });
      if (!target.exists) {
        throw new Error(`Path not found: ${params.path}`);
      }

      const targetStat = await lstat(target.absPath);
      if (targetStat.isDirectory()) {
        const children = await readdir(target.absPath);
        if (children.length > 0 && !params.recursive) {
          throw new Error(
            `Directory "${target.relPath}" is not empty; pass recursive: true to delete it.`,
          );
        }
        await rm(target.absPath, { recursive: true, force: false });
      } else {
        await unlink(target.absPath);
      }

      return { path: target.relPath, deleted: true };
    },

    async grep(params: GrepParams): Promise<GrepResult> {
      if (!params.pattern) {
        throw new Error("grep requires a non-empty pattern.");
      }
      const { rootReal, allowStoryPrefix } = resolveReadScopeRoot(params.scope);
      const resolved = await resolveConfinedPath(rootReal, params.path ?? ".", {
        allowRoot: true,
        allowStoryPrefix,
      });
      if (!resolved.exists) {
        throw new Error(`Search path not found: ${params.path ?? "."}`);
      }

      const files: string[] = [];
      const targetStat = await stat(resolved.absPath);
      if (targetStat.isFile()) {
        files.push(resolved.relPath);
      } else if (targetStat.isDirectory()) {
        await collectRegularFiles(rootReal, resolved.absPath, files);
      }

      const flags = params.caseInsensitive ? "i" : "";
      const regex = new RegExp(params.pattern, flags);
      const maxMatches = Math.max(1, params.maxMatches ?? DEFAULT_MAX_GREP_MATCHES);
      const matches: GrepMatch[] = [];
      let truncated = false;

      for (const relFile of files) {
        const absFile = join(rootReal, relFile);
        const fileStat = await stat(absFile);
        if (fileStat.size > maxFileBytes) continue;
        const content = await readFile(absFile, "utf8");
        const lines = content.split("\n");
        for (let idx = 0; idx < lines.length; idx += 1) {
          const lineText = lines[idx]!;
          if (regex.test(lineText)) {
            matches.push({ path: relFile, line: idx + 1, text: lineText });
            if (matches.length >= maxMatches) {
              truncated = true;
              return { matches, truncated };
            }
          }
        }
      }

      return { matches, truncated };
    },

    async find(params: FindParams = {}): Promise<FindResult> {
      const { rootReal, allowStoryPrefix } = resolveReadScopeRoot(params.scope);
      const resolved = await resolveConfinedPath(rootReal, params.path ?? ".", {
        allowRoot: true,
        allowStoryPrefix,
      });
      if (!resolved.exists) {
        throw new Error(`Find path not found: ${params.path ?? "."}`);
      }

      const allFiles: string[] = [];
      const targetStat = await stat(resolved.absPath);
      if (targetStat.isFile()) {
        allFiles.push(resolved.relPath);
      } else if (targetStat.isDirectory()) {
        await collectRegularFiles(rootReal, resolved.absPath, allFiles);
      }

      const filtered = params.pattern
        ? allFiles.filter((filePath) => matchesFindPattern(filePath, params.pattern!))
        : allFiles;
      const maxResults = Math.max(1, params.maxResults ?? DEFAULT_MAX_FIND_RESULTS);
      const truncated = filtered.length > maxResults;
      return {
        entries: truncated ? filtered.slice(0, maxResults) : filtered,
        truncated,
      };
    },

    async ls(params: LsParams = {}): Promise<LsResult> {
      const { rootReal, allowStoryPrefix } = resolveReadScopeRoot(params.scope);
      const resolved = await resolveConfinedPath(rootReal, params.path ?? ".", {
        allowRoot: true,
        allowStoryPrefix,
      });
      if (!resolved.exists) {
        throw new Error(`Directory not found: ${params.path ?? "."}`);
      }
      const dirStat = await stat(resolved.absPath);
      if (!dirStat.isDirectory()) {
        throw new Error(`Path is not a directory: ${params.path ?? "."}`);
      }

      const dirEntries = await readdir(resolved.absPath, { withFileTypes: true });
      dirEntries.sort((a, b) => a.name.localeCompare(b.name));
      const entries: LsEntry[] = [];

      for (const entry of dirEntries) {
        if (entry.name.startsWith(".")) continue;
        const entryPath = join(resolved.absPath, entry.name);
        const entryStat = await lstat(entryPath);
        if (entryStat.isSymbolicLink()) {
          // Skip symlinks pointing outside the confined root
          try {
            const targetReal = await realpath(entryPath);
            if (!isInsideRoot(rootReal, targetReal)) continue;
            const resolvedStat = await stat(targetReal);
            entries.push({
              name: entry.name,
              type: resolvedStat.isDirectory() ? "directory" : "file",
            });
          } catch {
            continue;
          }
          continue;
        }
        if (entryStat.isDirectory()) {
          entries.push({ name: entry.name, type: "directory" });
        } else if (entryStat.isFile()) {
          entries.push({ name: entry.name, type: "file" });
        }
      }

      return {
        path: resolved.relPath || ".",
        entries,
      };
    },

    async gitStatus(): Promise<GitStatusResult> {
      const { gitRootReal, storyRelToGit } = await resolveGitContext();
      const pathspec = storyRelToGit || ".";
      const { stdout } = await execFile(
        "git",
        ["-c", "core.quotepath=false", "status", "--porcelain=v1", "--untracked-files=all", "--", pathspec],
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

      const args = ["diff"];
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

    async novelteaNarrative(
      request: NovelteaNarrativeRequest,
    ): Promise<NovelteaNarrativeResult> {
      return runNovelteaNarrative(request, {
        storyRoot: storyRootReal,
        binary: options.novelteaBinary,
        maxOutputBytes: options.maxNarrativeOutputBytes,
      });
    },
  };
}
