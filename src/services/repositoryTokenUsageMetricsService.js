import path from "node:path";
import { readdir, readFile } from "node:fs/promises";

import {
  getPersistedRepositoryAnalysis,
} from "./repositoryAnalysisPersistenceService.js";
import { getRepositoryAdaptiveExecutionRecord } from "./repositoryAdaptiveExecutionPlannerService.js";

const REPAIR_RECORD_ROOT = path.resolve(
  process.cwd(),
  "storage",
  "analysis",
  "repairs",
);

const REPAIR_JOB_ROOT = path.resolve(
  process.cwd(),
  "storage",
  "analysis",
  "repair-jobs",
);

function createMetricsError(message, statusCode, code, details = null) {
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
    throw createMetricsError(
      `${name} is invalid.`,
      400,
      "TOKEN_METRICS_IDENTIFIER_INVALID",
    );
  }

  return value.trim();
}

function emptyUsage() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    totalTokens: 0,
    requestCount: 0,
  };
}

function numberOrZero(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0
    ? numeric
    : 0;
}

function normaliseUsage(usage) {
  return {
    inputTokens: numberOrZero(usage?.inputTokens),
    outputTokens: numberOrZero(usage?.outputTokens),
    thinkingTokens: numberOrZero(usage?.thinkingTokens),
    totalTokens: numberOrZero(usage?.totalTokens),
    requestCount: numberOrZero(usage?.requestCount),
  };
}

function hasExplicitRequestCount(usage) {
  return Boolean(
    usage &&
    Object.prototype.hasOwnProperty.call(usage, "requestCount") &&
    Number.isFinite(Number(usage.requestCount)) &&
    Number(usage.requestCount) >= 0
  );
}

function addUsage(total, usage) {
  const current = normaliseUsage(usage);

  total.inputTokens += current.inputTokens;
  total.outputTokens += current.outputTokens;
  total.thinkingTokens += current.thinkingTokens;
  total.totalTokens += current.totalTokens;
  total.requestCount += current.requestCount;

  return total;
}

function divide(numerator, denominator, precision = 3) {
  const safeNumerator = numberOrZero(numerator);
  const safeDenominator = numberOrZero(denominator);

  if (safeDenominator <= 0) {
    return null;
  }

  return Number((safeNumerator / safeDenominator).toFixed(precision));
}

async function readJsonFilesRecursive(directoryPath) {
  let entries;

  try {
    entries = await readdir(directoryPath, {
      withFileTypes: true,
    });
  } catch (error) {
    if (error?.code === "ENOENT") {
      return [];
    }

    throw error;
  }

  const records = [];

  for (const entry of entries) {
    const entryPath = path.join(directoryPath, entry.name);

    if (entry.isDirectory()) {
      records.push(...await readJsonFilesRecursive(entryPath));
      continue;
    }

    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      continue;
    }

    try {
      records.push(JSON.parse(await readFile(entryPath, "utf8")));
    } catch {
      // Ignore one corrupt historical audit file and keep valid metrics.
    }
  }

  return records;
}

function inferAnalysisRequestCount(file) {
  const explicit = numberOrZero(
    file?.internalMetrics?.totalUsage?.requestCount,
  );

  if (explicit > 0) {
    return explicit;
  }

  const chunkCount = numberOrZero(file?.chunkCount);
  if (chunkCount <= 0) {
    return 0;
  }

  const engineeringRequests = chunkCount;
  const securitySkipped =
    file?.internalMetrics?.security?.skipped === true ||
    file?.analysisRoute === "engineering" ||
    file?.securityRelevant === false;

  return engineeringRequests + (securitySkipped ? 0 : chunkCount);
}

