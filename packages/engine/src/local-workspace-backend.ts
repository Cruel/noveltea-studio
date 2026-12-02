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
import { dirname, join, resolve } from "node:path";
import { isInsideRoot, truncateUtf8Bytes } from "./fs-utils.js";
import { createLocalGitInspector } from "./local-git.js";
import {
  runNovelteaNarrative,
  runAgentNovelteaNarrative,
  type NovelteaNarrativeRequest,
  type NovelteaNarrativeResult,
} from "./noveltea-narrative.js";
import {
  collectRegularFiles,
  matchesFindPattern,
  resolveConfinedPath,
} from "./path-confinement.js";
import type { InstalledSkillInventory } from "./skills.js";
import type {
  DeleteFileParams,
  DeleteFileResult,
  EditFileParams,
  EditFileResult,
  FindParams,
  FindResult,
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

export interface LocalWorkspaceBackendOptions {
  readonly storyRoot: string;
  readonly attachedSourcesRoot?: string;
  readonly installedSkills?: InstalledSkillInventory;
  readonly novelteaBinary?: string;
  readonly maxFileBytes?: number;
  readonly maxFileCount?: number;
  readonly maxVisitedEntries?: number;
  readonly maxReadLines?: number;
  readonly maxReadBytes?: number;
  readonly maxDiffBytes?: number;
  readonly maxGrepMatches?: number;
  readonly maxFindResults?: number;
  readonly maxNarrativeOutputBytes?: number;
}

const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;
const DEFAULT_MAX_FILE_COUNT = 2_000;
const DEFAULT_MAX_VISITED_ENTRIES = 10_000;
const DEFAULT_MAX_READ_LINES = 500;
const DEFAULT_MAX_READ_BYTES = 48 * 1024;
const DEFAULT_MAX_DIFF_BYTES = 64 * 1024;
const DEFAULT_MAX_GREP_MATCHES = 200;
const DEFAULT_MAX_FIND_RESULTS = 1_000;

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
    if (
      isInsideRoot(storyRootReal, attachedSourcesReal) ||
      isInsideRoot(attachedSourcesReal, storyRootReal)
    ) {
      throw new Error(
        "attachedSourcesRoot must be isolated from storyRoot (identical or nested roots are not permitted).",
      );
    }
  }

  const installedSkills = options.installedSkills ?? null;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxFileCount = options.maxFileCount ?? DEFAULT_MAX_FILE_COUNT;
  const maxVisitedEntries = options.maxVisitedEntries ?? DEFAULT_MAX_VISITED_ENTRIES;
  const maxReadLines = options.maxReadLines ?? DEFAULT_MAX_READ_LINES;
  const maxReadBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;
  const maxDiffBytes = options.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
  const maxGrepMatches = options.maxGrepMatches ?? DEFAULT_MAX_GREP_MATCHES;
  const maxFindResults = options.maxFindResults ?? DEFAULT_MAX_FIND_RESULTS;

  const git = createLocalGitInspector({ storyRootReal, maxDiffBytes });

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
        const existing = await collectRegularFiles(storyRootReal, storyRootReal, {
          maxFiles: maxFileCount,
          maxVisitedEntries,
        });
        if (existing.capped || existing.files.length >= maxFileCount) {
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

      let files: string[] = [];
      let traversalCapped = false;
      const targetStat = await stat(resolved.absPath);
      if (targetStat.isFile()) {
        files.push(resolved.relPath);
      } else if (targetStat.isDirectory()) {
        const collected = await collectRegularFiles(rootReal, resolved.absPath, {
          maxFiles: maxFileCount,
          maxVisitedEntries,
        });
        files = collected.files;
        traversalCapped = collected.capped;
      }

      const flags = params.caseInsensitive ? "i" : "";
      const regex = new RegExp(params.pattern, flags);
      const effectiveMaxMatches = Math.max(
        1,
        Math.min(Math.floor(params.maxMatches ?? maxGrepMatches), maxGrepMatches),
      );
      const matches: GrepMatch[] = [];
      let truncated = traversalCapped;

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
            if (matches.length >= effectiveMaxMatches) {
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

      let allFiles: string[] = [];
      let traversalCapped = false;
      const targetStat = await stat(resolved.absPath);
      if (targetStat.isFile()) {
        allFiles.push(resolved.relPath);
      } else if (targetStat.isDirectory()) {
        const collected = await collectRegularFiles(rootReal, resolved.absPath, {
          maxFiles: maxFileCount,
          maxVisitedEntries,
        });
        allFiles = collected.files;
        traversalCapped = collected.capped;
      }

      const filtered = params.pattern
        ? allFiles.filter((filePath) => matchesFindPattern(filePath, params.pattern!))
        : allFiles;
      const effectiveMaxResults = Math.max(
        1,
        Math.min(Math.floor(params.maxResults ?? maxFindResults), maxFindResults),
      );
      const truncated = traversalCapped || filtered.length > effectiveMaxResults;
      return {
        entries: filtered.length > effectiveMaxResults
          ? filtered.slice(0, effectiveMaxResults)
          : filtered,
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

    gitStatus: () => git.gitStatus(),
    gitDiff: (params) => git.gitDiff(params),

    async agentNovelteaNarrative(request, execution) {
      return runAgentNovelteaNarrative(request, {
        storyRoot: storyRootReal,
        binary: options.novelteaBinary,
        maxOutputBytes: execution?.maxOutputBytes ?? options.maxNarrativeOutputBytes,
        signal: execution?.signal,
      });
    },

    async novelteaNarrative(
      request: NovelteaNarrativeRequest,
      execution?: { readonly signal?: AbortSignal; readonly maxOutputBytes?: number },
    ): Promise<NovelteaNarrativeResult> {
      return runNovelteaNarrative(request, {
        storyRoot: storyRootReal,
        binary: options.novelteaBinary,
        maxOutputBytes: execution?.maxOutputBytes ?? options.maxNarrativeOutputBytes,
        signal: execution?.signal,
      });
    },
  };
}
