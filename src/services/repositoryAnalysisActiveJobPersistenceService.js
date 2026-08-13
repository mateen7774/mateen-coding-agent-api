import path from "node:path";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";

import { storagePaths } from "../config/storagePaths.js";

/*
 * Additive durability layer for ACTIVE repository-analysis jobs.
 *
 * Existing completed-result persistence remains unchanged.
 * This small snapshot exists only so an in-progress analysis can survive
 * a local backend/watch-process restart without losing its analysisId.
 */
const ACTIVE_JOB_ROOT = path.join(
  storagePaths.analysis,
  "active-jobs",
);

const ANALYSIS_ID_PATTERN =
  /^[A-Za-z0-9_-]{1,128}$/;

function safeAnalysisId(analysisId) {
  if (
    typeof analysisId !== "string" ||
    !ANALYSIS_ID_PATTERN.test(analysisId)
  ) {
    return null;
  }

  return analysisId;
}

function getJobPath(analysisId) {
  const safeId = safeAnalysisId(analysisId);
  if (!safeId) return null;

  return path.join(
    ACTIVE_JOB_ROOT,
    `${safeId}.json`,
  );
}

function publicSnapshot(job) {
  if (!job || typeof job !== "object") {
    return null;
  }

  return Object.fromEntries(
    Object.entries(job).filter(
      ([key]) => !key.startsWith("_"),
    ),
  );
}

export function saveActiveRepositoryAnalysisJobSnapshot(job) {
  const snapshot = publicSnapshot(job);
  const filePath = getJobPath(snapshot?.analysisId);

  if (!snapshot || !filePath) {
    return false;
  }

  mkdirSync(ACTIVE_JOB_ROOT, {
    recursive: true,
  });

  const temporaryPath =
    `${filePath}.${process.pid}.${Date.now()}.tmp`;

  writeFileSync(
    temporaryPath,
    `${JSON.stringify(snapshot, null, 2)}\n`,
    "utf8",
  );

  try {
    renameSync(
      temporaryPath,
      filePath,
    );
  } catch (error) {
    if (
      error?.code === "EEXIST" ||
      error?.code === "EPERM"
    ) {
      rmSync(filePath, {
        force: true,
      });
      renameSync(
        temporaryPath,
        filePath,
      );
    } else {
      rmSync(temporaryPath, {
        force: true,
      });
      throw error;
    }
  }

  return true;
}

export function loadActiveRepositoryAnalysisJobSnapshot(
  analysisId,
) {
  const filePath = getJobPath(analysisId);
  if (!filePath) return null;

  try {
    const content = readFileSync(
      filePath,
      "utf8",
    );

    const snapshot = JSON.parse(content);

    if (
      !snapshot ||
      snapshot.analysisId !== analysisId ||
      typeof snapshot.repositoryId !== "string"
    ) {
      return null;
    }

    return snapshot;
  } catch (error) {
    if (error?.code === "ENOENT") {
      return null;
    }

    /*
     * A damaged optional recovery snapshot must not break the normal
     * in-memory job flow. Remove it and fall back to existing behaviour.
     */
    try {
      rmSync(filePath, {
        force: true,
      });
    } catch {
      // best effort only
    }

    return null;
  }
}

export function deleteActiveRepositoryAnalysisJobSnapshot(
  analysisId,
) {
  const filePath = getJobPath(analysisId);
  if (!filePath) return false;

  try {
    rmSync(filePath, {
      force: true,
    });
    return true;
  } catch {
    return false;
  }
}
