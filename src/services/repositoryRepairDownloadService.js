import path from "node:path";

import {
  lstat,
  readFile,
  readdir,
} from "node:fs/promises";

import {
  storagePaths,
} from "../config/storagePaths.js";

import {
  getRepositoryMetadata,
} from "./repositoryMetadataService.js";

import {
  getRepositoryAnalysisJob,
} from "./repositoryAnalysisJobStore.js";

import {
  getPersistedRepositoryAnalysis,
} from "./repositoryAnalysisPersistenceService.js";

import {
  createZipFromDirectory,
} from "./zipArchiveService.js";


/*
 * =========================================================
 * REPAIR AUDIT ROOT
 * =========================================================
 */

const REPAIR_RECORD_ROOT =
  path.resolve(
    process.cwd(),
    "storage",
    "analysis",
    "repairs",
  );


/*
 * =========================================================
 * ERROR
 * =========================================================
 */

function createDownloadError(
  message,
  statusCode,
  code,
  details = null,
) {
  const error =
    new Error(message);

  error.statusCode =
    statusCode;

  error.code =
    code;

  error.details =
    details;

  return error;
}


/*
 * =========================================================
 * IDENTIFIER VALIDATION
 * =========================================================
 */

function validateIdentifier(
  value,
  name,
) {
  if (
    typeof value !== "string" ||
    !value.trim()
  ) {
    throw createDownloadError(
      `${name} is required.`,
      400,
      "DOWNLOAD_IDENTIFIER_REQUIRED",
    );
  }


  const normalised =
    value.trim();


  if (
    !/^[A-Za-z0-9_-]{1,128}$/
      .test(normalised)
  ) {
    throw createDownloadError(
      `${name} is invalid.`,
      400,
      "DOWNLOAD_IDENTIFIER_INVALID",
    );
  }


  return normalised;
}


/*
 * =========================================================
 * PORTABLE FILE PATH
 * =========================================================
 */

function normalisePortablePath(
  filePath,
) {
  if (
    typeof filePath !== "string" ||
    !filePath.trim()
  ) {
    throw createDownloadError(
      "filePath is required.",
      400,
      "DOWNLOAD_FILE_PATH_REQUIRED",
    );
  }


  const portablePath =
    filePath
      .trim()
      .replaceAll(
        "\\",
        "/",
      )
      .replace(
        /^\/+/,
        "",
      );


  const segments =
    portablePath
      .split("/")
      .filter(Boolean);


  if (
    segments.length === 0 ||
    segments.some(
      (segment) =>
        segment === "." ||
        segment === "..",
    )
  ) {
    throw createDownloadError(
      "Download file path is unsafe.",
      400,
      "UNSAFE_DOWNLOAD_FILE_PATH",
    );
  }


  return segments.join("/");
}


/*
 * =========================================================
 * SAFE PATH RESOLUTION
 * =========================================================
 */

function resolvePathInsideRoot({
  rootPath,
  relativePath,
}) {
  const safeRelativePath =
    normalisePortablePath(
      relativePath,
    );


  const absoluteRoot =
    path.resolve(
      rootPath,
    );


  const targetPath =
    path.resolve(
      absoluteRoot,
      ...safeRelativePath.split("/"),
    );


  const relativeFromRoot =
    path.relative(
      absoluteRoot,
      targetPath,
    );


  if (
    relativeFromRoot.startsWith("..") ||
    path.isAbsolute(
      relativeFromRoot,
    )
  ) {
    throw createDownloadError(
      "Download target escaped the repository workspace.",
      400,
      "UNSAFE_DOWNLOAD_TARGET",
    );
  }


  return targetPath;
}


/*
 * =========================================================
 * VERIFY ANALYSIS
 * =========================================================
 */

async function ensureAnalysisExists({
  repositoryId,
  analysisId,
}) {
  /*
   * First try live in-memory job.
   */

  const liveJob =
    getRepositoryAnalysisJob(
      analysisId,
    );


  if (liveJob) {
    if (
      liveJob.repositoryId !==
        repositoryId ||
      liveJob.status !==
        "completed" ||
      !liveJob.result
    ) {
      throw createDownloadError(
        "Repository analysis is not completed.",
        409,
        "DOWNLOAD_ANALYSIS_NOT_READY",
      );
    }


    return liveJob.result;
  }


  /*
   * Server restart ke baad
   * persisted analysis use karo.
   */

  const persisted =
    await getPersistedRepositoryAnalysis({
      repositoryId,
      analysisId,
    });


  if (
    !persisted?.result
  ) {
    throw createDownloadError(
      "Repository analysis was not found.",
      404,
      "DOWNLOAD_ANALYSIS_NOT_FOUND",
    );
  }


  return persisted.result;
}


