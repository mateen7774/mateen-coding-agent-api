// src/services/repositoryTestIntegrityService.js
//
// Captures a deterministic SHA-256 manifest of test/evaluation files.
// It is used only to protect before-vs-after experimental comparability.

import path from "node:path";
import { createHash } from "node:crypto";
import {
  lstat,
  readFile,
  readdir,
} from "node:fs/promises";

import {
  isEvaluationTestFile,
} from "../utils/repositoryRepairFilePolicy.js";

const IGNORED_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "vendor",
  ".venv",
  "venv",
  ".ai-agent-venv",
  "dist",
  "build",
  "coverage",
  ".next",
  ".cache",
  "target",
  "bin",
  "obj",
  ".gradle",
  "repair-backups",
]);

function sha256Buffer(value) {
  return createHash("sha256")
    .update(value)
    .digest("hex");
}

function normalisePortablePath(value = "") {
  return String(value)
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/{2,}/g, "/");
}

async function collectFiles({
  repositoryRoot,
  currentPath = repositoryRoot,
  result = [],
}) {
  const entries = await readdir(
    currentPath,
    {
      withFileTypes: true,
    },
  );

  for (const entry of entries) {
    const absolutePath = path.join(
      currentPath,
      entry.name,
    );

    if (entry.isSymbolicLink()) {
      continue;
    }

    if (entry.isDirectory()) {
      if (
        IGNORED_DIRECTORIES.has(
          entry.name.toLowerCase(),
        )
      ) {
        continue;
      }

      await collectFiles({
        repositoryRoot,
        currentPath: absolutePath,
        result,
      });

      continue;
    }

    if (!entry.isFile()) {
      continue;
    }

    const relativePath =
      normalisePortablePath(
        path.relative(
          repositoryRoot,
          absolutePath,
        ),
      );

    result.push({
      absolutePath,
      relativePath,
    });
  }

  return result;
}

export async function captureRepositoryTestSuiteSnapshot({
  repositoryRoot,
  metadata = null,
}) {
  const allFiles =
    await collectFiles({
      repositoryRoot,
    });

  const scannerCategoryByPath =
    new Map(
      (metadata?.scan?.analysisFiles ?? [])
        .map((file) => [
          normalisePortablePath(
            file?.path ?? "",
          ).toLowerCase(),
          file?.category ?? null,
        ]),
    );

  const testFiles =
    allFiles
      .filter((file) =>
        isEvaluationTestFile(
          file.relativePath,
          {
            category:
              scannerCategoryByPath.get(
                file.relativePath.toLowerCase(),
              ) ?? null,
          },
        ),
      )
      .sort(
        (first, second) =>
          first.relativePath.localeCompare(
            second.relativePath,
          ),
      );

  const files = {};

  for (const file of testFiles) {
    const stats =
      await lstat(
        file.absolutePath,
      );

    if (
      !stats.isFile() ||
      stats.isSymbolicLink()
    ) {
      continue;
    }

    const content =
      await readFile(
        file.absolutePath,
      );

    files[file.relativePath] = {
      sha256:
        sha256Buffer(
          content,
        ),
      bytes:
        stats.size,
    };
  }

  const canonicalManifest =
    JSON.stringify(
      Object.entries(files)
        .sort(
          ([first], [second]) =>
            first.localeCompare(second),
        ),
    );

  return {
    fileCount:
      Object.keys(files).length,

    manifestHash:
      sha256Buffer(
        Buffer.from(
          canonicalManifest,
          "utf8",
        ),
      ),

    files,
  };
}

export function compareRepositoryTestSuiteSnapshots(
  beforeSnapshot,
  afterSnapshot,
) {
  if (
    !beforeSnapshot?.files ||
    !afterSnapshot?.files
  ) {
    return {
      status: "NOT_AVAILABLE",
      ok: false,
      modifiedFiles: [],
      addedFiles: [],
      deletedFiles: [],
      beforeFileCount:
        beforeSnapshot?.fileCount ?? null,
      afterFileCount:
        afterSnapshot?.fileCount ?? null,
    };
  }

  const beforePaths =
    new Set(
      Object.keys(
        beforeSnapshot.files,
      ),
    );

  const afterPaths =
    new Set(
      Object.keys(
        afterSnapshot.files,
      ),
    );

  const modifiedFiles = [];
  const addedFiles = [];
  const deletedFiles = [];

  for (const filePath of beforePaths) {
    if (!afterPaths.has(filePath)) {
      deletedFiles.push(filePath);
      continue;
    }

    if (
      beforeSnapshot.files[filePath]?.sha256 !==
      afterSnapshot.files[filePath]?.sha256
    ) {
      modifiedFiles.push(filePath);
    }
  }

  for (const filePath of afterPaths) {
    if (!beforePaths.has(filePath)) {
      addedFiles.push(filePath);
    }
  }

  const ok =
    modifiedFiles.length === 0 &&
    addedFiles.length === 0 &&
    deletedFiles.length === 0 &&
    beforeSnapshot.manifestHash ===
      afterSnapshot.manifestHash;

  return {
    status:
      ok
        ? "PASS"
        : "FAIL",

    ok,

    beforeFileCount:
      beforeSnapshot.fileCount,

    afterFileCount:
      afterSnapshot.fileCount,

    beforeManifestHash:
      beforeSnapshot.manifestHash,

    afterManifestHash:
      afterSnapshot.manifestHash,

    modifiedFiles,
    addedFiles,
    deletedFiles,
  };
}
