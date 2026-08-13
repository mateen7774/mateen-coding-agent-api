import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";

import { getRepositoryMetadata, touchRepositoryActivity } from "./repositoryMetadataService.js";
import {
  getPersistedRepositoryAnalysis,
  saveCompletedRepositoryAnalysis,
} from "./repositoryAnalysisPersistenceService.js";
import {
  createRepositoryAnalysisJob,
  completeRepositoryAnalysisJob,
  failRepositoryAnalysisJob,
  getRepositoryAnalysisJob,
} from "./repositoryAnalysisJobStore.js";
import { analyseRepositoryWide } from "./repositoryWideAnalysisService.js";
import {
  buildIncrementalReverifyPlan,
  mergeIncrementalReverifyResult,
} from "./repositoryIncrementalReverifyService.js";
import { compareRepairAccuracy } from "./repositoryRepairAccuracyComparisonService.js";
import {
  captureRepositoryEvaluationExperiment,
} from "./repositoryEvaluationDatasetService.js";
import { evaluateBenchmark } from "./repositoryBenchmarkEvaluationService.js";
import {
  updateEfficiencyComparisonsRepairEvidence,
} from "./repositoryEfficiencyComparisonService.js";

const EVALUATION_ROOT = path.resolve(
  process.cwd(),
  "storage",
  "analysis",
  "repair-accuracy",
);

const REPAIR_RECORD_ROOT = path.resolve(
  process.cwd(),
  "storage",
  "analysis",
  "repairs",
);

const activeEvaluations = new Map();

function createEvaluationError(message, statusCode, code, details = null) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  error.details = details;
  return error;
}

function validateIdentifier(value, name) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(value.trim())
  ) {
    throw createEvaluationError(
      `${name} is invalid.`,
      400,
      "REPAIR_ACCURACY_IDENTIFIER_INVALID",
    );
  }

  return value.trim();
}

function evaluationPath({ repositoryId, analysisId, evaluationId }) {
  return path.join(
    EVALUATION_ROOT,
    repositoryId,
    analysisId,
    `${evaluationId}.json`,
  );
}

