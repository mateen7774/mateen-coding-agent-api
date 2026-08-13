import { z } from "zod";

export const geminiRepairJsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    filePath: {
      type: "string",
    },
    changed: {
      type: "boolean",
    },
    repairedCode: {
      type: "string",
    },
    summary: {
      type: "string",
    },
    addressedIssueIds: {
      type: "array",
      items: {
        type: "string",
      },
    },
    unresolvedIssueIds: {
      type: "array",
      items: {
        type: "string",
      },
    },
    confidence: {
      type: "string",
      enum: ["high", "medium", "low"],
    },
    notes: {
      type: "string",
    },
  },
  required: [
    "filePath",
    "changed",
    "repairedCode",
    "summary",
    "addressedIssueIds",
    "unresolvedIssueIds",
    "confidence",
    "notes",
  ],
};

export const geminiRepairResultSchema = z
  .object({
    filePath: z.string().min(1),
    changed: z.boolean(),
    repairedCode: z.string(),
    summary: z.string(),
    addressedIssueIds: z.array(z.string().min(1)),
    unresolvedIssueIds: z.array(z.string().min(1)),
    confidence: z.enum(["high", "medium", "low"]),
    notes: z.string(),
  })
  .strict();
