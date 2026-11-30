import { lstat, opendir, realpath } from "node:fs/promises";
import { join, posix, relative, sep } from "node:path";
import { isInsideRoot } from "./fs-utils.js";

export interface ResolvedConfinedPath {
  readonly absPath: string;
  readonly relPath: string;
  readonly exists: boolean;
  readonly isSymlink: boolean;
}

export interface CollectedFilesResult {
  readonly files: string[];
  readonly capped: boolean;
  readonly visitedEntries: number;
}

export interface CollectRegularFilesLimits {
  readonly maxFiles: number;
  readonly maxVisitedEntries: number;
}

export function toPosixRelative(rootDir: string, targetPath: string): string {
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

  if (rawPath.startsWith("skill://")) throw new Error("Skill paths are read-only and must resolve in the installed skill inventory.");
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

export async function resolveConfinedPath(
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

export function matchesFindPattern(relPath: string, pattern: string): boolean {
  const matcher = globToRegExp(pattern);
  if (pattern.includes("/")) {
    return matcher.test(relPath);
  }
  const baseName = posix.basename(relPath);
  return matcher.test(baseName) || matcher.test(relPath);
}

/**
 * Walks regular non-hidden files under `dirPath` without following symlinks,
 * streaming directory entries via `opendir()` and stopping immediately once
 * either `maxFiles` regular files have been collected or `maxVisitedEntries`
 * directory entries have been enumerated.
 */
export async function collectRegularFiles(
  rootReal: string,
  dirPath: string,
  limits: CollectRegularFilesLimits,
): Promise<CollectedFilesResult> {
  const files: string[] = [];
  let visitedEntries = 0;
  let capped = false;

  async function walk(currentDir: string): Promise<void> {
    if (capped) return;
    const subdirs: string[] = [];
    const dir = await opendir(currentDir);
    try {
      while (!capped) {
        const entry = await dir.read();
        if (!entry) break;
        if (visitedEntries >= limits.maxVisitedEntries) {
          capped = true;
          break;
        }
        visitedEntries += 1;
        if (entry.name.startsWith(".")) continue;
        const absEntry = join(currentDir, entry.name);
        const entryStat = await lstat(absEntry);
        if (entryStat.isSymbolicLink()) {
          continue;
        }
        if (entryStat.isDirectory()) {
          subdirs.push(absEntry);
        } else if (entryStat.isFile()) {
          if (files.length >= limits.maxFiles) {
            capped = true;
            break;
          }
          files.push(toPosixRelative(rootReal, absEntry));
        }
      }
    } finally {
      await dir.close();
    }

    subdirs.sort((a, b) => a.localeCompare(b));
    for (const subdir of subdirs) {
      if (capped) return;
      await walk(subdir);
    }
  }

  await walk(dirPath);
  files.sort((a, b) => a.localeCompare(b));
  return { files, capped, visitedEntries };
}
