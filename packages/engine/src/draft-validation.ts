import { z } from "zod";
import type { NovelteaNarrativeResult } from "./noveltea-narrative.js";

const decisionSchema = z.looseObject({
  id: z.string(),
  statement: z.string(),
  origin: z.enum(["user", "agent"]),
  authority: z.enum(["user-protected", "delegated"]),
});

const decisionLocationSchema = z.looseObject({
  path: z.string(),
  pointer: z.string(),
  line: z.number(),
  column: z.number(),
});

const protectedDecisionFindingSchema = z.looseObject({
  code: z.string(),
  severity: z.string(),
  decisionId: z.string(),
  recordId: z.string(),
  category: z.string(),
  baselineSha: z.string(),
  before: decisionSchema,
  after: decisionSchema.nullable(),
  beforeLocation: decisionLocationSchema,
  afterLocation: decisionLocationSchema.nullable(),
  message: z.string(),
});

export type ProtectedDecisionFinding = z.infer<typeof protectedDecisionFindingSchema>;

const diagnosticSchema = z.looseObject({ code: z.string(), message: z.string(), path: z.string().optional() });
export type DraftDiagnostic = z.infer<typeof diagnosticSchema>;

const milestoneReadinessSchema = z.object({
  id: z.string(),
  minimum: z.enum(["passed", "needs-work", "unverified"]),
  diagnostic: z.string().optional(),
  bounded: z.looseObject({ truncated: z.boolean() }).optional(),
  blockingGaps: z.object({
    total: z.number(),
    truncated: z.boolean(),
    items: z.array(diagnosticSchema),
  }).optional(),
});

export type MilestoneReadiness = z.infer<typeof milestoneReadinessSchema>;

const draftValidationSchema = z.object({
  exitCode: z.union([z.literal(0), z.literal(1)]),
  diagnostics: z.array(diagnosticSchema),
  summary: z.looseObject({
    authorization: z.object({
      status: z.enum(["unchanged", "approval-required", "indeterminate", "not-assessed"]),
    }),
    protection: z.object({
      status: z.enum(["checked", "unavailable"]),
      base: z.string().optional(),
      findings: z.array(protectedDecisionFindingSchema),
    }),
    readiness: z.looseObject({ clusters: z.array(milestoneReadinessSchema) }),
  }),
});

export interface NativeReviewEvidence {
  revision: string;
  baseSha: string;
  args: string[];
  report: z.infer<typeof draftValidationSchema>;
}

export interface ValidationFeedback {
  /** Revision-bound native evidence; absent in older checkpoints. */
  reviewEvidence?: NativeReviewEvidence;
  diagnostics: DraftDiagnostic[];
  protectionUnverified: boolean;
  milestoneReadiness: MilestoneReadiness | null;
}

export function readDraftValidation(result: NovelteaNarrativeResult, baseSha: string, milestoneId?: string) {
  if (result.truncated || (result.exitCode !== 0 && result.exitCode !== 1)) {
    throw new Error(`Could not read native draft validation: ${result.output}`);
  }
  const report = draftValidationSchema.parse(JSON.parse(result.stdout));
  if (report.exitCode !== result.exitCode) {
    throw new Error("Native draft validation exit code does not match its report.");
  }
  const { diagnostics, summary, exitCode } = report;
  const { authorization, protection, readiness } = summary;
  const milestoneReadiness = readiness.clusters.find(({ id }) => id === milestoneId) ?? null;
  if (milestoneId && !milestoneReadiness) {
    throw new Error(`Native validation omitted readiness for ${milestoneId}.`);
  }

  // Structural diagnostics can make the overall result indeterminate even
  // when the CLI could compare the protected records against the Git baseline.
  const protectionUnverified =
    protection.status !== "checked" || protection.base !== baseSha ||
    authorization.status === "not-assessed" ||
    diagnostics.some(({ code }) => code === "protected-record-unverified" || code === "duplicate-id") ||
    (authorization.status === "approval-required" && !protection.findings.length) ||
    (exitCode !== 0 && !diagnostics.length && !protection.findings.length);
  const needsRepair = diagnostics.length > 0 || protectionUnverified || milestoneReadiness?.minimum === "needs-work";
  const feedback: ValidationFeedback = { diagnostics, protectionUnverified, milestoneReadiness };
  return { feedback, needsRepair, protectedFindings: protection.findings, report };
}
