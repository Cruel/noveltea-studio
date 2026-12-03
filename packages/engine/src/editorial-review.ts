import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { z } from "zod";

const text = z.string().trim().min(1);
const blockerSchema = z.strictObject({
  summary: text,
  paths: z.array(text).min(1).describe("Exact affected Story-relative paths (including relevant dependencies)."),
  evidence: text.describe("Concrete current-revision evidence of the defect."),
  resolution: text.describe("Observable condition that would resolve this defect."),
});
const dispositionSchema = z.strictObject({
  id: text,
  status: z.enum(["resolved", "unresolved", "superseded"]),
  evidence: text.describe("Evidence from the current revision supporting this status."),
  replacementIndex: z.number().int().nonnegative().optional().describe("Zero-based index in blockers; required only when superseded."),
});
const observationSchema = z.strictObject({
  lens: z.enum(["continuity", "fairness", "voice"]),
  claim: z.string().trim().min(1).max(700).describe("A compact local factual observation, not a verdict or a prediction of whole-Story quality."),
  paths: z.array(text).min(1).describe("Every Story source on which the observation depends; read each in full in this round."),
});
const reviewSchema = z.strictObject({
  verdict: z.enum(["pass", "revise"]),
  summary: text,
  blockers: z.array(blockerSchema).describe("New distinct blocking findings only. Report existing findings in dispositions."),
  dispositions: z.array(dispositionSchema).describe("Exactly one disposition for each previously unresolved finding ID; empty on initial review."),
  suggestions: z.array(text),
  observations: z.array(observationSchema).max(6).optional().describe("For a scoped playable Milestone pass, optionally retain up to six concrete local source observations for later reviewers. Omit for final review; never certify future dependencies."),

});

export const FINAL_REVIEW_LENSES = {
  continuity: "Continuity, causality, Character knowledge and branch state",
  fairness: "Player experience, clue and Choice fairness, Puzzle solvability and agency",
  voice: "Narrative craft, voice, pacing, dramatic payoff and setting compliance",
} as const;
// Stable internal keys retain existing Role profiles and checkpoint identifiers.
export type ReviewLens = keyof typeof FINAL_REVIEW_LENSES;
export const REVIEW_PROCEDURES: Record<ReviewLens, string> = {
  continuity: "continuity.md",
  fairness: "player-experience.md",
  voice: "narrative-craft.md",
};

type Blocker = z.infer<typeof blockerSchema>;
export interface ReviewFinding extends Blocker {
  id: string;
  lens: ReviewLens | "unit";
  status: "resolved" | "unresolved" | "superseded";
  firstRevision: string;
  lastRevision: string;
  failedAttempts: number;
  latestEvidence: string;
  supersededBy?: string;
}

/** Strings remain the presentation projection for existing trace/escalation consumers.
 * Only the strict structured reporting contract is exposed to new agents. */
export type ReviewObservation = z.infer<typeof observationSchema>;
export interface ReviewEvidenceReceipt extends ReviewObservation {
  revision: string;
  milestoneId: string;
}
export interface ReviewFeedback {
  verdict: "pass" | "revise";
  summary: string;
  blockers: string[];
  suggestions: string[];
  findings?: ReviewFinding[];
  observations?: ReviewObservation[];
  carriedForward?: { fromRevision: string; toRevision: string; reason: "unchanged-tree" | "isolated-knowledge-grant" };

}

export function previousReviewFindings(feedback: ReviewFeedback | undefined, lens: ReviewLens | "unit", revision: string): ReviewFinding[] {
  if (!feedback) return [];
  if (feedback.findings) return feedback.findings;
  // Previously retained checkpoints contain string blockers. Preserve each
  // obligation rather than silently losing it on an in-flight upgrade.
  return feedback.blockers.map((summary, i) => ({
    id: `${lens}-legacy-${i + 1}`, lens, summary, paths: [],
    evidence: summary, resolution: summary, status: "unresolved",
    firstRevision: revision, lastRevision: revision, failedAttempts: 0, latestEvidence: summary,
  }));
}

export function activeReviewFindings(findings: readonly ReviewFinding[]): ReviewFinding[] {
  return findings.filter(finding => finding.status === "unresolved");
}

