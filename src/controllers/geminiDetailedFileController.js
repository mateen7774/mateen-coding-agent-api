import {
  getRepositoryMetadata,
  validateRepositoryId,
} from "../services/repositoryMetadataService.js";

import { buildSingleFileContext } from "../services/repositoryFileContextService.js";

import { analyseFileWithGemini } from "../services/geminiDetailedFileAgent.js";

import { AppError } from "../utils/AppError.js";
import {
  scheduleGeminiRequest,
} from "./geminiRequestScheduler.js";


export async function analyseDetailedRepositoryFileController(
  req,
  res,
  next,
) {
  const { repositoryId } =
    req.params;

  try {
    /*
     * Repository ID validate.
     */
    validateRepositoryId(
      repositoryId,
    );

    /*
     * Example:
     *
     * ?file=src/app.js
     */
    const requestedFilePath =
      req.query.file?.trim();

    if (!requestedFilePath) {
      throw new AppError(
        'File path is required. Use "?file=...".',
        400,
        "FILE_PATH_REQUIRED",
      );
    }

    /*
     * Repository scan/project metadata.
     */
    const metadata =
      await getRepositoryMetadata(
        repositoryId,
      );

    /*
     * Selected file ka:
     *
     * - complete content
     * - chunks
     * - related files
     * - project information
     *
     * prepare hoga.
     */
    const fileContext =
      await buildSingleFileContext({
        repositoryId,
        metadata,
        filePath:
          requestedFilePath,
      });

    /*
     * Gemini:
     *
     * Chunk 1
     * Chunk 2
     * Chunk 3...
     *
     * sab sequentially analyse karega.
     */
    const analysisResult =
      await analyseFileWithGemini({
        fileContext,
      });

    /*
     * IMPORTANT:
     *
     * User-facing response mein:
     *
     * provider
     * model
     * Gemini
     *
     * show nahi karenge.
     *
     * Internal service mein wo data
     * available rahega evaluation ke liye.
     */
    res.status(200).json({
      success: true,

      message:
        "File analysis completed successfully.",

      data: {
        repositoryId,

        status:
          "FILE_ANALYSIS_COMPLETED",

        file: {
          filePath:
            analysisResult.filePath,

          category:
            analysisResult.fileCategory,

          language:
            analysisResult.language,

          chunkCount:
            analysisResult.chunkCount,

          issueCount:
            analysisResult.findingCount,

          issues:
            analysisResult.findings.map(
              (finding) => ({
                issueId:
                  finding.id,

                filePath:
                  finding.filePath,

                lineStart:
                  finding.lineStart,

                lineEnd:
                  finding.lineEnd,

                category:
                  finding.category,

                severity:
                  finding.severity,

                title:
                  finding.title,

                description:
                  finding.description,

                evidence:
                  finding.evidence,

                suggestedFix:
                  finding.suggestedFix,

                replacementCode:
                  finding.replacementCode,

                confidence:
                  finding.confidence,

                autoFixable:
                  finding.autoFixable,

                status:
                  finding.reviewStatus,
              }),
            ),
        },

        /*
         * Development/evaluation metrics.
         *
         * Final frontend normal user ko
         * ye section show karna zaroori nahi.
         */
        metrics: {
          executionTimeMs:
            analysisResult
              .executionTimeMs,

          rawIssueCount:
            analysisResult
              .rawFindingCount,

          duplicateIssueCount:
            analysisResult
              .duplicateFindingCount,

          discardedIssueCount:
            analysisResult
              .discardedFindingCount,

          inputTokens:
            analysisResult
              .usage
              .inputTokens,

          outputTokens:
            analysisResult
              .usage
              .outputTokens,

          thinkingTokens:
            analysisResult
              .usage
              .thinkingTokens,

          totalTokens:
            analysisResult
              .usage
              .totalTokens,
        },
      },
    });
  } catch (error) {
    next(error);
  }
}