import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { formatGitStatusEntries } from "./git-status-format.js";
import { NARRATIVE_FLAG_GUIDE, NOVELTEA_NARRATIVE_SUBCOMMANDS, validateAgentNarrativeRequest } from "./noveltea-narrative.js";
import type { WorkspaceToolBackend } from "./workspace-backend.js";

export type PiWorkspaceToolProfile = "writer" | "read-only";

export interface CreatePiWorkspaceToolsOptions {
  readonly profile: PiWorkspaceToolProfile;
  readonly gitDiffRange?: { readonly baseSha: string; readonly targetSha: string; readonly incrementalBaseSha?: string };
}

const ReadScopeSchema = z.enum(["story", "attachedSources"]).optional();
const ReadParamsSchema = z.object({
  path: z.string().min(1),
  offset: z.number().int().positive().optional(),
  limit: z.number().int().positive().optional(),
  scope: ReadScopeSchema,
});
const WriteParamsSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});
const EditParamsSchema = z.object({
  path: z.string().min(1),
  oldText: z.string().min(1),
  newText: z.string(),
  replaceAll: z.boolean().optional(),
});
const MoveParamsSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  overwrite: z.boolean().optional(),
});
const DeleteParamsSchema = z.object({
  path: z.string().min(1),
  recursive: z.boolean().optional(),
});
const GrepParamsSchema = z.object({
  pattern: z.string().min(1),
  path: z.string().optional(),
  scope: ReadScopeSchema,
  caseInsensitive: z.boolean().optional(),
  maxMatches: z.number().int().positive().optional(),
});
const FindParamsSchema = z.object({
  path: z.string().optional(),
  pattern: z.string().optional(),
  scope: ReadScopeSchema,
  maxResults: z.number().int().positive().optional(),
});
const LsParamsSchema = z.object({
  path: z.string().optional(),
  scope: ReadScopeSchema,
});
const GitStatusParamsSchema = z.object({});
const GitDiffParamsSchema = z.object({
  baseSha: z.string().min(1).optional(),
  targetSha: z.string().min(1).optional(),
  path: z.string().optional(),
  statOnly: z.boolean().optional(),
});
const NovelteaNarrativeParamsSchema = z.strictObject({
  subcommand: z.enum(NOVELTEA_NARRATIVE_SUBCOMMANDS),
  args: z.array(z.string()).optional(),
});

function objectSchema(
  properties: Record<string, object>,
  required: readonly string[] = [],
): ToolDefinition["parameters"] {
  return {
    type: "object",
    properties,
    required: [...required],
    additionalProperties: false,
  } as unknown as ToolDefinition["parameters"];
}

function textResult(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    details: undefined,
  };
}

const scopeJsonSchema = {
  type: "string",
  enum: ["story", "attachedSources"],
  description: 'Read scope: "story" (default) or read-only "attachedSources".',
};

function createReadTool(backend: WorkspaceToolBackend): ToolDefinition {
  return {
    name: "read",
    label: "Read File",
    description:
      "Read a UTF-8 file inside the confined Story directory (or attachedSources when configured, or a logical skill:// or exact host-resolved installed skill file path).",
    parameters: objectSchema(
      {
        path: { type: "string", description: "Story-relative file path (or skill://<skill-name>/<relative-path> or exact installed skill path)." },
        offset: { type: "number", description: "1-based starting line number." },
        limit: { type: "number", description: "Maximum number of lines to return." },
        scope: scopeJsonSchema,
      },
      ["path"],
    ),
    async execute(_toolCallId, params) {
      const parsed = ReadParamsSchema.parse(params);
      const res = await backend.read(parsed);
      if (res.truncated && !res.content.includes("[read truncated")) {
        return textResult(
          `${res.content}\n... [showing lines ${res.startLine}-${res.endLine} of ${res.totalLines}; pass offset/limit to read more]`,
        );
      }
      return textResult(res.content);
    },
  };
}