/*
 * =========================================================
 * REPOSITORY ROOT
 * =========================================================
 */

function getRepositoryRootPath({
  repositoryId,
  metadata,
}) {
  const projectRoot =
    metadata.scan
      ?.projectRoot ??
    ".";


  return path.join(
    storagePaths.workspaces,
    repositoryId,

    projectRoot === "."
      ? ""
      : projectRoot,
  );
}


/*
 * =========================================================
 * VERIFY FILE WAS ANALYSED
 * =========================================================
 */

function ensureFileWasAnalysed({
  metadata,
  analysisResult,
  filePath,
}) {
  const safeFilePath =
    normalisePortablePath(
      filePath,
    );


  /*
   * Repository scanner allowlist.
   */

  const scanAllowed =
    (
      metadata.scan
        ?.analysisFiles ??
      []
    ).some(
      (file) =>
        normalisePortablePath(
          file.path,
        ) ===
        safeFilePath,
    );


  /*
   * Analysis result allowlist.
   */

  const analysisAllowed =
    (
      analysisResult.files ??
      []
    ).some(
      (file) =>
        normalisePortablePath(
          file.filePath,
        ) ===
        safeFilePath,
    );


  if (
    !scanAllowed ||
    !analysisAllowed
  ) {
    throw createDownloadError(
      "The requested file was not part of this repository analysis.",
      404,
      "DOWNLOAD_FILE_NOT_ANALYSED",
      {
        filePath:
          safeFilePath,
      },
    );
  }
}


/*
 * =========================================================
 * SAFE JSON READ
 * =========================================================
 */

async function readJsonIfPossible(
  filePath,
) {
  try {
    const content =
      await readFile(
        filePath,
        "utf8",
      );


    return JSON.parse(
      content,
    );
  } catch {
    return null;
  }
}


/*
 * =========================================================
 * READ JSON AUDIT FILES
 * =========================================================
 */

async function directoryJsonFiles(
  directoryPath,
) {
  let entries;


  try {
    entries =
      await readdir(
        directoryPath,
        {
          withFileTypes:
            true,
        },
      );
  } catch (error) {
    if (
      error?.code ===
      "ENOENT"
    ) {
      return [];
    }


    throw error;
  }


  return entries
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith(
          ".json",
        ),
    )
    .map(
      (entry) =>
        path.join(
          directoryPath,
          entry.name,
        ),
    );
}


/*
 * =========================================================
 * VERIFY FILE ACTUALLY HAS APPLIED REPAIR
 * =========================================================
 *
 * Important:
 *
 * Sirf analysed file download karna enough nahi.
 *
 * Download Repaired File button tabhi work kare
 * jab backend repair audit confirm kare ke:
 *
 * status === "applied"
 */

async function hasAppliedRepairForFile({
  repositoryId,
  analysisId,
  filePath,
}) {
  const safeFilePath =
    normalisePortablePath(
      filePath,
    );


  const base =
    path.join(
      REPAIR_RECORD_ROOT,
      repositoryId,
      analysisId,
    );


  /*
   * Repair This Issue audit records.
   */

  const issueAuditFiles =
    await directoryJsonFiles(
      path.join(
        base,
        "issues",
      ),
    );


  /*
   * Fix This File audit records.
   */

  const fileAuditFiles =
    await directoryJsonFiles(
      path.join(
        base,
        "file-repairs",
      ),
    );


  const auditFiles = [
    ...issueAuditFiles,
    ...fileAuditFiles,
  ];


  for (
    const auditFile
    of auditFiles
  ) {
    const record =
      await readJsonIfPossible(
        auditFile,
      );


    if (
      !record ||
      record.status !==
        "applied"
    ) {
      continue;
    }


    if (
      typeof record.filePath !==
      "string"
    ) {
      continue;
    }


    if (
      normalisePortablePath(
        record.filePath,
      ) ===
      safeFilePath
    ) {
      return true;
    }
  }


  return false;
}


/*
 * =========================================================
 * CONTENT TYPE
 * =========================================================
 */

