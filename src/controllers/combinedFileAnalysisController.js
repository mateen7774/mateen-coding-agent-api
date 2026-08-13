import {
  getRepositoryMetadata,
} from "../services/repositoryMetadataService.js";

import {
buildSingleFileContext,
} from "../services/repositoryFileContextService.js";

import {
  analyseCombinedFile,
} from "../services/combinedFileAnalysisService.js";

import { AppError } from "../utils/AppError.js";


export async function analyseCombinedRepositoryFileController(
  req,
  res,
  next,
) {
  try {
    const {
      repositoryId,
    } = req.params;

    const filePath =
      req.query.file;


    /*
     * Repository ID required.
     */
    if (
      !repositoryId ||
      typeof repositoryId !==
        "string"
    ) {
      throw new AppError(
        "Repository ID is required.",
        400,
        "REPOSITORY_ID_REQUIRED",
      );
    }


    /*
     * File path required.
     */
    if (
      !filePath ||
      typeof filePath !==
        "string"
    ) {
      throw new AppError(
        "File query parameter is required.",
        400,
        "ANALYSIS_FILE_REQUIRED",
      );
    }


    /*
     * Repository metadata load.
     */
    const metadata =
      await getRepositoryMetadata(
        repositoryId,
      );


    if (!metadata) {
      throw new AppError(
        "Repository metadata was not found.",
        404,
        "REPOSITORY_METADATA_NOT_FOUND",
        {
          repositoryId,
        },
      );
    }


    /*
     * Selected file ka:
     *
     * - full target content
     * - chunks
     * - line numbers
     * - related files
     *
     * prepare hoga.
     */
    const fileContext =
      await buildSingleFileContext({
        repositoryId,
        metadata,
        filePath,
      });


    /*
     * =====================================================
     * GEMINI ENGINEERING + SECURITY
     * =====================================================
     *
     * combinedFileAnalysisService:
     *
     * Engineering
     *      +
     * Security
     *      ↓
     * Merge
     *      ↓
     * Deduplicate
     */
    const result =
      await analyseCombinedFile({
        fileContext,
      });


    /*
     * User-facing response.
     *
     * Provider/model information expose
     * nahi kar rahe.
     */
    return res.status(200).json({
      success:
        true,

      message:
        "Combined file analysis completed successfully.",

      data: {
        repositoryId,

        status:
          "COMBINED_FILE_ANALYSIS_COMPLETED",

        file: {
          filePath:
            result.filePath,

          category:
            result.fileCategory,

          language:
            result.language,

          chunkCount:
            result.chunkCount,


          /*
           * Final UNIQUE issues.
           */
          issueCount:
            result.issueCount,

          engineeringIssueCount:
            result.engineeringIssueCount,

          securityIssueCount:
            result.securityIssueCount,

          autoFixableCount:
            result.autoFixableCount,

          repairConflictCount:
            result.repairConflictCount,

          severityCounts:
            result.severityCounts,


          /*
           * Ye main frontend data hoga.
           */
          issues:
            result.findings,
        },


        /*
         * Development/dissertation metrics.
         *
         * User-facing frontend mein baad mein
         * hide kar sakte hain.
         */
        metrics:
          result.metrics,
      },
    });
  } catch (error) {
    next(error);
  }
}