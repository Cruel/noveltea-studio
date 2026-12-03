import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import type { ProtectedDecisionFinding, ValidationFeedback } from "./draft-validation.js";

export const authorQuestionOptionSchema = z.object({
  id: z.string().trim().min(1),
  label: z.string().trim().min(1).describe("Short, distinct option label; never duplicate Studio’s delegation controls."),
  description: z.string().trim().min(1).optional().describe("Brief option explanation in readable Markdown."),
});

export const authorQuestionSchema = z
  .object({
    id: z.string().trim().min(1),
    prompt: z.string().trim().min(1).describe("One concise, independently answerable Author question; not an aggregate Foundation approval proposal."),
    options: z.array(authorQuestionOptionSchema).default([]),
    allowFreeText: z.boolean().default(true),
    allowDelegation: z.boolean().default(true).describe("Enable Studio’s built-in Decide for me control; do not add a manual delegate option."),
    recommendedOptionId: z.string().trim().min(1).optional(),
    recommendation: z.string().trim().min(1).optional().describe("Brief reasoning for the recommendation, not an approval request."),
  })
  .superRefine((question, ctx) => {
    const optionIds = new Set<string>();
    for (const option of question.options) {
      if (optionIds.has(option.id)) {
        ctx.addIssue({
          code: "custom",
          message: `Duplicate option id "${option.id}" in question "${question.id}".`,
        });
      }
      optionIds.add(option.id);
    }
    if (question.recommendedOptionId && !optionIds.has(question.recommendedOptionId)) {
      ctx.addIssue({
        code: "custom",
        message: `recommendedOptionId "${question.recommendedOptionId}" does not match any option in question "${question.id}".`,
      });
    }
    if (question.options.length === 0 && !question.allowFreeText && !question.allowDelegation) {
      ctx.addIssue({
        code: "custom",
        message: `Question "${question.id}" must allow options, free text, or delegation.`,
      });
    }
  });

export const askAuthorToolSchema = z
  .object({
    summary: z.string().trim().min(1).optional().describe("Brief context for the Question set, not a Foundation approval wall."),
    questions: z.array(authorQuestionSchema).min(1).describe("Concise, independently answerable questions. Separate decisions into separate items."),
    allowDelegateRemaining: z.boolean().default(true).describe("Enable Studio’s built-in Delegate remaining questions control; do not add it as an option."),
  })
  .superRefine((set, ctx) => {
    const ids = new Set<string>();
    for (const question of set.questions) {
      if (ids.has(question.id)) {
        ctx.addIssue({
          code: "custom",
          message: `Duplicate question id "${question.id}".`,
        });
      }
      ids.add(question.id);
    }
  });

export type AuthorQuestionOption = z.infer<typeof authorQuestionOptionSchema>;
export type AuthorQuestion = z.infer<typeof authorQuestionSchema>;

export interface QuestionSetPrompt {
  kind: "question_set";
  summary?: string;
  questions: AuthorQuestion[];
  allowDelegateRemaining: boolean;
}

export interface CreativeDecisionSummary {
  id: string;
  statement: string;
  origin: "user" | "agent";
  authority: "user-protected" | "delegated";
}

export interface FoundationApprovalPrompt {
  kind: "foundation_approval";
  summary: string;
  draftSha: string;
  foundationPath: string;
  foundationId: string;
  foundationTitle: string;
  direction?: { label: string; value: string }[];
  decisions: CreativeDecisionSummary[];
}

export interface ProtectedCanonApprovalPrompt {
  kind: "protected_canon_approval";
  summary: string;
  draftSha: string;
  findings: ProtectedDecisionFinding[];
  requiresValidation: boolean;
}

export interface ValidationEscalationPrompt extends ValidationFeedback {
  kind: "validation_escalation";
  summary: string;
  draftSha: string;
  canAccept: boolean;
}

export interface EditorialEscalationPrompt {
  kind: "editorial_escalation";
  summary: string;
  draftSha: string;
  blockers: string[];
}

export type AuthorPrompt = QuestionSetPrompt | FoundationApprovalPrompt | ProtectedCanonApprovalPrompt |
  ValidationEscalationPrompt | EditorialEscalationPrompt;

export const questionAnswerSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("option"),
    questionId: z.string().trim().min(1),
    optionId: z.string().trim().min(1),
    note: z.string().trim().min(1).optional(),
  }),
  z.object({
    kind: z.literal("free_text"),
    questionId: z.string().trim().min(1),
    text: z.string().trim().min(1),
  }),
  z.object({
    kind: z.literal("delegate"),
    questionId: z.string().trim().min(1),
  }),
]);