function getDownloadContentType(
  filePath,
) {
  const extension =
    path
      .extname(
        filePath,
      )
      .toLowerCase();


  const types = {
    ".js":
      "text/javascript; charset=utf-8",

    ".jsx":
      "text/javascript; charset=utf-8",

    ".mjs":
      "text/javascript; charset=utf-8",

    ".cjs":
      "text/javascript; charset=utf-8",

    ".ts":
      "text/plain; charset=utf-8",

    ".tsx":
      "text/plain; charset=utf-8",

    ".py":
      "text/x-python; charset=utf-8",

    ".java":
      "text/x-java-source; charset=utf-8",

    ".cs":
      "text/plain; charset=utf-8",

    ".cpp":
      "text/x-c++src; charset=utf-8",

    ".c":
      "text/x-csrc; charset=utf-8",

    ".h":
      "text/plain; charset=utf-8",

    ".json":
      "application/json; charset=utf-8",

    ".yml":
      "text/yaml; charset=utf-8",

    ".yaml":
      "text/yaml; charset=utf-8",

    ".md":
      "text/markdown; charset=utf-8",
  };


  return (
    types[extension] ??
    "application/octet-stream"
  );
}


/*
 * =========================================================
 * GET REPAIRED FILE DOWNLOAD
 * =========================================================
 *
 * Controller is service ko call karega.
 *
 * Service actual HTTP response nahi bhejti.
 *
 * Ye sirf secure verified file information return karti hai.
 */

export async function getRepairedRepositoryFileDownload({
  repositoryId,
  analysisId,
  filePath,
}) {
  /*
   * =====================================================
   * 1. VALIDATE IDS
   * =====================================================
   */

  const safeRepositoryId =
    validateIdentifier(
      repositoryId,
      "Repository ID",
    );


  const safeAnalysisId =
    validateIdentifier(
      analysisId,
      "Analysis ID",
    );


  const safeFilePath =
    normalisePortablePath(
      filePath,
    );


  /*
   * =====================================================
   * 2. LOAD TRUSTED DATA
   * =====================================================
   */

  const [
    metadata,
    analysisResult,
  ] =
    await Promise.all([
      getRepositoryMetadata(
        safeRepositoryId,
      ),

      ensureAnalysisExists({
        repositoryId:
          safeRepositoryId,

        analysisId:
          safeAnalysisId,
      }),
    ]);


  /*
   * =====================================================
   * 3. VERIFY REPOSITORY METADATA
   * =====================================================
   */

  if (
    !metadata?.scan
      ?.analysisFiles
  ) {
    throw createDownloadError(
      "Repository metadata was not found.",
      404,
      "DOWNLOAD_REPOSITORY_NOT_FOUND",
    );
  }


  /*
   * =====================================================
   * 4. VERIFY FILE BELONGS TO ANALYSIS
   * =====================================================
   */

  ensureFileWasAnalysed({
    metadata,
    analysisResult,

    filePath:
      safeFilePath,
  });


  /*
   * =====================================================
   * 5. VERIFY REPAIR ACTUALLY APPLIED
   * =====================================================
   */

  const repaired =
    await hasAppliedRepairForFile({
      repositoryId:
        safeRepositoryId,

      analysisId:
        safeAnalysisId,

      filePath:
        safeFilePath,
    });


  if (
    !repaired
  ) {
    throw createDownloadError(
      "This file does not have a successfully applied repair yet.",
      409,
      "REPAIRED_FILE_NOT_READY",
      {
        filePath:
          safeFilePath,
      },
    );
  }


  /*
   * =====================================================
   * 6. RESOLVE WORKSPACE FILE
   * =====================================================
   */

  const repositoryRootPath =
    getRepositoryRootPath({
      repositoryId:
        safeRepositoryId,

      metadata,
    });


  const absolutePath =
    resolvePathInsideRoot({
      rootPath:
        repositoryRootPath,

      relativePath:
        safeFilePath,
    });


  /*
   * =====================================================
   * 7. VERIFY FILE EXISTS + NOT SYMLINK
   * =====================================================
   */

  const stats =
    await lstat(
      absolutePath,
    ).catch(
      () => null,
    );


  if (
    !stats ||
    !stats.isFile() ||
    stats.isSymbolicLink()
  ) {
    throw createDownloadError(
      "The repaired file is missing or unsafe to download.",
      404,
      "REPAIRED_FILE_MISSING",
      {
        filePath:
          safeFilePath,
      },
    );
  }


  /*
   * =====================================================
   * 8. RETURN DOWNLOAD INFORMATION
   * =====================================================
   */

  return {
    repositoryId:
      safeRepositoryId,

    analysisId:
      safeAnalysisId,

    filePath:
      safeFilePath,

    /*
     * Controller res.download()
     * ke liye.
     */
    absolutePath,

    /*
     * User ko filename:
     *
     * utils.py
     *
     * milega.
     */
    downloadName:
      path.basename(
        safeFilePath,
      ),

    contentType:
      getDownloadContentType(
        safeFilePath,
      ),

    sizeBytes:
      stats.size,
  };
}


