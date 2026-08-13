import { z } from "zod";

/*
 * dockerProfile is intentionally an open string. The backend resolves managed
 * profiles from the central Docker registry at runtime and also supports the
 * repository-image/universal dynamic modes. This avoids turning a fixed schema
 * enum into a hidden language/framework hard-code. Safety is enforced after
 * generation by repositoryAdaptiveExecutionPlannerService.
 */

const stepJsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    phase: { type: "string", enum: ["prepare", "build", "test", "static"] },
    command: { type: "string" },
    args: { type: "array", items: { type: "string" } },
    network: { type: "boolean" },
    purpose: { type: "string" },
    evidencePath: { type: "string" },
  },
  required: ["phase", "command", "args", "network", "purpose", "evidencePath"],
};

export const geminiExecutionPlannerJsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    outcome: { type: "string", enum: ["execute", "unresolved"] },
    projectPath: { type: "string" },
    ecosystem: { type: "string" },
    dockerProfile: { type: "string" },
    dockerImage: { type: "string" },
    dockerImageEvidencePath: { type: "string" },
    systemPackages: { type: "array", items: { type: "string" } },
    requestedEvidencePaths: { type: "array", items: { type: "string" } },
    useStandardBootstrap: { type: "boolean" },
    runtimeVersion: { type: "string" },
    runtimeSelectionPolicy: { type: "string", enum: ["evidence-required", "static-toolchain-compatible"] },
    objectiveKind: { type: "string", enum: ["test", "build", "compile", "typecheck", "syntax", "static"] },
    objectiveEvidencePaths: { type: "array", items: { type: "string" } },
    dependencyEvidencePaths: { type: "array", items: { type: "string" } },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
    reason: { type: "string" },
    steps: {
      type: "array",
      items: stepJsonSchema,
    },
    notes: { type: "string" },
  },
  required: [
    "outcome",
    "projectPath",
    "ecosystem",
    "dockerProfile",
    "dockerImage",
    "dockerImageEvidencePath",
    "systemPackages",
    "requestedEvidencePaths",
    "useStandardBootstrap",
    "runtimeVersion",
    "objectiveKind",
    "objectiveEvidencePaths",
    "dependencyEvidencePaths",
    "confidence",
    "reason",
    "steps",
    "notes",
  ],
};

const stepSchema = z.object({
  phase: z.enum(["prepare", "build", "test", "static"]),
  command: z.string(),
  args: z.array(z.string()),
  network: z.boolean(),
  purpose: z.string(),
  evidencePath: z.string(),
}).strict();

export const geminiExecutionPlannerResultSchema = z.object({
  outcome: z.enum(["execute", "unresolved"]),
  projectPath: z.string(),
  ecosystem: z.string(),
  dockerProfile: z.string(),
  dockerImage: z.string(),
  dockerImageEvidencePath: z.string(),
  systemPackages: z.array(z.string()),
  requestedEvidencePaths: z.array(z.string()),
  useStandardBootstrap: z.boolean(),
  runtimeVersion: z.string(),
  runtimeSelectionPolicy: z.enum(["evidence-required", "static-toolchain-compatible"]).optional(),
  objectiveKind: z.enum(["test", "build", "compile", "typecheck", "syntax", "static"]),
  objectiveEvidencePaths: z.array(z.string()),
  dependencyEvidencePaths: z.array(z.string()),
  confidence: z.enum(["high", "medium", "low"]),
  reason: z.string(),
  steps: z.array(stepSchema),
  notes: z.string(),
}).strict();
