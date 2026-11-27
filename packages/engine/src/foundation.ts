import { isMap, isSeq, parseDocument } from "yaml";
import type { CreativeDecisionSummary, FoundationApprovalPrompt } from "./author-prompt.js";
import { createLocalWorkspaceBackend } from "./local-workspace-backend.js";
import type { openThreadWorktree } from "./thread-worktree.js";
import type { WorkspaceToolBackend } from "./workspace-backend.js";

export interface ValidationSummaryInspection {
  readonly hasCreativeDirection: boolean;
  readonly approvedFoundationPassed: boolean;
}

export interface FoundationRecord {
  readonly path: string;
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly decisions: readonly CreativeDecisionSummary[];
}

interface RawValidationSummary {
  diagnostics?: Array<{ code?: string; message?: string }>;
  summary?: {
    readiness?: {
      wholeStoryMinima?: {
        approved?: { foundation?: string };
      };
    };
  };
}

interface RawFullValidation {
  catalog?: {
    records?: Array<{
      path?: string;
      metadata?: {
        type?: string;
        id?: string;
        title?: string;
        status?: string;
        decisions?: Array<{
          id?: string;
          statement?: string;
          origin?: string;
          authority?: string;
        }>;
      };
    }>;
  };
}

export function inspectValidationSummary(stdout: string): ValidationSummaryInspection {
  const parsed = JSON.parse(stdout) as RawValidationSummary;
  const diagnostics = parsed.diagnostics ?? [];
  const missingCreativeDirection = diagnostics.some(
    (diag) => diag.code === "creative-direction-count" && /\bfound 0\b/.test(diag.message ?? ""),
  );
  return {
    hasCreativeDirection: !missingCreativeDirection,
    approvedFoundationPassed:
      parsed.summary?.readiness?.wholeStoryMinima?.approved?.foundation === "passed",
  };
}

export async function inspectFoundationRecord(
  workspace: WorkspaceToolBackend,
): Promise<FoundationRecord> {
  const res = await workspace.novelteaNarrative({ subcommand: "validate" });
  if (res.exitCode !== 0) {
    throw new Error(`Foundation validation failed: ${res.output}`);
  }
  if (res.truncated) {
    throw new Error(
      "Foundation validation output was truncated; cannot inspect Creative Direction metadata.",
    );
  }
  const parsed = JSON.parse(res.stdout) as RawFullValidation;
  const records = parsed.catalog?.records ?? [];
  const match = records.find(
    (record) =>
      record.metadata?.type === "creative-direction" && record.metadata.status !== "superseded",
  );
  if (!match?.path || !match.metadata?.id || !match.metadata.title || !match.metadata.status) {
    throw new Error("Could not locate an active Creative Direction record in validated Story catalog.");
  }
  const decisions: CreativeDecisionSummary[] = (match.metadata.decisions ?? []).map((decision) => {
    if (
      !decision.id ||
      !decision.statement ||
      (decision.origin !== "user" && decision.origin !== "agent") ||
      (decision.authority !== "user-protected" && decision.authority !== "delegated")
    ) {
      throw new Error(`Invalid Creative Decision metadata in ${match.path}.`);
    }
    return {
      id: decision.id,
      statement: decision.statement,
      origin: decision.origin,
      authority: decision.authority,
    };
  });
  return {
    path: match.path,
    id: match.metadata.id,
    title: match.metadata.title,
    status: match.metadata.status,
    decisions,
  };
}

