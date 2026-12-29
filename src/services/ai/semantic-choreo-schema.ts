import { z } from 'zod';

export const SemanticParticipantSchema = z.object({
  id: z.string(),
  name: z.string()
});

export const SemanticStepSchema = z.object({
  taskName: z.string(),
  initiator: z.string(),
  recipients: z.array(z.string()).min(1).max(2),
  annotation: z.string().nullable().optional(),
  checkQuestion: z.string(),
  fulfilledLabel: z.string().nullable().optional()
});

export const SemanticBranchSchema = z.object({
  label: z.string(),
  steps: z.array(SemanticStepSchema).min(1),
  unfulfilledLabel: z.string().nullable().optional()
});

export const SemanticSeveritySplitSchema = z.object({
  question: z.string(),
  branches: z.array(SemanticBranchSchema).min(2)
});

export const SemanticLaneSchema = z.object({
  trigger: z.string(),
  triggerAnnotation: z.string().nullable().optional(),
  severitySplit: SemanticSeveritySplitSchema.nullable().optional(),
  steps: z.array(SemanticStepSchema).nullable().optional(),
  unfulfilledLabel: z.string().nullable().optional()
});

export const SemanticChoreographySchema = z.object({
  choreographyId: z.string().nullable().optional(),
  choreographyName: z.string(),
  participants: z.array(SemanticParticipantSchema).min(2),
  lanes: z.array(SemanticLaneSchema).min(1)
});

/**
 * Strict schema for OpenAI Structured Outputs (`zodResponseFormat`),
 * where every object property must be required (nullable instead of optional).
 */
export const OpenAISemanticStepSchema = z.object({
  taskName: z.string(),
  initiator: z.string(),
  recipients: z.array(z.string()),
  annotation: z.string().nullable(),
  checkQuestion: z.string()
});

export const OpenAISemanticBranchSchema = z.object({
  label: z.string(),
  steps: z.array(OpenAISemanticStepSchema),
  unfulfilledLabel: z.string()
});

export const OpenAISemanticSeveritySplitSchema = z.object({
  question: z.string(),
  branches: z.array(OpenAISemanticBranchSchema)
});

export const OpenAISemanticLaneSchema = z.object({
  trigger: z.string(),
  triggerAnnotation: z.string().nullable(),
  severitySplit: OpenAISemanticSeveritySplitSchema.nullable(),
  steps: z.array(OpenAISemanticStepSchema).nullable(),
  unfulfilledLabel: z.string()
});

export const OpenAISemanticChoreographySchema = z.object({
  choreographyName: z.string(),
  participants: z.array(SemanticParticipantSchema),
  lanes: z.array(OpenAISemanticLaneSchema)
});

export type SemanticParticipant = z.infer<typeof SemanticParticipantSchema>;
export type SemanticStep = z.infer<typeof SemanticStepSchema>;
export type SemanticBranch = z.infer<typeof SemanticBranchSchema>;
export type SemanticSeveritySplit = z.infer<typeof SemanticSeveritySplitSchema>;
export type SemanticLane = z.infer<typeof SemanticLaneSchema>;
export type SemanticChoreographySpec = z.infer<typeof SemanticChoreographySchema>;
