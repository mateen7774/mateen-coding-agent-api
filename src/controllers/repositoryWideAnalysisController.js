import {
  getRepositoryMetadata,
} from "../services/repositoryMetadataService.js";

import {
  analyseRepositoryWide,
} from "../services/repositoryWideAnalysisService.js";

import {
  createRepositoryAnalysisJob,
  getRepositoryAnalysisJob,
  completeRepositoryAnalysisJob,
  failRepositoryAnalysisJob,
  updateRepositoryAnalysisProgress,
} from "../services/repositoryAnalysisJobStore.js";


import {
  saveCompletedRepositoryAnalysis,
  getPersistedRepositoryAnalysis,
} from "../services/repositoryAnalysisPersistenceService.js";

/*
 * Process-local guard for additive restart recovery.
 * A recovered active job is scheduled only once in the new process.
 */
const resumedRecoveredAnalysisIds =
  new Set();

/*
 * =========================================================
 * RUN REPOSITORY ANALYSIS JOB
 * =========================================================
 */

async function runRepositoryAnalysisJob({
  analysisId,
  repositoryId,
  metadata,
}) {
  try {
    /*
     * Initial progress.
     */
    updateRepositoryAnalysisProgress(
      analysisId,
      {
        progress: 2,

        stage:
          "starting",

        message:
          "Starting repository analysis.",

        processedFiles:
          0,

        currentFile:
          null,
      },
    );

    /*
     * =====================================================
     * ACTUAL ANALYSIS SERVICE
     * =====================================================
     */
    const result =
      await analyseRepositoryWide({
        repositoryId,
        metadata,
        analysisId,
      });

    /*
     * =====================================================
     * SAVE COMPLETED ANALYSIS PERMANENTLY
     * =====================================================
     *
     * Pehle disk par save karenge.
     *
     * Is se:
     * - nodemon restart
     * - server restart
     * - RAM clear
     *
     * hone ke baad bhi Accept Fix
     * analysis result find kar sakega.
     */
    await saveCompletedRepositoryAnalysis({
      repositoryId,
      analysisId,
      result,
    });

    /*
     * =====================================================
     * COMPLETE LIVE ANALYSIS JOB
     * =====================================================
     *
     * Persistence successful hone ke baad
     * in-memory job ko completed mark karo.
     */
    completeRepositoryAnalysisJob(
      analysisId,
      result,
    );
  } catch (error) {
    console.error(
      "[Repository Wide Analysis Failed]",
      {
        analysisId,

        repositoryId,

        code:
          typeof error?.code ===
          "string"
            ? error.code
            : null,

        message:
          error?.message,
      },
    );

    failRepositoryAnalysisJob(
      analysisId,
      error,
    );
  }
}

/*
 * =========================================================
 * START REPOSITORY ANALYSIS
 * =========================================================
 *
 * POST
 *
 * /api/repositories/:repositoryId/analyse
 */

export async function startRepositoryWideAnalysisController(
  req,
  res,
  next,
) {
  try {
    const {
      repositoryId,
    } =
      req.params;


    /*
     * =====================================================
     * REPOSITORY ID
     * =====================================================
     */

    if (
      !repositoryId ||
      typeof repositoryId !==
      "string"
    ) {
      return res
        .status(400)
        .json({
          success:
            false,

          message:
            "Repository ID is required.",

          code:
            "REPOSITORY_ID_REQUIRED",
        });
    }


    /*
     * =====================================================
     * LOAD REPOSITORY METADATA
     * =====================================================
     */

    const metadata =
      await getRepositoryMetadata(
        repositoryId,
      );


    if (!metadata) {
      return res
        .status(404)
        .json({
          success:
            false,

          message:
            "Repository was not found.",

          code:
            "REPOSITORY_NOT_FOUND",
        });
    }


    /*
     * =====================================================
     * VERIFY SCAN
     * =====================================================
     */

    if (
      !metadata.scan ||
      !Array.isArray(
        metadata.scan
          .analysisFiles,
      )
    ) {
      return res
        .status(400)
        .json({
          success:
            false,

          message:
            "Repository has not been prepared for analysis.",

          code:
            "REPOSITORY_SCAN_NOT_READY",
        });
    }


    /*
     * =====================================================
     * CREATE ANALYSIS JOB
     * =====================================================
     */

    const job =
      createRepositoryAnalysisJob({
        repositoryId,
      });


    /*
     * =====================================================
     * START ANALYSIS ASYNCHRONOUSLY
     * =====================================================
     *
     * Request ko Gemini analysis complete hone tak
     * hold nahi karenge.
     *
     * Frontend ko analysisId immediately milega.
     */

    setImmediate(() => {
      runRepositoryAnalysisJob({
        analysisId:
          job.analysisId,

        repositoryId,

        metadata,
      });
    });


    /*
     * =====================================================
     * RETURN ANALYSIS ID
     * =====================================================
     */

    return res
      .status(202)
      .json({
        success:
          true,

        message:
          "Repository analysis started.",

        data: {
          repositoryId,

          analysisId:
            job.analysisId,

          status:
            "queued",

          stage:
            "queued",

          progress:
            0,

          message:
            "Repository analysis queued.",

          statusUrl:
            `/api/repositories/${repositoryId}/analyse/status/${job.analysisId}`,
        },
      });
  } catch (error) {
    next(
      error,
    );
  }
}


/*
 * =========================================================
 * SANITISE USER-FACING ANALYSIS RESULT
 * =========================================================
 *
 * Internal:
 *
 * concurrency
 * token usage
 *
 * frontend par expose nahi karte.
 */