function createWriteTool(backend: WorkspaceToolBackend): ToolDefinition {
  return {
    name: "write",
    label: "Write File",
    description:
      "Create or overwrite a UTF-8 file inside /story, creating missing parent directories automatically.",
    parameters: objectSchema(
      {
        path: { type: "string", description: "Story-relative file path to write." },
        content: { type: "string", description: "Full UTF-8 content to write." },
      },
      ["path", "content"],
    ),
    async execute(_toolCallId, params) {
      const parsed = WriteParamsSchema.parse(params);
      const res = await backend.write(parsed);
      return textResult(
        `${res.created ? "Created" : "Updated"} ${res.path} (${res.bytesWritten} bytes).`,
      );
    },
  };
}

function createEditTool(backend: WorkspaceToolBackend): ToolDefinition {
  return {
    name: "edit",
    label: "Edit File",
    description: "Replace exact text inside an existing Story file.",
    parameters: objectSchema(
      {
        path: { type: "string", description: "Story-relative file path to edit." },
        oldText: { type: "string", description: "Exact existing text to replace." },
        newText: { type: "string", description: "Replacement text." },
        replaceAll: { type: "boolean", description: "Replace all occurrences instead of requiring a single match." },
      },
      ["path", "oldText", "newText"],
    ),
    async execute(_toolCallId, params) {
      const parsed = EditParamsSchema.parse(params);
      const res = await backend.edit(parsed);
      return textResult(
        `Edited ${res.path} (${res.replacements} replacement(s), ${res.bytesWritten} bytes).`,
      );
    },
  };
}

function createMoveTool(backend: WorkspaceToolBackend): ToolDefinition {
  return {
    name: "move",
    label: "Move File",
    description:
      "Rename or move a file or directory inside /story (creates destination parent directories automatically).",
    parameters: objectSchema(
      {
        from: { type: "string", description: "Existing Story-relative source path." },
        to: { type: "string", description: "Destination Story-relative path." },
        overwrite: { type: "boolean", description: "Overwrite destination if it already exists." },
      },
      ["from", "to"],
    ),
    async execute(_toolCallId, params) {
      const parsed = MoveParamsSchema.parse(params);
      const res = await backend.move(parsed);
      return textResult(`Moved ${res.from} -> ${res.to}.`);
    },
  };
}

function createDeleteTool(backend: WorkspaceToolBackend): ToolDefinition {
  return {
    name: "delete",
    label: "Delete File",
    description: "Delete a file or directory inside /story.",
    parameters: objectSchema(
      {
        path: { type: "string", description: "Story-relative file or directory path to delete." },
        recursive: { type: "boolean", description: "Required to delete a non-empty directory." },
      },
      ["path"],
    ),
    async execute(_toolCallId, params) {
      const parsed = DeleteParamsSchema.parse(params);
      const res = await backend.delete(parsed);
      return textResult(`Deleted ${res.path}.`);
    },
  };
}

function createGrepTool(backend: WorkspaceToolBackend): ToolDefinition {
  return {
    name: "grep",
    label: "Grep Files",
    description: "Search file contents inside /story (or read-only attachedSources) using a regular expression.",
    parameters: objectSchema(
      {
        pattern: { type: "string", description: "Regular expression pattern to search for." },
        path: { type: "string", description: "Optional relative file or subdirectory to search." },
        scope: scopeJsonSchema,
        caseInsensitive: { type: "boolean", description: "Case-insensitive search." },
        maxMatches: { type: "number", description: "Maximum number of matching lines to return." },
      },
      ["pattern"],
    ),
    async execute(_toolCallId, params) {
      const parsed = GrepParamsSchema.parse(params);
      const res = await backend.grep(parsed);
      if (res.matches.length === 0) {
        return textResult("No matches found.");
      }
      const lines = res.matches.map((m) => `${m.path}:${m.line}: ${m.text}`);
      if (res.truncated) {
        lines.push("... [matches truncated]");
      }
      return textResult(lines.join("\n"));
    },
  };
}

