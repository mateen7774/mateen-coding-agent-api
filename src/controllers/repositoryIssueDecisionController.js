import {
  getRepositoryAnalysisJob,
} from "../services/repositoryAnalysisJobStore.js";

import {
  getPersistedRepositoryAnalysis,
} from "../services/repositoryAnalysisPersistenceService.js";

import {
  ISSUE_DECISION,
  getRepositoryIssueDecisions,
  saveRepositoryIssueDecision,
} from "../services/repositoryIssueDecisionService.js";

function createDecisionControllerError(message, statusCode, code, details = null) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  error.details = details;
  return error;
}

async function loadCompletedAnalysis({ repositoryId, analysisId }) {
  const liveJob = getRepositoryAnalysisJob(analysisId);

  if (liveJob) {
    if (liveJob.repositoryId !== repositoryId) {
      throw createDecisionControllerError(
        "Repository analysis was not found.",
        404,
        "REPOSITORY_ANALYSIS_NOT_FOUND",
      );
    }

    if (liveJob.status !== "completed" || !liveJob.result) {
      throw createDecisionControllerError(
        "Repository analysis has not completed yet.",
        409,
        "REPOSITORY_ANALYSIS_NOT_COMPLETED",
      );
    }

    return liveJob.result;
  }

  const persisted = await getPersistedRepositoryAnalysis({
    repositoryId,
    analysisId,
  });

  if (!persisted?.result) {
    throw createDecisionControllerError(
      "Repository analysis was not found.",
      404,
      "REPOSITORY_ANALYSIS_NOT_FOUND",
    );
  }

  return persisted.result;
}

function findIssue(result, issueId) {
  for (const file of result?.files ?? []) {
    const issue = (file?.issues ?? []).find((item) => item?.issueId === issueId);
    if (issue) {
      return {
        filePath: issue.filePath ?? file.filePath,
        issue,
      };
    }
  }

  return null;
}

function normaliseDecision(value) {
  const decision = String(value ?? "").trim().toLowerCase();
  const allowed = new Set(Object.values(ISSUE_DECISION));

  if (!allowed.has(decision)) {
    throw createDecisionControllerError(
      "Decision must be pending, accepted, or rejected.",
      400,
      "INVALID_ISSUE_DECISION",
    );
  }

  return decision;
}

/*
 * Additive review endpoint.
 *
 * This does NOT replace the existing /accept or /repair endpoints.
 * It only records the user's review decision so the frontend can offer
 * explicit Accept / Reject controls without changing the existing repair flow.
 */
export async function saveRepositoryIssueReviewDecisionController(req, res, next) {
  try {
    const { repositoryId, analysisId, issueId } = req.params;
    const decision = normaliseDecision(req.body?.decision);

    if (!repositoryId || !analysisId || !issueId) {
      throw createDecisionControllerError(
        "Repository ID, analysis ID and issue ID are required.",
        400,
        "ISSUE_DECISION_IDENTIFIERS_REQUIRED",
      );
    }

    const result = await loadCompletedAnalysis({
      repositoryId,
      analysisId,
    });

    const match = findIssue(result, issueId);
    if (!match?.filePath) {
      throw createDecisionControllerError(
        "Issue was not found in this repository analysis.",
        404,
        "ANALYSIS_ISSUE_NOT_FOUND",
      );
    }

    const saved = await saveRepositoryIssueDecision({
      repositoryId,
      analysisId,
      issueId,
      filePath: match.filePath,
      decision,
    });

    return res.status(200).json({
      success: true,
      message:
        decision === ISSUE_DECISION.ACCEPTED
          ? "Issue accepted for review. Existing repair actions are still available."
          : decision === ISSUE_DECISION.REJECTED
            ? "Issue rejected. No source file was changed."
            : "Issue decision reset to pending.",
      data: {
        repositoryId,
        analysisId,
        issueId,
        filePath: match.filePath,
        decision: saved.decision,
        updatedAt: saved.updatedAt ?? null,
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function getRepositoryIssueReviewDecisionsController(req, res, next) {
  try {
    const { repositoryId, analysisId } = req.params;

    const store = await getRepositoryIssueDecisions({
      repositoryId,
      analysisId,
    });

    return res.status(200).json({
      success: true,
      message: "Repository issue review decisions retrieved successfully.",
      data: store,
    });
  } catch (error) {
    next(error);
  }
}
