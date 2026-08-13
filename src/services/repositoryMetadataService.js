import path from "node:path";
import {
  readFile,
  rename,
  utimes,
  writeFile,
} from "node:fs/promises";

import { storagePaths } from "../config/storagePaths.js";
import { AppError } from "../utils/AppError.js";
import {
  getMongoCollection,
  isMongoPersistenceEnabled,
  mongoCollections,
} from "./mongoPersistenceService.js";

const REPOSITORY_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function validateRepositoryId(repositoryId) {
  if (
    typeof repositoryId !== "string" ||
    !REPOSITORY_ID_PATTERN.test(repositoryId)
  ) {
    throw new AppError(
      "Invalid repository ID.",
      400,
      "INVALID_REPOSITORY_ID",
    );
  }
}

function getMetadataPath(repositoryId) {
  validateRepositoryId(repositoryId);

  return path.join(
    storagePaths.metadata,
    `${repositoryId}.json`,
  );
}

function withoutMongoId(document) {
  if (!document || typeof document !== "object") return document;
  const { _id, ...rest } = document;
  void _id;
  return rest;
}

export async function saveRepositoryMetadata(metadata) {
  validateRepositoryId(metadata?.repositoryId);

  if (isMongoPersistenceEnabled()) {
    const repositories = await getMongoCollection(mongoCollections.repositories);
    const now = new Date().toISOString();
    const createdAt = metadata?.createdAt ?? now;
    const record = {
      ...metadata,
      createdAt,
      lastActivityAt:
        metadata?.lastActivityAt ??
        metadata?.updatedAt ??
        now,
    };

    // MongoDB does not allow the same path to be updated by both $set and
    // $setOnInsert in one operation. Keep createdAt immutable after insert.
    const { createdAt: _createdAt, ...mutableRecord } = record;
    void _createdAt;

    await repositories.updateOne(
      { repositoryId: metadata.repositoryId },
      {
        $set: mutableRecord,
        $setOnInsert: { createdAt },
      },
      { upsert: true },
    );

    return record;
  }

  const metadataPath = getMetadataPath(metadata.repositoryId);
  const temporaryPath = `${metadataPath}.temporary`;
  const content = JSON.stringify(metadata, null, 2);

  await writeFile(temporaryPath, content, "utf8");
  await rename(temporaryPath, metadataPath);

  return metadata;
}

export async function getRepositoryMetadata(repositoryId) {
  validateRepositoryId(repositoryId);

  if (isMongoPersistenceEnabled()) {
    const repositories = await getMongoCollection(mongoCollections.repositories);
    const record = await repositories.findOne({ repositoryId });

    if (!record) {
      throw new AppError(
        "Repository metadata was not found.",
        404,
        "REPOSITORY_NOT_FOUND",
      );
    }

    return withoutMongoId(record);
  }

  const metadataPath = getMetadataPath(repositoryId);

  try {
    const content = await readFile(metadataPath, "utf8");
    return JSON.parse(content);
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new AppError(
        "Repository metadata was not found.",
        404,
        "REPOSITORY_NOT_FOUND",
      );
    }

    if (error instanceof SyntaxError) {
      throw new AppError(
        "Repository metadata is corrupted.",
        500,
        "CORRUPTED_REPOSITORY_METADATA",
      );
    }

    throw error;
  }
}

export async function updateRepositoryMetadata(repositoryId, updates) {
  const existingMetadata = await getRepositoryMetadata(repositoryId);

  const updatedMetadata = {
    ...existingMetadata,
    ...updates,
    updatedAt: new Date().toISOString(),
  };

  return saveRepositoryMetadata(updatedMetadata);
}