export function applyFoundationApprovalFrontmatter(
  markdown: string,
  acceptedDecisionIds: readonly string[],
): string {
  const match = markdown.match(/^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$)[\s\S]*)$/);
  if (!match) {
    throw new Error("Creative Direction file is missing valid YAML frontmatter delimiters.");
  }
  const [, open, rawFrontmatter, rest] = match;
  const lineEnding = open!.includes("\r\n") ? "\r\n" : "\n";
  const doc = parseDocument(rawFrontmatter!, { version: "1.2" });
  if (doc.errors.length > 0 || !isMap(doc.contents)) {
    throw new Error("Creative Direction frontmatter is not a valid YAML mapping.");
  }
  if (!doc.has("status")) {
    throw new Error("Creative Direction frontmatter is missing a top-level status field.");
  }
  doc.set("status", "approved");

  const acceptedSet = new Set(acceptedDecisionIds);
  if (acceptedSet.size > 0) {
    const decisionsNode = doc.get("decisions", true);
    if (!isSeq(decisionsNode)) {
      throw new Error("Creative Direction frontmatter is missing a top-level decisions sequence.");
    }
    for (const item of decisionsNode.items) {
      if (!isMap(item)) continue;
      const id = item.get("id");
      if (typeof id === "string" && acceptedSet.has(id) && item.get("authority") === "delegated") {
        item.set("authority", "user-protected");
      }
    }
  }

  const serialized = doc.toString({ lineWidth: 0 }).replace(/\r?\n$/, "");
  const normalized = lineEnding === "\r\n" ? serialized.replace(/\r?\n/g, "\r\n") : serialized;
  return `${open}${normalized}${rest}`;
}

export async function approveFoundationRecord({
  workspace,
  foundationPath,
  expectedDecisions,
  acceptedDecisionIds,
  baseSha,
}: {
  workspace: WorkspaceToolBackend;
  foundationPath: string;
  expectedDecisions: readonly CreativeDecisionSummary[];
  acceptedDecisionIds: readonly string[];
  baseSha: string;
}): Promise<FoundationRecord> {
  const read = await workspace.read({ path: foundationPath });
  if (read.truncated) {
    throw new Error(`Creative Direction file "${foundationPath}" exceeds workspace read limit.`);
  }
  const acceptedSet = new Set(acceptedDecisionIds);
  const updated = applyFoundationApprovalFrontmatter(read.content, acceptedDecisionIds);
  await workspace.write({ path: foundationPath, content: updated });

  const validation = await workspace.novelteaNarrative({
    subcommand: "validate",
    args: ["--base", baseSha, "--summary", "--readiness"],
  });
  if (validation.exitCode !== 0) {
    throw new Error(`Approved Foundation failed native validation: ${validation.output}`);
  }
  const summary = inspectValidationSummary(validation.stdout);
  if (!summary.approvedFoundationPassed) {
    throw new Error("Approved Foundation did not reach approved readiness in native validation.");
  }

  const verified = await inspectFoundationRecord(workspace);
  if (verified.status !== "approved") {
    throw new Error(`Expected approved Creative Direction status, found "${verified.status}".`);
  }
  const verifiedById = new Map(verified.decisions.map((decision) => [decision.id, decision]));
  if (verified.decisions.length !== expectedDecisions.length) {
    throw new Error("Foundation approval unexpectedly changed the Creative Decisions list.");
  }
  for (const prior of expectedDecisions) {
    const next = verifiedById.get(prior.id);
    const expectedAuthority =
      prior.authority === "user-protected" || acceptedSet.has(prior.id)
        ? "user-protected"
        : "delegated";
    if (!next || next.origin !== prior.origin || next.authority !== expectedAuthority) {
      throw new Error(
        `Foundation approval authority mismatch for decision "${prior.id}": expected (${prior.origin}, ${expectedAuthority}).`,
      );
    }
  }
  return verified;
}

export async function stageApprovedFoundation({
  worktree,
  storyRoot,
  commitSha,
  threadId,
  prompt,
  acceptedDecisionIds,
  approvedRef,
  objective,
  novelteaBinary,
}: {
  worktree: Awaited<ReturnType<typeof openThreadWorktree>>;
  storyRoot: string;
  commitSha: string;
  threadId: string;
  prompt: FoundationApprovalPrompt;
  acceptedDecisionIds: readonly string[];
  approvedRef: string;
  objective: string;
  novelteaBinary?: string;
}): Promise<string> {
  const workspace = await createLocalWorkspaceBackend({ storyRoot, novelteaBinary });
  await approveFoundationRecord({
    workspace,
    foundationPath: prompt.foundationPath,
    expectedDecisions: prompt.decisions,
    acceptedDecisionIds,
    baseSha: commitSha,
  });
  return worktree.snapshotDraft({
    baseSha: commitSha,
    ref: approvedRef,
    threadId,
    objective,
  });
}
