import { isDeepStrictEqual } from "node:util";
import { parseDocument } from "yaml";
import type { ReviewEvidenceReceipt } from "./editorial-review.js";

type MarkdownSnapshot = ReadonlyMap<string, { mode: string; content: string }>;
type RecordObject = Record<string, unknown>;
function object(value: unknown): value is RecordObject {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function isEvidencePath(path: string): boolean {
  return path.endsWith(".md") && !path.includes("\\") && !path.includes("\0") &&
    path.split("/").every(part => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

function record(content: string) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!match) return null;
  const doc = parseDocument(match[1]!, { uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length) return null;
  const metadata: unknown = doc.toJS();
  return object(metadata) && metadata.schema === "0.1" && typeof metadata.type === "string" &&
    typeof metadata.id === "string" ? { metadata, body: content.slice(match[0].length) } : null;
}

function knowledgePair(effect: unknown): string | null {
  return object(effect) && effect.kind === "knowledge" && typeof effect.character === "string" &&
    typeof effect.fact === "string" ? JSON.stringify([effect.character, effect.fact]) : null;
}

// Prove only a narrowly scoped repair: existing Event effects gain knowledge,
// no prose, decisions, gates, choices, ordering or other metadata changes.
export function isolatedKnowledgeGrant(before: MarkdownSnapshot, after: MarkdownSnapshot, paths: readonly string[]): boolean {
  try {
    if (!paths.length) return false;
    const grants = new Set<string>();
    for (const path of paths) {
      const oldFile = before.get(path), newFile = after.get(path);
      if (!oldFile || !newFile || oldFile.mode !== newFile.mode || !isEvidencePath(path)) return false;
      const old = record(oldFile.content), next = record(newFile.content);
      if (!old || !next || old.body !== next.body || old.metadata.type !== "event" || next.metadata.type !== "event") return false;
      const oldSteps = old.metadata.steps, newSteps = next.metadata.steps;
      if (!Array.isArray(oldSteps) || !Array.isArray(newSteps) || oldSteps.length !== newSteps.length) return false;
      for (const [i, step] of oldSteps.entries()) {
        const current = newSteps[i];
        if (!object(step) || !object(current) || !Array.isArray(step.branches) || !Array.isArray(current.branches) ||
          step.branches.length !== current.branches.length) return false;
        for (const [j, branch] of step.branches.entries()) {
          const replacement = current.branches[j];
          if (!object(branch) || !object(replacement) || !Array.isArray(branch.effects) || !Array.isArray(replacement.effects)) return false;
          let index = 0;
          for (const effect of replacement.effects) {
            if (index < branch.effects.length && isDeepStrictEqual(effect, branch.effects[index])) { index++; continue; }
            const pair = knowledgePair(effect);
            if (!pair || !object(effect) || effect.value !== "knows" ||
              Object.keys(effect).sort().join(",") !== "character,fact,kind,value" || grants.has(pair)) return false;
            grants.add(pair);
          }
          if (index !== branch.effects.length) return false;
          replacement.effects = branch.effects;
        }
      }
      if (!isDeepStrictEqual(old.metadata, next.metadata)) return false;
    }
    if (!grants.size) return false;
    // A knowledge condition or another write to the same state could alter
    // reachability, fairness, or the meaning of a prior assessment.
    const counts = new Map<string, number>();
    function visit(value: unknown, effect = false): boolean {
      if (Array.isArray(value)) return value.every(v => visit(v, effect));
      if (!object(value)) return true;
      const pair = knowledgePair(value);
      if (pair && grants.has(pair)) {
        if (!effect) return false;
        counts.set(pair, (counts.get(pair) ?? 0) + 1);
      }
      return Object.entries(value).every(([key, child]) => visit(child, key === "effects"));
    }
    for (const file of after.values()) {
      const parsed = record(file.content);
      if (!parsed || !visit(parsed.metadata)) return false;
    }
    return [...grants].every(pair => counts.get(pair) === 1);
  } catch {
    // Unsupported or ambiguous source must never clear a review.
    return false;
  }
}

export async function currentReviewObservations(
  ledger: readonly ReviewEvidenceReceipt[], target: string,
  changedPaths: (from: string, to: string) => Promise<string[]>,
): Promise<ReviewEvidenceReceipt[]> {
  const changes = new Map<string, Set<string> | null>();
  const result: ReviewEvidenceReceipt[] = [];
  for (const receipt of ledger) {
    if (!receipt.paths.length || !receipt.paths.every(isEvidencePath)) continue;
    if (!changes.has(receipt.revision)) {
      try { changes.set(receipt.revision, new Set(await changedPaths(receipt.revision, target))); }
      catch { changes.set(receipt.revision, null); }
    }
    const changed = changes.get(receipt.revision);
    if (changed && !receipt.paths.some(path => changed.has(path))) result.push(receipt);
  }
  return result;
}
