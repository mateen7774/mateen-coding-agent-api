import {
  getRepositoryAnalysisJob,
} from "./repositoryAnalysisJobStore.js";

import {
  getPersistedRepositoryAnalysis,
} from "./repositoryAnalysisPersistenceService.js";

import {
  getRepositoryIssueDecisions,
  ISSUE_DECISION,
} from "./repositoryIssueDecisionService.js";

import {
  isProgrammingSourceFile,
} from "./repositoryRepairEligibilityService.js";

function createDetailError(
  message,
  statusCode,
  code,
  details = null,
) {
  const error =
    new Error(message);

  error.statusCode =
    statusCode;
  error.code =
    code;
  error.details =
    details;

  return error;
}

function validateIdentifier(
  value,
  name,
) {
  if (
    typeof value !== "string" ||
    !value.trim()
  ) {
    throw createDetailError(
      `${name} is required.`,
      400,
      "ANALYSIS_DETAIL_IDENTIFIER_REQUIRED",
    );
  }

  const normalised =
    value.trim();

  if (
    !/^[A-Za-z0-9_-]{1,128}$/
      .test(normalised)
  ) {
    throw createDetailError(
      `${name} is invalid.`,
      400,
      "ANALYSIS_DETAIL_IDENTIFIER_INVALID",
    );
  }

  return normalised;
}

function normalisePortablePath(
  filePath,
) {
  if (
    typeof filePath !== "string" ||
    !filePath.trim()
  ) {
    throw createDetailError(
      "filePath is required.",
      400,
      "ANALYSIS_DETAIL_FILE_PATH_REQUIRED",
    );
  }

  const segments =
    filePath
      .trim()
      .replaceAll("\\", "/")
      .replace(/^\/+/, "")
      .split("/")
      .filter(Boolean);

  if (
    segments.length === 0 ||
    segments.some(
      (segment) =>
        segment === "." ||
        segment === "..",
    )
  ) {
    throw createDetailError(
      "filePath is unsafe.",
      400,
      "ANALYSIS_DETAIL_FILE_PATH_UNSAFE",
    );
  }

  return segments.join("/");
}

async function loadCompletedAnalysis({
  repositoryId,
  analysisId,
}) {
  const liveJob =
    getRepositoryAnalysisJob(
      analysisId,
    );

  if (liveJob) {
    if (
      liveJob.repositoryId !==
        repositoryId ||
      liveJob.status !==
        "completed" ||
      !liveJob.result
    ) {
      throw createDetailError(
        "Repository analysis is not available.",
        409,
        "ANALYSIS_DETAIL_NOT_READY",
      );
    }

    return liveJob.result;
  }

  const persisted =
    await getPersistedRepositoryAnalysis({
      repositoryId,
      analysisId,
    });

  if (!persisted?.result) {
    throw createDetailError(
      "Repository analysis was not found.",
      404,
      "ANALYSIS_DETAIL_NOT_FOUND",
    );
  }

  return persisted.result;
}

export async function getRepositoryAnalysisFileDetail({
  repositoryId,
  analysisId,
  filePath,
}) {
  const safeRepositoryId =
    validateIdentifier(
      repositoryId,
      "Repository ID",
    );

  const safeAnalysisId =
    validateIdentifier(
      analysisId,
      "Analysis ID",
    );

  const safeFilePath =
    normalisePortablePath(
      filePath,
    );

  const [
    analysisResult,
    decisionStore,
  ] =
    await Promise.all([
      loadCompletedAnalysis({
        repositoryId:
          safeRepositoryId,
        analysisId:
          safeAnalysisId,
      }),

      getRepositoryIssueDecisions({
        repositoryId:
          safeRepositoryId,
        analysisId:
          safeAnalysisId,
      }),
    ]);

  const file =
    (analysisResult.files ?? [])
      .find(
        (item) =>
          normalisePortablePath(
            item.filePath,
          ) ===
          safeFilePath,
      );

  if (!file) {
    throw createDetailError(
      "The requested file was not found in this analysis.",
      404,
      "ANALYSIS_DETAIL_FILE_NOT_FOUND",
      {
        filePath:
          safeFilePath,
      },
    );
  }

  const {
    internalMetrics,
    ...publicFile
  } = file;

  const issues =
    (file.issues ?? []).map(
      (issue) => {
        const storedDecision =
          decisionStore.decisions?.[
            issue.issueId
          ];

        return {
          ...issue,
          decision:
            storedDecision?.decision ??
            ISSUE_DECISION.PENDING,
          repairAvailable:
            isProgrammingSourceFile(
              safeFilePath,
              {
                language: file.language,
                category: file.category ?? file.fileCategory,
              },
            ),
          repairMode:
            "fresh-gemini-targeted",
          repairUrl:
            `/api/repositories/${encodeURIComponent(
              safeRepositoryId,
            )}/analyses/${encodeURIComponent(
              safeAnalysisId,
            )}/issues/${encodeURIComponent(
              issue.issueId,
            )}/repair`,
        };
      },
    );

  return {
    repositoryId:
      safeRepositoryId,
    analysisId:
      safeAnalysisId,
    file: {
      ...publicFile,
      filePath:
        safeFilePath,
      repairAvailable:
        isProgrammingSourceFile(
          safeFilePath,
          {
            language: file.language,
            category: file.category ?? file.fileCategory,
          },
        ) &&
        issues.length > 0,
      repairMode:
        "fresh-gemini-targeted",
      repairFileUrl:
        `/api/repositories/${encodeURIComponent(
          safeRepositoryId,
        )}/analyses/${encodeURIComponent(
          safeAnalysisId,
        )}/repair/file`,
      downloadFileUrl:
        `/api/repositories/${encodeURIComponent(
          safeRepositoryId,
        )}/analyses/${encodeURIComponent(
          safeAnalysisId,
        )}/download/file?filePath=${encodeURIComponent(
          safeFilePath,
        )}`,
      issues,
    },
  };
}
