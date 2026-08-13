import path from "node:path";
import {
  readdir,
  readFile,
  rm,
  stat,
} from "node:fs/promises";

import {
  storagePaths,
} from "../config/storagePaths.js";
import {
  markRepositoryStoragePurged,
} from "./repositoryMetadataService.js";

const REPOSITORY_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const DEFAULT_TTL_HOURS = 3;
const DEFAULT_CLEANUP_INTERVAL_MINUTES = 10;

let cleanupTimer = null;
let cleanupRunning = false;

function parsePositiveNumber(
  value,
  fallback,
) {
  const parsed = Number(value);

  return Number.isFinite(parsed) &&
    parsed > 0
    ? parsed
    : fallback;
}

export function getRepositoryStorageCleanupConfig() {
  const ttlHours =
    parsePositiveNumber(
      process.env
        .REPOSITORY_STORAGE_TTL_HOURS,
      DEFAULT_TTL_HOURS,
    );

  const intervalMinutes =
    parsePositiveNumber(
      process.env
        .REPOSITORY_STORAGE_CLEANUP_INTERVAL_MINUTES,
      DEFAULT_CLEANUP_INTERVAL_MINUTES,
    );

  return {
    ttlHours,
    intervalMinutes,
    ttlMs:
      ttlHours *
      60 *
      60 *
      1000,
    intervalMs:
      intervalMinutes *
      60 *
      1000,
  };
}

async function safeStat(
  targetPath,
) {
  try {
    return await stat(
      targetPath,
    );
  } catch (error) {
    if (
      error?.code ===
      "ENOENT"
    ) {
      return null;
    }

    throw error;
  }
}

function repositoryPaths(
  repositoryId,
) {
  return {
    metadata:
      path.join(
        storagePaths.metadata,
        `${repositoryId}.json`,
      ),

    upload:
      path.join(
        storagePaths.uploads,
        `${repositoryId}.zip`,
      ),

    workspace:
      path.join(
        storagePaths.workspaces,
        repositoryId,
      ),

    analysisLegacy:
      path.join(
        storagePaths.analysis,
        repositoryId,
      ),

    analysisResults:
      path.join(
        storagePaths.analysis,
        "results",
        repositoryId,
      ),

    analysisBatchCache:
      path.join(
        storagePaths.analysis,
        "batch-cache",
        repositoryId,
      ),

    repairRecords:
      path.join(
        storagePaths.analysis,
        "repairs",
        repositoryId,
      ),

    repairJobs:
      path.join(
        storagePaths.analysis,
        "repair-jobs",
        repositoryId,
      ),

    repairAccuracy:
      path.join(
        storagePaths.analysis,
        "repair-accuracy",
        repositoryId,
      ),

    testVerification:
      path.join(
        storagePaths.analysis,
        "test-verification",
        repositoryId,
      ),

    dependencyPreparation:
      path.join(
        storagePaths.analysis,
        "dependency-preparation",
        repositoryId,
      ),

    backups:
      path.join(
        storagePaths.root,
        "backups",
        repositoryId,
      ),

    outputs:
      path.join(
        storagePaths.outputs,
        repositoryId,
      ),
  };
}

async function collectIdsFromDirectory({
  directoryPath,
  mode,
}) {
  const ids = [];

  let entries;

  try {
    entries = await readdir(
      directoryPath,
      {
        withFileTypes: true,
      },
    );
  } catch (error) {
    if (
      error?.code ===
      "ENOENT"
    ) {
      return ids;
    }

    throw error;
  }

  for (const entry of entries) {
    let candidate = null;

    if (
      mode === "directory" &&
      entry.isDirectory()
    ) {
      candidate =
        entry.name;
    }

    if (
      mode === "metadata" &&
      entry.isFile() &&
      entry.name.endsWith(
        ".json",
      )
    ) {
      candidate =
        entry.name.slice(
          0,
          -5,
        );
    }

    if (
      mode === "upload" &&
      entry.isFile() &&
      entry.name.endsWith(
        ".zip",
      )
    ) {
      candidate =
        entry.name.slice(
          0,
          -4,
        );
    }

    if (
      candidate &&
      REPOSITORY_ID_PATTERN.test(
        candidate,
      )
    ) {
      ids.push(
        candidate,
      );
    }
  }

  return ids;
}

