import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  access,
  mkdir,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";

import {
  storagePaths,
  ensureStorageDirectories,
} from "../src/config/storagePaths.js";

import {
  cleanupExpiredRepositoryStorage,
} from "../src/services/repositoryStorageCleanupService.js";

const EXPIRED_ID =
  "11111111-1111-4111-8111-111111111111";

const FRESH_ID =
  "22222222-2222-4222-8222-222222222222";

async function exists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function createRepositoryArtifacts(repositoryId) {
  const metadataPath = path.join(
    storagePaths.metadata,
    `${repositoryId}.json`,
  );

  const workspacePath = path.join(
    storagePaths.workspaces,
    repositoryId,
  );

  const outputPath = path.join(
    storagePaths.outputs,
    repositoryId,
  );

  const resultPath = path.join(
    storagePaths.analysis,
    "results",
    repositoryId,
  );

  const repairPath = path.join(
    storagePaths.analysis,
    "repairs",
    repositoryId,
  );

  const repairJobPath = path.join(
    storagePaths.analysis,
    "repair-jobs",
    repositoryId,
  );

  const dependencyPreparationPath = path.join(
    storagePaths.analysis,
    "dependency-preparation",
    repositoryId,
  );

  const activeJobDirectory = path.join(
    storagePaths.analysis,
    "active-jobs",
  );

  const activeJobPath = path.join(
    activeJobDirectory,
    `cleanup-${repositoryId}.json`,
  );

  await Promise.all([
    mkdir(workspacePath, { recursive: true }),
    mkdir(outputPath, { recursive: true }),
    mkdir(resultPath, { recursive: true }),
    mkdir(repairPath, { recursive: true }),
    mkdir(repairJobPath, { recursive: true }),
    mkdir(dependencyPreparationPath, { recursive: true }),
    mkdir(activeJobDirectory, { recursive: true }),
  ]);

  await writeFile(
    metadataPath,
    JSON.stringify({ repositoryId }),
    "utf8",
  );

  await writeFile(
    path.join(workspacePath, "file.js"),
    "const value = 1;\n",
    "utf8",
  );

  await writeFile(
    path.join(dependencyPreparationPath, "dependency.json"),
    JSON.stringify({ repositoryId }),
    "utf8",
  );

  await writeFile(
    activeJobPath,
    JSON.stringify({
      analysisId: `cleanup-${repositoryId}`,
      repositoryId,
      status: "running",
    }),
    "utf8",
  );

  return {
    metadataPath,
    workspacePath,
    dependencyPreparationPath,
    activeJobPath,
  };
}

test(
  "storage cleanup deletes expired repository artifacts and keeps fresh repositories",
  async () => {
    await ensureStorageDirectories();

    const expired =
      await createRepositoryArtifacts(
        EXPIRED_ID,
      );

    const fresh =
      await createRepositoryArtifacts(
        FRESH_ID,
      );

    const nowMs = Date.now();
    const fourHoursAgo =
      new Date(
        nowMs -
          4 * 60 * 60 * 1000,
      );

    await utimes(
      expired.metadataPath,
      fourHoursAgo,
      fourHoursAgo,
    );

    const result =
      await cleanupExpiredRepositoryStorage({
        nowMs,
        ttlMs:
          3 * 60 * 60 * 1000,
      });

    assert.equal(
      result.deletedRepositories.includes(
        EXPIRED_ID,
      ),
      true,
    );

    assert.equal(
      await exists(
        expired.metadataPath,
      ),
      false,
    );

    assert.equal(
      await exists(
        expired.workspacePath,
      ),
      false,
    );

    assert.equal(
      await exists(expired.dependencyPreparationPath),
      false,
    );

    assert.equal(
      await exists(expired.activeJobPath),
      false,
    );

    assert.equal(
      await exists(
        fresh.metadataPath,
      ),
      true,
    );

    assert.equal(
      await exists(
        fresh.workspacePath,
      ),
      true,
    );

    await rm(
      fresh.metadataPath,
      { force: true },
    );

    await rm(
      fresh.workspacePath,
      {
        recursive: true,
        force: true,
      },
    );

    await rm(
      path.join(
        storagePaths.outputs,
        FRESH_ID,
      ),
      {
        recursive: true,
        force: true,
      },
    );

    await rm(fresh.activeJobPath, { force: true });

    for (const folder of [
      "results",
      "repairs",
      "repair-jobs",
      "dependency-preparation",
    ]) {
      await rm(
        path.join(
          storagePaths.analysis,
          folder,
          FRESH_ID,
        ),
        {
          recursive: true,
          force: true,
        },
      );
    }
  },
);