export async function touchRepositoryActivity(repositoryId) {
  validateRepositoryId(repositoryId);
  const now = new Date();

  if (isMongoPersistenceEnabled()) {
    const repositories = await getMongoCollection(mongoCollections.repositories);
    const result = await repositories.updateOne(
      { repositoryId },
      { $set: { lastActivityAt: now.toISOString() } },
    );

    // The workspace mtime remains the temporary-storage TTL clock used by the
    // legacy cleanup scanner. This keeps the existing cleanup behaviour intact
    // while durable metadata lives in MongoDB.
    await utimes(
      path.join(storagePaths.workspaces, repositoryId),
      now,
      now,
    ).catch((error) => {
      if (error?.code !== "ENOENT") throw error;
    });

    return result.matchedCount > 0;
  }

  const metadataPath = getMetadataPath(repositoryId);

  try {
    await utimes(metadataPath, now, now);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

export async function listRepositoryHistoryForUser(ownerUserId, { limit = 100 } = {}) {
  if (!isMongoPersistenceEnabled()) {
    return [];
  }

  const repositories = await getMongoCollection(mongoCollections.repositories);
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
  const records = await repositories
    .find({ ownerUserId: String(ownerUserId) })
    .sort({ createdAt: -1 })
    .limit(safeLimit)
    .toArray();

  return records.map((record) => {
    const clean = withoutMongoId(record);
    return {
      repositoryId: clean.repositoryId,
      originalName: clean.originalName ?? null,
      uploadedSizeBytes: clean.uploadedSizeBytes ?? 0,
      formattedUploadedSize: clean.formattedUploadedSize ?? null,
      status: clean.status ?? null,
      createdAt: clean.createdAt ?? null,
      updatedAt: clean.updatedAt ?? null,
      lastActivityAt: clean.lastActivityAt ?? null,
      isActive: clean.isActive === true,
      storageStatus: clean.storageStatus ?? null,
      filesPurgedAt: clean.filesPurgedAt ?? null,
      projectDetection: {
        primaryProjectType:
          clean?.projectDetection?.primaryProjectType ??
          clean?.projectDetection?.primaryType ??
          clean?.projectDetection?.primaryEcosystem ??
          null,
        detectedProjectCount: Array.isArray(clean?.projectDetection?.projects)
          ? clean.projectDetection.projects.length
          : Number(clean?.projectDetection?.detectedProjectCount) || 0,
      },
      scan: {
        analysisFileCount:
          Number(clean?.scan?.statistics?.analysisFileCount) ||
          (Array.isArray(clean?.scan?.analysisFiles)
            ? clean.scan.analysisFiles.length
            : 0),
      },
    };
  });
}

export async function getRepositoryHistorySummaryForUser(ownerUserId) {
  if (!isMongoPersistenceEnabled()) {
    return {
      totalRepositories: 0,
      activeRepositories: 0,
      purgedRepositories: 0,
    };
  }

  const repositories = await getMongoCollection(mongoCollections.repositories);
  const ownerFilter = { ownerUserId: String(ownerUserId) };
  const [totalRepositories, activeRepositories, purgedRepositories] = await Promise.all([
    repositories.countDocuments(ownerFilter),
    repositories.countDocuments({ ...ownerFilter, isActive: true }),
    repositories.countDocuments({ ...ownerFilter, storageStatus: "PURGED" }),
  ]);

  return {
    totalRepositories,
    activeRepositories,
    purgedRepositories,
  };
}

export async function listActiveRepositoriesForUser(ownerUserId) {
  if (!isMongoPersistenceEnabled()) return [];

  const repositories = await getMongoCollection(mongoCollections.repositories);
  const records = await repositories
    .find({
      ownerUserId: String(ownerUserId),
      isActive: true,
    })
    .project({ repositoryId: 1, originalName: 1, createdAt: 1 })
    .toArray();

  return records.map(withoutMongoId);
}

export async function markRepositoryStoragePurged(repositoryId, reason = "purged") {
  validateRepositoryId(repositoryId);

  if (!isMongoPersistenceEnabled()) {
    return false;
  }

  const repositories = await getMongoCollection(mongoCollections.repositories);
  const now = new Date().toISOString();
  const result = await repositories.updateOne(
    { repositoryId },
    {
      $set: {
        isActive: false,
        storageStatus: "PURGED",
        filesPurgedAt: now,
        storagePurgeReason: String(reason || "purged"),
        lastActivityAt: now,
      },
    },
  );

  return result.matchedCount > 0;
}

export async function assertRepositoryOwnedByUser(repositoryId, ownerUserId) {
  const metadata = await getRepositoryMetadata(repositoryId);

  if (!metadata?.ownerUserId) {
    throw new AppError(
      "This legacy repository has no account owner. Migrate or re-upload it before use.",
      403,
      null,
      "REPOSITORY_OWNER_UNASSIGNED",
    );
  }

  if (String(metadata.ownerUserId) !== String(ownerUserId)) {
    throw new AppError(
      "This repository does not belong to the authenticated account.",
      403,
      null,
      "REPOSITORY_ACCESS_DENIED",
    );
  }

  return metadata;
}
