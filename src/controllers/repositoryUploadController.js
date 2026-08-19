import path from "node:path";
import { rm } from "node:fs/promises";

import { storagePaths } from "../config/storagePaths.js";

import { extractRepository } from "../services/repositoryExtractionService.js";
import { scanRepository } from "../services/repositoryScanService.js";
import { detectRepositoryProjects } from "../services/projectDetectionService.js";
import {
  listActiveRepositoriesForUser,
  markRepositoryStoragePurged,
  saveRepositoryMetadata,
} from "../services/repositoryMetadataService.js";
import { deleteRepositoryStorage } from "../services/repositoryStorageCleanupService.js";
import { isMongoPersistenceEnabled } from "../services/mongoPersistenceService.js";

import { AppError } from "../utils/AppError.js";
import { hasValidZipSignature } from "../utils/zipSignature.js";
import { createExecutionTimer } from "../utils/executionTimer.js";

function formatBytes(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export async function uploadRepositoryController(
  req,
  res,
  next,
) {
  if (!req.file) {
    next(
      new AppError(
        'Repository ZIP is required in the "repository" field.',
        400,
        "REPOSITORY_FILE_REQUIRED",
      ),
    );

    return;
  }

  const repositoryId = req.repositoryId;
  const executionTimer = createExecutionTimer();

  const workspacePath = path.join(
    storagePaths.workspaces,
    repositoryId,
  );

  try {
    /*
     * Step 1:
     * File extension ke saath real ZIP signature bhi verify karo.
     */
    const validZip = await executionTimer.measure(
      "zipValidationMs",
      () => hasValidZipSignature(
        req.file.path,
      ),
    );

    if (!validZip) {
      throw new AppError(
        "The uploaded file is not a valid ZIP archive.",
        400,
        "INVALID_ZIP_SIGNATURE",
      );
    }

    /*
     * Step 2:
     * Repository ko temporary workspace mein securely extract karo.
     */
    const extractionResult = await executionTimer.measure(
      "secureExtractionMs",
      () => extractRepository({
        repositoryId,
        zipFilePath: req.file.path,
      }),
    );

    /*
     * Step 3:
     * Source, test, config, docs aur supported text files scan karo.
     */
    const scanResult = await executionTimer.measure(
      "repositoryScanMs",
      () => scanRepository({
        repositoryId,
      }),
    );

    if (
      scanResult.statistics.analysisFileCount === 0
    ) {
      throw new AppError(
        "No supported or readable repository files were found.",
        400,
        "NO_SUPPORTED_REPOSITORY_FILES",
      );
    }

    /*
     * ZIP ke andar ek wrapper folder ho sakta hai:
     *
     * repository.zip
     * └── repository/
     *     ├── src/
     *     └── package.json
     *
     * Scanner ka projectRoot actual repository root batata hai.
     */
    const repositoryRootPath = path.join(
      workspacePath,
      scanResult.projectRoot === "."
        ? ""
        : scanResult.projectRoot,
    );

    /*
     * Step 4:
     * User se language select karwaye baghair project auto-detect karo.
     */
    const projectDetection =
      await executionTimer.measure(
        "projectDetectionMs",
        () => detectRepositoryProjects({
          repositoryRootPath,
          analysisFiles: scanResult.analysisFiles,
        }),
      );

    /*
     * A user keeps only one physical repository workspace at a time.
     * We first remember which older workspaces belong to this user, but we do
     * not delete them until the new repository metadata has been persisted.
     * This prevents a MongoDB write failure from destroying the last usable
     * repository workspace.
     */
    const ownerUserId = req.auth?.user?.id ?? null;
    const previousRepositories = ownerUserId
      ? await listActiveRepositoriesForUser(ownerUserId)
      : [];

    /*
     * Step 5:
     * Structured repository metadata is persisted in MongoDB when configured.
     * The extracted source code remains temporary filesystem data because
     * Gemini analysis/repair/test tooling needs real files while the current
     * repository is active.
     */
    const now = new Date().toISOString();

    const repositoryMetadata = {
      schemaVersion: 1,

      repositoryId,

      ownerUserId: req.auth?.user?.id ?? null,
      ownerEmail: req.auth?.user?.email ?? null,
      isActive: true,
      storageStatus: "ACTIVE",
      filesPurgedAt: null,

      originalName: req.file.originalname,

      uploadedSizeBytes: req.file.size,

      formattedUploadedSize: formatBytes(
        req.file.size,
      ),

      status: "PROJECT_DETECTED",

      nextStage: "REPOSITORY_CONTEXT_PREPARATION",

      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,

      extraction: extractionResult,

      scan: scanResult,

      projectDetection,

      metrics: {
        executionTime:
          executionTimer.snapshot(),
      },
    };

    await executionTimer.measure(
      "metadataPersistenceMs",
      () => saveRepositoryMetadata(
        repositoryMetadata,
      ),
    );

    /*
     * Persist the final timing snapshot after the metadata write has
     * itself been measured. The second tiny write only refreshes the
     * stored snapshot; metadataPersistenceMs represents the primary
     * persistence operation.
     */
    repositoryMetadata.metrics.executionTime =
      executionTimer.snapshot();

    await saveRepositoryMetadata(
      repositoryMetadata,
    );

    /*
     * New repository is now durable in MongoDB. Remove only the older
     * repository's physical working data. Historical MongoDB records remain.
     * A single cleanup failure is reported as a warning and does not corrupt
     * the newly uploaded repository session.
     */
    const purgedRepositoryIds = [];
    const purgeFailures = [];

    for (const previousRepository of previousRepositories) {
      if (previousRepository.repositoryId === repositoryId) continue;

      try {
        await deleteRepositoryStorage(previousRepository.repositoryId);
        await markRepositoryStoragePurged(
          previousRepository.repositoryId,
          "replaced-by-new-upload",
        );
        purgedRepositoryIds.push(previousRepository.repositoryId);
      } catch (purgeError) {
        purgeFailures.push({
          repositoryId: previousRepository.repositoryId,
          message: purgeError?.message ?? "Old repository cleanup failed.",
        });
      }
    }

    /*
     * Step 6:
     * Frontend/Postman ko complete result return karo.
     */
    res.status(201).json({
      success: true,

      message:
        "Repository uploaded, extracted, scanned and detected successfully.",

      data: {
        repositoryId,

        originalName: req.file.originalname,

        uploadedSizeBytes: req.file.size,

        formattedUploadedSize: formatBytes(
          req.file.size,
        ),

        status: "PROJECT_DETECTED",

        nextStage:
          "REPOSITORY_CONTEXT_PREPARATION",

        storagePolicy: {
          persistentRecordStore: isMongoPersistenceEnabled() ? "mongodb" : "file-fallback",
          currentRepositoryFilesTemporary: true,
          purgedPreviousRepositoryCount: purgedRepositoryIds.length,
          purgedPreviousRepositoryIds: purgedRepositoryIds,
          cleanupWarnings: purgeFailures,
        },

        extraction: extractionResult,

        scan: scanResult,

        projectDetection,

        metrics: {
          executionTime:
            repositoryMetadata.metrics.executionTime,
        },
      },
    });
  } catch (error) {
    /*
     * Uploaded ZIP extraction se pehle fail hui ho to delete karo.
     * Successful extraction mein extraction service ZIP pehle hi
     * delete kar sakti hai; force:true missing file par error nahi deta.
     */
    await rm(req.file.path, {
      force: true,
    });

    /*
     * Incomplete ya failed repository workspace remove karo.
     */
    await rm(workspacePath, {
      recursive: true,
      force: true,
    });

    next(error);
  }
}