function buildAnalysisUsage(result) {
  const engineering = emptyUsage();
  const security = emptyUsage();
  const total = emptyUsage();
  const requestBreakdown = {
    batchUnifiedRequests: 0,
    unifiedSingleRequests: 0,
    engineeringDetailedRequests: 0,
    securityDetailedRequests: 0,
    legacyInferredRequests: 0,
    batchUnifiedFiles: 0,
    unifiedSingleFiles: 0,
    cachedUnifiedFiles: 0,
  };

  const files = (result?.files ?? []).map((file) => {
    const internalMetrics = file?.internalMetrics ?? null;

    const rawEngineeringUsage = internalMetrics?.engineering?.usage;
    const rawSecurityUsage = internalMetrics?.security?.usage;
    const rawFileUsage = internalMetrics?.totalUsage;
    const engineeringUsage = normaliseUsage(rawEngineeringUsage);
    const securityUsage = normaliseUsage(rawSecurityUsage);
    const fileUsage = normaliseUsage(rawFileUsage);
    const explicitFileRequestCount = hasExplicitRequestCount(rawFileUsage);
    const explicitEngineeringRequestCount = hasExplicitRequestCount(rawEngineeringUsage);
    const explicitSecurityRequestCount = hasExplicitRequestCount(rawSecurityUsage);

    /*
     * Explicit zero is meaningful for batched analysis: one file owns the
     * physical request and the other files in that batch deliberately store
     * requestCount=0. Older logic treated zero as "missing" and inferred one
     * request per file, substantially overstating model-request totals.
     */
    if (!explicitFileRequestCount) {
      fileUsage.requestCount = inferAnalysisRequestCount(file);
      requestBreakdown.legacyInferredRequests += fileUsage.requestCount;
    }

    if (!explicitEngineeringRequestCount && !internalMetrics?.batchUnified && fileUsage.requestCount > 0) {
      engineeringUsage.requestCount = numberOrZero(file?.chunkCount);
    }

    if (
      !explicitSecurityRequestCount &&
      !internalMetrics?.batchUnified &&
      fileUsage.requestCount > engineeringUsage.requestCount
    ) {
      securityUsage.requestCount =
        fileUsage.requestCount - engineeringUsage.requestCount;
    }

    const unified = internalMetrics?.batchUnified;
    if (unified) {
      const batchSize = Math.max(1, numberOrZero(unified?.batchSize));
      if (batchSize > 1) {
        requestBreakdown.batchUnifiedFiles += 1;
        requestBreakdown.batchUnifiedRequests += fileUsage.requestCount;
      } else {
        requestBreakdown.unifiedSingleFiles += 1;
        requestBreakdown.unifiedSingleRequests += fileUsage.requestCount;
      }
      if (unified?.cacheHit === true) requestBreakdown.cachedUnifiedFiles += 1;
    } else {
      requestBreakdown.engineeringDetailedRequests += engineeringUsage.requestCount;
      requestBreakdown.securityDetailedRequests += securityUsage.requestCount;
    }

    addUsage(engineering, engineeringUsage);
    addUsage(security, securityUsage);
    addUsage(total, fileUsage);

    return {
      filePath: file?.filePath ?? null,
      language: file?.language ?? null,
      chunkCount: numberOrZero(file?.chunkCount),
      issueCount: numberOrZero(file?.issueCount),
      engineeringIssueCount: numberOrZero(file?.engineeringIssueCount),
      securityIssueCount: numberOrZero(file?.securityIssueCount),
      usage: fileUsage,
      engineeringUsage,
      securityUsage,
    };
  });

  /*
   * Older persisted analyses may only contain overall.usage.
   * Preserve backward compatibility while V3.6 stores per-file metrics.
   */
  if (total.totalTokens === 0) {
    const legacy = normaliseUsage(result?.overall?.usage);
    Object.assign(total, legacy);
  }

  const issueCount = numberOrZero(result?.overall?.totalIssues);

  return {
    filesAnalysed: numberOrZero(result?.overall?.filesAnalysed ?? files.length),
    issueCount,
    engineering,
    security,
    total,
    requestBreakdown: {
      ...requestBreakdown,
      accountedRequests:
        requestBreakdown.batchUnifiedRequests +
        requestBreakdown.unifiedSingleRequests +
        requestBreakdown.engineeringDetailedRequests +
        requestBreakdown.securityDetailedRequests,
    },
    files,
    efficiency: {
      tokensPerAnalysedFile: divide(
        total.totalTokens,
        result?.overall?.filesAnalysed ?? files.length,
      ),
      tokensPerDetectedIssue: divide(total.totalTokens, issueCount),
      inputTokensPerRequest: divide(total.inputTokens, total.requestCount),
      outputTokensPerRequest: divide(total.outputTokens, total.requestCount),
      totalTokensPerRequest: divide(total.totalTokens, total.requestCount),
    },
  };
}

function inferRepairRequestCount(record) {
  const explicit = numberOrZero(record?.metrics?.usage?.requestCount);
  if (explicit > 0) {
    return explicit;
  }

  const windows = Array.isArray(record?.repairWindows)
    ? record.repairWindows.length
    : 0;

  if (windows > 0) {
    /*
     * If this record came from a complete-file magnitude fallback, there was
     * one complete-file Gemini request before the window requests.
     */
    return windows + (record?.fallbackFrom ? 1 : 0);
  }

  return record?.repairEngine?.includes("gemini") ? 1 : 0;
}

