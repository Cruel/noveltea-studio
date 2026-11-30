import assert from "node:assert/strict";
import { test } from "node:test";
import { aggregateTranscripts, compareScorecards } from "./benchmark-scorecard.js";

const message = (message: object) => ({ type: "message", message });
const assistant = (input: number, cacheRead: number, output: number, reasoning?: number) =>
  message({ role: "assistant", usage: { input, cacheRead, cacheWrite: 2, output, reasoning,
    cost: { input: 0.1, cacheRead: 0.02, cacheWrite: 0.01, output: 0.2, total: 0.33 } } });
const tool = (toolName: string, text: string, isError = false) =>
  message({ role: "toolResult", toolName, isError, content: [{ type: "text", text }] });
const user = message({ role: "user" });

test("aggregates independent Pi sessions, counts accepted control follow-ups and CLI failures", () => {
  const stats = aggregateTranscripts([
    [user, assistant(10, 20, 5, 3), tool("dispatch_units", "invalid", true),
      assistant(15, 25, 6, 4), tool("dispatch_units", "Decision recorded."),
      assistant(20, 30, 7), user, assistant(5, 2, 1, 0),
      tool("noveltea_narrative", '{"success":false,"exitCode":2,"diagnostics":[{"code":"CLI_USAGE"}]}'),
      tool("noveltea_narrative", '{"success":true,"exitCode":0}'),
      tool("read", "missing", true)],
    [user, assistant(2, 3, 1, 1), tool("submit_review", "Editorial review recorded.")],
  ]);
  assert.deepEqual(stats, {
    uncachedInputTokens: 62, cachedInputTokens: 80, cacheWriteTokens: 10,
    outputTokens: 20, reasoningTokens: 8, reasoningReportedCalls: 4,
    modelCalls: 5, postControlCalls: 1, cliCalls: 2, cliErrors: 1, cliUsageErrors: 1,
    toolErrors: 2, peakContextTokens: 52, apiEquivalentCostUsd: 1.65,
  });
});

test("phase comparison only joins identical scenario/model/mode/revision configurations", () => {
  const metrics = aggregateTranscripts([[assistant(10, 0, 5)]]);
  const base = { scenario: "focused", model: "openai-codex/gpt-6-luna", mode: "collaborative",
    baseSha: "a", objective: "edit", thinking: "high", passed: true, activeWallTimeMs: 100, metrics };
  const report = compareScorecards([
    { ...base, phase: "baseline" },
    { ...base, phase: "phase1", activeWallTimeMs: 70 },
    { ...base, phase: "phase2", baseSha: "b" },
  ]);
  assert.match(report, /70 \(-30\)/);
  assert.match(report, /baseline.*phase1.*phase2.*phase3/);
  assert.match(report, /base=b/);
});
