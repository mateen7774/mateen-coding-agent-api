import {
  captureRepairFileSnapshot,
  validateRepairBatch,
} from "./repairTransaction.js";

function portable(value) {
  return String(value ?? "").replaceAll("\\", "/").replace(/^\/+/, "").trim();
}

export async function prepareFastRepairBatch({
  enabled,
  repositoryId,
  metadata,
  candidateFiles,
}) {
  if (!enabled || !Array.isArray(candidateFiles) || candidateFiles.length === 0) {
    return { snapshots: [], snapshotByPath: new Map() };
  }

  const snapshots = await Promise.all(
    candidateFiles.map((file) =>
      captureRepairFileSnapshot({
        repositoryId,
        metadata,
        filePath: file.filePath,
      }),
    ),
  );

  return {
    snapshots,
    snapshotByPath: new Map(
      snapshots.map((snapshot) => [portable(snapshot.filePath), snapshot]),
    ),
  };
}

export function fastRepairWorkerCount({
  perFileTransactionalValidation,
  candidateFileCount,
  configuredConcurrency,
}) {
  if (perFileTransactionalValidation) return 1;
  return Math.min(
    Math.max(1, Number(configuredConcurrency) || 1),
    Math.max(1, Number(candidateFileCount) || 0),
  );
}

export async function finalizeFastRepairBatch({
  enabled,
  repositoryId,
  analysisId,
  orderedResults,
  snapshots,
  previousVerification,
}) {
  const changed = (orderedResults ?? []).some((entry) => entry?.result?.changed === true);
  if (!enabled || !changed) {
    return {
      ran: false,
      accepted: null,
      decision: null,
      verification: previousVerification,
      validatedChangedFileCount: 0,
      results: (orderedResults ?? []).map((entry) => entry.result),
    };
  }

  const transaction = await validateRepairBatch({
    repositoryId,
    analysisId,
    repairResults: (orderedResults ?? []).map((entry) => entry.result),
    fileSnapshots: snapshots,
    previousVerification,
  });

  return {
    ran: true,
    accepted: transaction.accepted,
    decision: transaction.decision ?? null,
    verification: transaction.verification ?? previousVerification,
    targetedValidation: transaction.targetedValidation ?? null,
    validatedChangedFileCount: Number(transaction.validatedChangedFileCount ?? 0),
    results: transaction.repairResults ?? (orderedResults ?? []).map((entry) => entry.result),
  };
}

export function buildFastRepairMetrics({
  validationActive,
  validationMode,
  repairWorkerCount,
  perFileTransactionalValidation,
  batchTransactionalValidation,
  files,
  finalValidation,
}) {
  const perFileRuns = perFileTransactionalValidation
    ? (files ?? []).filter((file) => file?.validationGate).length
    : 0;
  const batchRuns = batchTransactionalValidation && finalValidation?.ran ? 1 : 0;
  const validatedChangedFileCount = Number(finalValidation?.validatedChangedFileCount ?? 0);

  return {
    validationMode: validationActive ? validationMode : "off",
    groupedByFile: true,
    repairConcurrency: repairWorkerCount,
    quickGate: "generated-source-syntax-structure",
    targetedValidationRunsDuringRepair: perFileRuns + batchRuns,
    fullValidationRunsDuringRepair: 0,
    fullRepositoryValidationAutomatic: false,
    avoidedFullValidationRuns: Math.max(0, validatedChangedFileCount),
    finalValidationAccepted: finalValidation?.accepted ?? null,
    finalValidationDecision: finalValidation?.decision ?? null,
    validatedChangedFileCount,
  };
}
