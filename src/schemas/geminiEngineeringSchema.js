import { z } from "zod";

const categories = [
  "bug",
  "code-quality",
  "performance",
  "reliability",
  "maintainability",
  "testing",
];

const severities = [
  "critical",
  "high",
  "medium",
  "low",
  "info",
];

const confidenceLevels = [
  "high",
  "medium",
  "low",
];

export const geminiEngineeringJsonSchema = {
  type: "object",
  additionalProperties: false,

  properties: {
    repositorySummary: {
      type: "string",
    },

    findings: {
      type: "array",

      items: {
        type: "object",
        additionalProperties: false,

        properties: {
          filePath: {
            type: "string",
          },

          lineStart: {
            type: "integer",
          },

          lineEnd: {
            type: "integer",
          },

          category: {
            type: "string",
            enum: categories,
          },

          severity: {
            type: "string",
            enum: severities,
          },

          title: {
            type: "string",
          },

          description: {
            type: "string",
          },

          evidence: {
            type: "string",
          },

          suggestedFix: {
            type: "string",
          },

          replacementCode: {
            type: "string",
          },

          confidence: {
            type: "string",
            enum: confidenceLevels,
          },

          autoFixable: {
            type: "boolean",
          },
        },

        required: [
          "filePath",
          "lineStart",
          "lineEnd",
          "category",
          "severity",
          "title",
          "description",
          "evidence",
          "suggestedFix",
          "replacementCode",
          "confidence",
          "autoFixable",
        ],
      },
    },
  },

  required: [
    "repositorySummary",
    "findings",
  ],
};

const findingSchema = z
  .object({
    filePath: z.string().min(1),

    lineStart: z
      .number()
      .int()
      .nonnegative(),

    lineEnd: z
      .number()
      .int()
      .nonnegative(),

    category: z.enum(categories),

    severity: z.enum(severities),

    title: z.string().min(1),

    description: z.string().min(1),

    evidence: z.string(),

    suggestedFix: z.string(),

    replacementCode: z.string(),

    confidence: z.enum(
      confidenceLevels,
    ),

    autoFixable: z.boolean(),
  })
  .strict();

export const geminiEngineeringResponseSchema =
  z
    .object({
      repositorySummary:
        z.string(),

      findings:
        z.array(findingSchema),
    })
    .strict();