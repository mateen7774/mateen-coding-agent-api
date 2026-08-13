import { z } from "zod";

/*
 * IMPORTANT:
 * Ye raw JSON schema Gemini API ko bheja jayega.
 *
 * Ismein intentionally:
 * - maxItems
 * - minItems
 * - maximum
 * - minimum
 * - $ref
 * - $defs
 *
 * use nahi kar rahe.
 *
 * Provider compatibility simple rakhenge.
 */

export const geminiDetailedEngineeringJsonSchema = {
  type: "object",

  properties: {
    analysisSummary: {
      type: "string",
    },

    findings: {
      type: "array",

      items: {
        type: "object",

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

            enum: [
              "bug",
              "code-quality",
              "performance",
              "reliability",
              "maintainability",
              "testing",
            ],
          },

          severity: {
            type: "string",

            enum: [
              "critical",
              "high",
              "medium",
              "low",
              "info",
            ],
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

            enum: [
              "high",
              "medium",
              "low",
            ],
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

        additionalProperties: false,
      },
    },
  },

  required: [
    "analysisSummary",
    "findings",
  ],

  additionalProperties: false,
};


/*
 * Ye Zod schema Gemini ko nahi bheja jayega.
 *
 * Ye Gemini response aane ke BAAD
 * backend-side validation karega.
 */

const geminiDetailedFindingSchema =
  z.object({
    filePath:
      z.string().min(1),

    lineStart:
      z.number()
        .int()
        .nonnegative(),

    lineEnd:
      z.number()
        .int()
        .nonnegative(),

    category:
      z.enum([
        "bug",
        "code-quality",
        "performance",
        "reliability",
        "maintainability",
        "testing",
      ]),

    severity:
      z.enum([
        "critical",
        "high",
        "medium",
        "low",
        "info",
      ]),

    title:
      z.string().min(1),

    description:
      z.string().min(1),

    evidence:
      z.string(),

    suggestedFix:
      z.string(),

    replacementCode:
      z.string(),

    confidence:
      z.enum([
        "high",
        "medium",
        "low",
      ]),

    autoFixable:
      z.boolean(),
  });


export const geminiDetailedEngineeringResultSchema =
  z.object({
    analysisSummary:
      z.string(),

    findings:
      z.array(
        geminiDetailedFindingSchema,
      ),
  });