import assert from "node:assert/strict";
import { test } from "node:test";
import { isolatedKnowledgeGrant, currentReviewObservations } from "../src/review-invalidation.js";
import type { ReviewEvidenceReceipt } from "../src/editorial-review.js";

const path = "events/reveal.md";
const grant = "{kind: knowledge, character: character.ren, fact: fact.objected, value: knows}";
const event = (effects: string, conditions = "[]", body = "Ren recalls objecting.") =>
  `---\nschema: '0.1'\ntype: event\nid: event.reveal\nsteps: [{id: hear, branches: [{id: heard, conditions: ${conditions}, effects: ${effects}}]}]\n---\n${body}\n`;
const snapshot = (source: string, extra: Record<string, string> = {}) =>
  new Map(Object.entries({ [path]: source, ...extra }).map(([p, content]) => [p, { mode: "100644", content }]));

test("isolated knowledge grants permit only additive, unconsumed typed knowledge changes", () => {
  const before = snapshot(event("[]"));
  const after = snapshot(event(`[${grant}]`));
  assert.equal(isolatedKnowledgeGrant(before, after, [path]), true);
  assert.equal(isolatedKnowledgeGrant(before, snapshot(event(`[${grant}]`, "[]", "Different prose.")), [path]), false);
  assert.equal(isolatedKnowledgeGrant(before, snapshot(event(`[${grant}]`, `[${grant}]`)), [path]), false);
  assert.equal(isolatedKnowledgeGrant(before, snapshot(event(`[${grant}]`), { "events/later.md": event("[]", `[${grant}]`) }), [path]), false);
  assert.equal(isolatedKnowledgeGrant(before, snapshot(event(`[${grant}]`), { "events/later.md": event(`[${grant}]`) }), [path]), false);
  assert.equal(isolatedKnowledgeGrant(before, snapshot(event(`[${grant.replace("knows", "believes")}]`)), [path]), false);
  assert.equal(isolatedKnowledgeGrant(before, after, [path, "facts/changed.md"]), false);
});

test("local evidence is retained only when every declared source remains unchanged", async () => {
  const receipt: ReviewEvidenceReceipt = { revision: "old", milestoneId: "milestone.opening",
    lens: "continuity", claim: "Ren speaks.", paths: [path] };
  const later = { ...receipt, revision: "later", paths: ["events/other.md"] };
  const missing = { ...receipt, revision: "missing" };
  const unsafe = { ...receipt, paths: ["../outside.md"] };
  let calls = 0;
  const result = await currentReviewObservations([receipt, receipt, later, missing, unsafe], "target", async from => {
    calls++;
    if (from === "missing") throw new Error("missing revision");
    return from === "later" ? ["events/other.md"] : ["events/unrelated.md"];
  });
  assert.deepEqual(result, [receipt, receipt]);
  assert.equal(calls, 3);
});
