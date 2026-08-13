import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";

import { storagePaths } from "../config/storagePaths.js";
import { getRepositoryMetadata } from "./repositoryMetadataService.js";
import { getRepositoryAnalysisJob } from "./repositoryAnalysisJobStore.js";
import { getPersistedRepositoryAnalysis } from "./repositoryAnalysisPersistenceService.js";
import { validateGeneratedRepairSyntax } from "./repositoryGeneratedRepairValidationService.js";
import {
  getAcceptedIssueIdsForFile,
  getRepositoryIssueDecision,
  ISSUE_DECISION,
} from "./repositoryIssueDecisionService.js";

import {
  isIssueSafeForAutomaticRepair,
  isProgrammingSourceFile,
} from "./repositoryRepairEligibilityService.js";
import {
  isEvaluationTestFile,
} from "../utils/repositoryRepairFilePolicy.js";

const BACKUP_ROOT = path.resolve(process.cwd(), "storage", "backups");

const REPAIR_RECORD_ROOT = path.resolve(
  process.cwd(),
  "storage",
  "analysis",
  "repairs",
);

const JS_TS_EXTENSIONS = new Set([
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
]);

const PYTHON_EXTENSIONS = new Set([
  ".py",
]);


/*
 * =========================================================
 * ERROR
 * =========================================================
 */

function createRepairError(
  message,
  statusCode,
  code,
  details = null,
) {
  const error = new Error(message);

  error.statusCode = statusCode;
  error.code = code;
  error.details = details;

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
    throw createRepairError(
      `${name} is required.`,
      400,
      "REPAIR_IDENTIFIER_REQUIRED",
    );
  }

  const normalised =
    value.trim();

  if (
    !/^[A-Za-z0-9_-]{1,128}$/
      .test(normalised)
  ) {
    throw createRepairError(
      `${name} is invalid.`,
      400,
      "REPAIR_IDENTIFIER_INVALID",
    );
  }

  return normalised;
}


/*
 * =========================================================
 * FILE PATH
 * =========================================================
 */

function normalisePortablePath(
  filePath,
) {
  if (
    typeof filePath !== "string" ||
    !filePath.trim()
  ) {
    throw createRepairError(
      "Repair file path is required.",
      400,
      "REPAIR_FILE_PATH_REQUIRED",
    );
  }

  const portablePath =
    filePath
      .trim()
      .replaceAll("\\", "/")
      .replace(/^\/+/, "");

  const segments =
    portablePath
      .split("/")
      .filter(Boolean);

  if (
    !segments.length ||
    segments.some(
      (segment) =>
        segment === "." ||
        segment === "..",
    )
  ) {
    throw createRepairError(
      "Repair file path is unsafe.",
      400,
      "UNSAFE_REPAIR_FILE_PATH",
    );
  }

  return segments.join("/");
}


/*
 * =========================================================
 * SAFE ROOT PATH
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
    throw createRepairError(
      "Repair target escaped the repository workspace.",
      400,
      "UNSAFE_REPAIR_TARGET",
    );
  }

  return targetPath;
}


/*
 * =========================================================
 * HASH
 * =========================================================
 */

function sha256(
  content,
) {
  return createHash("sha256")
    .update(
      content,
      "utf8",
    )
    .digest("hex");
}


/*
 * =========================================================
 * LOAD ANALYSIS
 * =========================================================
 */

async function loadCompletedAnalysis({
  repositoryId,
  analysisId,
}) {
  const liveJob =
    getRepositoryAnalysisJob(
      analysisId,
    );

  if (liveJob) {
    if (
      liveJob.repositoryId !== repositoryId ||
      liveJob.status !== "completed" ||
      !liveJob.result
    ) {
      throw createRepairError(
        "Repository analysis is not available for repair.",
        409,
        "REPOSITORY_ANALYSIS_NOT_REPAIRABLE",
      );
    }

    return liveJob.result;
  }

  const persisted =
    await getPersistedRepositoryAnalysis({
      repositoryId,
      analysisId,
    });

  if (
    !persisted?.result
  ) {
    throw createRepairError(
      "Repository analysis was not found.",
      404,
      "REPOSITORY_ANALYSIS_NOT_FOUND",
    );
  }

  return persisted.result;
}


/*
 * =========================================================
 * FIND ISSUE
 * =========================================================
 */

function findIssueInAnalysis({
  analysisResult,
  issueId,
}) {
  for (
    const file
    of analysisResult.files ?? []
  ) {
    for (
      const issue
      of file.issues ?? []
    ) {
      if (
        issue?.issueId === issueId
      ) {
        return {
          file,
          issue,
        };
      }
    }
  }

  return null;
}


/*
 * =========================================================
 * FIND FILE
 * =========================================================
 */

function findFileInAnalysis({
  analysisResult,
  filePath,
}) {
  const wanted =
    normalisePortablePath(
      filePath,
    );

  return (
    (
      analysisResult.files ??
      []
    ).find(
      (file) =>
        normalisePortablePath(
          file.filePath,
        ) === wanted,
    ) ??
    null
  );
}


/*
 * =========================================================
 * SAFE ISSUE CHECK
 * =========================================================
 */

function isIssueSafeForRepair(issue) {
  return isIssueSafeForAutomaticRepair(
    issue,
  );
}


/*
 * =========================================================
 * EVIDENCE
 * =========================================================
 */