async function collectRepositoryIds() {
  const groups =
    await Promise.all([
      collectIdsFromDirectory({
        directoryPath:
          storagePaths.metadata,
        mode:
          "metadata",
      }),

      collectIdsFromDirectory({
        directoryPath:
          storagePaths.uploads,
        mode:
          "upload",
      }),

      collectIdsFromDirectory({
        directoryPath:
          storagePaths.workspaces,
        mode:
          "directory",
      }),

      collectIdsFromDirectory({
        directoryPath:
          storagePaths.outputs,
        mode:
          "directory",
      }),

      collectIdsFromDirectory({
        directoryPath:
          storagePaths.analysis,
        mode:
          "directory",
      }),

      collectIdsFromDirectory({
        directoryPath:
          path.join(
            storagePaths.analysis,
            "results",
          ),
        mode:
          "directory",
      }),

      collectIdsFromDirectory({
        directoryPath:
          path.join(
            storagePaths.analysis,
            "batch-cache",
          ),
        mode:
          "directory",
      }),

      collectIdsFromDirectory({
        directoryPath:
          path.join(
            storagePaths.analysis,
            "repairs",
          ),
        mode:
          "directory",
      }),

      collectIdsFromDirectory({
        directoryPath:
          path.join(
            storagePaths.analysis,
            "repair-jobs",
          ),
        mode:
          "directory",
      }),

      collectIdsFromDirectory({
        directoryPath:
          path.join(
            storagePaths.analysis,
            "repair-accuracy",
          ),
        mode:
          "directory",
      }),

      collectIdsFromDirectory({
        directoryPath:
          path.join(
            storagePaths.analysis,
            "test-verification",
          ),
        mode:
          "directory",
      }),

      collectIdsFromDirectory({
        directoryPath:
          path.join(
            storagePaths.analysis,
            "dependency-preparation",
          ),
        mode:
          "directory",
      }),

      collectIdsFromDirectory({
        directoryPath:
          path.join(
            storagePaths.root,
            "backups",
          ),
        mode:
          "directory",
      }),
    ]);

  return [
    ...new Set(
      groups.flat(),
    ),
  ];
}

async function getRepositoryLastActivityMs(
  repositoryId,
) {
  const paths =
    repositoryPaths(
      repositoryId,
    );

  /*
   * Metadata mtime is the canonical activity clock. Repository-scoped
   * API requests refresh it through repositoryActivityMiddleware.
   */
  const metadataStats =
    await safeStat(
      paths.metadata,
    );

  if (metadataStats) {
    return metadataStats.mtimeMs;
  }

  /*
   * Orphan data without metadata: use the newest top-level artifact
   * timestamp so recent incomplete uploads are never removed early.
   */
  const stats =
    await Promise.all(
      Object.values(
        paths,
      ).map(
        (targetPath) =>
          safeStat(
            targetPath,
          ),
      ),
    );

  const times =
    stats
      .filter(Boolean)
      .map(
        (item) =>
          item.mtimeMs,
      );

  if (
    times.length === 0
  ) {
    return null;
  }

  return Math.max(
    ...times,
  );
}

async function deleteActiveAnalysisSnapshotsForRepository(repositoryId) {
  const activeJobRoot = path.join(
    storagePaths.analysis,
    "active-jobs",
  );

  let entries;
  try {
    entries = await readdir(activeJobRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }

  await Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map(async (entry) => {
        const filePath = path.join(activeJobRoot, entry.name);
        try {
          const snapshot = JSON.parse(await readFile(filePath, "utf8"));
          if (String(snapshot?.repositoryId ?? "") === String(repositoryId)) {
            await rm(filePath, { force: true });
          }
        } catch (error) {
          /*
           * A damaged unrelated recovery snapshot is left for the existing
           * recovery service to handle. Cleanup must never delete unknown data.
           */
          if (error?.code === "ENOENT") return;
        }
      }),
  );
}

