import { z } from "zod";

export const geminiObjectiveRefinementTargetJsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    outcome: { type: "string", enum: ["refine", "unresolved"] },
    filePath: { type: "string" },
    reason: { type: "string" },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
    evidencePaths: {
      type: "array",
      items: { type: "string" },
    },
  },
  required: ["outcome", "filePath", "reason", "confidence", "evidencePaths"],
};

export const geminiObjectiveRefinementTargetResultSchema = z.object({
  outcome: z.enum(["refine", "unresolved"]),
  filePath: z.string(),
  reason: z.string(),
  confidence: z.enum(["high", "medium", "low"]),
  evidencePaths: z.array(z.string()),
}).strict();
