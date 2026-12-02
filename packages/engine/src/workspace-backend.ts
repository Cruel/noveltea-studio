import type {
  NovelteaNarrativeRequest,
  NovelteaNarrativeResult,
} from "./noveltea-narrative.js";
import type { ThreadKey } from "./turn-controls.js";
import type { UnitDispatch } from "./turn-state.js";
import type { ReviewLens } from "./editorial-review.js";
import type { InstalledSkillInventory } from "./skills.js";

export type WorkspaceReadScope = "story" | "attachedSources";

export interface ReadFileParams {
  readonly path: string;
  readonly offset?: number;
  readonly limit?: number;
  readonly scope?: WorkspaceReadScope;
}

export interface ReadFileResult {
  readonly path: string;
  readonly content: string;
  readonly totalLines: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly truncated: boolean;
}

export interface WriteFileParams {
  readonly path: string;
  readonly content: string;
}

export interface WriteFileResult {
  readonly path: string;
  readonly bytesWritten: number;
  readonly created: boolean;
}

export interface EditFileParams {
  readonly path: string;
  readonly oldText: string;
  readonly newText: string;
  readonly replaceAll?: boolean;
}

export interface EditFileResult {
  readonly path: string;
  readonly replacements: number;
  readonly bytesWritten: number;
}

export interface MoveFileParams {
  readonly from: string;
  readonly to: string;
  readonly overwrite?: boolean;
}

export interface MoveFileResult {
  readonly from: string;
  readonly to: string;
}

export interface DeleteFileParams {
  readonly path: string;
  readonly recursive?: boolean;
}

export interface DeleteFileResult {
  readonly path: string;
  readonly deleted: boolean;
}

export interface GrepParams {
  readonly pattern: string;
  readonly path?: string;
  readonly scope?: WorkspaceReadScope;
  readonly caseInsensitive?: boolean;
  readonly maxMatches?: number;
}

export interface GrepMatch {
  readonly path: string;
  readonly line: number;
  readonly text: string;
}

export interface GrepResult {
  readonly matches: readonly GrepMatch[];
  readonly truncated: boolean;
}

export interface FindParams {
  readonly path?: string;
  readonly pattern?: string;
  readonly scope?: WorkspaceReadScope;
  readonly maxResults?: number;
}

export interface FindResult {
  readonly entries: readonly string[];
  readonly truncated: boolean;
}

export interface LsParams {
  readonly path?: string;
  readonly scope?: WorkspaceReadScope;
}

export interface LsEntry {
  readonly name: string;
  readonly type: "file" | "directory";
}

export interface LsResult {
  readonly path: string;
  readonly entries: readonly LsEntry[];
}

export interface GitStatusEntry {
  readonly status: string;
  readonly path: string;
  readonly originalPath?: string;
}

export interface GitStatusResult {
  readonly clean: boolean;
  readonly entries: readonly GitStatusEntry[];
  readonly raw: string;
}

export interface GitDiffParams {
  readonly baseSha?: string;
  readonly targetSha?: string;
  readonly path?: string;
  readonly statOnly?: boolean;
}

export interface GitDiffResult {
  readonly diff: string;
  readonly truncated: boolean;
  readonly baseSha: string | null;
  readonly targetSha: string | null;
}

/**
 * Pluggable workspace isolation boundary for Pi tools (ADR 0005).
 * Milestone 0 uses LocalWorkspaceToolBackend; Milestone 1 swaps in
 * a Thread-scoped rootless Docker backend behind this same seam.
 */
export interface WorkspaceBackendContext extends ThreadKey {
  readonly storyRoot: string;
  readonly step: "planner" | "author" | "validation" | "reviewer";
  readonly unit?: UnitDispatch & { readonly draftStep: string };
  readonly lens?: ReviewLens;
  readonly installedSkills: InstalledSkillInventory;
  readonly novelteaBinary?: string;
}

export type WorkspaceBackendFactory = (context: WorkspaceBackendContext) =>
  WorkspaceToolBackend | Promise<WorkspaceToolBackend>;

export interface WorkspaceToolBackend {
  /** Release step-scoped resources before Git snapshots the draft. */
  dispose?(): void | Promise<void>;
  readonly hasAttachedSources: boolean;
  readonly installedSkills: InstalledSkillInventory | null;
  read(params: ReadFileParams): Promise<ReadFileResult>;
  write(params: WriteFileParams): Promise<WriteFileResult>;
  edit(params: EditFileParams): Promise<EditFileResult>;
  move(params: MoveFileParams): Promise<MoveFileResult>;
  delete(params: DeleteFileParams): Promise<DeleteFileResult>;
  grep(params: GrepParams): Promise<GrepResult>;
  find(params?: FindParams): Promise<FindResult>;
  ls(params?: LsParams): Promise<LsResult>;
  gitStatus(): Promise<GitStatusResult>;
  gitDiff(params?: GitDiffParams): Promise<GitDiffResult>;
  /** Restricted agent invocation. Host consumers must use novelteaNarrative. */
  agentNovelteaNarrative(request: NovelteaNarrativeRequest, options?: { readonly signal?: AbortSignal; readonly maxOutputBytes?: number }): Promise<NovelteaNarrativeResult>;
  /** Trusted host-only report path, not exposed as a Pi tool. */
  novelteaNarrative(request: NovelteaNarrativeRequest, options?: { readonly signal?: AbortSignal; readonly maxOutputBytes?: number }): Promise<NovelteaNarrativeResult>;
}