function createUserFacingResult(
  result,
) {
  if (!result) {
    return null;
  }


  const {
    analysisConcurrency,
    ...publicResult
  } =
    result;


  const overall = {
    ...publicResult.overall,
  };


  /*
   * Token usage dissertation/backend metric hai.
   */
  if (
    Object.hasOwn(
      overall,
      "usage",
    )
  ) {
    delete overall.usage;
  }


  const files =
    Array.isArray(publicResult.files)
      ? publicResult.files.map((file) => {
          const {
            internalMetrics,
            ...publicFile
          } = file ?? {};

          return publicFile;
        })
      : publicResult.files;

  return {
    ...publicResult,

    overall,

    files,
  };
}


/*
 * =========================================================
 * GET ANALYSIS STATUS
 * =========================================================
 *
 * GET
 *
 * /api/repositories/:repositoryId/analyse/status/:analysisId
 */

export async function getRepositoryWideAnalysisStatusController(
  req,
  res,
  next,
) {
  try {
    const {
      repositoryId,
      analysisId,
    } =
      req.params;


    /*
     * =====================================================
     * REQUIRED IDS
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

          message:
            "Repository ID and analysis ID are required.",

          code:
            "ANALYSIS_STATUS_IDENTIFIERS_REQUIRED",
        });
    }


    /*
     * =====================================================
     * GET JOB
     * =====================================================
     */

    let job =
      getRepositoryAnalysisJob(
        analysisId,
      );

    /*
     * ADDITIVE RESTART RECOVERY
     * -------------------------
     * Existing job Map is still primary. If this job was recovered from
     * its small active snapshot after a backend/watch restart, restart the
     * analysis with the SAME analysisId so the frontend can keep polling.
     */
    if (
      job?._recoveredFromDisk === true &&
      ["queued", "processing"].includes(job.status) &&
      !resumedRecoveredAnalysisIds.has(analysisId)
    ) {
      resumedRecoveredAnalysisIds.add(analysisId);

      const recoveryMetadata =
        await getRepositoryMetadata(repositoryId);

      updateRepositoryAnalysisProgress(
        analysisId,
        {
          progress:
            Math.max(2, Number(job.progress) || 0),
          stage:
            "resuming",
          message:
            "Resuming repository analysis after backend restart.",
          totalFiles:
            job.totalFiles,
          processedFiles:
            0,
          currentFile:
            null,
        },
      );

      setImmediate(() => {
        runRepositoryAnalysisJob({
          analysisId,
          repositoryId,
          metadata:
            recoveryMetadata,
        });
      });

      job =
        getRepositoryAnalysisJob(
          analysisId,
        );
    }


    if (!job) {
      /*
       * Server/nodemon restart ke baad live job store empty
       * ho sakta hai. Completed persisted result ko final
       * 100% status ke taur par return karo.
       */
      const persisted =
        await getPersistedRepositoryAnalysis({
          repositoryId,
          analysisId,
        });

      if (persisted?.result) {
        return res
          .status(200)
          .json({
            success:
              true,
            data: {
              repositoryId,
              analysisId,
              status:
                "completed",
              stage:
                "completed",
              progress:
                100,
              message:
                "Repository analysis completed.",
              result:
                createUserFacingResult(
                  persisted.result,
                ),
            },
          });
      }

      return res
        .status(404)
        .json({
          success:
            false,

          message:
            "Repository analysis job was not found.",

          code:
            "REPOSITORY_ANALYSIS_JOB_NOT_FOUND",
        });
    }


    /*
     * =====================================================
     * REPOSITORY OWNERSHIP
     * =====================================================
     *
     * analysisId doosri repository ke saath
     * use nahi ho sakta.
     */

    if (
      job.repositoryId !==
      repositoryId
    ) {
      return res
        .status(404)
        .json({
          success:
            false,

          message:
            "Repository analysis job was not found.",

          code:
            "REPOSITORY_ANALYSIS_JOB_NOT_FOUND",
        });
    }


    /*
     * =====================================================
     * COMMON STATUS DATA
     * =====================================================
     */

    const responseData = {
      repositoryId,

      analysisId,

      status:
        job.status,

      stage:
        job.stage,

      progress:
        job.progress,

      message:
        job.message,

      totalFiles:
        job.totalFiles,

      processedFiles:
        job.processedFiles,

      currentFile:
        job.currentFile,

      createdAt:
        job.createdAt,

      updatedAt:
        job.updatedAt,
    };


    /*
     * =====================================================
     * COMPLETED
     * =====================================================
     */

    if (
      job.status ===
      "completed"
    ) {
      return res
        .status(200)
        .json({
          success:
            true,

          message:
            "Repository analysis completed.",

          data: {
            ...responseData,

            progress:
              100,

            completedAt:
              job.completedAt,

            result:
              createUserFacingResult(
                job.result,
              ),
          },
        });
    }


    /*
     * =====================================================
     * FAILED
     * =====================================================
     */

    if (
      job.status ===
      "failed"
    ) {
      return res
        .status(200)
        .json({
          success:
            false,

          message:
            job.error
              ?.message ??
            "Repository analysis failed.",

          data: {
            ...responseData,

            completedAt:
              job.completedAt,

            error:
              job.error,
          },
        });
    }


    /*
     * =====================================================
     * QUEUED / RUNNING
     * =====================================================
     */

    return res
      .status(200)
      .json({
        success:
          true,

        message:
          job.message,

        data:
          responseData,
      });
  } catch (error) {
    next(
      error,
    );
  }
}