function getRepairEvidence(issue) {
  /*
   * Best source:
   * exact backend-generated original code.
   */
  if (
    typeof issue?.repairOriginalCode ===
      "string" &&
    issue.repairOriginalCode.trim()
  ) {
    return issue.repairOriginalCode;
  }

  if (
    typeof issue
      ?.engineeringDetails
      ?.repairOriginalCode ===
      "string" &&
    issue.engineeringDetails
      .repairOriginalCode
      .trim()
  ) {
    return issue
      .engineeringDetails
      .repairOriginalCode;
  }

  if (
    typeof issue
      ?.securityDetails
      ?.repairOriginalCode ===
      "string" &&
    issue.securityDetails
      .repairOriginalCode
      .trim()
  ) {
    return issue
      .securityDetails
      .repairOriginalCode;
  }

  /*
   * Legacy fallback:
   * old analysis result.
   */
  if (
    typeof issue?.evidence ===
      "string" &&
    issue.evidence.trim()
  ) {
    return issue.evidence;
  }

  return "";
}


/*
 * =========================================================
 * REMOVE AI LINE NUMBERS
 * =========================================================
 */

function stripModelLineNumbers(
  evidence,
) {
  return evidence
    .replaceAll(
      "\r\n",
      "\n",
    )
    .split("\n")
    .map(
      (line) =>
        line.replace(
          /^\s*\d+\s*\|\s?/,
          "",
        ),
    )
    .join("\n")
    .replace(
      /^\n+|\n+$/g,
      "",
    );
}


/*
 * =========================================================
 * COUNT OCCURRENCES
 * =========================================================
 */

function countOccurrences(
  haystack,
  needle,
) {
  if (!needle) {
    return 0;
  }

  let count = 0;
  let position = 0;

  while (true) {
    const found =
      haystack.indexOf(
        needle,
        position,
      );

    if (
      found === -1
    ) {
      return count;
    }

    count += 1;

    position =
      found +
      needle.length;
  }
}


/*
 * =========================================================
 * EVIDENCE CANDIDATES
 * =========================================================
 */

function createEvidenceCandidates(
  evidence,
  eol,
) {
  const stripped =
    stripModelLineNumbers(
      evidence,
    );

  const candidates = [
    stripped,
    stripped.trim(),
  ]
    .map(
      (item) =>
        item.replaceAll(
          "\n",
          eol,
        ),
    )
    .filter(Boolean);

  return [
    ...new Set(
      candidates,
    ),
  ];
}


/*
 * =========================================================
 * ANALYSED LINE REGION
 * =========================================================
 */

function getLineRegion({
  content,
  lineStart,
  lineEnd,
}) {
  const eol =
    content.includes("\r\n")
      ? "\r\n"
      : "\n";

  const lines =
    content.split(
      /\r?\n/,
    );

  if (
    !Number.isInteger(lineStart) ||
    !Number.isInteger(lineEnd) ||
    lineStart < 1 ||
    lineEnd < lineStart ||
    lineEnd > lines.length
  ) {
    throw createRepairError(
      "Issue line range is no longer valid for the current file.",
      409,
      "STALE_REPAIR_LINE_RANGE",
      {
        lineStart,
        lineEnd,
        currentLineCount:
          lines.length,
      },
    );
  }

  let startOffset = 0;

  for (
    let index = 0;
    index < lineStart - 1;
    index += 1
  ) {
    startOffset +=
      lines[index].length +
      eol.length;
  }

  return {
    eol,

    region:
      lines
        .slice(
          lineStart - 1,
          lineEnd,
        )
        .join(eol),

    startOffset,
  };
}


/*
 * =========================================================
 * REPLACEMENT INDENTATION
 * =========================================================
 */

function indentReplacementForMatch({
  replacementCode,
  content,
  matchIndex,
  eol,
}) {
  const previousBreak =
    content.lastIndexOf(
      eol,
      Math.max(
        0,
        matchIndex - 1,
      ),
    );

  const lineStartIndex =
    previousBreak === -1
      ? 0
      : previousBreak +
        eol.length;

  const prefix =
    content.slice(
      lineStartIndex,
      matchIndex,
    );

  const baseIndent =
    /^\s*$/.test(prefix)
      ? prefix
      : "";

  const normalised =
    replacementCode
      .replaceAll(
        "\r\n",
        "\n",
      )
      .replaceAll(
        "\n",
        eol,
      );

  const lines =
    normalised.split(
      eol,
    );

  if (
    lines.length <= 1 ||
    !baseIndent
  ) {
    return normalised;
  }

  return [
    lines[0],

    ...lines
      .slice(1)
      .map(
        (line) =>
          `${baseIndent}${line}`,
      ),
  ].join(eol);
}


/*
 * =========================================================
 * BUILD EXACT SAFE PATCH
 * =========================================================
 */

