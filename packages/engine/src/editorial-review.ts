import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { z } from "zod";

const finding = z.string().trim().min(1);
const reviewSchema = z.strictObject({
  verdict: z.enum(["pass", "revise"]),
  summary: finding,
  blockers: z.array(finding),
  suggestions: z.array(finding),
});

export type ReviewFeedback = z.infer<typeof reviewSchema>;

export const FINAL_REVIEW_LENSES = {
  continuity: "Continuity and branch-specific knowledge leaks",
  fairness: "Clue, choice, and puzzle fairness",
  voice: "Voice, pacing, and setting compliance",
} as const;
export type ReviewLens = keyof typeof FINAL_REVIEW_LENSES;

export function createSubmitReviewTool(onReview: (feedback: ReviewFeedback) => void): ToolDefinition {
  return {
    name: "submit_review",
    label: "Submit Editorial review",
    description: "Submit one Editorial verdict. Use revise for blocking defects and pass if there are only advisory suggestions.",
    parameters: z.toJSONSchema(reviewSchema) as unknown as ToolDefinition["parameters"],
    async execute(_id, args) {
      onReview(reviewSchema.parse(args));
      return { content: [{ type: "text", text: "Editorial review recorded." }], details: undefined, terminate: true };
    },
  };
}
