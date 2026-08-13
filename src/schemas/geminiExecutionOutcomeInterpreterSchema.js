import { z } from "zod";

export const executionOutcomeVerdicts = [
  "tests-passed",
  "tests-failing",
  "no-tests",
  "environment-error",
  "execution-error",
  "unknown",
];

export const geminiExecutionOutcomeInterpreterJsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    verdict: { type: "string", enum: executionOutcomeVerdicts },
    testsExecuted: { type: "boolean" },
    environmentFailure: { type: "boolean" },
    countsKnown: { type: "boolean" },
    passed: { type: "integer" },
    failed: { type: "integer" },
    skipped: { type: "integer" },
    total: { type: "integer" },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
    failureCategory: { type: "string" },
    reason: { type: "string" },
    evidenceMappings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          filePath: { type: "string" },
          line: { type: "integer" },
          role: { type: "string", enum: ["test", "source", "config", "unknown"] },
          message: { type: "string" },
          confidence: { type: "string", enum: ["high", "medium", "low"] },
        },
        required: ["filePath", "line", "role", "message", "confidence"],
      },
    },
  },
  required: [
    "verdict",
    "testsExecuted",
    "environmentFailure",
    "countsKnown",
    "passed",
    "failed",
    "skipped",
    "total",
    "confidence",
    "failureCategory",
    "reason",
    "evidenceMappings",
  ],
};

const evidenceMappingSchema = z.object({
  filePath: z.string(),
  line: z.number().int(),
  role: z.enum(["test", "source", "config", "unknown"]),
  message: z.string(),
  confidence: z.enum(["high", "medium", "low"]),
}).strict();

export const geminiExecutionOutcomeInterpreterResultSchema = z.object({
  verdict: z.enum(executionOutcomeVerdicts),
  testsExecuted: z.boolean(),
  environmentFailure: z.boolean(),
  countsKnown: z.boolean(),
  passed: z.number().int(),
  failed: z.number().int(),
  skipped: z.number().int(),
  total: z.number().int(),
  confidence: z.enum(["high", "medium", "low"]),
  failureCategory: z.string(),
  reason: z.string(),
  evidenceMappings: z.array(evidenceMappingSchema),
}).strict();