function buildExactSafePatch({
  content,
  issue,
}) {
  const evidence =
    getRepairEvidence(
      issue,
    );

  const replacementCode =
    issue.replacementCode;

  if (
    typeof evidence !== "string" ||
    !evidence.trim()
  ) {
    throw createRepairError(
      "The accepted issue does not contain exact repair evidence.",
      409,
      "REPAIR_EVIDENCE_MISSING",
    );
  }

  const eol =
    content.includes("\r\n")
      ? "\r\n"
      : "\n";

  const candidates =
    createEvidenceCandidates(
      evidence,
      eol,
    );

  /*
   * Create actual replacement object.
   */
  const createPatchAt = (
    candidate,
    absoluteIndex,
    matchStrategy,
  ) => {
    const replacement =
      indentReplacementForMatch({
        replacementCode,
        content,
        matchIndex:
          absoluteIndex,
        eol,
      });

    return {
      status:
        "ready",

      matchStrategy,

      beforeSnippet:
        candidate,

      afterSnippet:
        replacement,

      patchedContent:
        content.slice(
          0,
          absoluteIndex,
        ) +
        replacement +
        content.slice(
          absoluteIndex +
            candidate.length,
        ),
    };
  };

  /*
   * =====================================================
   * STRATEGY 1
   *
   * Original analysed line range.
   * =====================================================
   */

  let lineRegion = null;

  try {
    lineRegion =
      getLineRegion({
        content,
        lineStart:
          issue.lineStart,
        lineEnd:
          issue.lineEnd,
      });
  } catch (error) {
    if (
      error?.code !==
      "STALE_REPAIR_LINE_RANGE"
    ) {
      throw error;
    }
  }

  if (lineRegion) {
    for (
      const candidate
      of candidates
    ) {
      if (
        countOccurrences(
          lineRegion.region,
          candidate,
        ) !== 1
      ) {
        continue;
      }

      const absoluteIndex =
        lineRegion.startOffset +
        lineRegion.region.indexOf(
          candidate,
        );

      return createPatchAt(
        candidate,
        absoluteIndex,
        "analysed-line-range",
      );
    }
  }

  /*
   * =====================================================
   * STRATEGY 2
   *
   * If line numbers shifted:
   * whole file exact unique search.
   * =====================================================
   */

  for (
    const candidate
    of candidates
  ) {
    const occurrenceCount =
      countOccurrences(
        content,
        candidate,
      );

    if (
      occurrenceCount === 1
    ) {
      return createPatchAt(
        candidate,
        content.indexOf(
          candidate,
        ),
        "whole-file-exact-unique",
      );
    }

    if (
      occurrenceCount > 1
    ) {
      throw createRepairError(
        "The original repair evidence occurs multiple times in the current file, so the repair target is ambiguous.",
        409,
        "AMBIGUOUS_REPAIR_EVIDENCE",
        {
          filePath:
            issue.filePath,

          issueId:
            issue.issueId,

          occurrenceCount,
        },
      );
    }
  }

  /*
   * =====================================================
   * IDEMPOTENCY
   * =====================================================
   */

  const normalisedReplacement =
    replacementCode
      .replaceAll(
        "\r\n",
        "\n",
      )
      .replaceAll(
        "\n",
        eol,
      )
      .trim();

  if (
    normalisedReplacement &&
    countOccurrences(
      content,
      normalisedReplacement,
    ) === 1
  ) {
    return {
      status:
        "already-applied",

      matchStrategy:
        "replacement-already-present",

      beforeSnippet:
        null,

      afterSnippet:
        normalisedReplacement,

      patchedContent:
        content,
    };
  }

  throw createRepairError(
    "The analysed source snippet no longer exists uniquely in the current file. Repair was not applied.",
    409,
    "STALE_REPAIR_EVIDENCE",
    {
      filePath:
        issue.filePath,

      issueId:
        issue.issueId,

      lineStart:
        issue.lineStart,

      lineEnd:
        issue.lineEnd,
    },
  );
}


/*
 * =========================================================
 * HOST-INDEPENDENT PRE-WRITE VALIDATION
 * =========================================================
 *
 * Legacy repair paths previously spawned host validators directly.
 * That made repair correctness depend on Windows/WSL/PATH state and could turn
 * missing tooling into a false source-code failure. All repair paths now share
 * the same host-independent generated-source gate. Objective compiler/runtime
 * validation remains in the adaptive Docker evidence workflow.
 */