export async function deleteRepositoryStorage(
  repositoryId,
) {
  if (
    !REPOSITORY_ID_PATTERN.test(
      String(repositoryId ?? ""),
    )
  ) {
    throw new Error(
      "Invalid repository ID passed to storage cleanup.",
    );
  }

  const paths =
    repositoryPaths(
      repositoryId,
    );

  /*
   * Repository-scoped targets only. We never recursively delete a shared
   * storage root such as storage/analysis or storage/outputs itself.
   */
  await Promise.all(
    Object.values(
      paths,
    ).map(
      (targetPath) =>
        rm(
          targetPath,
          {
            recursive: true,
            force: true,
          },
        ),
    ),
  );

  // Active analysis snapshots are keyed by analysisId rather than repositoryId,
  // so remove only snapshots whose JSON explicitly belongs to this repository.
  await deleteActiveAnalysisSnapshotsForRepository(repositoryId);
}

export async function cleanupExpiredRepositoryStorage({
  nowMs = Date.now(),
  ttlMs =
    getRepositoryStorageCleanupConfig()
      .ttlMs,
} = {}) {
  if (cleanupRunning) {
    return {
      skipped:
        true,
      reason:
        "cleanup-already-running",
      checkedRepositories:
        0,
      deletedRepositories:
        [],
      failures:
        [],
    };
  }

  cleanupRunning = true;

  try {
    const repositoryIds =
      await collectRepositoryIds();

    const deletedRepositories = [];
    const failures = [];

    for (
      const repositoryId
      of repositoryIds
    ) {
      try {
        const lastActivityMs =
          await getRepositoryLastActivityMs(
            repositoryId,
          );

        if (
          lastActivityMs ===
          null
        ) {
          continue;
        }

        const ageMs =
          nowMs -
          lastActivityMs;

        if (
          ageMs < ttlMs
        ) {
          continue;
        }

        /*
         * Re-read immediately before deletion. If another request touched
         * metadata while this sweep was running, the repository survives.
         */
        const latestActivityMs =
          await getRepositoryLastActivityMs(
            repositoryId,
          );

        if (
          latestActivityMs ===
            null ||
          nowMs -
            latestActivityMs <
            ttlMs
        ) {
          continue;
        }

        await deleteRepositoryStorage(
          repositoryId,
        );

        await markRepositoryStoragePurged(
          repositoryId,
          "ttl-expired",
        ).catch(() => false);

        deletedRepositories.push(
          repositoryId,
        );

        console.log(
          `[Storage Cleanup] Deleted expired repository ${repositoryId}.`,
        );
      } catch (error) {
        failures.push({
          repositoryId,
          code:
            error?.code ??
            "STORAGE_CLEANUP_FAILED",
          message:
            error?.message ??
            "Unable to clean repository storage.",
        });

        console.error(
          "[Storage Cleanup] Repository cleanup failed:",
          repositoryId,
          error,
        );
      }
    }

    return {
      skipped:
        false,
      checkedRepositories:
        repositoryIds.length,
      deletedRepositories,
      failures,
    };
  } finally {
    cleanupRunning = false;
  }
}

export function startRepositoryStorageCleanup() {
  if (cleanupTimer) {
    return cleanupTimer;
  }

  const config =
    getRepositoryStorageCleanupConfig();

  console.log(
    `[Storage Cleanup] TTL ${config.ttlHours} hour(s); sweep every ${config.intervalMinutes} minute(s).`,
  );

  /*
   * Run once on startup so stale files from a previous server session are
   * removed without waiting for the first interval.
   */
  cleanupExpiredRepositoryStorage()
    .catch((error) => {
      console.error(
        "[Storage Cleanup] Startup sweep failed:",
        error,
      );
    });

  cleanupTimer =
    setInterval(() => {
      cleanupExpiredRepositoryStorage()
        .catch((error) => {
          console.error(
            "[Storage Cleanup] Scheduled sweep failed:",
            error,
          );
        });
    }, config.intervalMs);

  /*
   * Cleanup timer alone must not keep Node.js alive during shutdown/tests.
   */
  cleanupTimer.unref?.();

  return cleanupTimer;
}

export function stopRepositoryStorageCleanup() {
  if (!cleanupTimer) {
    return;
  }

  clearInterval(
    cleanupTimer,
  );

  cleanupTimer = null;
}