/*
 * =========================================================
 * VERIFY REPOSITORY HAS AT LEAST ONE APPLIED REPAIR
 * =========================================================
 */
async function hasAnyAppliedRepair({
  repositoryId,
  analysisId,
}) {
  const base = path.join(
    REPAIR_RECORD_ROOT,
    repositoryId,
    analysisId,
  );

  const auditDirectories = [
    path.join(base, "issues"),
    path.join(base, "file-repairs"),
  ];

  for (const directoryPath of auditDirectories) {
    const auditFiles =
      await directoryJsonFiles(
        directoryPath,
      );

    for (const auditFile of auditFiles) {
      const record =
        await readJsonIfPossible(
          auditFile,
        );

      if (
        record?.status ===
        "applied"
      ) {
        return true;
      }
    }
  }

  return false;
}


/*
 * =========================================================
 * DOWNLOAD REPAIRED REPOSITORY AS ZIP
 * =========================================================
 */
export async function getRepairedRepositoryDownload({
  repositoryId,
  analysisId,
}) {
  const safeRepositoryId =
    validateIdentifier(
      repositoryId,
      "Repository ID",
    );

  const safeAnalysisId =
    validateIdentifier(
      analysisId,
      "Analysis ID",
    );

  const [
    metadata,
  ] =
    await Promise.all([
      getRepositoryMetadata(
        safeRepositoryId,
      ),

      ensureAnalysisExists({
        repositoryId:
          safeRepositoryId,
        analysisId:
          safeAnalysisId,
      }),
    ]);

  if (!metadata?.scan) {
    throw createDownloadError(
      "Repository metadata was not found.",
      404,
      "DOWNLOAD_REPOSITORY_NOT_FOUND",
    );
  }

  const repaired =
    await hasAnyAppliedRepair({
      repositoryId:
        safeRepositoryId,
      analysisId:
        safeAnalysisId,
    });

  if (!repaired) {
    throw createDownloadError(
      "The repository does not have a successfully applied repair yet.",
      409,
      "REPAIRED_REPOSITORY_NOT_READY",
    );
  }

  /*
   * Whole-repository download intentionally starts from the original
   * extraction workspace, not metadata.scan.projectRoot. This preserves
   * the same top-level wrapper-folder structure the user uploaded.
   *
   * Example:
   * uploaded ZIP -> my-project/src/...
   * repaired ZIP -> my-project/src/...
   */
  const repositoryRootPath =
    path.join(
      storagePaths.workspaces,
      safeRepositoryId,
    );

  const rootStats =
    await lstat(
      repositoryRootPath,
    ).catch(
      () => null,
    );

  if (
    !rootStats ||
    !rootStats.isDirectory() ||
    rootStats.isSymbolicLink()
  ) {
    throw createDownloadError(
      "The repaired repository workspace is missing or unsafe.",
      404,
      "REPAIRED_REPOSITORY_MISSING",
    );
  }

  const outputPath =
    path.join(
      storagePaths.outputs,
      safeRepositoryId,
      safeAnalysisId,
      "repaired-repository.zip",
    );

  let archive;

  try {
    archive =
      await createZipFromDirectory({
        sourceDirectory:
          repositoryRootPath,
        outputPath,
        // Dependency preparation artifacts are execution-only and must never
        // bloat or contaminate the repaired repository download.
        excludeDirectoryNames: [
          "node_modules",
          ".ai-agent-venv",
          ".ai-agent-test-build",
          ".ai-agent-static-build",
          "__pycache__",
          ".ai-agent-bundle",
          ".venv",
          "venv",
        ],
      });
  } catch (error) {
    throw createDownloadError(
      "Unable to create the repaired repository ZIP.",
      500,
      error?.code ??
        "REPOSITORY_ZIP_CREATION_FAILED",
      {
        reason:
          error?.message ??
          "Unknown ZIP creation error.",
      },
    );
  }

  const originalBaseName =
    path.basename(
      String(
        metadata.originalName ??
        "repository.zip",
      ),
      path.extname(
        String(
          metadata.originalName ??
          "repository.zip",
        ),
      ),
    );

  const downloadName =
    `${originalBaseName || "repository"}-repaired.zip`;

  return {
    repositoryId:
      safeRepositoryId,
    analysisId:
      safeAnalysisId,
    absolutePath:
      archive.outputPath,
    downloadName,
    contentType:
      "application/zip",
    sizeBytes:
      archive.sizeBytes,
    fileCount:
      archive.fileCount,
  };
}
