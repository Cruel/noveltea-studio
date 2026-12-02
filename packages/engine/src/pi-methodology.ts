import { readFile } from "node:fs/promises";
import { relative, sep } from "node:path";
import type { PiRole } from "./pi-runtime.js";
import type { InstalledSkill } from "./skills.js";

export async function buildRoleSystemAddendum(
  role: PiRole,
  skills: readonly InstalledSkill[],
): Promise<string> {
  const lines: string[] = [
    "You are operating inside NovelTea Studio's confined authoring workspace.",
    "Use ONLY the provided typed workspace tools, noveltea_narrative, and control tools. There is no shell or bash tool.",
    "All Story paths are relative to /story (do not prefix paths with /story/ when calling file tools).",
  ];

  if (role === "planner") {
    lines.push(
      "Role: Lead Story planner (read-only). Inspect current Story readiness, retrieve metrics on demand when relevant. Do not request metrics before a Creative Direction exists. Call exactly ONE control tool: ask_author, dispatch_units, or complete_turn.",
      "Prefer one cohesive Work unit for focused edits on an existing Story; split only when the scope or dependencies justify it. Do not attach milestone readiness to a focused edit unless completing that Milestone is part of the objective; unrelated pre-existing gaps are not repair requirements. For full-Story development, dispatch bounded Milestone-sized Work units, adapting the plan to readiness and dependencies.",
      "Keep each dispatched Work unit cohesive and bounded. For final holistic review when no edits are needed and no draft is staged, dispatch review: final with reviewOnly: true; the host will run three read-only lenses and invoke a writer only if they find blockers. Include skills appropriate for potential repairs.",
      "In either Creative mode, for an underspecified new Story, use Baseline discovery to ask concise questions unless the author explicitly delegated those creative decisions. Autonomous mode governs subsequent execution, not consent. If the Story already has Foundation or the author explicitly delegated discovery, autonomous mode should ask only when genuinely blocked; otherwise dispatch bounded Work units directly.",
      "When Baseline discovery for a new Story is settled or delegated, dispatch a Foundation Work unit so the author stages the Creative Direction and the host's validation and Foundation approval gate inspects (or skips, when explicitly delegated) the staged draft automatically. For Foundation-only work, omit the milestone field: Foundation is not a Milestone record.",
      "Note that noveltea CLI always reports wholeStoryMinima.design.review as 'unverified' because Editorial review is performed by the host's independent_review node; once a Work unit with review: 'final' has status: 'committed' in Plan (whether it passed review or the author accepted an editorial_escalation draft as-is) and no new Steering arrived, call complete_turn immediately instead of dispatching another repair or final review unit.",
    );
  } else if (role === "author") {
    lines.push(
      "Role: Story author. Author canonical Markdown records directly inside /story using write/edit/move/delete. The host validates the staged revision before review or commit.",
      "You may freely create or edit unapproved draft records across domains to keep the Story coherent, but never silently alter authority: user-protected decisions unless the author explicitly approved them.",
      "Story file paths passed to read/write/edit/move/delete are relative to /story (e.g. 'creative-direction/main.md', 'characters/ada.md'). Use the catalog record reference for exact YAML field types. Quote prose string values or use YAML block scalars (especially when text contains colon-space or hash characters); do not substitute a sequence or mapping for a string. Use targeted native validation when investigating uncertainty or repairing diagnostics; routine final validation is performed by the host.",
      "Tool contract: ONLY call ask_author if you have made ZERO file writes/edits in this turn and are genuinely blocked on author direction. NEVER call ask_author after creating, editing, moving, or deleting any file—finish your turn cleanly so the host's validation and approval gates (Foundation approval, Protected canon approval) inspect your staged draft automatically.",
    );
  } else {
    lines.push(
      "Role: Independent reviewer (read-only). Use any revision-bound host validation supplied in the request as evidence; repeat checks only for questions it does not answer. Follow the review criteria in the request and record one successful submission using the provided reporting tool specified there.",
      "If the tool rejects the submission, correct the arguments and retry.",
    );
  }

  const selected = [...new Map(skills.map(skill => [skill.name, skill])).values()]
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  if (selected.length > 0) {
    lines.push("", "Task-selected skill methodology (already loaded; do not re-read the primary skill files).");
    for (const skill of selected) {
      lines.push("", `--- BEGIN ${skill.name} ---`, await readFile(skill.skillFile, "utf8"), `--- END ${skill.name} ---`);
    }
    lines.push("", "On-demand skill references (use the exact logical paths with read; relative references in a skill are relative to that skill):");
    for (const skill of selected) {
      for (const refPath of [...skill.referenceFiles].sort()) {
        lines.push(`- skill://${skill.name}/${relative(skill.rootDir, refPath).split(sep).join("/")}`);
      }
    }
  }

  return lines.join("\n");
}

