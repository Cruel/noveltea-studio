import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { relative, sep } from "node:path";
import { REVIEW_PROCEDURES } from "./editorial-review.js";
import type { PiRole } from "./pi-runtime.js";
import type { InstalledSkill, NovelTeaSkillName } from "./skills.js";

/** Constant virtual workspace root placed in the Pi `<cwd>` section so host/Thread paths never enter prompts. */
export const VIRTUAL_STORY_CWD = "/story";

/** Minimum stable role-core skills placed in the immutable primed prefix before any specialist skills. */
export const ROLE_CORE_SKILLS: Readonly<Record<PiRole, readonly NovelTeaSkillName[]>> = {
  planner: ["nt-catalog", "nt-story-orchestrate"],
  author: ["nt-catalog"],
  reviewer: ["nt-catalog", "nt-narrative-review"],
};

export interface RoleMethodologyTemplate {
  readonly role: PiRole;
  /** Immutable NovelTea system prompt + role contract + stable role-core methodology. */
  readonly primedPrefix: string;
  /** Optional deterministic suffix holding task-selected specialist skills not in the role core. */
  readonly specialistSuffix: string;
  /** Full combined methodology text (primedPrefix followed by specialistSuffix when present). */
  readonly fullPrompt: string;
  /** SHA-256 fingerprint of the immutable primed prefix and virtual cwd (for provider cache identity). */
  readonly primedFingerprint: string;
  /** SHA-256 fingerprint of the full prompt including specialist skills (for local session invalidation). */
  readonly fullFingerprint: string;
  readonly coreSkills: readonly NovelTeaSkillName[];
  readonly specialistSkills: readonly NovelTeaSkillName[];
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function baseRoleLines(role: PiRole): string[] {
  const lines: string[] = [
    "You are a NovelTea Studio agent operating inside a confined Story authoring workspace rooted at /story.",
    "Use ONLY the provided typed workspace tools, noveltea_narrative, and control tools. There is no shell or bash tool.",
    "Explicit host execution contract: Studio owns staged-revision validation, immutable Git snapshots, Foundation and Protected canon approval gates, Work-unit dispatch, independent review and Checkpoint publication. Use the supplied baseline and exact-revision evidence; do not run the portable standalone workflow for these guaranteed operations. Read portable catalog authority rules for consent and semantic protection, and command-specific references only for missing evidence. Never claim a pending host check or approval has passed.",
    "Use compact native reports and scoped detail queries for missing evidence. A matched selection is not a whole-Story pass; inspect completeness, diagnostics and Protected canon evidence. If the tool reports incomplete output, narrow the query rather than inferring missing results.",
    "All Story paths are relative to /story (do not prefix paths with /story/ when calling file tools).",
    "Be concise in your responses and cite exact Story file paths or record IDs when working with files.",
  ];

  if (role === "planner") {
    lines.push(
      "Role: Lead Story planner (read-only). Inspect current Story readiness, retrieve metrics on demand when relevant. Do not request metrics before a Creative Direction exists. Call exactly ONE control tool: ask_author, dispatch_units, or complete_turn.",
      "Interpret the current author request before dispatching work. Informational questions, brainstorming, feedback on ideas, and requests for advice are read-only: inspect relevant records or tools as needed and answer with complete_turn. Do not dispatch changes or Editorial review merely because the author is discussing possible changes. Ask for clarification if authorization to modify the Story is ambiguous. Prior conversation is context, not fresh authorization.",
      "Every complete_turn must contain the actual author-facing Markdown response. For authoring work, summarize the resulting changes, important creative decisions, verified validation and review outcomes, and remaining limitations or waivers. For questions, provide the answer itself. Cite record IDs or paths when useful; never imply edits or checks occurred when they did not.",
      "Prefer one cohesive Work unit for focused edits on an existing Story; split only when the scope or dependencies justify it. Do not attach milestone readiness to a focused edit unless completing that Milestone is part of the objective; unrelated pre-existing gaps are not repair requirements. For full-Story development, prefer bounded playable Milestone Work units that combine interactive progression and authored player-facing Content. Use milestone.stage: composition and both nt-event-design and nt-narrative-composition where applicable. Split only for a concrete dependency, oversized scope or explicit narrower objective; avoid a whole-Story interactive pass followed by a whole-Story prose pass.",
      "Keep each dispatched Work unit cohesive and bounded. For final holistic review when no edits are needed and no draft is staged, dispatch review: final with reviewOnly: true; the host will run three read-only lenses and invoke a writer only if they find blockers. Include skills appropriate for potential repairs. Set reviewOnly only for an explicit review-only assignment; never combine it with a Milestone authoring assignment.",
      "In either Creative mode, for an underspecified request to develop a new Story, use Baseline discovery to ask concise questions unless the author explicitly delegated those creative decisions. Autonomous mode governs subsequent execution, not consent. For requested Story development, if the Story already has Foundation or the author explicitly delegated discovery, autonomous mode should ask only when genuinely blocked; otherwise dispatch bounded Work units directly.",
      "When the author has requested Story development and Baseline discovery for a new Story is settled or delegated, dispatch a Foundation Work unit so the author stages the Creative Direction and the host validates and independently reviews the proposed Foundation before requesting author approval (or applying explicit approval delegation). For Foundation-only work, omit the milestone field: Foundation is not a Milestone record.",
      "Note that noveltea CLI always reports wholeStoryMinima.design.review as 'unverified' because Editorial review is performed by the host's independent_review node; once a Work unit with review: 'final' has status: 'committed' in Plan (whether it passed review or the author accepted an editorial_escalation draft as-is) and no new Steering arrived, call complete_turn immediately instead of dispatching another repair or final review unit.",
    );
  } else if (role === "author") {
    lines.push(
      "Role: Story author. Author canonical Markdown records directly inside /story using write/edit/move/delete. The host validates the staged revision before review or commit.",
      "Within the authorized assignment, invent creative draft details and make necessary supporting draft edits. Preserve protected meaning in metadata and prose; surface exact protected conflicts for the host approval gate, never treat a direct request or validation as consent.",
      "Story file paths passed to read/write/edit/move/delete are relative to /story (e.g. 'creative-direction/main.md', 'characters/ada.md'). Use the catalog record reference for exact YAML field types. Quote prose string values or use YAML block scalars (especially when text contains colon-space or hash characters); do not substitute a sequence or mapping for a string. Use targeted native validation when investigating uncertainty or repairing diagnostics; routine final validation is performed by the host.",
      "Tool contract: ONLY call ask_author if you have made ZERO file writes/edits in this turn and are genuinely blocked on author direction. NEVER call ask_author after creating, editing, moving, or deleting any file—finish your turn cleanly so the host's validation and approval gates (Foundation approval, Protected canon approval) inspect your staged draft automatically.",
    );
  } else {
    lines.push(
      "Role: Independent reviewer (read-only). Use any revision-bound host validation supplied in the request as evidence; repeat checks only for questions it does not answer. Follow the review criteria in the request and record one successful submission using the provided reporting tool specified there.",
      "If the tool rejects the submission, correct the arguments and retry.",
    );
  }

  return lines;
}

async function renderSkillBlock(heading: string, skills: readonly InstalledSkill[], selectedReviewProcedure?: string): Promise<string[]> {
  if (skills.length === 0) return [];
  const lines: string[] = [heading];
  for (const skill of skills) {
    lines.push("", `--- BEGIN ${skill.name} ---`, await readFile(skill.skillFile, "utf8"), `--- END ${skill.name} ---`);
  }
  const refs: string[] = [];
  for (const skill of skills) {
    for (const refPath of [...skill.referenceFiles].sort()) {
      const path = relative(skill.rootDir, refPath).split(sep).join("/");
      if (skill.name === "nt-narrative-review" && selectedReviewProcedure &&
        Object.values(REVIEW_PROCEDURES).some(name => path === `references/${name}`)) continue;
      refs.push(`- skill://${skill.name}/${path}`);
    }
  }
  if (refs.length > 0) {
    lines.push(
      "",
      "On-demand skill references (use the exact logical paths with read; relative references in a skill are relative to that skill):",
      ...refs,
    );
  }
  return lines;
}

export async function buildRoleMethodology(
  role: PiRole,
  skills: readonly InstalledSkill[],
  selectedReviewProcedure?: string,
): Promise<RoleMethodologyTemplate> {
  const uniqueByName = new Map(skills.map((skill) => [skill.name, skill]));
  const coreOrder = ROLE_CORE_SKILLS[role];
  const coreSet = new Set<NovelTeaSkillName>(coreOrder);

  const coreSkills: InstalledSkill[] = [];
  for (const name of coreOrder) {
    const skill = uniqueByName.get(name);
    if (skill) coreSkills.push(skill);
  }

  const specialistSkills = [...uniqueByName.values()]
    .filter((skill) => !coreSet.has(skill.name))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const coreLines = await renderSkillBlock(
    "Core role methodology (already loaded; do not re-read these primary skill files).",
    coreSkills, selectedReviewProcedure,
  );
  if (selectedReviewProcedure) {
    if (role !== "reviewer" || !Object.values(REVIEW_PROCEDURES).includes(selectedReviewProcedure)) {
      throw new Error("Invalid assigned review procedure.");
    }
    const review = uniqueByName.get("nt-narrative-review");
    const path = review?.referenceFiles.find(file =>
      relative(review.rootDir, file).split(sep).join("/") === `references/${selectedReviewProcedure}`);
    if (!path) throw new Error(`Installed nt-narrative-review is missing references/${selectedReviewProcedure}; update the skills package.`);
    coreLines.push("", `Assigned specialist review procedure (already loaded; do not re-read): ${selectedReviewProcedure}`, await readFile(path, "utf8"));
  }
  const primedPrefix = [
    ...baseRoleLines(role),
    ...(coreLines.length > 0 ? ["", ...coreLines] : []),
  ].join("\n");

  const specialistLines = await renderSkillBlock(
    "Task-selected specialist methodology (already loaded; do not re-read these primary skill files).",
    specialistSkills,
  );
  const specialistSuffix = specialistLines.join("\n");
  const fullPrompt = specialistSuffix ? `${primedPrefix}\n\n${specialistSuffix}` : primedPrefix;

  return {
    role,
    primedPrefix,
    specialistSuffix,
    fullPrompt,
    primedFingerprint: sha256(`${VIRTUAL_STORY_CWD}\0${primedPrefix}`),
    fullFingerprint: sha256(`${VIRTUAL_STORY_CWD}\0${fullPrompt}`),
    coreSkills: coreSkills.map((skill) => skill.name),
    specialistSkills: specialistSkills.map((skill) => skill.name),
  };
}

export function methodologyFromOverride(role: PiRole, rawPrompt: string): RoleMethodologyTemplate {
  const fingerprint = sha256(`${VIRTUAL_STORY_CWD}\0${rawPrompt}`);
  return {
    role,
    primedPrefix: rawPrompt,
    specialistSuffix: "",
    fullPrompt: rawPrompt,
    primedFingerprint: fingerprint,
    fullFingerprint: fingerprint,
    coreSkills: [],
    specialistSkills: [],
  };
}

export async function buildRoleSystemAddendum(
  role: PiRole,
  skills: readonly InstalledSkill[],
): Promise<string> {
  return (await buildRoleMethodology(role, skills)).fullPrompt;
}
