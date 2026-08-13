import {
  repairAcceptedRepositoryIssue,
  repairAcceptedRepositoryFile,
  repairEntireRepository,
} from "../services/repositorySafeRepairService.js";


/*
 * =========================================================
 * REPAIR ONE SPECIFIC ACCEPTED ISSUE
 * =========================================================
 *
 * POST
 *
 * /api/repositories/:repositoryId
 * /analyses/:analysisId
 * /issues/:issueId/repair
 */

export async function repairAcceptedRepositoryIssueController(
  req,
  res,
  next,
) {
  try {
    const {
      repositoryId,
      analysisId,
      issueId,
    } = req.params;


    /*
     * =====================================================
     * BASIC PARAM VALIDATION
     * =====================================================
     */

    if (
      !repositoryId ||
      !analysisId ||
      !issueId
    ) {
      return res
        .status(400)
        .json({
          success:
            false,

          error: {
            code:
              "REPAIR_IDENTIFIERS_REQUIRED",

            message:
              "Repository ID, analysis ID and issue ID are required.",

            details:
              null,
          },
        });
    }


    /*
     * =====================================================
     * SAFE REPAIR SERVICE
     * =====================================================
     *
     * Service khud verify karegi:
     *
     * - issue accepted hai
     * - analysis ka actual issue hai
     * - autoFixable true hai
     * - repairConflict false hai
     * - file allowlisted hai
     * - evidence exact match karti hai
     * - syntax valid hai
     * - backup create hua
     * - failure par rollback
     */

    const result =
      await repairAcceptedRepositoryIssue({
        repositoryId,
        analysisId,
        issueId,
      });


    /*
     * =====================================================
     * SUCCESS
     * =====================================================
     */

    return res
      .status(200)
      .json({
        success:
          true,

        message:
          result.status ===
          "already_applied"
            ? "Issue repair was already applied."
            : "Accepted issue repaired successfully.",

        data:
          result,
      });
  } catch (error) {
    /*
     * Central Express error middleware
     * final response handle karega.
     */
    next(error);
  }
}


/*
 * =========================================================
 * FIX THIS FILE
 * =========================================================
 *
 * POST
 *
 * /api/repositories/:repositoryId
 * /analyses/:analysisId
 * /repair/file
 *
 * BODY:
 *
 * {
 *   "filePath": "src/components/UserSearch.js"
 * }
 */

export async function repairAcceptedRepositoryFileController(
  req,
  res,
  next,
) {
  try {
    const {
      repositoryId,
      analysisId,
    } = req.params;


    const {
      filePath,
    } = req.body ?? {};


    /*
     * =====================================================
     * PARAM VALIDATION
     * =====================================================
     */

    if (
      !repositoryId ||
      !analysisId
    ) {
      return res
        .status(400)
        .json({
          success:
            false,

          error: {
            code:
              "FILE_REPAIR_IDENTIFIERS_REQUIRED",

            message:
              "Repository ID and analysis ID are required.",

            details:
              null,
          },
        });
    }


    /*
     * Frontend arbitrary repair object nahi bhejega.
     *
     * Sirf filePath.
     *
     * Actual issues backend persisted analysis +
     * accepted decisions se resolve karega.
     */

    if (
      typeof filePath !==
        "string" ||
      !filePath.trim()
    ) {
      return res
        .status(400)
        .json({
          success:
            false,

          error: {
            code:
              "FILE_PATH_REQUIRED",

            message:
              "filePath is required.",

            details:
              null,
          },
        });
    }


    /*
     * =====================================================
     * FILE SAFE REPAIR
     * =====================================================
     */

    const result =
      await repairAcceptedRepositoryFile({
        repositoryId,
        analysisId,

        filePath:
          filePath.trim(),

        /*
         * Clicking Repair This File is direct consent
         * for every backend-verified safe issue in it.
         */
        repairAllEligible:
          true,
      });


    /*
     * =====================================================
     * SUCCESS RESPONSE
     * =====================================================
     */

    let message;


    if (
      result.status ===
      "nothing_applied"
    ) {
      message =
        "No additional safe repairs were applied to this file.";
    } else if (
      result.appliedIssueCount ===
      1
    ) {
      message =
        "1 safe issue repaired successfully in this file.";
    } else {
      message =
        `${result.appliedIssueCount} safe issues repaired successfully in this file.`;
    }


    const downloadUrl =
      result.changed === true ||
      result.alreadyAppliedCount > 0
        ? `/api/repositories/${encodeURIComponent(
            repositoryId,
          )}/analyses/${encodeURIComponent(
            analysisId,
          )}/download/file?filePath=${encodeURIComponent(
            result.filePath,
          )}`
        : null;

    return res
      .status(200)
      .json({
        success:
          true,

        message,

        data: {
          ...result,
          downloadUrl,
        },
      });
  } catch (error) {
    next(error);
  }
}

/*
 * =========================================================
 * REPAIR ENTIRE REPOSITORY
 * =========================================================
 *
 * POST
 * /api/repositories/:repositoryId/analyses/:analysisId/repair/all
 */
export async function repairEntireRepositoryController(
  req,
  res,
  next,
) {
  try {
    const {
      repositoryId,
      analysisId,
    } = req.params;

    if (
      !repositoryId ||
      !analysisId
    ) {
      return res
        .status(400)
        .json({
          success: false,
          error: {
            code:
              "REPOSITORY_REPAIR_IDENTIFIERS_REQUIRED",
            message:
              "Repository ID and analysis ID are required.",
            details:
              null,
          },
        });
    }

    const result =
      await repairEntireRepository({
        repositoryId,
        analysisId,
      });

    const downloadUrl =
      result.downloadReady
        ? `/api/repositories/${encodeURIComponent(
            repositoryId,
          )}/analyses/${encodeURIComponent(
            analysisId,
          )}/download`
        : null;

    return res
      .status(200)
      .json({
        success:
          result.status !== "failed",
        message:
          result.status === "completed"
            ? "All eligible repository repairs completed successfully."
            : result.status === "completed_with_warnings"
              ? "Repository repair completed with some file-level failures."
              : result.status === "nothing_applied"
                ? "No eligible automatic repairs were available."
                : "Repository repair did not complete successfully.",
        data: {
          ...result,
          downloadUrl,
        },
      });
  } catch (error) {
    next(error);
  }
}
