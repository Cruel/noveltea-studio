import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyEndings, type NarrativeMetrics } from "./narrative-rubric.js";

test("narrative certification verifies distinct ending branches and saved passages even in shared Authored Content", () => {
  const eventId = "event.disclosure";
  const contentId = "authored-content.disclosure";
  const contentPath = "authored-content/disclosure.md";
  const endings = [
    {
      routeId: "publish",
      eventId,
      branchId: "event.disclosure#outcome/publish",
      contentId,
      excerpt: "Mara signed the correction and filed it openly.",
      consequence: "The archive acknowledges the falsified record.",
    },
    {
      routeId: "seal",
      eventId,
      branchId: "event.disclosure#outcome/seal",
      contentId,
      excerpt: "Mara sealed the correction under the witness's protection.",
      consequence: "The public record stays unchanged.",
    },
  ];
  const metrics: NarrativeMetrics = {
    routes: endings.map((ending) => ({
      id: ending.routeId,
      completedEvents: [eventId],
      chosenBranches: [ending.branchId],
      authoredContentIds: [contentId],
    })),
    routeBounds: {},
    contentFootprint: { totalWordCount: 18, authoredContent: [{ id: contentId, path: contentPath, events: [eventId] }] },
  };
  const files = new Map([[contentPath, `---\ntitle: Disclosure\n---\n${endings.map(({ excerpt }) => excerpt).join("\n\n")}`]]);
  assert.deepEqual(verifyEndings(endings, metrics, files), []);

  const [first, second] = endings;
  assert.ok(first && second);
  assert.match(verifyEndings([first, { ...second, excerpt: first.excerpt }], metrics, files).join("\n"), /distinct/);
  assert.match(verifyEndings([first, { ...second, branchId: first.branchId }], metrics, files).join("\n"), /own ending/);
  assert.match(verifyEndings([first, second], metrics, new Map()).join("\n"), /verifiable passage/);
  assert.match(verifyEndings([first], metrics, files).join("\n"), /two player-facing endings/);
});
