import {
  comparisonNeedsObjectiveRefinement,
  objectiveRepairRefinementEnabled,
  objectiveRepairRefinementMaxAttempts,
} from "./validationPolicy.js";
import { atomicWriteJson, recordPath } from "./validationStorage.js";
import { compareTestSnapshots } from "./validationSnapshot.js";

function isEnvironmentOnlyEvidence(item = {}) {
  const canonical = String(item?.canonicalFailureKind ?? "").toUpperCase();
  return item?.mappingRole === "environment" ||
    ["EnvironmentError", "ToolchainVersionMismatch", "ToolchainError", "DependencySetupError", "ValidationTimeout", "ExecutionPermissionError"].includes(String(item?.errorType ?? "")) ||
    ["TOOLCHAIN_VERSION_MISMATCH", "TOOLCHAIN_ERROR", "DEPENDENCY_SETUP_ERROR", "VALIDATION_TIMEOUT", "WRAPPER_PERMISSION_ERROR", "EXECUTION_PERMISSION_ERROR", "ENVIRONMENT_ERROR"].includes(canonical);
}

export async function processObjectiveRefinement({
  stage,
  allowObjectiveRefinement,
  record,
  repositoryId,
  analysisId,
  metadata,
  repositoryRootOverride,
  rerunValidation,
}) {
  if (stage !== "post-repair") return record;

  const eligible = Boolean(
    allowObjectiveRefinement &&
    objectiveRepairRefinementEnabled() &&
    comparisonNeedsObjectiveRefinement(record.comparison) &&
    ["tests", "static-validation"].includes(record.postRepair?.summary?.evidenceType) &&
    record.postRepair?.testSuiteIntegrity?.status !== "FAIL"
  );

  if (!eligible) {
    if (record.objectiveRefinement) {
      record.objectiveRefinement = {
        ...record.objectiveRefinement,
        status: record.comparison?.objectiveRepairVerified ? "validated" : "not-needed",
      };
      await atomicWriteJson(recordPath(repositoryId, analysisId), record);
    }
    return record;
  }

  const attempts = Array.isArray(record.objectiveRefinement?.attempts)
    ? record.objectiveRefinement.attempts
    : [];
  const maxAttempts = objectiveRepairRefinementMaxAttempts();

  if (attempts.length >= maxAttempts) {
    record.objectiveRefinement = {
      ...(record.objectiveRefinement ?? {}),
      enabled: true,
      maxAttempts,
      status: "max-attempts-reached",
      attempts,
    };
    await atomicWriteJson(recordPath(repositoryId, analysisId), record);
    return record;
  }

  const attemptNumber = attempts.length + 1;
  let attemptRecord = {
    attempt: attemptNumber,
    startedAt: new Date().toISOString(),
    comparisonBefore: record.comparison?.status ?? null,
    status: "selecting-source",
  };

  try {
    const [
      { getRepositoryRuntimeEvidence },
      { selectObjectiveRefinementTarget },
      { refineRepositoryFileFromObjectiveFailure },
    ] = await Promise.all([
      import("../repositoryRuntimeEvidenceService.js"),
      import("../repositoryObjectiveRefinementTargetService.js"),
      import("../repositoryGeminiRepairService.js"),
    ]);

    const runtimeEvidence = await getRepositoryRuntimeEvidence({ repositoryId, analysisId, metadata });
    const failureEvidence = (runtimeEvidence?.items ?? []).filter((item) =>
      item?.stage === "post-repair" &&
      item?.errorType &&
      !isEnvironmentOnlyEvidence(item)
    );
    const target = await selectObjectiveRefinementTarget({
      repositoryId,
      analysisId,
      metadata,
      runtimeEvidence,
    });

    attemptRecord = {
      ...attemptRecord,
      targetSelection: target,
      status: target?.outcome === "refine" ? "repairing-source" : "source-unresolved",
    };

    if (target?.outcome !== "refine" || !target?.filePath) {
      attemptRecord.completedAt = new Date().toISOString();
      record.objectiveRefinement = {
        enabled: true,
        maxAttempts,
        status: "source-unresolved",
        attempts: [...attempts, attemptRecord],
      };
      await atomicWriteJson(recordPath(repositoryId, analysisId), record);
      return record;
    }

    const repair = await refineRepositoryFileFromObjectiveFailure({
      repositoryId,
      analysisId,
      filePath: target.filePath,
      failureEvidence,
      refinementAttempt: attemptNumber,
    });

    attemptRecord = {
      ...attemptRecord,
      status: repair?.changed ? "repair-applied" : "no-change",
      repair: {
        filePath: repair?.filePath ?? target.filePath,
        changed: repair?.changed === true,
        repairId: repair?.repairId ?? null,
        summary: repair?.summary ?? null,
        confidence: repair?.confidence ?? null,
        objectiveIssueId: repair?.objectiveIssueId ?? null,
      },
      completedAt: new Date().toISOString(),
    };

    record.objectiveRefinement = {
      enabled: true,
      maxAttempts,
      status: repair?.changed ? "rerunning-validation" : "no-change",
      attempts: [...attempts, attemptRecord],
    };

    if (!repair?.changed) {
      await atomicWriteJson(recordPath(repositoryId, analysisId), record);
      return record;
    }

    record.postRepair = null;
    record.comparison = compareTestSnapshots(record.baseline, null);
    record.validationLifecycle = {
      status: "needs-validation",
      invalidatedAt: new Date().toISOString(),
      reason: "objective-refinement-source-changed",
    };
    await atomicWriteJson(recordPath(repositoryId, analysisId), record);

    return rerunValidation({
      repositoryId,
      analysisId,
      stage: "post-repair",
      repositoryRootOverride,
      metadataOverride: metadata,
      allowObjectiveRefinement: true,
    });
  } catch (error) {
    attemptRecord = {
      ...attemptRecord,
      status: "failed",
      completedAt: new Date().toISOString(),
      error: {
        code: error?.code ?? "OBJECTIVE_REFINEMENT_FAILED",
        message: error?.message ?? "Objective repair refinement failed.",
      },
    };
    record.objectiveRefinement = {
      enabled: true,
      maxAttempts,
      status: "failed",
      attempts: [...attempts, attemptRecord],
    };
    await atomicWriteJson(recordPath(repositoryId, analysisId), record);
    return record;
  }
}
