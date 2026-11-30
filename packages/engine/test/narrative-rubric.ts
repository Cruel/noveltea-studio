import { randomUUID } from "node:crypto";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import {
  createLocalWorkspaceBackend, createPiWorkspaceTools, resolveInstalledSkills,
  type PiRoleConfig, type PiRuntimeProvider,
} from "../src/index.js";

export interface NarrativeMetrics {
  contentFootprint: {
    totalWordCount: number;
    authoredContent: Array<{ id: string; path: string; events: string[] }>;
  };
  routes: Array<{ id: string; completedEvents: string[]; chosenBranches: string[]; authoredContentIds: string[] }>;
  routeBounds: Record<string, unknown>;
}

const text = z.string().trim().min(1);
const score = z.strictObject({ score: z.int().min(0).max(3), evidence: text });
const criteria = z.strictObject({
  prose: score,
  mystery: score,
  branchContinuity: score,
  endings: score,
});
const rubric = z.strictObject({
  criteria,
  endings: z.array(z.strictObject({
    routeId: text,
    eventId: text,
    branchId: text,
    contentId: text,
    excerpt: z.string().trim().min(20),
    consequence: text,
  })).max(2),
});

export function verifyEndings(
  [first, second]: z.infer<typeof rubric>["endings"],
  metrics: NarrativeMetrics,
  files: ReadonlyMap<string, string>,
) {
  const failures: string[] = [];
  if (!first || !second) return ["The rubric did not identify two player-facing endings."];
  if (first.routeId === second.routeId || first.branchId === second.branchId ||
      first.excerpt.replace(/\s+/g, " ") === second.excerpt.replace(/\s+/g, " ")) {
    failures.push("Ending evidence must identify two distinct routes, ending branches, and passages.");
  }
  for (const [ending, other] of [[first, second], [second, first]] as const) {
    const route = metrics.routes.find(({ id }) => id === ending.routeId);
    if (!route?.chosenBranches.includes(ending.branchId) ||
        route.chosenBranches.includes(other.branchId) || !route.completedEvents.includes(ending.eventId) ||
        (ending.eventId !== other.eventId && route.completedEvents.includes(other.eventId)) ||
        !route.authoredContentIds.includes(ending.contentId)) {
      failures.push(`Route ${ending.routeId} must reach its own ending and include its Authored Content.`);
    }
    const content = metrics.contentFootprint.authoredContent.find(({ id }) => id === ending.contentId);
    const markdown = content && files.get(content.path);
    // Match the cited player-facing passage in the body, excluding frontmatter.
    const body = markdown?.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
    if (!content?.events.includes(ending.eventId) ||
        !body?.replace(/\s+/g, " ").includes(ending.excerpt.replace(/\s+/g, " "))) {
      failures.push(`Ending ${ending.eventId} needs a verifiable passage from its linked Authored Content.`);
    }
  }
  return failures;
}

export async function assessNarrative(input: {
  runtime: PiRuntimeProvider;
  roleConfig: PiRoleConfig;
  storyRoot: string;
  skillsDir: string;
  commitSha: string;
  metrics: NarrativeMetrics;
  files: ReadonlyMap<string, string>;
}) {
  const started = performance.now();
  const inventory = await resolveInstalledSkills({ skillsDir: input.skillsDir });
  const workspace = await createLocalWorkspaceBackend({
    storyRoot: input.storyRoot,
    installedSkills: inventory,
  });
  const reports: z.infer<typeof rubric>[] = [];
  const submit: ToolDefinition = {
    name: "submit_narrative_rubric",
    label: "Submit narrative rubric",
    description: "Record criterion scores with cited evidence and report up to two distinct player-facing endings.",
    parameters: z.toJSONSchema(rubric) as unknown as ToolDefinition["parameters"],
    async execute(_id, args) {
      reports.push(rubric.parse(args));
      return { content: [{ type: "text", text: "Rubric assessment recorded." }], details: undefined, terminate: true };
    },
  };
  const result = await input.runtime.run({
    ownerId: "bakeoff-owner",
    threadId: "narrative-rubric",
    sessionId: randomUUID(),
    role: "reviewer",
    roleConfig: input.roleConfig,
    skills: [inventory.get("nt-narrative-review"), inventory.get("nt-catalog")],
    tools: [...createPiWorkspaceTools(workspace, { profile: "read-only" }), submit],
    extensions: [],
    signal: AbortSignal.timeout(2 * 60_000),
    remainingBudget: { maxModelCalls: 30, maxCostUsd: 0.75 },
    prompt: `Score this committed Story against the brief: write a concise mystery visual novel about an archivist on a stranded train.
Read the actual player-facing Authored Content and trace its incoming routes. Ignore any prior Editorial verdicts embedded in the Story.
Score each criterion independently: 0 missing, 1 materially deficient, 2 meets the brief, 3 notably strong.
- prose: sustained player-facing dialogue and narration, distinct voices, pacing and setting.
- mystery: discoverable clues and a fair, causally earned resolution.
- branchContinuity: each path respects its own prior choices, clues, and character knowledge.
- endings: at least two reachable, causally distinct player-facing resolutions with meaningfully different consequences.
Give specific file or record references and reasoning for every score. For each of two endings, cite a verbatim player-facing excerpt and its consequence, the ending Event, a route-exclusive branch ID from the route's chosenBranches that leads to or realizes that ending (it may belong to an upstream Choice Point; the ending Event need not have steps or branches), its Authored Content ID, and the route ID from native metrics. Shared Authored Content can contain separate outcome-specific passages. Report fewer endings if the evidence is missing. Use submit_narrative_rubric to record one successful assessment. If the tool returns a validation error, correct the fields and resubmit until it confirms receipt.
Native routes: ${JSON.stringify(input.metrics.routes)}`,
  });
  const report = reports.length === 1 ? reports[0] : undefined;
  const failures = report ? verifyEndings(report.endings, input.metrics, input.files) : ["Expected exactly one rubric assessment."];
  if (result.stoppedForBudget) failures.push(`Rubric stopped for ${result.stoppedForBudget}.`);
  if (report) {
    for (const [criterion, grade] of Object.entries(report.criteria)) {
      if (grade.score < 2) failures.push(`${criterion} scored below 2.`);
    }
  }
  return {
    method: "independent-model-rubric",
    model: input.roleConfig.model,
    commitSha: input.commitSha,
    report,
    failures,
    usage: { ...result, elapsedMs: Math.round(performance.now() - started) },
  };
}