async function saveEvaluation(job) {
  const filePath = evaluationPath(job);
  await mkdir(path.dirname(filePath), { recursive: true });

  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(job, null, 2)}\n`, "utf8");

  try {
    await rename(temporaryPath, filePath);
  } catch (error) {
    if (error?.code === "EEXIST" || error?.code === "EPERM") {
      await rm(filePath, { force: true });
      await rename(temporaryPath, filePath);
    } else {
      await rm(temporaryPath, { force: true });
      throw error;
    }
  }

  return job;
}

async function readJsonFilesRecursive(directoryPath) {
  let entries;

  try {
    entries = await readdir(directoryPath, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }

  const records = [];

  for (const entry of entries) {
    const currentPath = path.join(directoryPath, entry.name);

    if (entry.isDirectory()) {
      records.push(...await readJsonFilesRecursive(currentPath));
      continue;
    }

    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;

    try {
      records.push(JSON.parse(await readFile(currentPath, "utf8")));
    } catch {
      // One corrupt historical audit must not destroy the entire evaluation.
    }
  }

  return records;
}

async function loadRepairRecords({ repositoryId, analysisId }) {
  return readJsonFilesRecursive(
    path.join(REPAIR_RECORD_ROOT, repositoryId, analysisId),
  );
}

function hasAppliedRepairs(records) {
  return records.some(
    (record) => record?.status === "applied" && record?.changed === true,
  );
}

/*
 * Repair-accuracy evaluation contains a full post-repair repository analysis.
 * Historically the outer evaluation was persisted at 20% while that nested
 * analysis ran, so API consumers correctly kept receiving 20 even though the
 * nested analysis itself was advancing. Compose the live nested job into the
 * outer status response instead of inventing timer-based progress.
 */
function clampPercent(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(0, Math.min(100, Math.round(number)));
}

function mapPostRepairAnalysisProgress(progress) {
  const nested = clampPercent(progress);
  // Outer evaluation reserves 0-20 for setup and 88-100 for comparison/finalisation.
  return Math.max(20, Math.min(87, 20 + Math.round((nested / 100) * 67)));
}

function attachLivePostRepairProgress(evaluation) {
  if (
    !evaluation ||
    evaluation.status !== "running" ||
    evaluation.stage !== "post-repair-reanalysis" ||
    !evaluation.afterAnalysisId
  ) {
    return evaluation;
  }

  const nestedJob = getRepositoryAnalysisJob(evaluation.afterAnalysisId);
  if (!nestedJob) return evaluation;

  const nestedProgress = clampPercent(nestedJob.progress);
  const mappedProgress = mapPostRepairAnalysisProgress(nestedProgress);
  const fileProgress = Number.isFinite(Number(nestedJob.totalFiles)) && Number(nestedJob.totalFiles) > 0
    ? {
        totalFiles: Number(nestedJob.totalFiles),
        processedFiles: Math.max(0, Number(nestedJob.processedFiles) || 0),
        currentFile: nestedJob.currentFile ?? null,
      }
    : null;

  return {
    ...evaluation,
    progress: mappedProgress,
    message:
      nestedJob.message ||
      evaluation.message ||
      "Re-analysing the repaired repository.",
    nestedAnalysis: {
      analysisId: evaluation.afterAnalysisId,
      status: nestedJob.status,
      stage: nestedJob.stage,
      progress: nestedProgress,
      message: nestedJob.message ?? null,
      ...(fileProgress ?? {}),
    },
  };
}

async function runEvaluation(job) {
  const key = `${job.repositoryId}:${job.analysisId}`;

  try {
    job.status = "running";
    job.stage = "loading-before-state";
    job.progress = 5;
    job.message = "Loading original analysis and repair history.";
    job.startedAt = new Date().toISOString();
    job.updatedAt = job.startedAt;
    await saveEvaluation(job);
    await touchRepositoryActivity(job.repositoryId).catch(() => false);

    const [metadata, beforeStored, repairRecords] = await Promise.all([
      getRepositoryMetadata(job.repositoryId),
      getPersistedRepositoryAnalysis({
        repositoryId: job.repositoryId,
        analysisId: job.analysisId,
      }),
      loadRepairRecords({
        repositoryId: job.repositoryId,
        analysisId: job.analysisId,
      }),
    ]);

    if (!metadata) {
      throw createEvaluationError(
        "Repository metadata was not found.",
        404,
        "REPAIR_ACCURACY_REPOSITORY_NOT_FOUND",
      );
    }

    if (!beforeStored?.result) {
      throw createEvaluationError(
        "Original completed analysis was not found.",
        404,
        "REPAIR_ACCURACY_BEFORE_ANALYSIS_NOT_FOUND",
      );
    }

    if (!hasAppliedRepairs(repairRecords)) {
      throw createEvaluationError(
        "No applied repair is available to evaluate yet.",
        409,
        "REPAIR_ACCURACY_NO_APPLIED_REPAIRS",
      );
    }

    const reverifyPlan = buildIncrementalReverifyPlan({
      metadata,
      repairRecords,
    });

    job.reverifyPlan = {
      mode: reverifyPlan.mode,
      reason: reverifyPlan.reason,
      allFileCount: reverifyPlan.allFileCount,
      changedFileCount: reverifyPlan.changedFilePaths?.length ?? 0,
      relatedFileCount: reverifyPlan.relatedFilePaths?.length ?? 0,
      freshFileCount: reverifyPlan.freshFilePaths?.length ?? 0,
      reusedFileCount: reverifyPlan.reusedFilePaths?.length ?? 0,
      freshPercent: reverifyPlan.freshPercent ?? 100,
    };

    job.stage = "post-repair-reanalysis";
    job.progress = 20;
    job.message =
      reverifyPlan.mode === "incremental-impact"
        ? `Re-analysing ${reverifyPlan.freshFilePaths.length} impacted files and reusing ${reverifyPlan.reusedFilePaths.length} unaffected file results.`
        : "Re-analysing the repaired repository for an independent before/after comparison.";
    job.updatedAt = new Date().toISOString();
    await saveEvaluation(job);

    const postAnalysisJob = createRepositoryAnalysisJob({
      repositoryId: job.repositoryId,
    });

    job.afterAnalysisId = postAnalysisJob.analysisId;
    await saveEvaluation(job);

    let afterResult;

    try {
      const freshAfterResult = await analyseRepositoryWide({
        repositoryId: job.repositoryId,
        metadata,
        analysisId: postAnalysisJob.analysisId,
        diagnosticAnalysisId: job.analysisId,
        analysisFilePaths:
          reverifyPlan.mode === "incremental-impact"
            ? reverifyPlan.freshFilePaths
            : null,
      });

      afterResult = mergeIncrementalReverifyResult({
        beforeResult: beforeStored.result,
        freshResult: freshAfterResult,
        plan: reverifyPlan,
        afterAnalysisId: postAnalysisJob.analysisId,
      });

      completeRepositoryAnalysisJob(postAnalysisJob.analysisId, afterResult);
      await saveCompletedRepositoryAnalysis({
        repositoryId: job.repositoryId,
        analysisId: postAnalysisJob.analysisId,
        result: afterResult,
      });
    } catch (error) {
      failRepositoryAnalysisJob(postAnalysisJob.analysisId, error);
      throw error;
    }

    job.stage = "comparing-before-after";
    job.progress = 88;
    job.message = "Comparing original findings with the post-repair analysis.";
    job.updatedAt = new Date().toISOString();
    await saveEvaluation(job);

    const report = compareRepairAccuracy({
      beforeResult: beforeStored.result,
      afterResult,
      repairRecords,
    });

    job.status = "completed";
    job.stage = "completed";
    job.progress = 100;
    job.message = "Repair accuracy evaluation completed.";
    job.completedAt = new Date().toISOString();
    job.updatedAt = job.completedAt;
    job.executionTimeMs = Math.max(
      0,
      Date.parse(job.completedAt) - Date.parse(job.startedAt),
    );
    job.result = {
      repositoryId: job.repositoryId,
      beforeAnalysisId: job.analysisId,
      afterAnalysisId: job.afterAnalysisId,
      evaluatedAt: job.completedAt,
      reverify: afterResult?.incrementalReverify ?? {
        enabled: false,
        mode: "full-repository",
      },
      ...report,
    };
    job.error = null;
    await saveEvaluation(job);

    /*
     * Additive dissertation dataset capture. A dataset-write problem must
     * never turn a successful repair evaluation into a failed core job.
     */
    try {
      const experimentRecord =
        await captureRepositoryEvaluationExperiment({
          repositoryId: job.repositoryId,
          analysisId: job.analysisId,
          evaluationJob: job,
        });

      job.datasetRecord = {
        saved: true,
        experimentId: experimentRecord.experimentId,
        recordedAt: experimentRecord.recordedAt,
      };

      /*
       * If the controlled efficiency comparison was run before repair (the
       * preferred experimental order), attach the completed repair evidence
       * afterwards so the paired resource experiment and repair-accuracy
       * experiment remain linked without rerunning Gemini.
       */
      try {
        await updateEfficiencyComparisonsRepairEvidence({
          repositoryId: job.repositoryId,
          analysisId: job.analysisId,
          repairEvidence: {
            experimentId: experimentRecord.experimentId,
            repairSuccessPercent: experimentRecord?.repairAccuracy?.successPercent ?? null,
            requestedTargets: experimentRecord?.repairAccuracy?.requestedTargets ?? 0,
            resolvedTargets: experimentRecord?.repairAccuracy?.resolvedTargets ?? 0,
            objectiveRepairVerified: experimentRecord?.objectiveTests?.objectiveRepairVerified === true,
          },
        });
      } catch {
        // Research-link enrichment must never fail the successful repair job.
      }

      /*
       * Keep the repository-evaluation dataset in sync with the normal
       * repair workflow. No ground truth is required: evaluateBenchmark()
       * records an objective-only result when independently reviewed labels
       * are unavailable. This is research evidence only and must never turn
       * a successful repair evaluation into a failed core job.
       */
      try {
        const benchmarkRecord = await evaluateBenchmark({
          repositoryId: job.repositoryId,
          analysisId: job.analysisId,
          sourceEvaluationId: job.evaluationId,
        });

        job.benchmarkRecord = {
          saved: true,
          benchmarkRunId: benchmarkRecord.benchmarkRunId,
          evaluationMode: benchmarkRecord.evaluationMode,
          evaluatedAt: benchmarkRecord.evaluatedAt,
        };
      } catch (benchmarkError) {
        job.benchmarkRecord = {
          saved: false,
          error: {
            code: benchmarkError?.code ?? "BENCHMARK_EVALUATION_CAPTURE_FAILED",
            message: benchmarkError?.message ?? "Repository evaluation capture failed.",
          },
        };
      }
    } catch (datasetError) {
      job.datasetRecord = {
        saved: false,
        experimentId: job.evaluationId,
        error: {
          code:
            datasetError?.code ??
            "EVALUATION_DATASET_CAPTURE_FAILED",
          message:
            datasetError?.message ??
            "Evaluation dataset capture failed.",
        },
      };
    }

    await saveEvaluation(job);
    await touchRepositoryActivity(job.repositoryId).catch(() => false);
  } catch (error) {
    job.status = "failed";
    job.stage = "failed";
    job.progress = 100;
    job.message = error?.message ?? "Repair accuracy evaluation failed.";
    job.failedAt = new Date().toISOString();
    job.updatedAt = job.failedAt;
    job.executionTimeMs = job.startedAt
      ? Math.max(0, Date.parse(job.failedAt) - Date.parse(job.startedAt))
      : null;
    job.error = {
      code: error?.code ?? "REPAIR_ACCURACY_EVALUATION_FAILED",
      message: error?.message ?? "Repair accuracy evaluation failed.",
      details: error?.details ?? null,
    };
    await saveEvaluation(job).catch(() => {});
    await touchRepositoryActivity(job.repositoryId).catch(() => false);
  } finally {
    activeEvaluations.delete(key);
  }
}

export async function startRepositoryRepairAccuracyEvaluation({
  repositoryId,
  analysisId,
}) {
  const safeRepositoryId = validateIdentifier(repositoryId, "Repository ID");
  const safeAnalysisId = validateIdentifier(analysisId, "Analysis ID");
  const key = `${safeRepositoryId}:${safeAnalysisId}`;

  const existingEvaluationId = activeEvaluations.get(key);
  if (existingEvaluationId) {
    throw createEvaluationError(
      "A repair accuracy evaluation is already running for this analysis.",
      409,
      "REPAIR_ACCURACY_EVALUATION_ALREADY_RUNNING",
      { evaluationId: existingEvaluationId },
    );
  }

  const evaluationId = randomUUID();
  const now = new Date().toISOString();
  const job = {
    schemaVersion: "1.0",
    repositoryId: safeRepositoryId,
    analysisId: safeAnalysisId,
    evaluationId,
    afterAnalysisId: null,
    status: "queued",
    stage: "queued",
    progress: 0,
    message: "Repair accuracy evaluation queued.",
    createdAt: now,
    updatedAt: now,
    startedAt: null,
    completedAt: null,
    failedAt: null,
    executionTimeMs: null,
    result: null,
    error: null,
  };

  activeEvaluations.set(key, evaluationId);
  await saveEvaluation(job);

  setImmediate(() => {
    runEvaluation(job).catch(() => {});
  });

  return {
    ...job,
    statusUrl: `/api/repositories/${encodeURIComponent(
      safeRepositoryId,
    )}/analyses/${encodeURIComponent(
      safeAnalysisId,
    )}/metrics/repair-accuracy/status/${encodeURIComponent(evaluationId)}`,
  };
}


export async function getRepositoryRepairAutomationState({
  repositoryId,
  analysisId,
}) {
  const safeRepositoryId = validateIdentifier(repositoryId, "Repository ID");
  const safeAnalysisId = validateIdentifier(analysisId, "Analysis ID");

  const repairRecords = await loadRepairRecords({
    repositoryId: safeRepositoryId,
    analysisId: safeAnalysisId,
  });

  const appliedRepairs = repairRecords.filter(
    (record) => record?.status === "applied" && record?.changed === true,
  );

  const latestRepairAt = appliedRepairs
    .map((record) => Date.parse(record?.createdAt || record?.updatedAt || ""))
    .filter(Number.isFinite)
    .reduce((latest, value) => Math.max(latest, value), 0);

  const evaluationDirectory = path.join(
    EVALUATION_ROOT,
    safeRepositoryId,
    safeAnalysisId,
  );

  let evaluationFiles = [];
  try {
    evaluationFiles = await readdir(evaluationDirectory, { withFileTypes: true });
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  const evaluations = [];
  for (const entry of evaluationFiles) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(
        await readFile(path.join(evaluationDirectory, entry.name), "utf8"),
      );
      if (
        parsed?.repositoryId === safeRepositoryId &&
        parsed?.analysisId === safeAnalysisId
      ) {
        evaluations.push(parsed);
      }
    } catch {
      // Ignore one corrupt historical evaluation when recovering automation state.
    }
  }

  evaluations.sort((left, right) => {
    const leftTime = Date.parse(
      left?.completedAt || left?.failedAt || left?.updatedAt || left?.createdAt || "",
    ) || 0;
    const rightTime = Date.parse(
      right?.completedAt || right?.failedAt || right?.updatedAt || right?.createdAt || "",
    ) || 0;
    return rightTime - leftTime;
  });

  const evaluationKey = `${safeRepositoryId}:${safeAnalysisId}`;
  const liveEvaluationId = activeEvaluations.get(evaluationKey) ?? null;

  // Persisted queued/running evaluation JSON can survive a backend restart,
  // but the in-memory worker does not. Only the evaluation registered in the
  // current process is genuinely active; stale persisted jobs must not make
  // the frontend wait forever on "already running".
  const activeEvaluationRaw = liveEvaluationId
    ? evaluations.find(
        (evaluation) =>
          evaluation?.evaluationId === liveEvaluationId &&
          (evaluation?.status === "queued" || evaluation?.status === "running"),
      ) ?? null
    : null;

  const latestCompletedEvaluation = evaluations.find(
    (evaluation) => evaluation?.status === "completed" && evaluation?.completedAt,
  ) ?? null;

  const latestTerminalEvaluation = evaluations.find(
    (evaluation) => evaluation?.status === "completed" || evaluation?.status === "failed",
  ) ?? null;

  const latestEvaluationRaw = activeEvaluationRaw ?? latestTerminalEvaluation;
  const latestEvaluation = attachLivePostRepairProgress(latestEvaluationRaw);
  const activeEvaluation = attachLivePostRepairProgress(activeEvaluationRaw);

  const latestCompletedEvaluationAt = Date.parse(
    latestCompletedEvaluation?.completedAt || "",
  ) || 0;

  const hasAppliedRepairs = appliedRepairs.length > 0;
  const needsVerification = Boolean(
    hasAppliedRepairs &&
    !activeEvaluation &&
    (!latestCompletedEvaluationAt || latestRepairAt > latestCompletedEvaluationAt)
  );

  return {
    schemaVersion: "1.0",
    repositoryId: safeRepositoryId,
    analysisId: safeAnalysisId,
    hasAppliedRepairs,
    appliedRepairOperationCount: appliedRepairs.length,
    latestRepairAt: latestRepairAt ? new Date(latestRepairAt).toISOString() : null,
    needsVerification,
    verificationInProgress: Boolean(activeEvaluation),
    activeEvaluation: activeEvaluation
      ? {
          evaluationId: activeEvaluation.evaluationId,
          status: activeEvaluation.status,
          stage: activeEvaluation.stage,
          progress: activeEvaluation.progress,
          message: activeEvaluation.message,
          nestedAnalysis: activeEvaluation.nestedAnalysis ?? null,
          createdAt: activeEvaluation.createdAt,
          updatedAt: activeEvaluation.updatedAt,
        }
      : null,
    latestEvaluation: latestEvaluation
      ? {
          evaluationId: latestEvaluation.evaluationId,
          status: latestEvaluation.status,
          stage: latestEvaluation.stage,
          progress: latestEvaluation.progress,
          message: latestEvaluation.message,
          createdAt: latestEvaluation.createdAt,
          updatedAt: latestEvaluation.updatedAt,
          completedAt: latestEvaluation.completedAt ?? null,
          failedAt: latestEvaluation.failedAt ?? null,
          result: latestEvaluation.status === "completed" ? latestEvaluation.result ?? null : null,
          error: latestEvaluation.status === "failed" ? latestEvaluation.error ?? null : null,
        }
      : null,
  };
}


export async function ensureRepositoryRepairAccuracyEvaluation({
  repositoryId,
  analysisId,
}) {
  const state = await getRepositoryRepairAutomationState({ repositoryId, analysisId });

  if (!state.hasAppliedRepairs) {
    return {
      schemaVersion: "1.0",
      action: "no-applied-repairs",
      state,
      job: null,
    };
  }

  if (state.verificationInProgress && state.activeEvaluation?.evaluationId) {
    const job = await getRepositoryRepairAccuracyEvaluation({
      repositoryId,
      analysisId,
      evaluationId: state.activeEvaluation.evaluationId,
    });
    return {
      schemaVersion: "1.0",
      action: "resume",
      state,
      job,
    };
  }

  if (!state.needsVerification && state.latestEvaluation?.status === "completed") {
    return {
      schemaVersion: "1.0",
      action: "already-complete",
      state,
      job: state.latestEvaluation,
    };
  }

  try {
    const job = await startRepositoryRepairAccuracyEvaluation({ repositoryId, analysisId });
    return {
      schemaVersion: "1.0",
      action: "started",
      state: await getRepositoryRepairAutomationState({ repositoryId, analysisId }),
      job,
    };
  } catch (error) {
    if (error?.code === "REPAIR_ACCURACY_EVALUATION_ALREADY_RUNNING" && error?.details?.evaluationId) {
      const job = await getRepositoryRepairAccuracyEvaluation({
        repositoryId,
        analysisId,
        evaluationId: error.details.evaluationId,
      });
      return {
        schemaVersion: "1.0",
        action: "resume",
        state: await getRepositoryRepairAutomationState({ repositoryId, analysisId }),
        job,
      };
    }
    throw error;
  }
}

export async function getRepositoryRepairAccuracyEvaluation({
  repositoryId,
  analysisId,
  evaluationId,
}) {
  const safeRepositoryId = validateIdentifier(repositoryId, "Repository ID");
  const safeAnalysisId = validateIdentifier(analysisId, "Analysis ID");
  const safeEvaluationId = validateIdentifier(evaluationId, "Evaluation ID");
  const filePath = evaluationPath({
    repositoryId: safeRepositoryId,
    analysisId: safeAnalysisId,
    evaluationId: safeEvaluationId,
  });

  let job;
  try {
    job = JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw createEvaluationError(
        "Repair accuracy evaluation was not found.",
        404,
        "REPAIR_ACCURACY_EVALUATION_NOT_FOUND",
      );
    }
    if (error instanceof SyntaxError) {
      throw createEvaluationError(
        "Stored repair accuracy evaluation is corrupted.",
        500,
        "REPAIR_ACCURACY_EVALUATION_CORRUPTED",
      );
    }
    throw error;
  }

  const liveJob = attachLivePostRepairProgress(job);

  return {
    ...liveJob,
    statusUrl: `/api/repositories/${encodeURIComponent(
      safeRepositoryId,
    )}/analyses/${encodeURIComponent(
      safeAnalysisId,
    )}/metrics/repair-accuracy/status/${encodeURIComponent(safeEvaluationId)}`,
  };
}
