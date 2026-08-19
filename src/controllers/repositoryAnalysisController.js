import { analyseWithGemini } from "../services/geminiEngineeringAgent.js";

import { saveAnalysisResult } from "../services/analysisResultService.js";
import { buildRepositoryContext } from "../services/repositoryContextService.js";

import {
  getRepositoryMetadata,
  updateRepositoryMetadata,
  validateRepositoryId,
} from "../services/repositoryMetadataService.js";


/*
 * =========================================================
 * GEMINI ENGINEERING ANALYSIS
 * =========================================================
 */

export async function analyseRepositoryWithGeminiController(
  req,
  res,
  next,
) {
  const { repositoryId } =
    req.params;

  let analysisStarted =
    false;

  try {
    /*
     * Repository ID validate.
     */
    validateRepositoryId(
      repositoryId,
    );

    /*
     * Existing repository metadata.
     */
    const metadata =
      await getRepositoryMetadata(
        repositoryId,
      );

    /*
     * Duplicate request protection.
     */
    if (
      metadata.geminiEngineeringAnalysis
        ?.status === "running"
    ) {
      return res.status(409).json({
        success: false,

        error: {
          code:
            "GEMINI_ENGINEERING_ANALYSIS_ALREADY_RUNNING",

          message:
            "Engineering analysis is already running.",
        },
      });
    }

    /*
     * Analysis start.
     */
    await updateRepositoryMetadata(
      repositoryId,
      {
        status:
          "GEMINI_ENGINEERING_ANALYSIS_RUNNING",

        nextStage:
          "GEMINI_ENGINEERING_ANALYSIS",

        geminiError:
          null,

        geminiEngineeringAnalysis: {
          status:
            "running",

          startedAt:
            new Date().toISOString(),
        },
      },
    );

    analysisStarted =
      true;

    /*
     * Repository context Gemini ke liye.
     */
    const context =
      await buildRepositoryContext({
        repositoryId,
        metadata,
      });

    /*
     * Gemini Engineering Review.
     */
    const result =
      await analyseWithGemini({
        context,
      });

    /*
     * Raw/internal result save.
     */
    await saveAnalysisResult({
      repositoryId,

      provider:
        "gemini-engineering",

      result,
    });

    /*
     * Engineering analysis complete.
     */
    await updateRepositoryMetadata(
      repositoryId,
      {
        status:
          "GEMINI_ENGINEERING_ANALYSIS_COMPLETED",

        /*
         * Claude nahi.
         *
         * Next Gemini ka dedicated
         * security pass hoga.
         */
        nextStage:
          "GEMINI_SECURITY_ANALYSIS",

        geminiError:
          null,

        geminiEngineeringAnalysis: {
          status:
            "completed",

          model:
            result.model,

          findingCount:
            result.findingCount,

          executionTimeMs:
            result.executionTimeMs,

          completedAt:
            new Date().toISOString(),
        },
      },
    );

    res.status(200).json({
      success:
        true,

      message:
        "Engineering analysis completed successfully.",

      data: {
        repositoryId,

        status:
          "GEMINI_ENGINEERING_ANALYSIS_COMPLETED",

        nextStage:
          "GEMINI_SECURITY_ANALYSIS",

        /*
         * Filhaal Postman testing ke liye.
         *
         * Final frontend mein provider/model
         * hide karenge.
         */
        result,
      },
    });
  } catch (error) {
    /*
     * Sirf tab FAILED set karein
     * jab actual analysis start hui thi.
     */
    if (
      analysisStarted
    ) {
      try {
        await updateRepositoryMetadata(
          repositoryId,
          {
            status:
              "GEMINI_ENGINEERING_ANALYSIS_FAILED",

            nextStage:
              "GEMINI_ENGINEERING_ANALYSIS",

            geminiEngineeringAnalysis: {
              status:
                "failed",

              failedAt:
                new Date().toISOString(),
            },

            geminiError: {
              code:
                error.code ??
                "GEMINI_ENGINEERING_ANALYSIS_ERROR",

              message:
                error.message,
            },
          },
        );
      } catch {
        // Original error preserve hoga.
      }
    }

    next(error);
  }
}