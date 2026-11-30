/** Offline reader of Pi JSONL session entries. No credentials or SDK session mutation. */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

interface Usage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
}
interface Entry {
  type?: string;
  usage?: Usage;
  message?: {
    role?: string;
    usage?: Usage;
    toolName?: string;
    isError?: boolean;
    content?: { type?: string; text?: string }[];
  };
}

const controls = new Set(["ask_author", "dispatch_units", "complete_turn", "submit_review"]);

export function aggregateTranscripts(transcripts: readonly (readonly Entry[])[]) {
  const stats = {
    uncachedInputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0,
    outputTokens: 0, reasoningTokens: 0, reasoningReportedCalls: 0,
    modelCalls: 0, postControlCalls: 0, cliCalls: 0, cliErrors: 0, cliUsageErrors: 0,
    toolErrors: 0, peakContextTokens: 0, apiEquivalentCostUsd: 0,
  };
  function addUsage(usage: Usage, modelCall: boolean) {
    const input = (usage.input ?? 0) + (usage.cacheWrite ?? 0);
    stats.uncachedInputTokens += input;
    stats.cachedInputTokens += usage.cacheRead ?? 0;
    stats.cacheWriteTokens += usage.cacheWrite ?? 0;
    stats.outputTokens += usage.output ?? 0;
    stats.reasoningTokens += usage.reasoning ?? 0;
    if (modelCall && usage.reasoning !== undefined) stats.reasoningReportedCalls++;
    stats.peakContextTokens = Math.max(stats.peakContextTokens, input + (usage.cacheRead ?? 0));
    // Catalog components remain API-equivalent even if Pi's total is billed cost.
    const cost = usage.cost;
    if (cost) stats.apiEquivalentCostUsd +=
      cost.input !== undefined && cost.output !== undefined
        ? cost.input + cost.output + (cost.cacheRead ?? 0) + (cost.cacheWrite ?? 0)
        : cost.total ?? 0;
  }
  for (const entries of transcripts) {
    let acceptedControl = false;
    for (const entry of entries) {
      if (entry.type !== "message") {
        if (["usage", "branch_summary", "compaction"].includes(entry.type ?? "") && entry.usage) {
          addUsage(entry.usage, false);
        }
        continue;
      }
      const msg = entry.message;
      if (!msg) continue;
      if (msg.role === "user") acceptedControl = false;
      if (msg.role === "assistant") {
        stats.modelCalls++;
        if (acceptedControl) stats.postControlCalls++;
        if (msg.usage) addUsage(msg.usage, true);
      }
      if (msg.role !== "toolResult") continue;
      if (msg.usage) addUsage(msg.usage, false);
      if (msg.isError) stats.toolErrors++;
      if (controls.has(msg.toolName ?? "") && !msg.isError) acceptedControl = true;
      if (msg.toolName === "noveltea_narrative") {
        stats.cliCalls++;
        const output = (msg.content ?? []).filter(c => c.type === "text").map(c => c.text).join("\n");
        // Native stdout begins with this JSON envelope, even when capped mid-document.
        const exit = /^\s*\{\s*"success"\s*:\s*(?:true|false)\s*,\s*"exitCode"\s*:\s*(\d+)/.exec(output)
          ?? /^noveltea exited with code (\d+)/.exec(output);
        const usageError = /"code"\s*:\s*"CLI_USAGE"/.test(output);
        if (msg.isError || (exit && Number(exit[1]) !== 0) || usageError) stats.cliErrors++;
        if (usageError) stats.cliUsageErrors++;
      }
    }
  }
  stats.apiEquivalentCostUsd = Number(stats.apiEquivalentCostUsd.toFixed(9));
  return stats;
}

export type BenchmarkMetrics = ReturnType<typeof aggregateTranscripts>;
export const phases = ["baseline", "phase1", "phase2", "phase3"] as const;
export interface ComparableScorecard {
  scenario: string;
  model: string;
  mode: string;
  baseSha: string;
  objective: string;
  thinking: string;
  phase: string;
  passed: boolean;
  activeWallTimeMs: number;
  metrics: BenchmarkMetrics;
}

export async function readTranscripts(root: string): Promise<Entry[][]> {
  const transcripts: Entry[][] = [];
  async function walk(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const lines = (await readFile(path, "utf8")).split("\n").filter(line => line.trim());
        transcripts.push(lines.map((line, index) => {
          try { return JSON.parse(line) as Entry; }
          catch { throw new Error(`Invalid Pi JSONL: ${path}:${index + 1}`); }
        }));
      }
    }
  }
  await walk(root);
  return transcripts;
}

/** Compare only equivalent inputs; reject duplicate phase measurements rather than silently selecting one. */
export function compareScorecards(reports: readonly ComparableScorecard[]): string {
  const groups = new Map<string, Map<string, ComparableScorecard>>();
  for (const report of reports) {
    if (!(phases as readonly string[]).includes(report.phase)) throw new Error(`Unknown phase: ${report.phase}`);
    const key = JSON.stringify([report.scenario, report.model, report.mode, report.baseSha, report.objective, report.thinking]);
    const group = groups.get(key) ?? new Map<string, ComparableScorecard>();
    if (group.has(report.phase)) throw new Error(`Duplicate ${report.phase} measurement for ${key}; select one run per phase.`);
    group.set(report.phase, report);
    groups.set(key, group);
  }
  const rows: string[] = [];
  for (const [key, group] of groups) {
    const [scenario, model, mode, sha, , thinking] = JSON.parse(key) as string[];
    rows.push(`\n${scenario} / ${model} / ${mode} / ${thinking} / base=${sha}`, ["metric", ...phases].join("\t"));
    rows.push(["passed", ...phases.map(phase => group.has(phase) ? String(group.get(phase)!.passed) : "—")].join("\t"));
    const sample = group.values().next().value!;
    const numeric = (report: ComparableScorecard) => ({ ...report.metrics, activeWallTimeMs: report.activeWallTimeMs });
    const baseline = group.get("baseline");
    for (const metric of Object.keys(numeric(sample)) as (keyof ReturnType<typeof numeric>)[]) {
      rows.push([metric, ...phases.map(phase => {
        const report = group.get(phase);
        if (!report) return "—";
        const value = numeric(report)[metric];
        if (!baseline || phase === "baseline") return String(value);
        const delta = Number((value - numeric(baseline)[metric]).toFixed(9));
        return `${value} (${delta > 0 ? "+" : ""}${delta})`;
      })].join("\t"));
    }
  }
  return rows.join("\n");
}