function buildAdaptiveUsage(record) {
  const total = emptyUsage();
  const attempts = (record?.attempts ?? []).map((attempt) => {
    const usage = normaliseUsage(attempt?.metrics?.usage);
    addUsage(total, usage);
    return {
      attempt: numberOrZero(attempt?.attempt),
      mode: attempt?.mode ?? null,
      projectPath: attempt?.projectPath ?? null,
      outcome: attempt?.plan?.outcome ?? null,
      ecosystem: attempt?.plan?.ecosystem ?? null,
      successful: attempt?.execution?.successful === true,
      plannerError: attempt?.plannerError ?? null,
      usage,
      planningTimeMs: numberOrZero(attempt?.metrics?.executionTimeMs),
      executionTimeMs: numberOrZero(attempt?.execution?.durationMs),
      createdAt: attempt?.createdAt ?? null,
    };
  });
  return {
    attemptCount: attempts.length,
    successfulAttemptCount: attempts.filter((attempt) => attempt.successful).length,
    total,
    attempts,
    efficiency: {
      tokensPerAdaptiveAttempt: divide(total.totalTokens, attempts.length),
      totalTokensPerRequest: divide(total.totalTokens, total.requestCount),
    },
  };
}

function buildRepairUsage(records) {
  const total = emptyUsage();
  let appliedCount = 0;
  let changedCount = 0;
  let addressedIssueCount = 0;
  let unresolvedIssueCount = 0;

  const operations = records
    .filter((record) => record?.repairEngine?.includes("gemini"))
    .map((record) => {
      const usage = normaliseUsage(record?.metrics?.usage);

      if (usage.requestCount === 0) {
        usage.requestCount = inferRepairRequestCount(record);
      }

      addUsage(total, usage);

      if (record?.status === "applied" && record?.changed === true) {
        appliedCount += 1;
        changedCount += 1;
      }

      addressedIssueCount += Array.isArray(record?.addressedIssueIds)
        ? record.addressedIssueIds.length
        : 0;
      unresolvedIssueCount += Array.isArray(record?.unresolvedIssueIds)
        ? record.unresolvedIssueIds.length
        : 0;

      return {
        repairId: record?.repairId ?? null,
        filePath: record?.filePath ?? null,
        repairScope: record?.repairScope ?? null,
        repairEngine: record?.repairEngine ?? null,
        status: record?.status ?? null,
        changed: record?.changed === true,
        requestedIssueCount: Array.isArray(record?.requestedIssueIds)
          ? record.requestedIssueIds.length
          : 0,
        addressedIssueCount: Array.isArray(record?.addressedIssueIds)
          ? record.addressedIssueIds.length
          : 0,
        unresolvedIssueCount: Array.isArray(record?.unresolvedIssueIds)
          ? record.unresolvedIssueIds.length
          : 0,
        repairWindowCount: Array.isArray(record?.repairWindows)
          ? record.repairWindows.length
          : 0,
        fallbackFrom: record?.fallbackFrom ?? null,
        usage,
        createdAt: record?.createdAt ?? null,
      };
    })
    .sort((first, second) =>
      String(first.createdAt ?? "").localeCompare(
        String(second.createdAt ?? ""),
      ),
    );

  return {
    operationCount: operations.length,
    appliedCount,
    changedCount,
    addressedIssueCount,
    unresolvedIssueCount,
    total,
    operations,
    efficiency: {
      tokensPerRepairOperation: divide(total.totalTokens, operations.length),
      tokensPerAppliedRepair: divide(total.totalTokens, appliedCount),
      tokensPerAddressedIssue: divide(total.totalTokens, addressedIssueCount),
      totalTokensPerRequest: divide(total.totalTokens, total.requestCount),
    },
  };
}

