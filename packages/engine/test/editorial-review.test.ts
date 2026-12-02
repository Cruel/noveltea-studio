import assert from "node:assert/strict";
import { test } from "node:test";
import { createSubmitReviewTool, consolidatedRepairFindings, type ReviewFeedback } from "../src/editorial-review.js";

const finding = {
  summary: "Copy wrongly disappears after the purge.",
  paths: ["events/purge.md", "authored-content/ending.md"],
  evidence: "The shared ending says only the submission remains although the earlier copy survives.",
  resolution: "Every supported ending preserves an earlier copy.",
};
const regression = {
  summary: "Nessa never learns that the source was removed.",
  paths: ["events/purge.md"],
  evidence: "Source availability is false while Nessa's knowledge remains unknown.",
  resolution: "Knowledge reflects the observed purge.",
};
async function submit(tool: ReturnType<typeof createSubmitReviewTool>, args: unknown) {
  return tool.execute("test", args as never, undefined, undefined, {} as never);
}

test("structured review enforces explicit disposition, preserves failed attempts and tracks new regressions", async () => {
  let report: ReviewFeedback | undefined;
  const initial = createSubmitReviewTool(f => { report = f; }, { revision: "draft-1", round: 1, lens: "continuity" });
  await assert.rejects(submit(initial, { verdict: "revise", summary: "Legacy", blockers: ["unstructured"], dispositions: [], suggestions: [] }));
  assert.equal(report, undefined);
  await assert.rejects(submit(initial, { verdict: "pass", summary: "Inconsistent", blockers: [finding], dispositions: [], suggestions: [] }));
  assert.equal((await submit(initial, { verdict: "revise", summary: "Problem", blockers: [finding], dispositions: [], suggestions: [] })).terminate, true);
  const first = report!;
  const id = first.findings![0]!.id;
  assert.equal(first.findings![0]!.firstRevision, "draft-1");
  const secondTool = createSubmitReviewTool(f => { report = f; }, { revision: "draft-2", round: 2, lens: "continuity", previous: first.findings });
  const pass = { verdict: "pass", summary: "Fixed", blockers: [], dispositions: [], suggestions: [] };
  await assert.rejects(submit(secondTool, pass), /exactly one disposition/);
  await assert.rejects(submit(secondTool, { ...pass, dispositions: [{ id: "wrong", status: "resolved", evidence: "No" }] }), /exactly one disposition/);
  await assert.rejects(submit(secondTool, { ...pass, dispositions: [{ id, status: "superseded", evidence: "No replacement" }] }), /replacement blocker/);
  await assert.rejects(submit(secondTool, { ...pass, dispositions: [{ id, status: "unresolved", evidence: "Still broken" }] }), /Verdict/);
  await submit(secondTool, { ...pass, verdict: "revise", blockers: [regression], dispositions: [{ id, status: "unresolved", evidence: "Another paragraph still contradicts the route." }] });
  const second = report!;
  assert.deepEqual(second.blockers, [finding.summary, regression.summary]);
  assert.equal(second.findings![0]!.id, id);
  assert.equal(second.findings![0]!.failedAttempts, 1);
  assert.equal(second.findings![0]!.lastRevision, "draft-2");
  assert.equal(second.findings![1]!.firstRevision, "draft-2");
  const thirdTool = createSubmitReviewTool(f => { report = f; }, { revision: "draft-3", round: 3, lens: "continuity", previous: second.findings });
  await submit(thirdTool, { ...pass, dispositions: second.findings!.map(f => ({ id: f.id, status: "resolved", evidence: "Verified current paths and route." })) });
  assert.deepEqual(report!.blockers, []);
  assert.equal(report!.findings![0]!.failedAttempts, 1);
  assert.ok(report!.findings!.every(f => f.status === "resolved" && f.lastRevision === "draft-3"));
});

test("equivalent repair obligations merge without dropping independent reviewer IDs or evidence", async () => {
  const reports: ReviewFeedback[] = [];
  for (const lens of ["continuity", "voice"] as const) {
    const tool = createSubmitReviewTool(f => reports.push(f), { lens, revision: "draft-1" });
    await submit(tool, { verdict: "revise", summary: "Problem", blockers: [{ ...finding, evidence: lens, paths: [...finding.paths].reverse() }], dispositions: [], suggestions: [] });
  }
  const groups = consolidatedRepairFindings(reports);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0]!.ids, ["continuity-r1-1", "voice-r1-1"]);
  assert.deepEqual(groups[0]!.evidence, ["continuity", "voice"]);
  const tool = createSubmitReviewTool(f => reports.push(f), { lens: "fairness", revision: "draft-1" });
  await submit(tool, { verdict: "revise", summary: "Problem", blockers: [regression], dispositions: [], suggestions: [] });
  assert.equal(consolidatedRepairFindings(reports).length, 2);
});
