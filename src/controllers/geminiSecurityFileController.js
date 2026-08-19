import {
  getRepositoryMetadata,
  validateRepositoryId,
} from "../services/repositoryMetadataService.js";

import {
  buildSingleFileContext,
} from "../services/repositoryFileContextService.js";

import {
  analyseFileSecurityWithGemini,
} from "../services/geminiSecurityFileAgent.js";

import { AppError } from "../utils/AppError.js";


export async function analyseRepositoryFileSecurityController(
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
     * ?file=src/authController.js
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
     * Repository metadata load.
     */
    const metadata =
      await getRepositoryMetadata(
        repositoryId,
      );

    /*
     * Selected file ka complete context:
     *
     * - full target file
     * - chunks
     * - original line numbers
     * - related files
     * - project/language information
     */
    const fileContext =
      await buildSingleFileContext({
        repositoryId,
        metadata,
        filePath:
          requestedFilePath,
      });

    /*
     * Gemini dedicated security review.
     */
    const securityResult =
      await analyseFileSecurityWithGemini({
        fileContext,
      });

    /*
     * User-facing response.
     *
     * Provider/model intentionally hide.
     */
    res.status(200).json({
      success: true,

      message:
        "File security analysis completed successfully.",

      data: {
        repositoryId,

        status:
          "FILE_SECURITY_ANALYSIS_COMPLETED",

        file: {
          filePath:
            securityResult.filePath,

          category:
            securityResult.fileCategory,

          language:
            securityResult.language,

          chunkCount:
            securityResult.chunkCount,

          securityIssueCount:
            securityResult.findingCount,

          securityIssues:
            securityResult.findings.map(
              (finding) => ({
                issueId:
                  finding.id,

                analysisType:
                  "security",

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

                attackScenario:
                  finding.attackScenario,

                evidence:
                  finding.evidence,

                suggestedFix:
                  finding.recommendation,

                replacementCode:
                  finding.replacementCode,

                cwe:
                  finding.cwe,

                owaspCategory:
                  finding.owaspCategory,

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
         * Dissertation/internal metrics.
         * Final normal UI mein hide kar sakte hain.
         */
        metrics: {
          executionTimeMs:
            securityResult
              .executionTimeMs,

          rawIssueCount:
            securityResult
              .rawFindingCount,

          duplicateIssueCount:
            securityResult
              .duplicateFindingCount,

          discardedIssueCount:
            securityResult
              .discardedFindingCount,

          inputTokens:
            securityResult
              .usage
              .inputTokens,

          outputTokens:
            securityResult
              .usage
              .outputTokens,

          thinkingTokens:
            securityResult
              .usage
              .thinkingTokens,

          totalTokens:
            securityResult
              .usage
              .totalTokens,
        },
      },
    });
  } catch (error) {
    next(error);
  }
}