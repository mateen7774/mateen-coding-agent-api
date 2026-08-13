import { z } from "zod";


export const geminiSecurityJsonSchema = {
  type: "object",

  properties: {
    securitySummary: {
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
              "authentication",
              "authorization",
              "injection",
              "cryptography",
              "sensitive-data",
              "file-security",
              "path-traversal",
              "dependency-security",
              "input-validation",
              "session-security",
              "configuration-security",
              "logging-security",
              "other-security",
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

          attackScenario: {
            type: "string",
          },

          evidence: {
            type: "string",
          },

          recommendation: {
            type: "string",
          },

          replacementCode: {
            type: "string",
          },

          cwe: {
            type: "string",
          },

          owaspCategory: {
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
          "attackScenario",
          "evidence",
          "recommendation",
          "replacementCode",
          "cwe",
          "owaspCategory",
          "confidence",
          "autoFixable",
        ],

        additionalProperties: false,
      },
    },
  },

  required: [
    "securitySummary",
    "findings",
  ],

  additionalProperties: false,
};


const geminiSecurityFindingSchema =
  z.object({
    filePath:
      z.string()
        .min(1),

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
        "authentication",
        "authorization",
        "injection",
        "cryptography",
        "sensitive-data",
        "file-security",
        "path-traversal",
        "dependency-security",
        "input-validation",
        "session-security",
        "configuration-security",
        "logging-security",
        "other-security",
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
      z.string()
        .min(1),

    description:
      z.string()
        .min(1),

    attackScenario:
      z.string(),

    evidence:
      z.string(),

    recommendation:
      z.string()
        .min(1),

    replacementCode:
      z.string(),

    cwe:
      z.string(),

    owaspCategory:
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


export const geminiSecurityResultSchema =
  z.object({
    securitySummary:
      z.string(),

    findings:
      z.array(
        geminiSecurityFindingSchema,
      ),
  });