function createFindTool(backend: WorkspaceToolBackend): ToolDefinition {
  return {
    name: "find",
    label: "Find Files",
    description: "List files recursively inside /story (or read-only attachedSources), optionally filtered by glob.",
    parameters: objectSchema({
      path: { type: "string", description: "Optional starting subdirectory." },
      pattern: { type: "string", description: "Optional glob pattern (e.g., '*.md')." },
      scope: scopeJsonSchema,
      maxResults: { type: "number", description: "Maximum number of file paths to return." },
    }),
    async execute(_toolCallId, params) {
      const parsed = FindParamsSchema.parse(params ?? {});
      const res = await backend.find(parsed);
      if (res.entries.length === 0) {
        return textResult("No files found.");
      }
      const lines = [...res.entries];
      if (res.truncated) {
        lines.push("... [results truncated]");
      }
      return textResult(lines.join("\n"));
    },
  };
}

function createLsTool(backend: WorkspaceToolBackend): ToolDefinition {
  return {
    name: "ls",
    label: "List Directory",
    description: "List immediate entries in a directory inside /story (or read-only attachedSources).",
    parameters: objectSchema({
      path: { type: "string", description: "Optional relative directory path (defaults to root)." },
      scope: scopeJsonSchema,
    }),
    async execute(_toolCallId, params) {
      const parsed = LsParamsSchema.parse(params ?? {});
      const res = await backend.ls(parsed);
      if (res.entries.length === 0) {
        return textResult("(empty directory)");
      }
      return textResult(
        res.entries
          .map((e) => (e.type === "directory" ? `${e.name}/` : e.name))
          .join("\n"),
      );
    },
  };
}

function createGitStatusTool(backend: WorkspaceToolBackend): ToolDefinition {
  return {
    name: "git_status",
    label: "Git Status",
    description: "Inspect read-only Git working-tree status scoped to /story.",
    parameters: objectSchema({}),
    async execute(_toolCallId, params) {
      GitStatusParamsSchema.parse(params ?? {});
      const res = await backend.gitStatus();
      if (res.clean) {
        return textResult("Clean working tree (no changes under /story).");
      }
      return textResult(formatGitStatusEntries(res.entries));
    },
  };
}

function createGitDiffTool(backend: WorkspaceToolBackend, range?: CreatePiWorkspaceToolsOptions["gitDiffRange"]): ToolDefinition {
  return {
    name: "git_diff",
    label: "Git Diff",
    description: range
      ? range.incrementalBaseSha
        ? "Inspect host-pinned Story diffs: incremental repair diff since the previous review (default), or explicit full Work unit/Turn diff when needed."
        : "Inspect the Story diff between the host-pinned baseline and review target."
      : "Inspect read-only Git diffs scoped to /story against a base commit SHA (or between baseSha and targetSha).",
    parameters: objectSchema({
      ...(!range && {
        baseSha: { type: "string", description: "Base commit SHA or HEAD." },
        targetSha: { type: "string", description: "Optional target commit SHA or HEAD (requires baseSha)." },
      }),
      ...(range?.incrementalBaseSha && {
        scope: { type: "string", enum: ["full", "incremental"], description: "Incremental repair diff (default), or explicit full Work unit/Turn diff." },
      }),
      path: { type: "string", description: "Optional Story-relative path to narrow the diff." },
      statOnly: { type: "boolean", description: "Return diffstat summary only." },
    }),
    async execute(_toolCallId, params) {
      const request = params ?? {};
      if (range) {
        const parsed = z.strictObject({
          path: z.string().optional(), statOnly: z.boolean().optional(),
          ...(range.incrementalBaseSha && { scope: z.enum(["full", "incremental"]).optional() }),
        }).parse(request);
        const res = await backend.gitDiff({
          path: parsed.path, statOnly: parsed.statOnly,
          baseSha: range.incrementalBaseSha && (!("scope" in parsed) || parsed.scope !== "full") ? range.incrementalBaseSha : range.baseSha,
          targetSha: range.targetSha,
        });
        return textResult(res.diff);
      }
      const res = await backend.gitDiff(GitDiffParamsSchema.parse(request));
      return textResult(res.diff);
    },
  };
}

