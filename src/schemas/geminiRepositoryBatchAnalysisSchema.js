import { z } from "zod";

const ANALYSIS_TYPES = ["engineering", "security"];
const SEVERITIES = ["critical", "high", "medium", "low", "info"];
const CATEGORIES = [
  "bug",
  "code-quality",
  "performance",
  "reliability",
  "maintainability",
  "testing",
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
];

/*
 * Provider JSON schema deliberately avoids maxItems/minItems/$ref/$defs so the
 * same structured-output path stays compatible with Gemini API schema rules.
 */
export const geminiRepositoryBatchAnalysisJsonSchema = {
  type: "object",
  properties: {
    batchSummary: { type: "string" },
    files: {
      type: "array",
      items: {
        type: "object",
        properties: {
          filePath: { type: "string" },
          analysisSummary: { type: "string" },
          findings: {
            type: "array",
            items: {
              type: "object",
              properties: {
                analysisType: { type: "string", enum: ANALYSIS_TYPES },
                filePath: { type: "string" },
                lineStart: { type: "integer" },
                lineEnd: { type: "integer" },
                category: { type: "string", enum: CATEGORIES },
                severity: { type: "string", enum: SEVERITIES },
                title: { type: "string" },
                description: { type: "string" },
                evidence: { type: "string" },
                suggestedFix: { type: "string" },
                replacementCode: { type: "string" },
                confidence: { type: "string", enum: ["high", "medium", "low"] },
                autoFixable: { type: "boolean" },
                attackScenario: { type: "string" },
                cwe: { type: "string" },
                owaspCategory: { type: "string" },
              },
              required: [
                "analysisType",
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
                "attackScenario",
                "cwe",
                "owaspCategory",
              ],
              additionalProperties: false,
            },
          },
        },
        required: ["filePath", "analysisSummary", "findings"],
        additionalProperties: false,
      },
    },
  },
  required: ["batchSummary", "files"],
  additionalProperties: false,
};

const findingSchema = z.object({
  analysisType: z.enum(ANALYSIS_TYPES),
  filePath: z.string().min(1),
  lineStart: z.number().int().positive(),
  lineEnd: z.number().int().positive(),
  category: z.enum(CATEGORIES),
  severity: z.enum(SEVERITIES),
  title: z.string().min(1),
  description: z.string().min(1),
  evidence: z.string(),
  suggestedFix: z.string(),
  replacementCode: z.string(),
  confidence: z.enum(["high", "medium", "low"]),
  autoFixable: z.boolean(),
  attackScenario: z.string(),
  cwe: z.string(),
  owaspCategory: z.string(),
});

export const geminiRepositoryBatchAnalysisResultSchema = z.object({
  batchSummary: z.string(),
  files: z.array(z.object({
    filePath: z.string().min(1),
    analysisSummary: z.string(),
    findings: z.array(findingSchema),
  })),
});