export async function getRepositoryTokenUsageMetrics({
  repositoryId,
  analysisId,
}) {
  const safeRepositoryId = validateIdentifier(
    repositoryId,
    "Repository ID",
  );
  const safeAnalysisId = validateIdentifier(
    analysisId,
    "Analysis ID",
  );

  const [persistedAnalysis, repairRecords, repairJobs, adaptiveRecord] = await Promise.all([
    getPersistedRepositoryAnalysis({
      repositoryId: safeRepositoryId,
      analysisId: safeAnalysisId,
    }),
    readJsonFilesRecursive(
      path.join(
        REPAIR_RECORD_ROOT,
        safeRepositoryId,
        safeAnalysisId,
      ),
    ),
    readJsonFilesRecursive(
      path.join(
        REPAIR_JOB_ROOT,
        safeRepositoryId,
        safeAnalysisId,
      ),
    ),
    getRepositoryAdaptiveExecutionRecord({
      repositoryId: safeRepositoryId,
      analysisId: safeAnalysisId,
    }),
  ]);

  if (!persistedAnalysis?.result) {
    throw createMetricsError(
      "Completed repository analysis was not found.",
      404,
      "TOKEN_METRICS_ANALYSIS_NOT_FOUND",
    );
  }

  const analysis = buildAnalysisUsage(persistedAnalysis.result);
  const repairs = buildRepairUsage(repairRecords);
  const adaptiveExecution = buildAdaptiveUsage(adaptiveRecord);
  const currentRepairAccounting = [...(repairJobs ?? [])]
    .sort((a, b) => String(a?.completedAt ?? a?.failedAt ?? a?.startedAt ?? "").localeCompare(String(b?.completedAt ?? b?.failedAt ?? b?.startedAt ?? "")))
    .reverse()
    .map((job) => job?.result?.repairAccounting)
    .find((accounting) => accounting?.consistent === true) ?? null;
  const canonicalRepairOperationCount = currentRepairAccounting?.attemptedFileCount ?? repairs.operationCount;
  const canonicalAppliedRepairCount = currentRepairAccounting?.appliedFileCount ?? repairs.appliedCount;
  const canonicalChangedRepairCount = currentRepairAccounting?.changedFileCount ?? repairs.changedCount;
  const total = emptyUsage();

  addUsage(total, analysis.total);
  addUsage(total, repairs.total);
  addUsage(total, adaptiveExecution.total);

  const filesAnalysed = analysis.filesAnalysed;
  const issuesDetected = analysis.issueCount;

  return {
    schemaVersion: "1.0",
    repositoryId: safeRepositoryId,
    analysisId: safeAnalysisId,
    measuredAt: new Date().toISOString(),

    analysis,
    repairs,
    adaptiveExecution,

    total,

    computationalUsage: {
      modelRequestCount: total.requestCount,
      analysisRequestCount: analysis.total.requestCount,
      repairRequestCount: repairs.total.requestCount,
      adaptiveExecutionRequestCount: adaptiveExecution.total.requestCount,
      adaptiveExecutionAttemptCount: adaptiveExecution.attemptCount,
      filesAnalysed,
      analysisChunks: analysis.files.reduce(
        (sum, file) => sum + numberOrZero(file.chunkCount),
        0,
      ),
      repairOperationCount: canonicalRepairOperationCount,
      historicalRepairAuditCount: repairs.operationCount,
      appliedRepairOperationCount: canonicalAppliedRepairCount,
      changedRepairOperationCount: canonicalChangedRepairCount,
      failedRepairOperationCount: currentRepairAccounting?.failedFileCount ?? null,
      rolledBackRepairOperationCount: currentRepairAccounting?.rolledBackFileCount ?? null,
      currentRepairAccounting,
      addressedRepairIssueCount: repairs.addressedIssueCount,
      unresolvedRepairIssueCount: repairs.unresolvedIssueCount,
      consistency: {
        requestCountReconciled:
          total.requestCount ===
          analysis.total.requestCount + repairs.total.requestCount + adaptiveExecution.total.requestCount,
        tokenCountReconciled:
          total.totalTokens ===
          analysis.total.totalTokens + repairs.total.totalTokens + adaptiveExecution.total.totalTokens,
      },
      note:
        "Computational usage is reported using provider token counts and model-request/work-unit counts. It does not claim direct GPU/CPU energy consumption, which is not exposed by the AI provider APIs.",
    },

    efficiency: {
      /* Backward-compatible total tokens/file field. */
      tokensPerAnalysedFile: divide(total.totalTokens, filesAnalysed),
      totalTokensPerAnalysedFile: divide(total.totalTokens, filesAnalysed),
      analysisTokensPerAnalysedFile: divide(
        analysis.total.totalTokens,
        filesAnalysed,
      ),
      tokensPerDetectedIssue: divide(total.totalTokens, issuesDetected),
      tokensPerAppliedRepair: divide(
        repairs.total.totalTokens,
        canonicalAppliedRepairCount,
      ),
      tokensPerAddressedRepairIssue: divide(
        repairs.total.totalTokens,
        repairs.addressedIssueCount,
      ),
      totalTokensPerModelRequest: divide(
        total.totalTokens,
        total.requestCount,
      ),
      outputToInputTokenRatio: divide(
        total.outputTokens,
        total.inputTokens,
        4,
      ),
    },
  };
}
