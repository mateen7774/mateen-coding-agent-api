import {
  repairRepositoryIssueWithGemini,
  repairRepositoryFileWithGemini,
  buildDynamicRepairFailure,
} from "../services/repositoryGeminiRepairService.js";

import {
  startRepositoryGeminiRepairJob,
  getRepositoryGeminiRepairJob,
  getLatestRepositoryGeminiRepairFailure,
  getRepositoryGeminiRepairRetryState,
  recordRepositoryGeminiRepairRetryAttempt,
} from "../services/repositoryGeminiRepairJobService.js";

import { generateGeminiFileRepair } from "../services/geminiRepairAgent.js";
import { buildPreviousRepairFailureFeedback } from "../services/repositoryRepairValidationPolicyService.js";
import { runRepositoryTargetedValidationPair } from "../services/repositoryValidation/targetedValidation.js";


function createUserFacingRepairResult(result) {
  if (!result || typeof result !== "object") {
    return result;
  }

  const { metrics, ...publicResult } = result;

  if (Array.isArray(publicResult.files)) {
    publicResult.files = publicResult.files.map((file) => {
      if (!file || typeof file !== "object") return file;
      const { metrics: fileMetrics, ...publicFile } = file;
      return publicFile;
    });
  }

  return publicResult;
}

function createUserFacingRepairJob(job) {
  if (!job || typeof job !== "object") {
    return job;
  }

  return {
    ...job,
    result: job.result
      ? createUserFacingRepairResult(job.result)
      : job.result,
  };
}

function fileDownloadUrl({ repositoryId, analysisId, filePath }) {
  return `/api/repositories/${encodeURIComponent(
    repositoryId,
  )}/analyses/${encodeURIComponent(
    analysisId,
  )}/download/file?filePath=${encodeURIComponent(filePath)}`;
}