export const questionSetResponseSchema = z.object({
  kind: z.literal("question_set"),
  answers: z.array(questionAnswerSchema).default([]),
  delegateRemaining: z.boolean().default(false),
  delegateFoundationApproval: z.boolean().default(false),
  note: z.string().trim().min(1).optional(),
});

export const foundationApprovalResponseSchema = z.discriminatedUnion("decision", [
  z.object({
    kind: z.literal("foundation_approval"),
    decision: z.literal("approve"),
    acceptedDecisionIds: z.array(z.string().trim().min(1)).default([]),
    note: z.string().trim().min(1).optional(),
  }),
  z.object({
    kind: z.literal("foundation_approval"),
    decision: z.literal("revise"),
    feedback: z.string().trim().min(1),
  }),
  z.object({
    kind: z.literal("foundation_approval"),
    decision: z.literal("reject"),
    feedback: z.string().trim().min(1),
  }),
]);

function protectedCanonApprovalResponseSchema(draftSha: string) {
  const staged = z.object({
    kind: z.literal("protected_canon_approval"),
    draftSha: z.literal(draftSha),
  });
  return z.discriminatedUnion("decision", [
    staged.extend({
      decision: z.literal("approve"),
      note: z.string().trim().min(1).optional(),
    }),
    staged.extend({
      decision: z.enum(["revise", "reject"]),
      feedback: z.string().trim().min(1),
    }),
  ]);
}

function validationEscalationResponseSchema(draftSha: string, canAccept: boolean) {
  const staged = z.object({
    kind: z.literal("validation_escalation"),
    draftSha: z.literal(draftSha),
  });
  const replan = staged.extend({
    decision: z.enum(["revise", "discard"]),
    feedback: z.string().trim().min(1),
  });
  if (!canAccept) return replan;
  const accept = staged.extend({
    decision: z.literal("accept"),
    note: z.string().trim().min(1).optional(),
  });
  return z.discriminatedUnion("decision", [accept, replan]);
}

function editorialEscalationResponseSchema(draftSha: string) {
  const staged = z.object({
    kind: z.literal("editorial_escalation"),
    draftSha: z.literal(draftSha),
  });
  return z.discriminatedUnion("decision", [
    staged.extend({
      decision: z.literal("accept"),
      note: z.string().trim().min(1).optional(),
    }),
    staged.extend({
      decision: z.literal("steer"),
      feedback: z.string().trim().min(1),
    }),
    staged.extend({
      decision: z.literal("discard"),
      feedback: z.string().trim().min(1).optional(),
    }),
  ]);
}

export type QuestionAnswer = z.infer<typeof questionAnswerSchema>;
export type QuestionSetResponse = z.infer<typeof questionSetResponseSchema>;
export type QuestionSetResponseInput = z.input<typeof questionSetResponseSchema>;
export type FoundationApprovalResponse = z.infer<typeof foundationApprovalResponseSchema>;
export type FoundationApprovalResponseInput = z.input<typeof foundationApprovalResponseSchema>;
export type ProtectedCanonApprovalResponse = z.infer<ReturnType<typeof protectedCanonApprovalResponseSchema>>;
export type ValidationEscalationResponse = z.infer<ReturnType<typeof validationEscalationResponseSchema>>;
export type EditorialEscalationResponse = z.infer<ReturnType<typeof editorialEscalationResponseSchema>>;
export type AuthorResponse = QuestionSetResponse | FoundationApprovalResponse | ProtectedCanonApprovalResponse |
  ValidationEscalationResponse | EditorialEscalationResponse;
export type AuthorResponseInput = QuestionSetResponseInput | FoundationApprovalResponseInput | ProtectedCanonApprovalResponse |
  ValidationEscalationResponse | EditorialEscalationResponse;

export interface AuthorExchange {
  prompt: AuthorPrompt;
  response: AuthorResponse;
}

export function parseAskAuthorPrompt(input: unknown): QuestionSetPrompt {
  const parsed = askAuthorToolSchema.parse(input);
  return {
    kind: "question_set",
    ...(parsed.summary ? { summary: parsed.summary } : {}),
    questions: parsed.questions,
    allowDelegateRemaining: parsed.allowDelegateRemaining,
  };
}