function createNovelteaNarrativeTool(backend: WorkspaceToolBackend): ToolDefinition {
  return {
    name: "noveltea_narrative",
    label: "NovelTea Narrative CLI",
    description:
      "Run the native `noveltea narrative` CLI against the host-pinned Story root. Supported arguments by subcommand: " +
      Object.entries(NARRATIVE_FLAG_GUIDE).map(([name, flags]) => `${name}: ${flags}`).join("; ") +
      ". Pass a flat object, e.g. {\"subcommand\":\"validate\",\"args\":[\"--readiness\"]}; never supply a parameters object. Validate, readiness and metrics default to compact reports. Use scoped detail on demand; use one detail kind and at most one exact ID (except context accepts multiple IDs). Selection matches do not establish whole-Story passes; check diagnostics, authorization and completeness. Use --help (-h) for supported subcommand help. Host supplies JSON and bypasses the daemon.",
    parameters: objectSchema(
      {
        subcommand: {
          type: "string",
          enum: [...NOVELTEA_NARRATIVE_SUBCOMMANDS],
          description: "Narrative subcommand to run.",
        },
        args: {
          type: "array",
          items: { type: "string" },
          description:
            "Arguments for the selected subcommand only (see tool description). Host pins <catalog-root> automatically.",
        },
      },
      ["subcommand"],
    ),
    async execute(_toolCallId, params) {
      const parsed = NovelteaNarrativeParamsSchema.parse(params);
      const res = await backend.agentNovelteaNarrative(validateAgentNarrativeRequest(parsed));
      return textResult(res.output || `noveltea exited with code ${res.exitCode}`);
    },
  };
}

const TOOL_FACTORIES = {
  read: createReadTool,
  write: createWriteTool,
  edit: createEditTool,
  move: createMoveTool,
  delete: createDeleteTool,
  grep: createGrepTool,
  find: createFindTool,
  ls: createLsTool,
  git_status: createGitStatusTool,
  git_diff: createGitDiffTool,
  noveltea_narrative: createNovelteaNarrativeTool,
} as const satisfies Record<string, (backend: WorkspaceToolBackend) => ToolDefinition>;

type WorkspaceToolName = keyof typeof TOOL_FACTORIES;

export const WRITER_TOOL_NAMES = [
  "read",
  "write",
  "edit",
  "move",
  "delete",
  "grep",
  "find",
  "ls",
  "git_status",
  "git_diff",
  "noveltea_narrative",
] as const satisfies readonly WorkspaceToolName[];

export const READ_ONLY_TOOL_NAMES = [
  "read",
  "grep",
  "find",
  "ls",
  "git_status",
  "git_diff",
  "noveltea_narrative",
] as const satisfies readonly WorkspaceToolName[];

const PROFILE_TOOL_NAMES: Record<PiWorkspaceToolProfile, readonly WorkspaceToolName[]> = {
  writer: WRITER_TOOL_NAMES,
  "read-only": READ_ONLY_TOOL_NAMES,
};

/**
 * Constructs the complete Pi agent tool surface for a WorkspaceToolBackend.
 * Exposes zero raw `bash` tool (ADR 0005).
 */
export function createPiWorkspaceTools(
  backend: WorkspaceToolBackend,
  options: CreatePiWorkspaceToolsOptions,
): ToolDefinition[] {
  return PROFILE_TOOL_NAMES[options.profile].map((name) => name === "git_diff"
    ? createGitDiffTool(backend, options.gitDiffRange)
    : TOOL_FACTORIES[name](backend));
}
