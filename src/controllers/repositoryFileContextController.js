import {
  getRepositoryMetadata,
  validateRepositoryId,
} from "../services/repositoryMetadataService.js";

import { buildSingleFileContext } from "../services/repositoryFileContextService.js";

import { AppError } from "../utils/AppError.js";

export async function previewRepositoryFileContextController(
  req,
  res,
  next,
) {
  const { repositoryId } = req.params;

  try {
    validateRepositoryId(
      repositoryId,
    );

    const requestedFilePath =
      req.query.file?.trim();

    if (!requestedFilePath) {
      throw new AppError(
        'File path is required. Use query parameter "?file=...".',
        400,
        "FILE_PATH_REQUIRED",
      );
    }

    const metadata =
      await getRepositoryMetadata(
        repositoryId,
      );

    const context =
      await buildSingleFileContext({
        repositoryId,
        metadata,
        filePath:
          requestedFilePath,
      });

    res.status(200).json({
      success: true,

      message:
        "Repository file context prepared successfully.",

      data: {
        repositoryId,

        status:
          "FILE_CONTEXT_READY",

        context: {
          project:
            context.project,

          targetFile: {
            filePath:
              context.targetFile
                .filePath,

            category:
              context.targetFile
                .category,

            language:
              context.targetFile
                .language,

            sizeBytes:
              context.targetFile
                .sizeBytes,

            truncated:
              context.targetFile
                .truncated,

            originalCharacterCount:
              context.targetFile
                .originalCharacterCount,

            includedCharacterCount:
              context.targetFile
                .includedCharacterCount,

            /*
             * Large file ab multiple chunks
             * mein return hogi.
             */
            chunkCount:
              context.targetFile
                .chunkCount,

            chunks:
              context.targetFile
                .chunks,
          },

          relatedFiles:
            context.relatedFiles.map(
              (file) => ({
                filePath:
                  file.filePath,

                category:
                  file.category,

                language:
                  file.language,

                truncated:
                  file.truncated,

                content:
                  file.content,
              }),
            ),

          contextMetadata:
            context.contextMetadata,
        },
      },
    });
  } catch (error) {
    next(error);
  }
}