export function consolidatedRepairFindings(feedback: readonly ReviewFeedback[]) {
  const groups = new Map<string, { ids: string[]; lenses: string[]; summary: string; paths: string[]; evidence: string[]; resolution: string; failedAttempts: number }>();
  const normalize = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
  for (const [index, review] of feedback.entries()) {
    const lens = feedback.length === 3 ? (Object.keys(FINAL_REVIEW_LENSES) as ReviewLens[])[index]! : "unit";
    const findings = activeReviewFindings(previousReviewFindings(review, lens, ""));
    for (const f of findings) {
      const paths = [...new Set(f.paths)].sort();
      // Only merge equivalent obligations, never discard merely similar findings.
      const key = JSON.stringify([normalize(f.summary), paths, normalize(f.resolution)]);
      const group = groups.get(key) ?? { ids: [], lenses: [], summary: f.summary, paths, evidence: [], resolution: f.resolution, failedAttempts: 0 };
      group.ids.push(f.id);
      if (!group.lenses.includes(f.lens)) group.lenses.push(f.lens);
      for (const evidence of [f.evidence, f.latestEvidence]) if (!group.evidence.includes(evidence)) group.evidence.push(evidence);
      group.failedAttempts = Math.max(group.failedAttempts, f.failedAttempts);
      groups.set(key, group);
    }
  }
  return [...groups.values()];
}

export function createSubmitReviewTool(
  onReview: (feedback: ReviewFeedback) => void,
  options: { lens?: ReviewLens; revision?: string; round?: number; previous?: readonly ReviewFinding[]; acceptObservation?: (observation: ReviewObservation) => boolean } = {},
): ToolDefinition {
  const lens = options.lens ?? "unit";
  const revision = options.revision ?? "unspecified";
  const previous = options.previous ?? [];
  const unresolved = activeReviewFindings(previous);
  return {
    name: "submit_review",
    label: "Submit Editorial review",
    description: "Submit one Editorial verdict. Supply new structured blockers and one disposition per previously unresolved finding ID. Use revise if any blocker remains, pass only if none remain. Suggestions are advisory.",
    parameters: z.toJSONSchema(reviewSchema) as unknown as ToolDefinition["parameters"],
    async execute(_id, args) {
      const parsed = reviewSchema.parse(args);
      const byId = new Map(parsed.dispositions.map(d => [d.id, d]));
      if (byId.size !== parsed.dispositions.length || byId.size !== unresolved.length || unresolved.some(f => !byId.has(f.id))) {
        throw new Error("Supply exactly one disposition for each previously unresolved finding ID, and no other IDs.");
      }
      const newFindings: ReviewFinding[] = parsed.blockers.map((blocker, i) => ({
        ...blocker, paths: [...new Set(blocker.paths)].sort(),
        id: `${lens}-r${options.round ?? 1}-${i + 1}`, lens,
        status: "unresolved", firstRevision: revision, lastRevision: revision,
        failedAttempts: 0, latestEvidence: blocker.evidence,
      }));
      const findings = previous.map(f => {
        if (f.status !== "unresolved") return f;
        const d = byId.get(f.id)!;
        const replacement = d.replacementIndex === undefined ? undefined : newFindings[d.replacementIndex];
        if (d.status === "superseded" ? !replacement : d.replacementIndex !== undefined) {
          throw new Error("A superseded finding must identify a new replacement blocker; other dispositions must not specify replacementIndex.");
        }
        return { ...f, status: d.status, lastRevision: revision, latestEvidence: d.evidence,
          failedAttempts: f.failedAttempts + Number(d.status === "unresolved"),
          ...(replacement ? { supersededBy: replacement.id } : {}) };
      }).concat(newFindings);
      const blockers = activeReviewFindings(findings).map(f => f.summary);
      if ((blockers.length > 0) !== (parsed.verdict === "revise")) {
        throw new Error("Verdict must be revise exactly when unresolved blockers remain.");
      }
      const observations = parsed.verdict === "pass" && options.acceptObservation
        ? (parsed.observations ?? []).filter(options.acceptObservation).map(o => ({ ...o, paths: [...new Set(o.paths)].sort() })) : [];
      onReview({ verdict: parsed.verdict, summary: parsed.summary, blockers, suggestions: parsed.suggestions, findings,
        ...(observations.length ? { observations } : {}) });
      return { content: [{ type: "text", text: "Editorial review recorded." }], details: undefined, terminate: true };
    },
  };
}