async function validateSourceSyntax({
  filePath,
  content,
}) {
  return validateGeneratedRepairSyntax({
    filePath,
    content,
  });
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
      .projectRoot ??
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
 * FILE ALLOWLIST
 * =========================================================
 */

function ensureFileAllowlisted({
  metadata,
  filePath,
}) {
  const safeFilePath =
    normalisePortablePath(
      filePath,
    );

  const isAllowed =
    metadata.scan
      .analysisFiles
      .some(
        (file) =>
          normalisePortablePath(
            file.path,
          ) ===
          safeFilePath,
      );

  if (
    !isAllowed
  ) {
    throw createRepairError(
      "Repair target is not part of the repository analysis allowlist.",
      409,
      "REPAIR_FILE_NOT_ALLOWLISTED",
    );
  }
}


/*
 * =========================================================
 * TARGET FILE
 * =========================================================
 */

async function resolveValidatedTargetPath({
  repositoryId,
  metadata,
  filePath,
}) {
  const repositoryRootPath =
    getRepositoryRootPath({
      repositoryId,
      metadata,
    });

  const targetPath =
    resolvePathInsideRoot({
      rootPath:
        repositoryRootPath,

      relativePath:
        filePath,
    });

  const stats =
    await lstat(
      targetPath,
    ).catch(
      () => null,
    );

  if (
    !stats ||
    !stats.isFile() ||
    stats.isSymbolicLink()
  ) {
    throw createRepairError(
      "Repair target is missing or unsafe.",
      409,
      "REPAIR_TARGET_INVALID",
    );
  }

  return targetPath;
}


/*
 * =========================================================
 * BACKUP
 * =========================================================
 */

async function createBackup({
  repositoryId,
  analysisId,
  repairId,
  filePath,
  content,
  mode,
}) {
  const root =
    path.join(
      BACKUP_ROOT,
      repositoryId,
      analysisId,
      mode,
      repairId,
    );

  const backupPath =
    resolvePathInsideRoot({
      rootPath:
        root,

      relativePath:
        filePath,
    });

  await mkdir(
    path.dirname(
      backupPath,
    ),
    {
      recursive:
        true,
    },
  );

  await writeFile(
    backupPath,
    content,
    "utf8",
  );

  return backupPath;
}


/*
 * =========================================================
 * JSON AUDIT
 * =========================================================
 */

async function saveJsonRecord(
  filePath,
  record,
) {
  await mkdir(
    path.dirname(
      filePath,
    ),
    {
      recursive:
        true,
    },
  );

  await writeFile(
    filePath,
    `${JSON.stringify(
      record,
      null,
      2,
    )}\n`,
    "utf8",
  );
}


/*
 * =========================================================
 * ISSUE AUDIT
 * =========================================================
 */

async function saveIssueAudit({
  repositoryId,
  analysisId,
  issueId,
  record,
}) {
  const filePath =
    path.join(
      REPAIR_RECORD_ROOT,
      repositoryId,
      analysisId,
      "issues",
      `${issueId}.json`,
    );

  await saveJsonRecord(
    filePath,
    record,
  );
}


/*
 * =========================================================
 * FILE AUDIT
 * =========================================================
 */

async function saveFileAudit({
  repositoryId,
  analysisId,
  repairId,
  record,
}) {
  const filePath =
    path.join(
      REPAIR_RECORD_ROOT,
      repositoryId,
      analysisId,
      "file-repairs",
      `${repairId}.json`,
    );

  await saveJsonRecord(
    filePath,
    record,
  );
}


/*
 * =========================================================
 * OVERLAP
 * =========================================================
 */

function repairRangesOverlap(
  first,
  second,
) {
  return (
    first.lineStart <=
      second.lineEnd &&
    second.lineStart <=
      first.lineEnd
  );
}


/*
 * =========================================================
 * OVERLAP PARTITION
 * =========================================================
 */

function partitionOverlappingIssues(
  issues,
) {
  const overlappingIds =
    new Set();

  for (
    let i = 0;
    i < issues.length;
    i += 1
  ) {
    for (
      let j = i + 1;
      j < issues.length;
      j += 1
    ) {
      if (
        repairRangesOverlap(
          issues[i],
          issues[j],
        )
      ) {
        overlappingIds.add(
          issues[i].issueId,
        );

        overlappingIds.add(
          issues[j].issueId,
        );
      }
    }
  }

  return {
    repairable:
      issues.filter(
        (issue) =>
          !overlappingIds.has(
            issue.issueId,
          ),
      ),

    overlapping:
      issues.filter(
        (issue) =>
          overlappingIds.has(
            issue.issueId,
          ),
      ),
  };
}


/*
 * =========================================================
 * SPECIFIC ACCEPTED ISSUE REPAIR
 * =========================================================
 */

export async function repairAcceptedRepositoryIssue({
  repositoryId,
  analysisId,
  issueId,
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

  const safeIssueId =
    validateIdentifier(
      issueId,
      "Issue ID",
    );

  /*
   * =====================================================
   * ACCEPT CHECK
   * =====================================================
   */

  const decision =
    await getRepositoryIssueDecision({
      repositoryId:
        safeRepositoryId,

      analysisId:
        safeAnalysisId,

      issueId:
        safeIssueId,
    });

  if (
    decision?.decision !==
    ISSUE_DECISION.ACCEPTED
  ) {
    throw createRepairError(
      "This issue has not been accepted for repair.",
      409,
      "ISSUE_NOT_ACCEPTED",
    );
  }

  /*
   * =====================================================
   * LOAD DATA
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

      loadCompletedAnalysis({
        repositoryId:
          safeRepositoryId,

        analysisId:
          safeAnalysisId,
      }),
    ]);

  if (
    !metadata?.scan
      ?.analysisFiles
  ) {
    throw createRepairError(
      "Repository metadata is unavailable for repair.",
      404,
      "REPOSITORY_METADATA_NOT_FOUND",
    );
  }

  /*
   * =====================================================
   * FIND ISSUE
   * =====================================================
   */

  const match =
    findIssueInAnalysis({
      analysisResult,

      issueId:
        safeIssueId,
    });

  if (
    !match
  ) {
    throw createRepairError(
      "Accepted issue was not found in the original analysis.",
      404,
      "ANALYSIS_ISSUE_NOT_FOUND",
    );
  }

  const {
    file,
    issue,
  } =
    match;

  /*
   * =====================================================
   * SAFETY
   * =====================================================
   */

  if (
    !isIssueSafeForRepair(
      issue,
    )
  ) {
    throw createRepairError(
      "This issue is not eligible for safe automatic repair.",
      409,
      "ISSUE_NOT_SAFE_FOR_REPAIR",
    );
  }

  const issueFilePath =
    normalisePortablePath(
      issue.filePath,
    );

  const summaryFilePath =
    normalisePortablePath(
      file.filePath,
    );

  if (
    issueFilePath !==
    summaryFilePath
  ) {
    throw createRepairError(
      "Issue file ownership does not match the analysed file.",
      409,
      "REPAIR_FILE_OWNERSHIP_MISMATCH",
    );
  }

  if (
    isEvaluationTestFile(
      issueFilePath,
      {
        category:
          file?.category ??
          file?.fileCategory ??
          null,
      },
    )
  ) {
    throw createRepairError(
      "Test/evaluation files are read-only during repair so before/after verification uses the same test suite.",
      409,
      "REPAIR_TEST_FILE_READ_ONLY",
      {
        filePath:
          issueFilePath,
      },
    );
  }

  /*
   * =====================================================
   * ALLOWLIST
   * =====================================================
   */

  ensureFileAllowlisted({
    metadata,

    filePath:
      issueFilePath,
  });

  /*
   * =====================================================
   * TARGET
   * =====================================================
   */

  const targetPath =
    await resolveValidatedTargetPath({
      repositoryId:
        safeRepositoryId,

      metadata,

      filePath:
        issueFilePath,
    });

  /*
   * =====================================================
   * CURRENT CONTENT
   * =====================================================
   */

  const originalContent =
    await readFile(
      targetPath,
      "utf8",
    );

  const beforeHash =
    sha256(
      originalContent,
    );

  /*
   * =====================================================
   * SAFE PATCH
   * =====================================================
   */

  const patch =
    buildExactSafePatch({
      content:
        originalContent,

      issue,
    });

  /*
   * Already applied.
   */
  if (
    patch.status ===
    "already-applied"
  ) {
    return {
      repositoryId:
        safeRepositoryId,

      analysisId:
        safeAnalysisId,

      issueId:
        safeIssueId,

      filePath:
        issueFilePath,

      status:
        "already_applied",

      changed:
        false,

      matchStrategy:
        patch.matchStrategy,

      beforeHash,

      afterHash:
        beforeHash,

      rollbackPerformed:
        false,
    };
  }

  /*
   * =====================================================
   * VALIDATE BEFORE WRITE
   * =====================================================
   */

  const validation =
    await validateSourceSyntax({
      filePath:
        issueFilePath,

      content:
        patch.patchedContent,
    });

  /*
   * =====================================================
   * BACKUP
   * =====================================================
   */

  const repairId =
    safeIssueId;

  const backupPath =
    await createBackup({
      repositoryId:
        safeRepositoryId,

      analysisId:
        safeAnalysisId,

      repairId,

      filePath:
        issueFilePath,

      content:
        originalContent,

      mode:
        "issues",
    });

  /*
   * =====================================================
   * WRITE
   * =====================================================
   */

  try {
    await writeFile(
      targetPath,
      patch.patchedContent,
      "utf8",
    );

    /*
     * Read file again from disk.
     */
    const writtenContent =
      await readFile(
        targetPath,
        "utf8",
      );

    /*
     * Post-write validation.
     */
    await validateSourceSyntax({
      filePath:
        issueFilePath,

      content:
        writtenContent,
    });

    const afterHash =
      sha256(
        writtenContent,
      );

    const appliedAt =
      new Date()
        .toISOString();

    /*
     * Audit.
     */
    await saveIssueAudit({
      repositoryId:
        safeRepositoryId,

      analysisId:
        safeAnalysisId,

      issueId:
        safeIssueId,

      record: {
        schemaVersion:
          "1.1",

        repairMode:
          "issue",

        repositoryId:
          safeRepositoryId,

        analysisId:
          safeAnalysisId,

        issueId:
          safeIssueId,

        filePath:
          issueFilePath,

        status:
          "applied",

        matchStrategy:
          patch.matchStrategy,

        beforeHash,

        afterHash,

        validator:
          validation.validator,

        backupPath,

        appliedAt,
      },
    });

    return {
      repositoryId:
        safeRepositoryId,

      analysisId:
        safeAnalysisId,

      issueId:
        safeIssueId,

      filePath:
        issueFilePath,

      status:
        "applied",

      changed:
        true,

      matchStrategy:
        patch.matchStrategy,

      beforeHash,

      afterHash,

      validator:
        validation.validator,

      beforeSnippet:
        patch.beforeSnippet,

      afterSnippet:
        patch.afterSnippet,

      rollbackPerformed:
        false,

      appliedAt,
    };
  } catch (error) {
    /*
     * ===================================================
     * ROLLBACK
     * ===================================================
     */

    try {
      await writeFile(
        targetPath,
        originalContent,
        "utf8",
      );
    } catch (
      rollbackError
    ) {
      throw createRepairError(
        "Repair failed and automatic rollback also failed.",
        500,
        "REPAIR_AND_ROLLBACK_FAILED",
        {
          repairError:
            error.message,

          rollbackError:
            rollbackError.message,

          filePath:
            issueFilePath,
        },
      );
    }

    /*
     * Rolled back audit.
     */
    await saveIssueAudit({
      repositoryId:
        safeRepositoryId,

      analysisId:
        safeAnalysisId,

      issueId:
        safeIssueId,

      record: {
        schemaVersion:
          "1.1",

        repairMode:
          "issue",

        repositoryId:
          safeRepositoryId,

        analysisId:
          safeAnalysisId,

        issueId:
          safeIssueId,

        filePath:
          issueFilePath,

        status:
          "rolled_back",

        beforeHash,

        backupPath,

        rollbackPerformed:
          true,

        failedAt:
          new Date()
            .toISOString(),

        reason:
          error.message,
      },
    });

    throw createRepairError(
      "Repair failed validation and the original file was restored.",
      409,
      "REPAIR_ROLLED_BACK",
      {
        filePath:
          issueFilePath,

        rollbackPerformed:
          true,

        reason:
          error.message,
      },
    );
  }
}


/*
 * =========================================================
 * FIX THIS FILE
 * =========================================================
 */

export async function repairAcceptedRepositoryFile({
  repositoryId,
  analysisId,
  filePath,
  repairAllEligible = false,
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

  const safeFilePath =
    normalisePortablePath(
      filePath,
    );

  /*
   * =====================================================
   * LOAD DATA
   * =====================================================
   */

const [
  metadata,
  analysisResult,
  storedAcceptedIssueIds,
] = await Promise.all([
  getRepositoryMetadata(
    safeRepositoryId,
  ),

  loadCompletedAnalysis({
    repositoryId:
      safeRepositoryId,

    analysisId:
      safeAnalysisId,
  }),

  repairAllEligible
    ? Promise.resolve([])
    : getAcceptedIssueIdsForFile({
        repositoryId:
          safeRepositoryId,

        analysisId:
          safeAnalysisId,

        filePath:
          safeFilePath,
      }),
]);

  /*
   * =====================================================
   * FILE EXISTS IN ANALYSIS
   * =====================================================
   */

  const analysedFile =
    findFileInAnalysis({
      analysisResult,

      filePath:
        safeFilePath,
    });

  if (
    !analysedFile
  ) {
    throw createRepairError(
      "The requested file was not found in this analysis.",
      404,
      "ANALYSED_FILE_NOT_FOUND",
    );
  }

  if (
    isEvaluationTestFile(
      safeFilePath,
      {
        category:
          analysedFile?.category ??
          analysedFile?.fileCategory ??
          null,
      },
    )
  ) {
    throw createRepairError(
      "Test/evaluation files are read-only during repair so before/after verification uses the same test suite.",
      409,
      "REPAIR_TEST_FILE_READ_ONLY",
      {
        filePath:
          safeFilePath,
      },
    );
  }

  /*
   * =====================================================
   * ALLOWLIST
   * =====================================================
   */

  ensureFileAllowlisted({
    metadata,

    filePath:
      safeFilePath,
  });

  /*
   * =====================================================
   * ACCEPTED IDS
   * =====================================================
   */

const acceptedIssueIds =
  repairAllEligible
    ? (analysedFile.issues ?? [])
        .filter(
          isIssueSafeForRepair,
        )
        .map(
          (issue) =>
            issue.issueId,
        )
    : Array.isArray(
          storedAcceptedIssueIds,
        )
      ? storedAcceptedIssueIds
      : [];

if (
  acceptedIssueIds.length === 0
) {
  throw createRepairError(
    repairAllEligible
      ? "No repairable issues are available for this file."
      : "No accepted issues are available for this file.",

    409,

    repairAllEligible
      ? "NO_REPAIRABLE_ISSUES_FOR_FILE"
      : "NO_ACCEPTED_ISSUES_FOR_FILE",
  );
}

const acceptedSet =
  new Set(
    acceptedIssueIds,
  );

const acceptedIssues =
  (
    analysedFile.issues ??
    []
  ).filter(
    (issue) =>
      acceptedSet.has(
        issue.issueId,
      ),
  );

  /*
   * =====================================================
   * SAFE / UNSAFE
   * =====================================================
   */

  const eligibleIssues =
    acceptedIssues.filter(
      isIssueSafeForRepair,
    );

  const unsafeAcceptedIssues =
    acceptedIssues.filter(
      (issue) =>
        !isIssueSafeForRepair(
          issue,
        ),
    );

  /*
   * =====================================================
   * OVERLAP DETECTION
   * =====================================================
   */

  const {
    repairable,
    overlapping,
  } =
    partitionOverlappingIssues(
      eligibleIssues,
    );

  /*
   * Bottom to top.
   */
  const orderedIssues =
    [...repairable]
      .sort(
        (
          first,
          second,
        ) =>
          second.lineStart -
            first.lineStart ||
          second.lineEnd -
            first.lineEnd,
      );

  /*
   * =====================================================
   * TARGET
   * =====================================================
   */

  const targetPath =
    await resolveValidatedTargetPath({
      repositoryId:
        safeRepositoryId,

      metadata,

      filePath:
        safeFilePath,
    });

  /*
   * =====================================================
   * ORIGINAL FILE
   * =====================================================
   */

  const originalContent =
    await readFile(
      targetPath,
      "utf8",
    );

  const beforeHash =
    sha256(
      originalContent,
    );

  /*
   * All preflight modifications stay in memory.
   */
  let workingContent =
    originalContent;

  const appliedPlans = [];

  const alreadyApplied = [];

  const skippedIssues = [];

  /*
   * =====================================================
   * UNSAFE ACCEPTED
   * =====================================================
   */

  for (
    const issue
    of unsafeAcceptedIssues
  ) {
    skippedIssues.push({
      issueId:
        issue.issueId,

      title:
        issue.title,

      reason:
        "ISSUE_NOT_SAFE_FOR_REPAIR",
    });
  }

  /*
   * =====================================================
   * OVERLAPS
   * =====================================================
   */

  for (
    const issue
    of overlapping
  ) {
    skippedIssues.push({
      issueId:
        issue.issueId,

      title:
        issue.title,

      lineStart:
        issue.lineStart,

      lineEnd:
        issue.lineEnd,

      reason:
        "OVERLAPPING_ACCEPTED_REPAIR",
    });
  }

  /*
   * =====================================================
   * PREFLIGHT EACH ISSUE
   * =====================================================
   */

  for (
    const issue
    of orderedIssues
  ) {
    let patch;

    try {
      patch =
        buildExactSafePatch({
          content:
            workingContent,

          issue,
        });
    } catch (error) {
      if (
        [
          "STALE_REPAIR_EVIDENCE",
          "REPAIR_EVIDENCE_MISSING",
          "STALE_REPAIR_LINE_RANGE",
          "AMBIGUOUS_REPAIR_EVIDENCE",
        ].includes(
          error?.code,
        )
      ) {
        skippedIssues.push({
          issueId:
            issue.issueId,

          title:
            issue.title,

          reason:
            error.code,

          details:
            error.details ??
            null,
        });

        continue;
      }

      throw error;
    }

    /*
     * Already repaired.
     */
    if (
      patch.status ===
      "already-applied"
    ) {
      alreadyApplied.push({
        issueId:
          issue.issueId,

        title:
          issue.title,

        status:
          "already_applied",

        matchStrategy:
          patch.matchStrategy,
      });

      continue;
    }

    /*
     * Validate cumulative proposed file.
     */
    try {
      await validateSourceSyntax({
        filePath:
          safeFilePath,

        content:
          patch.patchedContent,
      });
    } catch (error) {
      skippedIssues.push({
        issueId:
          issue.issueId,

        title:
          issue.title,

        reason:
          error?.code ??
          "REPAIR_SYNTAX_VALIDATION_FAILED",

        details:
          error.details ??
          null,
      });

      continue;
    }

    workingContent =
      patch.patchedContent;

    appliedPlans.push({
      issue,

      beforeSnippet:
        patch.beforeSnippet,

      afterSnippet:
        patch.afterSnippet,

      matchStrategy:
        patch.matchStrategy,
    });
  }

  /*
   * =====================================================
   * NOTHING TO APPLY
   * =====================================================
   */

  if (
    appliedPlans.length === 0
  ) {
    return {
      repositoryId:
        safeRepositoryId,

      analysisId:
        safeAnalysisId,

      filePath:
        safeFilePath,

      status:
        "nothing_applied",

      changed:
        false,

      acceptedIssueCount:
        acceptedIssueIds.length,

      appliedIssueCount:
        0,

      alreadyAppliedCount:
        alreadyApplied.length,

      skippedIssueCount:
        skippedIssues.length,

      alreadyApplied,

      skippedIssues,

      beforeHash,

      afterHash:
        beforeHash,

      rollbackPerformed:
        false,
    };
  }

  /*
   * =====================================================
   * FINAL PRE-WRITE VALIDATION
   * =====================================================
   */

  const validation =
    await validateSourceSyntax({
      filePath:
        safeFilePath,

      content:
        workingContent,
    });

  /*
   * =====================================================
   * TRANSACTION ID
   * =====================================================
   */

  const repairId =
    randomUUID();

  /*
   * =====================================================
   * BACKUP
   * =====================================================
   */

  const backupPath =
    await createBackup({
      repositoryId:
        safeRepositoryId,

      analysisId:
        safeAnalysisId,

      repairId,

      filePath:
        safeFilePath,

      content:
        originalContent,

      mode:
        "file-repairs",
    });

  /*
   * =====================================================
   * WRITE TRANSACTION
   * =====================================================
   */

  try {
    await writeFile(
      targetPath,
      workingContent,
      "utf8",
    );

    const writtenContent =
      await readFile(
        targetPath,
        "utf8",
      );

    /*
     * Post-write validation.
     */
    await validateSourceSyntax({
      filePath:
        safeFilePath,

      content:
        writtenContent,
    });

    const afterHash =
      sha256(
        writtenContent,
      );

    const appliedAt =
      new Date()
        .toISOString();

    /*
     * ===================================================
     * PER ISSUE AUDITS
     * ===================================================
     */

    for (
      const plan
      of appliedPlans
    ) {
      await saveIssueAudit({
        repositoryId:
          safeRepositoryId,

        analysisId:
          safeAnalysisId,

        issueId:
          plan.issue.issueId,

        record: {
          schemaVersion:
            "1.1",

          repairMode:
            "file",

          repairId,

          repositoryId:
            safeRepositoryId,

          analysisId:
            safeAnalysisId,

          issueId:
            plan.issue.issueId,

          filePath:
            safeFilePath,

          status:
            "applied",

          matchStrategy:
            plan.matchStrategy,

          beforeHash,

          afterHash,

          validator:
            validation.validator,

          backupPath,

          appliedAt,
        },
      });
    }

    /*
     * ===================================================
     * FILE TRANSACTION AUDIT
     * ===================================================
     */

    await saveFileAudit({
      repositoryId:
        safeRepositoryId,

      analysisId:
        safeAnalysisId,

      repairId,

      record: {
        schemaVersion:
          "1.1",

        repairMode:
          "file",

        repairId,

        repositoryId:
          safeRepositoryId,

        analysisId:
          safeAnalysisId,

        filePath:
          safeFilePath,

        status:
          "applied",

        acceptedIssueCount:
          acceptedIssueIds.length,

        appliedIssueIds:
          appliedPlans.map(
            (plan) =>
              plan.issue.issueId,
          ),

        alreadyAppliedIssueIds:
          alreadyApplied.map(
            (item) =>
              item.issueId,
          ),

        skippedIssues,

        beforeHash,

        afterHash,

        validator:
          validation.validator,

        backupPath,

        appliedAt,
      },
    });

    /*
     * ===================================================
     * PUBLIC RESULT
     * ===================================================
     */

    return {
      repositoryId:
        safeRepositoryId,

      analysisId:
        safeAnalysisId,

      repairId,

      filePath:
        safeFilePath,

      status:
        "applied",

      changed:
        true,

      acceptedIssueCount:
        acceptedIssueIds.length,

      appliedIssueCount:
        appliedPlans.length,

      alreadyAppliedCount:
        alreadyApplied.length,

      skippedIssueCount:
        skippedIssues.length,

      appliedIssues:
        appliedPlans.map(
          (plan) => ({
            issueId:
              plan.issue.issueId,

            title:
              plan.issue.title,

            severity:
              plan.issue.severity,

            matchStrategy:
              plan.matchStrategy,

            beforeSnippet:
              plan.beforeSnippet,

            afterSnippet:
              plan.afterSnippet,

            status:
              "applied",
          }),
        ),

      alreadyApplied,

      skippedIssues,

      beforeHash,

      afterHash,

      validator:
        validation.validator,

      rollbackPerformed:
        false,

      appliedAt,
    };
  } catch (error) {
    /*
     * ===================================================
     * WHOLE FILE ROLLBACK
     * ===================================================
     */

    try {
      await writeFile(
        targetPath,
        originalContent,
        "utf8",
      );
    } catch (
      rollbackError
    ) {
      throw createRepairError(
        "File repair failed and rollback also failed.",
        500,
        "FILE_REPAIR_AND_ROLLBACK_FAILED",
        {
          filePath:
            safeFilePath,

          repairError:
            error.message,

          rollbackError:
            rollbackError.message,
        },
      );
    }

    /*
     * Rollback audit.
     */
    await saveFileAudit({
      repositoryId:
        safeRepositoryId,

      analysisId:
        safeAnalysisId,

      repairId,

      record: {
        schemaVersion:
          "1.1",

        repairMode:
          "file",

        repairId,

        repositoryId:
          safeRepositoryId,

        analysisId:
          safeAnalysisId,

        filePath:
          safeFilePath,

        status:
          "rolled_back",

        beforeHash,

        backupPath,

        rollbackPerformed:
          true,

        failedAt:
          new Date()
            .toISOString(),

        reason:
          error.message,
      },
    });

    throw createRepairError(
      "File repair failed and all changes were rolled back.",
      409,
      "FILE_REPAIR_ROLLED_BACK",
      {
        filePath:
          safeFilePath,

        rollbackPerformed:
          true,

        reason:
          error.message,
      },
    );
  }
}

/*
 * =========================================================
 * REPAIR ENTIRE REPOSITORY
 * =========================================================
 *
 * The user pressing "Repair All" is the consent boundary for
 * every backend-verified safe issue in every programming file.
 * Files are processed sequentially so a failure in one file does
 * not corrupt another file and each file keeps its own rollback.
 */
export async function repairEntireRepository({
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

  const analysisResult =
    await loadCompletedAnalysis({
      repositoryId:
        safeRepositoryId,
      analysisId:
        safeAnalysisId,
    });

  const candidateFiles =
    (analysisResult.files ?? [])
      .filter(
        (file) =>
          !isEvaluationTestFile(
            file?.filePath,
            {
              category: file?.category ?? file?.fileCategory,
            },
          ) &&
          isProgrammingSourceFile(
            file?.filePath,
            {
              language: file?.language,
              category: file?.category ?? file?.fileCategory,
            },
          ) &&
          (file?.issues ?? []).some(
            isIssueSafeForRepair,
          ),
      );

  if (candidateFiles.length === 0) {
    return {
      repositoryId:
        safeRepositoryId,
      analysisId:
        safeAnalysisId,
      status:
        "nothing_applied",
      candidateFileCount:
        0,
      processedFileCount:
        0,
      changedFileCount:
        0,
      failedFileCount:
        0,
      appliedIssueCount:
        0,
      alreadyAppliedCount:
        0,
      skippedIssueCount:
        0,
      downloadReady:
        false,
      files:
        [],
      failures:
        [],
    };
  }

  const files = [];
  const failures = [];

  let changedFileCount = 0;
  let appliedIssueCount = 0;
  let alreadyAppliedCount = 0;
  let skippedIssueCount = 0;

  for (const file of candidateFiles) {
    try {
      const result =
        await repairAcceptedRepositoryFile({
          repositoryId:
            safeRepositoryId,
          analysisId:
            safeAnalysisId,
          filePath:
            file.filePath,
          repairAllEligible:
            true,
        });

      files.push(result);

      if (result.changed === true) {
        changedFileCount += 1;
      }

      appliedIssueCount +=
        Number(
          result.appliedIssueCount ??
          0,
        );

      alreadyAppliedCount +=
        Number(
          result.alreadyAppliedCount ??
          0,
        );

      skippedIssueCount +=
        Number(
          result.skippedIssueCount ??
          0,
        );
    } catch (error) {
      failures.push({
        filePath:
          file.filePath,
        code:
          error?.code ??
          "FILE_REPAIR_FAILED",
        message:
          error?.message ??
          "File repair failed.",
        details:
          error?.details ??
          null,
      });
    }
  }

  const failedFileCount =
    failures.length;

  const downloadReady =
    changedFileCount > 0 ||
    alreadyAppliedCount > 0;

  let status =
    "completed";

  if (
    !downloadReady &&
    failedFileCount > 0
  ) {
    status = "failed";
  } else if (
    failedFileCount > 0
  ) {
    status =
      "completed_with_warnings";
  } else if (!downloadReady) {
    status =
      "nothing_applied";
  }

  return {
    repositoryId:
      safeRepositoryId,
    analysisId:
      safeAnalysisId,
    status,
    candidateFileCount:
      candidateFiles.length,
    processedFileCount:
      files.length,
    changedFileCount,
    failedFileCount,
    appliedIssueCount,
    alreadyAppliedCount,
    skippedIssueCount,
    downloadReady,
    files,
    failures,
  };
}
