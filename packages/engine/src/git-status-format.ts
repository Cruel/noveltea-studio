import type { GitStatusEntry } from "./workspace-backend.js";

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