export async function applyGeminiIssueRepairController(req, res, next) {
  try {
    const { repositoryId, analysisId, issueId } = req.params;

    if (!repositoryId || !analysisId || !issueId) {
      return res.status(400).json({
        success: false,
        error: {
          code: "GEMINI_ISSUE_REPAIR_IDENTIFIERS_REQUIRED",
          message: "Repository ID, analysis ID and issue ID are required.",
          details: null,
        },
      });
    }

    const result = await repairRepositoryIssueWithGemini({
      repositoryId,
      analysisId,
      issueId,
    });

    const downloadUrl = result.downloadReady
      ? fileDownloadUrl({
          repositoryId,
          analysisId,
          filePath: result.filePath,
        })
      : null;

    return res.status(200).json({
      success: true,
      message:
        result.status === "already_applied"
          ? "This issue was already repaired. The repaired file is ready to download."
          : result.status === "applied"
            ? "Gemini generated, validated and applied the repair successfully."
            : "Gemini reviewed the issue but did not apply a file change.",
      data: {
        ...createUserFacingRepairResult(result),
        downloadUrl,
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function repairRepositoryFileWithGeminiController(req, res, next) {
  try {
    const { repositoryId, analysisId } = req.params;
    const { filePath } = req.body ?? {};

    if (!repositoryId || !analysisId) {
      return res.status(400).json({
        success: false,
        error: {
          code: "GEMINI_FILE_REPAIR_IDENTIFIERS_REQUIRED",
          message: "Repository ID and analysis ID are required.",
          details: null,
        },
      });
    }

    if (typeof filePath !== "string" || !filePath.trim()) {
      return res.status(400).json({
        success: false,
        error: {
          code: "GEMINI_FILE_REPAIR_PATH_REQUIRED",
          message: "filePath is required.",
          details: null,
        },
      });
    }

    const result = await repairRepositoryFileWithGemini({
      repositoryId,
      analysisId,
      filePath: filePath.trim(),
    });

    const downloadUrl = result.downloadReady
      ? fileDownloadUrl({
          repositoryId,
          analysisId,
          filePath: result.filePath,
        })
      : null;

    return res.status(200).json({
      success: true,
      message:
        result.status === "already_applied"
          ? "All detected issues in this file were already repaired."
          : result.status === "applied"
            ? "Gemini repaired and validated this file successfully."
            : "Gemini reviewed the file but did not apply a new file change.",
      data: {
        ...createUserFacingRepairResult(result),
        downloadUrl,
      },
    });
  } catch (error) {
    next(error);
  }
}



/*
 * Retry exactly one file that previously failed during Repair All.
 * The backend verifies the persisted failure first, then performs a fresh
 * latest-source Gemini file repair using the same safe validation pipeline.
 */
export async function retryFailedRepositoryFileWithGeminiController(
  req,
  res,
  next,
) {
  const { repositoryId, analysisId } = req.params;
  const { filePath } = req.body ?? {};

  if (!repositoryId || !analysisId) {
    return res.status(400).json({
      success: false,
      error: {
        code: "GEMINI_REPAIR_RETRY_IDENTIFIERS_REQUIRED",
        message: "Repository ID and analysis ID are required.",
        details: null,
      },
    });
  }

  if (typeof filePath !== "string" || !filePath.trim()) {
    return res.status(400).json({
      success: false,
      error: {
        code: "GEMINI_REPAIR_RETRY_FILE_PATH_REQUIRED",
        message: "filePath is required.",
        details: null,
      },
    });
  }

  const safeFilePath = filePath.trim();
  let previousFailure = null;

  try {
    previousFailure = await getLatestRepositoryGeminiRepairFailure({
      repositoryId,
      analysisId,
      filePath: safeFilePath,
    });

    if (!previousFailure) {
      return res.status(409).json({
        success: false,
        error: {
          code: "GEMINI_REPAIR_RETRY_FAILURE_NOT_FOUND",
          message:
            "This file does not have a persisted failed Repair All attempt to retry.",
          details: {
            filePath: safeFilePath,
          },
        },
      });
    }

    const retryState = await getRepositoryGeminiRepairRetryState({
      repositoryId,
      analysisId,
      filePath: safeFilePath,
    });

    if (retryState.exhausted) {
      return res.status(409).json({
        success: false,
        error: {
          code: "GEMINI_REPAIR_RETRY_LIMIT_REACHED",
          message: `Automatic retry limit reached for this file (${retryState.attemptCount}/${retryState.maxRetries}). Keep the file unresolved for manual review instead of repeating blind Gemini generations.`,
          details: {
            filePath: safeFilePath,
            retryState,
          },
        },
      });
    }

    const latestRetryFailure = retryState.latestAttempt?.failure ?? null;
    const previousFailureFeedback = buildPreviousRepairFailureFeedback(
      latestRetryFailure || previousFailure,
    );

    const result = await repairRepositoryFileWithGemini({
      repositoryId,
      analysisId,
      filePath: safeFilePath,
      generateRepair: (args) =>
        generateGeminiFileRepair({
          ...args,
          repairFeedback: {
            previousFailedAttempt: previousFailureFeedback,
            activeValidationCorrection: args.repairFeedback ?? null,
          },
        }),
    });

    const downloadUrl = result.downloadReady
      ? fileDownloadUrl({
          repositoryId,
          analysisId,
          filePath: result.filePath,
        })
      : null;

    const publicRepair = {
      ...createUserFacingRepairResult(result),
      downloadUrl,
    };

    const updatedRetryState = await recordRepositoryGeminiRepairRetryAttempt({
      repositoryId,
      analysisId,
      filePath: safeFilePath,
      status: result.status === "applied" || result.status === "already_applied" ? "succeeded" : "completed-no-apply",
      repairStatus: result.status ?? null,
      changed: result.changed === true,
    });

    return res.status(200).json({
      success: true,
      message:
        result.status === "already_applied"
          ? "The previously failed file is already repaired."
          : result.status === "applied"
            ? "Failed file retry succeeded. Gemini generated, validated and applied a fresh repair."
            : "Retry completed, but no additional safe file change was required.",
      data: {
        filePath: result.filePath ?? safeFilePath,
        previousFailure,
        retryAttempt: updatedRetryState.latestAttempt,
        retryState: updatedRetryState,
        repair: publicRepair,
      },
    });
  } catch (error) {
    const retryFailure = buildDynamicRepairFailure({
      filePath: safeFilePath,
      error,
    });

    const updatedRetryState = await recordRepositoryGeminiRepairRetryAttempt({
      repositoryId,
      analysisId,
      filePath: safeFilePath,
      status: "failed",
      failure: retryFailure,
      repairStatus: null,
      changed: false,
    }).catch(() => null);

    error.details = {
      previousFailure,
      retryFailure,
      retryState: updatedRetryState,
      retryable: updatedRetryState ? !updatedRetryState.exhausted : true,
    };

    next(error);
  }
}

export async function startRepositoryRepairAllWithGeminiController(req, res, next) {
  try {
    const { repositoryId, analysisId } = req.params;

    if (!repositoryId || !analysisId) {
      return res.status(400).json({
        success: false,
        error: {
          code: "GEMINI_REPOSITORY_REPAIR_IDENTIFIERS_REQUIRED",
          message: "Repository ID and analysis ID are required.",
          details: null,
        },
      });
    }

    const job = await startRepositoryGeminiRepairJob({
      repositoryId,
      analysisId,
    });

    return res.status(202).json({
      success: true,
      message: "Repository-wide Gemini repair started.",
      data: createUserFacingRepairJob(job),
    });
  } catch (error) {
    next(error);
  }
}

export async function getRepositoryRepairAllWithGeminiStatusController(
  req,
  res,
  next,
) {
  try {
    const { repositoryId, analysisId, repairJobId } = req.params;

    const job = await getRepositoryGeminiRepairJob({
      repositoryId,
      analysisId,
      repairJobId,
    });

    return res.status(200).json({
      success: job.status !== "failed",
      message: job.message,
      data: createUserFacingRepairJob(job),
    });
  } catch (error) {
    next(error);
  }
}


function targetedValidationFeedback(validation) {
  const post = validation?.postRepair ?? null;
  return {
    source: "targeted-validation",
    scope: "targeted",
    targetFiles: post?.targetFiles ?? [],
    relatedTestFiles: post?.relatedTestFiles ?? [],
    summary: post?.summary ?? null,
    tasks: (post?.tasks ?? []).map((task) => ({
      id: task?.id ?? null,
      label: task?.label ?? null,
      outcome: task?.outcome ?? null,
      command: task?.command ?? null,
      exitCode: task?.exitCode ?? null,
      stdout: String(task?.stdout ?? "").slice(-12000),
      stderr: String(task?.stderr ?? "").slice(-12000),
      interpretation: task?.interpretation ?? null,
    })),
    requiredResolution: "Repair the current production source file using the remaining targeted test/compiler/runtime evidence. Do not modify repository tests unless the user explicitly selected a test file as the repair target.",
  };
}

export async function runTargetedFileValidationController(req, res, next) {
  try {
    const { repositoryId, analysisId } = req.params;
    const filePath = String(req.body?.filePath ?? "").trim();
    if (!repositoryId || !analysisId || !filePath) {
      return res.status(400).json({ success: false, error: { code: "TARGETED_VALIDATION_FILE_REQUIRED", message: "Repository ID, analysis ID and filePath are required.", details: null } });
    }
    const validation = await runRepositoryTargetedValidationPair({ repositoryId, analysisId, targetFiles: [filePath] });
    return res.status(200).json({
      success: true,
      message: validation?.postRepair?.summary?.allTestsPassed === true
        ? "Targeted validation passed for this repaired file."
        : "Targeted validation completed. Review the remaining evidence below.",
      data: { filePath, targetedValidation: validation },
    });
  } catch (error) { next(error); }
}

export async function repairRepositoryFileAgainWithGeminiController(req, res, next) {
  try {
    const { repositoryId, analysisId } = req.params;
    const filePath = String(req.body?.filePath ?? "").trim();
    if (!repositoryId || !analysisId || !filePath) {
      return res.status(400).json({ success: false, error: { code: "GEMINI_REPAIR_AGAIN_FILE_REQUIRED", message: "Repository ID, analysis ID and filePath are required.", details: null } });
    }

    const beforeRetryValidation = await runRepositoryTargetedValidationPair({ repositoryId, analysisId, targetFiles: [filePath] });
    const feedback = targetedValidationFeedback(beforeRetryValidation);
    const result = await repairRepositoryFileWithGemini({
      repositoryId,
      analysisId,
      filePath,
      allowPreviouslyAddressedIssues: true,
      generateRepair: (args) => generateGeminiFileRepair({
        ...args,
        repairFeedback: {
          ...(args?.repairFeedback && typeof args.repairFeedback === "object" ? args.repairFeedback : {}),
          previousTargetedValidation: feedback,
          repairAttemptMode: "evidence-guided-repair-again",
        },
      }),
    });

    const downloadUrl = result.downloadReady ? fileDownloadUrl({ repositoryId, analysisId, filePath: result.filePath }) : null;
    return res.status(200).json({
      success: true,
      message: result.status === "applied"
        ? "Evidence-guided Repair Again completed and targeted validation was applied as the safety gate."
        : "Repair Again completed without an additional safe source change.",
      data: { filePath: result.filePath ?? filePath, previousTargetedValidation: beforeRetryValidation, repair: { ...createUserFacingRepairResult(result), downloadUrl } },
    });
  } catch (error) { next(error); }
}