export function createAskAuthorTool(
  onPrompt: (prompt: QuestionSetPrompt) => Promise<void> | void,
): ToolDefinition {
  return {
    name: "ask_author",
    label: "ask_author",
    description:
      "Ask the author a bounded Question set. Each item is one concise, independently answerable Author question with short option labels/descriptions and brief recommendations. Never put aggregate Foundation approval proposals in ask_author; Studio presents its dedicated Foundation approval card. Never add manual delegation options duplicating Studio’s built-in Decide for me and Delegate remaining questions controls. Every option must itself be a concrete creative answer, not an instruction to ask the agent to recommend, decide, delegate, or propose a choice (e.g. Recommend one or Recommend a premise), and not a request to type free text. Leave options empty when there are no concrete alternatives. Give a concrete recommendation using recommendedOptionId and recommendation; Studio handles delegation and free text separately.",
    parameters: z.toJSONSchema(askAuthorToolSchema) as unknown as ToolDefinition["parameters"],
    async execute(_id, args) {
      const prompt = parseAskAuthorPrompt(args);
      await onPrompt(prompt);
      return { content: [{ type: "text", text: "Question set recorded." }], details: undefined, terminate: true };
    },
  };
}

export function responseSchemaForPrompt(prompt: AuthorPrompt) {
  if (prompt.kind === "protected_canon_approval") {
    return protectedCanonApprovalResponseSchema(prompt.draftSha);
  }
  if (prompt.kind === "validation_escalation") {
    return validationEscalationResponseSchema(prompt.draftSha, prompt.canAccept);
  }
  if (prompt.kind === "editorial_escalation") {
    return editorialEscalationResponseSchema(prompt.draftSha);
  }
  if (prompt.kind === "foundation_approval") {
    return foundationApprovalResponseSchema.superRefine((response, ctx) => {
      if (response.decision !== "approve") return;
      const validIds = new Set(prompt.decisions.map((decision) => decision.id));
      const seen = new Set<string>();
      for (const id of response.acceptedDecisionIds) {
        if (!validIds.has(id)) {
          ctx.addIssue({
            code: "custom",
            message: `Unknown Creative Decision id "${id}" in acceptedDecisionIds.`,
          });
        } else if (seen.has(id)) {
          ctx.addIssue({
            code: "custom",
            message: `Duplicate Creative Decision id "${id}" in acceptedDecisionIds.`,
          });
        }
        seen.add(id);
      }
    });
  }
  return questionSetResponseSchema.superRefine((response, ctx) => {
    const byId = new Map(prompt.questions.map((question) => [question.id, question]));
    const answered = new Set<string>();
    for (const answer of response.answers) {
      const question = byId.get(answer.questionId);
      if (!question) {
        ctx.addIssue({
          code: "custom",
          message: `Unknown questionId "${answer.questionId}".`,
        });
        continue;
      }
      if (answered.has(answer.questionId)) {
        ctx.addIssue({
          code: "custom",
          message: `Duplicate answer for questionId "${answer.questionId}".`,
        });
        continue;
      }
      answered.add(answer.questionId);
      if (answer.kind === "option") {
        if (!question.options.some((option) => option.id === answer.optionId)) {
          ctx.addIssue({
            code: "custom",
            message: `Unknown optionId "${answer.optionId}" for question "${answer.questionId}".`,
          });
        }
      } else if (answer.kind === "free_text" && !question.allowFreeText) {
        ctx.addIssue({
          code: "custom",
          message: `Free-text answers are not allowed for question "${answer.questionId}".`,
        });
      } else if (answer.kind === "delegate" && !question.allowDelegation) {
        ctx.addIssue({
          code: "custom",
          message: `Studio delegation is not allowed for question "${answer.questionId}".`,
        });
      }
    }
    if (response.delegateRemaining) {
      if (!prompt.allowDelegateRemaining) {
        ctx.addIssue({
          code: "custom",
          message: "Delegating remaining questions is not allowed for this Question set.",
        });
      }
      for (const question of prompt.questions) {
        if (!answered.has(question.id) && !question.allowDelegation) {
          ctx.addIssue({
            code: "custom",
            message: `Question "${question.id}" cannot be delegated via delegateRemaining.`,
          });
        }
      }
    }
  });
}

export function parseAuthorResponse(prompt: AuthorPrompt, input: unknown): AuthorResponse {
  return responseSchemaForPrompt(prompt).parse(input);
}

export function formatAuthorContext(authorResponses: readonly AuthorExchange[]): string {
  return authorResponses.length ? `\nAuthor response interpretation: Explicit option and free-text answers establish author direction. In Question sets, unanswered questions are skipped, not delegated, unless delegateRemaining is true; partial answers are valid. Explicit per-question delegation or delegateRemaining authorizes creative decisions only: agent choices remain origin: agent, authority: delegated, not Protected canon. Only delegateFoundationApproval explicitly delegates the Foundation approval gate; no Question set response authorizes changing Protected canon. In Editorial or Validation escalations, decision: "accept" waives the listed blockers or diagnostics for the exact staged draft. The host still completes any outstanding Foundation approval and publication gates; do not claim the draft committed before its Checkpoint; do not dispatch repair or re-review Work units for those waived findings.\nAuthor responses: ${JSON.stringify(authorResponses)}` : "";
}
