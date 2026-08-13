import path from "node:path";

import {
  buildSingleFileContext,
  FILE_CONTEXT_PROFILE,
} from "./repositoryFileContextService.js";

import {
  getRepositoryRuntimeEvidence,
} from "./repositoryRuntimeEvidenceService.js";

import {
  analyseCombinedFile,
} from "./combinedFileAnalysisService.js";

import {
  analyseRepositoryFileBatchWithGemini,
} from "./repositoryGeminiBatchAnalysisService.js";

import {
  createRepositoryAnalysisUnits,
} from "./repositoryAnalysisBatchPlanningService.js";

import {
  updateRepositoryAnalysisProgress,
} from "./repositoryAnalysisJobStore.js";

import {
  analyseFileWithGemini,
} from "./geminiDetailedFileAgent.js";

import {
  ANALYSIS_ROUTE,
  determineRepositoryFileAnalysisRoute,
} from "./repositoryAnalysisRoutingService.js";

import {
  calculateRepositoryScores,
} from "./repositoryScoringService.js";

import {
  getAutomaticRepairEligibility,
  isProgrammingSourceFile,
} from "./repositoryRepairEligibilityService.js";

import {
  createExecutionTimer,
  summariseDurations,
} from "../utils/executionTimer.js";
import {
  buildExactDuplicateReusePlan,
  cloneDuplicateAnalysisResult,
} from "./repositoryAnalysisDuplicateReuseService.js";

/*
 * =========================================================
 * ANALYSIS CONCURRENCY
 * =========================================================
 *
 * Important:
 * This is NOT a file limit.
 *
 * Example:
 * 100 eligible files + concurrency 2
 * => all 100 files are analysed, 2 at a time.
 */

function extractExactRepairOriginalCode({
  numberedContent,
  lineStart,
  lineEnd,
}) {
  if (
    typeof numberedContent !== "string"
  ) {
    return "";
  }

  const safeLineStart =
    Number.parseInt(
      String(lineStart ?? ""),
      10,
    );

  const safeLineEnd =
    Number.parseInt(
      String(lineEnd ?? ""),
      10,
    );

  if (
    !Number.isInteger(safeLineStart) ||
    !Number.isInteger(safeLineEnd) ||
    safeLineStart < 1 ||
    safeLineEnd < safeLineStart
  ) {
    return "";
  }

  const normalisedContent =
    numberedContent.replaceAll(
      "\r\n",
      "\n",
    );

  const lines =
    normalisedContent.split("\n");

  const selectedLines = [];

  for (const numberedLine of lines) {
    /*
     * Expected format:
     *
     * 1 | const x = 1;
     * 2 | return x;
     */
    const match =
      numberedLine.match(
        /^\s*(\d+)\s*\|\s?(.*)$/,
      );

    if (!match) {
      continue;
    }

    const lineNumber =
      Number.parseInt(
        match[1],
        10,
      );

    if (
      lineNumber >= safeLineStart &&
      lineNumber <= safeLineEnd
    ) {
      selectedLines.push(
        match[2],
      );
    }
  }

  const expectedLineCount =
    safeLineEnd -
    safeLineStart +
    1;

  if (
    selectedLines.length ===
    expectedLineCount
  ) {
    return selectedLines.join(
      "\n",
    );
  }

  /*
   * Fallback:
   * numbered prefixes remove karo.
   */
  const rawLines =
    lines.map(
      (line) =>
        line.replace(
          /^\s*\d+\s*\|\s?/,
          "",
        ),
    );

  if (
    safeLineStart > rawLines.length ||
    safeLineEnd > rawLines.length
  ) {
    return "";
  }

  const extracted =
    rawLines
      .slice(
        safeLineStart - 1,
        safeLineEnd,
      )
      .join("\n");

  if (!extracted.trim()) {
    return "";
  }

  return extracted;
}


function attachExactRepairAnchors({
  result,
  fileContext,
}) {
  if (
    !result ||
    !Array.isArray(result.findings)
  ) {
    return result;
  }

  const numberedContent =
    fileContext?.targetFile?.content;

  const findings = result.findings.map(
    (issue) => {
      const repairOriginalCode =
        extractExactRepairOriginalCode({
          numberedContent,
          lineStart: issue?.lineStart,
          lineEnd: issue?.lineEnd,
        });

      const anchoredIssue = {
        ...issue,
        repairOriginalCode,

        engineeringDetails:
          issue?.engineeringDetails
            ? {
                ...issue.engineeringDetails,
                repairOriginalCode:
                  issue?.repairSource === "engineering" ||
                  issue?.repairSource === "engineering+security" ||
                  !issue?.repairSource
                    ? repairOriginalCode
                    : issue.engineeringDetails.repairOriginalCode ?? null,
              }
            : null,

        securityDetails:
          issue?.securityDetails
            ? {
                ...issue.securityDetails,
                repairOriginalCode:
                  issue?.repairSource === "security" ||
                  issue?.repairSource === "engineering+security"
                    ? repairOriginalCode
                    : issue.securityDetails.repairOriginalCode ?? null,
              }
            : null,
      };

      const eligibility =
        getAutomaticRepairEligibility(
          anchoredIssue,
        );

      return {
        ...anchoredIssue,

        /*
         * Final backend-controlled flag.
         * Frontend should show Accept Fix only when true.
         */
        autoFixable: eligibility.safe,

        automaticRepairReason:
          eligibility.reason,

        repairSource:
          eligibility.safe
            ? (
                issue?.repairSource ??
                "engineering"
              )
            : null,
      };
    },
  );

  return {
    ...result,
    findings,
    autoFixableCount:
      findings.filter(
        (issue) =>
          issue.autoFixable === true,
      ).length,
  };
}


const ANALYSIS_CONCURRENCY = Math.max(
  1,
  Math.min(
    12,
    Number(
      process.env.REPOSITORY_ANALYSIS_CONCURRENCY ?? 6,
    ),
  ),
);

/*
 * Product analysis batches several complete small files into one Gemini
 * interaction. This does NOT limit repository coverage: every eligible file is
 * still reviewed. Batching only reduces API round-trips. Large/multi-chunk
 * files keep the existing detailed per-file path.
 */
const ANALYSIS_BATCH_MAX_FILES = Math.max(
  2,
  Math.min(
    12,
    Number(process.env.REPOSITORY_ANALYSIS_BATCH_MAX_FILES ?? 8),
  ),
);

const ANALYSIS_BATCH_MAX_CHARACTERS = Math.max(
  12_000,
  Math.min(
    120_000,
    Number(process.env.REPOSITORY_ANALYSIS_BATCH_MAX_CHARACTERS ?? 64_000),
  ),
);

const ANALYSIS_BATCH_FILE_MAX_BYTES = Math.max(
  4_000,
  Math.min(
    30_000,
    Number(process.env.REPOSITORY_ANALYSIS_BATCH_FILE_MAX_BYTES ?? 30_000),
  ),
);

const ANALYSIS_UNIFIED_SINGLE_ENABLED =
  String(process.env.REPOSITORY_ANALYSIS_UNIFIED_SINGLE_ENABLED ?? "true")
    .trim()
    .toLowerCase() !== "false";

export const REPOSITORY_ANALYSIS_PROFILE = Object.freeze({
  EFFICIENT: "efficient",
  BASELINE: "baseline",
});

function normaliseAnalysisProfile(value) {
  return value === REPOSITORY_ANALYSIS_PROFILE.BASELINE
    ? REPOSITORY_ANALYSIS_PROFILE.BASELINE
    : REPOSITORY_ANALYSIS_PROFILE.EFFICIENT;
}

/*
 * =========================================================
 * DIRECTORY EXCLUSIONS
 * =========================================================
 *
 * Only dependency/build/generated/cache/private junk is
 * excluded. Other scanned text/code/config/docs files are
 * allowed through to analysis.
 */
const SKIPPED_DIRECTORY_NAMES = new Set([
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".git",
  ".ai-agent-venv",
  ".ai-agent-test-build",
  ".ai-agent-bundle",

  // Generated/cache directories.
  ".cache",
  ".next",
  ".nuxt",
  ".turbo",
  "__pycache__",
  "generated",
  "generated-src",
  "generated-sources",
]);

/*
 * =========================================================
 * LOCK FILE EXCLUSIONS
 * =========================================================
 */
const SKIPPED_LOCK_FILE_NAMES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
  "composer.lock",
  "poetry.lock",
  "pipfile.lock",
  "cargo.lock",
  "gemfile.lock",
]);

/*
 * =========================================================
 * BINARY / IMAGE / COMPILED FILE EXCLUSIONS
 * =========================================================
 */
const SKIPPED_BINARY_EXTENSIONS = new Set([
  // Images.
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".tif",
  ".tiff",
  ".svg",

  // Archives.
  ".zip",
  ".rar",
  ".7z",
  ".tar",
  ".gz",
  ".tgz",

  // Compiled / executable files.
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bin",
  ".class",
  ".jar",
  ".war",
  ".pyc",
  ".pyo",
  ".wasm",

  // Fonts.
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",

  // Media.
  ".mp3",
  ".wav",
  ".mp4",
  ".mov",
  ".avi",
  ".mkv",

  // Binary documents.
  ".pdf",
]);

/*
 * =========================================================
 * PRIVATE KEY EXCLUSIONS
 * =========================================================
 */
const PRIVATE_KEY_EXTENSIONS = new Set([
  ".key",
  ".pem",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
]);

const SEVERITY_RANK = {
  critical: 5,
  high: 4,
  medium: 3,
  low: 2,
  info: 1,
};

function normaliseRepositoryPath(filePath) {
  return String(filePath ?? "")
    .replaceAll("\\", "/")
    .replace(/^\/+/, "");
}

function getFileName(filePath) {
  return normaliseRepositoryPath(filePath)
    .split("/")
    .pop()
    ?.toLowerCase() ?? "";
}

function getPathSegments(filePath) {
  return normaliseRepositoryPath(filePath)
    .toLowerCase()
    .split("/")
    .filter(Boolean);
}

function hasSkippedDirectory(filePath) {
  return getPathSegments(filePath).some(
    (segment) => SKIPPED_DIRECTORY_NAMES.has(segment),
  );
}

function isPrivateOrSecretFile(filePath) {
  const fileName = getFileName(filePath);

  /*
   * .env
   * .env.local
   * .env.production
   * .env.development
   */
  if (
    fileName === ".env" ||
    fileName.startsWith(".env.")
  ) {
    return true;
  }

  /*
   * SSH private keys.
   */
  if (
    fileName === "id_rsa" ||
    fileName === "id_ed25519" ||
    fileName === "id_ecdsa" ||
    fileName === "id_dsa"
  ) {
    return true;
  }

  /*
   * Explicit secrets files.
   */
  if (
    fileName === "secrets.json" ||
    fileName === "secrets.yml" ||
    fileName === "secrets.yaml"
  ) {
    return true;
  }

  const extension =
    path
      .extname(fileName)
      .toLowerCase();

  return PRIVATE_KEY_EXTENSIONS.has(extension);
}

function isGeneratedFile(filePath) {
  const normalisedPath =
    normaliseRepositoryPath(
      filePath,
    ).toLowerCase();

  const fileName =
    getFileName(normalisedPath);

  /*
   * Generated/cache directory.
   */
  if (
    hasSkippedDirectory(
      normalisedPath,
    )
  ) {
    return true;
  }

  /*
   * Generated/minified files.
   */
  return (
    fileName.endsWith(".min.js") ||
    fileName.endsWith(".min.css") ||
    fileName.endsWith(".map") ||
    fileName.endsWith(".generated.js") ||
    fileName.endsWith(".generated.ts") ||
    fileName.endsWith(".generated.cs") ||
    fileName.endsWith(".g.cs")
  );
}

function shouldSkipRepositoryFile(file) {
  if (
    !file ||
    typeof file.path !== "string" ||
    !file.path.trim()
  ) {
    return true;
  }

  const filePath =
    normaliseRepositoryPath(
      file.path,
    );

  const fileName =
    getFileName(filePath);

  const extension =
    path
      .extname(fileName)
      .toLowerCase();

  /*
   * =====================================================
   * BINARY FLAG FROM SCANNER
   * =====================================================
   */

  if (
    file.isBinary === true ||
    file.binary === true ||
    String(
      file.category ?? "",
    ).toLowerCase() === "binary"
  ) {
    return true;
  }

  /*
   * =====================================================
   * DEPENDENCY / BUILD DIRECTORIES
   * =====================================================
   */

  if (
    hasSkippedDirectory(
      filePath,
    )
  ) {
    return true;
  }

  /*
   * =====================================================
   * LOCK FILES
   * =====================================================
   */

  if (
    SKIPPED_LOCK_FILE_NAMES.has(
      fileName,
    )
  ) {
    return true;
  }

  /*
   * =====================================================
   * PRIVATE FILES
   * =====================================================
   */

  if (
    isPrivateOrSecretFile(
      filePath,
    )
  ) {
    return true;
  }

  /*
   * =====================================================
   * GENERATED FILES
   * =====================================================
   */

  if (
    isGeneratedFile(
      filePath,
    )
  ) {
    return true;
  }

  /*
   * =====================================================
   * BINARY / IMAGE FILES
   * =====================================================
   */

  if (
    SKIPPED_BINARY_EXTENSIONS.has(
      extension,
    )
  ) {
    return true;
  }

  return false;
}

/*
 * =========================================================
 * SHOULD ANALYSE FILE?
 * =========================================================
 *
 * Important:
 *
 * No source/test/config-only restriction.
 *
 * Everything in metadata.scan.analysisFiles will be
 * analysed unless it is explicitly unsafe/unwanted.
 */
function shouldAnalyseFile(file) {
  if (
    !file ||
    typeof file.path !== "string" ||
    !file.path.trim()
  ) {
    return false;
  }

  /*
   * Empty file doesn't need Gemini.
   */
  if (
    Number(file.sizeBytes) === 0
  ) {
    return false;
  }

  /*
   * All remaining scanned files allowed.
   */
  return !shouldSkipRepositoryFile(file);
}

/*
 * =========================================================
 * FILE CATEGORY PRIORITY
 * =========================================================
 *
 * Priority sirf order control karti hai.
 * File ko skip nahi karti.
 */
function getCategoryPriority(category) {
  switch (category) {
    case "source":
      return 1;

    case "test":
      return 2;

    case "configuration":
      return 3;

    case "documentation":
      return 4;

    default:
      return 10;
  }
}

/*
 * =========================================================
 * SECURITY IMPORTANT PATH PRIORITY
 * =========================================================
 */
function getPathPriority(filePath) {
  const lowerPath =
    String(
      filePath ?? "",
    ).toLowerCase();

  const importantWords = [
    "auth",
    "login",
    "user",
    "permission",
    "role",
    "security",
    "token",
    "session",
    "password",
    "upload",
    "payment",
    "admin",
    "middleware",
  ];

  return importantWords.some(
    (word) =>
      lowerPath.includes(word),
  )
    ? 0
    : 1;
}

/*
 * =========================================================
 * SELECT ANALYSIS FILES
 * =========================================================
 *
 * NO:
 *
 * .slice(0, 5)
 *
 * NO:
 *
 * REPOSITORY_ANALYSIS_MAX_FILES
 *
 * All eligible files are returned.
 */
function selectAnalysisFiles(metadata) {
  const allFiles =
    metadata?.scan
      ?.analysisFiles;

  if (
    !Array.isArray(allFiles)
  ) {
    return [];
  }

  const selectedFiles =
    allFiles
      .filter(
        shouldAnalyseFile,
      )
      .sort(
        (
          first,
          second,
        ) => {
          /*
           * Security-sensitive files first.
           */
          const pathDifference =
            getPathPriority(
              first.path,
            ) -
            getPathPriority(
              second.path,
            );

          if (
            pathDifference !== 0
          ) {
            return pathDifference;
          }

          /*
           * Then category priority.
           */
          const categoryDifference =
            getCategoryPriority(
              first.category,
            ) -
            getCategoryPriority(
              second.category,
            );

          if (
            categoryDifference !== 0
          ) {
            return categoryDifference;
          }

          /*
           * Stable alphabetical order.
           */
          return String(
            first.path,
          ).localeCompare(
            String(
              second.path,
            ),
          );
        },
      );

  /*
   * Development log.
   */
  if (
    process.env.NODE_ENV !==
    "production"
  ) {
    console.log(
      "[Repository Analysis Selection]",
      {
        scannedFiles:
          allFiles.length,

        selectedFiles:
          selectedFiles.length,

        skippedFiles:
          allFiles.length -
          selectedFiles.length,

        concurrency:
          ANALYSIS_CONCURRENCY,

        files:
          selectedFiles.map(
            (file) =>
              file.path,
          ),
      },
    );
  }

  return selectedFiles;
}


/*
 * =========================================================
 * HIGH-SPEED ANALYSIS UNITS
 * =========================================================
 */
function createAnalysisUnits({ files, metadata, analysisProfile }) {
  return createRepositoryAnalysisUnits({
    files,
    metadata,
    batchingEnabled:
      normaliseAnalysisProfile(analysisProfile) !== REPOSITORY_ANALYSIS_PROFILE.BASELINE,
    maxFilesPerBatch: ANALYSIS_BATCH_MAX_FILES,
    maxBatchCharacters: ANALYSIS_BATCH_MAX_CHARACTERS,
    maxBatchFileBytes: ANALYSIS_BATCH_FILE_MAX_BYTES,
  });
}

/*
 * =========================================================
 * EMPTY SEVERITY COUNTS
 * =========================================================
 */
function createEmptySeverityCounts() {
  return {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
  };
}

/*
 * =========================================================
 * CATEGORY COUNTS
 * =========================================================
 */
function createCategoryCounts() {
  return {};
}

function addCategoryCount(
  counts,
  category,
) {
  if (
    !category ||
    typeof category !==
      "string"
  ) {
    return;
  }

  if (
    !Object.hasOwn(
      counts,
      category,
    )
  ) {
    counts[
      category
    ] = 0;
  }

  counts[
    category
  ] += 1;
}

/*
 * =========================================================
 * TOKEN USAGE
 * =========================================================
 */
function createEmptyUsage() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    totalTokens: 0,
    requestCount: 0,
  };
}

function addUsage(
  total,
  usage,
) {
  if (!usage) {
    return;
  }

  total.inputTokens +=
    Number(
      usage.inputTokens ??
      0,
    );

  total.outputTokens +=
    Number(
      usage.outputTokens ??
      0,
    );

  total.thinkingTokens +=
    Number(
      usage.thinkingTokens ??
      0,
    );

  total.totalTokens +=
    Number(
      usage.totalTokens ??
      0,
    );

  total.requestCount +=
    Number(
      usage.requestCount ??
      0,
    );
}

/*
 * =========================================================
 * CREATE SEVERITY COUNTS FROM FINDINGS
 * =========================================================
 */
function createSeverityCountsFromFindings(
  findings,
) {
  const counts =
    createEmptySeverityCounts();

  for (
    const finding
    of findings ?? []
  ) {
    const severity =
      String(
        finding?.severity ??
        "",
      )
        .trim()
        .toLowerCase();

    if (
      Object.hasOwn(
        counts,
        severity,
      )
    ) {
      counts[
        severity
      ] += 1;
    }
  }

  return counts;
}

/*
 * =========================================================
 * ENGINEERING FINDING → MERGED ISSUE
 * =========================================================
 */
function convertEngineeringFindingToMergedIssue(
  finding,
) {
  const replacementCode =
    typeof finding
      ?.replacementCode ===
      "string"
      ? finding
          .replacementCode
      : "";

  const autoFixable =
    finding
      ?.autoFixable ===
      true &&
    replacementCode
      .trim()
      .length >
      0;

  return {
    issueId:
      finding.id,

    sourceIssueIds: [
      finding.id,
    ],

    analysisTypes: [
      "engineering",
    ],

    filePath:
      finding.filePath,

    lineStart:
      finding.lineStart,

    lineEnd:
      finding.lineEnd,

    categories: [
      finding.category,
    ],

    primaryCategory:
      finding.category,

    severity:
      finding.severity,

    confidence:
      finding.confidence,

    title:
      finding.title,

    description:
      finding.description,

    evidence:
      finding.evidence,

    suggestedFix:
      finding.suggestedFix,

    attackScenario:
      null,

    cwe:
      null,

    owaspCategory:
      null,

    /*
     * Source-specific repair evidence.
     */
    engineeringDetails: {
      title:
        finding.title,

      category:
        finding.category,

      severity:
        finding.severity,

      description:
        finding.description,

      evidence:
        finding.evidence,

      suggestedFix:
        finding.suggestedFix,

      confidence:
        finding.confidence,
    },

    securityDetails:
      null,

    replacementCode,

    autoFixable,

    repairConflict:
      false,

    repairSource:
      autoFixable
        ? "engineering"
        : null,

    status:
      finding.reviewStatus ??
      "pending",
  };
}

/*
 * =========================================================
 * NORMALISE ENGINEERING-ONLY RESULT
 * =========================================================
 */
function normaliseEngineeringOnlyResult({
  engineeringResult,
  routingDecision,
}) {
  const findings =
    (
      engineeringResult
        .findings ??
      []
    ).map(
      convertEngineeringFindingToMergedIssue,
    );

  const autoFixableCount =
    findings.filter(
      (finding) =>
        finding.autoFixable ===
        true,
    ).length;

  const zeroUsage =
    createEmptyUsage();

  return {
    status:
      "completed",

    filePath:
      engineeringResult
        .filePath,

    fileCategory:
      engineeringResult
        .fileCategory,

    language:
      engineeringResult
        .language,

    chunkCount:
      engineeringResult
        .chunkCount,

    analysisRoute:
      routingDecision
        .route,

    securityRelevant:
      routingDecision
        .securityRelevant,

    routingReason:
      routingDecision
        .reason,

    issueCount:
      findings.length,

    engineeringIssueCount:
      findings.length,

    securityIssueCount:
      0,

    autoFixableCount,

    repairConflictCount:
      0,

    severityCounts:
      createSeverityCountsFromFindings(
        findings,
      ),

    findings,

    metrics: {
      executionTimeMs:
        engineeringResult
          .executionTimeMs ??
        0,

      engineering: {
        rawFindingCount:
          engineeringResult
            .rawFindingCount ??
          0,

        findingCount:
          engineeringResult
            .findingCount ??
          0,

        discardedFindingCount:
          engineeringResult
            .discardedFindingCount ??
          0,

        duplicateFindingCount:
          engineeringResult
            .duplicateFindingCount ??
          0,

        usage:
          engineeringResult
            .usage ??
          zeroUsage,

        executionTimeMs:
          engineeringResult
            .executionTimeMs ??
          0,
      },

      security: {
        skipped:
          true,

        reason:
          routingDecision
            .reason,

        rawFindingCount:
          0,

        findingCount:
          0,

        discardedFindingCount:
          0,

        duplicateFindingCount:
          0,

        usage:
          zeroUsage,

        executionTimeMs:
          0,
      },

      totalUsage:
        engineeringResult
          .usage ??
        zeroUsage,
    },
  };
}

/*
 * =========================================================
 * ANALYSE ONE REPOSITORY FILE
 * =========================================================
 */
async function analyseRepositoryFile({
  repositoryId,
  workspaceRepositoryId = repositoryId,
  metadata,
  file,
  analysisId = null,
  diagnosticAnalysisId = null,
  repositoryRuntimeEvidence = null,
  analysisProfile = REPOSITORY_ANALYSIS_PROFILE.EFFICIENT,
}) {
  const resolvedProfile = normaliseAnalysisProfile(analysisProfile);

  /*
   * Build safe repository context.
   */
  const fileContext =
    await buildSingleFileContext({
      repositoryId,
      workspaceRepositoryId,
      metadata,

      filePath:
        file.path,
      analysisId,
      diagnosticAnalysisId,
      repositoryRuntimeEvidence,
      contextProfile:
        resolvedProfile === REPOSITORY_ANALYSIS_PROFILE.BASELINE
          ? FILE_CONTEXT_PROFILE.BASELINE
          : FILE_CONTEXT_PROFILE.EFFICIENT,
    });

  /*
   * Decide:
   *
   * Engineering
   *
   * OR
   *
   * Engineering + Security
   */
  const routingDecision =
    resolvedProfile === REPOSITORY_ANALYSIS_PROFILE.BASELINE
      ? {
          route: ANALYSIS_ROUTE.COMBINED,
          securityRelevant: true,
          reason: "research-baseline-all-files-combined",
        }
      : determineRepositoryFileAnalysisRoute({
          fileContext,
        });

  if (
    process.env.NODE_ENV !==
    "production"
  ) {
    console.log(
      "[Analysis Router]",
      {
        filePath:
          file.path,

        route:
          routingDecision
            .route,

        securityRelevant:
          routingDecision
            .securityRelevant,

        reason:
          routingDecision
            .reason,
      },
    );
  }

  /*
   * =====================================================
   * UNIFIED SINGLE-FILE ANALYSIS
   * =====================================================
   *
   * A complete single-chunk file does not need separate engineering and
   * security model calls. Reuse the same structured unified reviewer used by
   * repository batches, with one file. This preserves per-file coverage while
   * collapsing engineering+security into one provider request. Multi-chunk
   * files keep the detailed path because their chunk boundaries are part of
   * the evidence contract.
   */
  if (
    resolvedProfile === REPOSITORY_ANALYSIS_PROFILE.EFFICIENT &&
    ANALYSIS_UNIFIED_SINGLE_ENABLED &&
    fileContext?.targetFile?.chunks?.length === 1
  ) {
    try {
      const unifiedResult = await analyseRepositoryFileBatchWithGemini({
        repositoryId,
        items: [{ file, fileContext, routingDecision }],
      });
      const result = unifiedResult.results?.[0];
      if (result) {
        return attachExactRepairAnchors({ result, fileContext });
      }
    } catch (error) {
      /*
       * Unified single-file review is an efficiency optimisation. Provider
       * structured-output failure falls back to the established detailed path
       * rather than reducing repository coverage.
       */
      if (process.env.NODE_ENV !== "production") {
        console.warn("[Unified Single Analysis] Falling back to detailed analysis.", {
          filePath: file.path,
          code: error?.code ?? null,
          message: error?.message ?? null,
        });
      }
    }
  }

  /*
   * =====================================================
   * ENGINEERING ONLY
   * =====================================================
   */
  if (
    routingDecision.route ===
    ANALYSIS_ROUTE.ENGINEERING
  ) {
    const engineeringResult =
      await analyseFileWithGemini({
        fileContext,
      });

    const normalisedResult =
      normaliseEngineeringOnlyResult({
        engineeringResult,
        routingDecision,
      });

    return attachExactRepairAnchors({
      result:
        normalisedResult,

      fileContext,
    });
  }

  /*
   * =====================================================
   * ENGINEERING + SECURITY
   * =====================================================
   */
  const combinedResult =
    await analyseCombinedFile({
      fileContext,
    });

  const routedResult = {
    ...combinedResult,

    analysisRoute:
      routingDecision
        .route,

    securityRelevant:
      routingDecision
        .securityRelevant,

    routingReason:
      routingDecision
        .reason,
  };

  return attachExactRepairAnchors({
    result:
      routedResult,

    fileContext,
  });
}

/*
 * =========================================================
 * CONTROLLED CONCURRENCY WORKERS
 * =========================================================
 *
 * 100 files
 * concurrency 2
 *
 * => all 100 files analysed
 * => maximum 2 simultaneously
 */
async function runAnalysisWorkers({
  repositoryId,
  workspaceRepositoryId = repositoryId,
  metadata,
  analysisId,
  diagnosticAnalysisId = null,
  files,
  analysisProfile = REPOSITORY_ANALYSIS_PROFILE.EFFICIENT,
}) {
  const results = [];
  const failures = [];
  const fileIndexes = new Map(files.map((file, index) => [file.path, index]));

  let repositoryRuntimeEvidence = null;
  try {
    repositoryRuntimeEvidence = await getRepositoryRuntimeEvidence({
      repositoryId,
      analysisId: diagnosticAnalysisId ?? analysisId,
      metadata,
    });
  } catch {
    repositoryRuntimeEvidence = { summary: null, items: [] };
  }

  const duplicatePlan = await buildExactDuplicateReusePlan({
    workspaceRepositoryId, metadata, files, analysisProfile, repositoryRuntimeEvidence,
  });
  const analysisFiles = duplicatePlan.canonicalFiles;
  const units = createAnalysisUnits({ files: analysisFiles, metadata, analysisProfile });

  const batchStats = {
    totalFiles: files.length,
    totalUnits: units.length,
    batchUnits: units.filter((unit) => unit.type === "batch").length,
    individualUnits: units.filter((unit) => unit.type === "single").length,
    filesPlannedInBatches: units
      .filter((unit) => unit.type === "batch")
      .reduce((sum, unit) => sum + unit.files.length, 0),
    batchFallbacks: 0,
    partialBatchRecoveries: 0,
    partialBatchMissingFiles: 0,
    unifiedSingleFiles: 0,
    cacheHits: 0,
    exactDuplicateReusedFiles: duplicatePlan.duplicateFileCount,
    exactDuplicateBytesAvoided: duplicatePlan.duplicateBytesAvoided,
  };

  let nextUnitIndex = 0;
  let processedFiles = 0;

  const updateFileProgress = ({ currentFile = null, message }) => {
    const ratio = files.length === 0 ? 1 : processedFiles / files.length;
    const progress = 15 + Math.round(ratio * 73);
    updateRepositoryAnalysisProgress(analysisId, {
      progress,
      stage: "file-analysis",
      message,
      totalFiles: files.length,
      processedFiles,
      currentFile,
      analysisUnits: units.length,
      batchUnits: batchStats.batchUnits,
    });
  };

  const analyseOne = async (file) => {
    const startedAt = Date.now();
    try {
      const result = await analyseRepositoryFile({
        repositoryId,
        workspaceRepositoryId,
        metadata,
        file,
        analysisId,
        diagnosticAnalysisId,
        repositoryRuntimeEvidence,
        analysisProfile,
      });
      if (Number(result?.metrics?.batchUnified?.batchSize ?? 0) === 1) {
        batchStats.unifiedSingleFiles += 1;
        if (result?.metrics?.batchUnified?.cacheHit === true) batchStats.cacheHits += 1;
      }
      results.push({
        ...result,
        repositoryFileIndex: fileIndexes.get(file.path) ?? 0,
        analysisStatus: "completed",
      });
    } catch (error) {
      failures.push({
        filePath: file.path,
        category: file.category,
        language: file.language,
        status: "failed",
        code: typeof error?.code === "string" ? error.code : "FILE_ANALYSIS_FAILED",
        message: error?.message ?? "File analysis failed.",
        executionTimeMs: Date.now() - startedAt,
      });
    }
  };

  const analyseBatch = async (batchFiles) => {
    const items = await Promise.all(
      batchFiles.map(async (file) => {
        const fileContext = await buildSingleFileContext({
          repositoryId,
          workspaceRepositoryId,
          metadata,
          filePath: file.path,
          analysisId,
          diagnosticAnalysisId,
          repositoryRuntimeEvidence,
          contextProfile: FILE_CONTEXT_PROFILE.EFFICIENT,
          // Other files in the same structural batch already provide context.
          // Avoid repeating five related files per target and wasting tokens.
          includeRelatedFiles: false,
        });

        if (fileContext?.targetFile?.chunks?.length !== 1) {
          const error = new Error("File expanded to multiple chunks and cannot use compact batch analysis.");
          error.code = "BATCH_FILE_REQUIRES_DETAILED_ANALYSIS";
          throw error;
        }

        const routingDecision = determineRepositoryFileAnalysisRoute({ fileContext });
        return { file, fileContext, routingDecision };
      }),
    );

    const batchResult = await analyseRepositoryFileBatchWithGemini({
      repositoryId,
      items,
    });

    if (batchResult.cacheHit === true) batchStats.cacheHits += 1;

    const itemsByPath = new Map(
      items.map((item) => [String(item.fileContext.targetFile.filePath).replaceAll("\\", "/"), item]),
    );

    for (const result of batchResult.results ?? []) {
      const item = itemsByPath.get(String(result.filePath ?? "").replaceAll("\\", "/"));
      if (!item) continue;
      const anchored = attachExactRepairAnchors({
        result,
        fileContext: item.fileContext,
      });
      results.push({
        ...anchored,
        repositoryFileIndex: fileIndexes.get(item.file.path) ?? 0,
        analysisStatus: "completed",
      });
    }

    const missingPaths = Array.isArray(batchResult.missingPaths)
      ? batchResult.missingPaths
      : [];
    if (missingPaths.length > 0) {
      batchStats.partialBatchRecoveries += 1;
      batchStats.partialBatchMissingFiles += missingPaths.length;
      for (const missingPath of missingPaths) {
        const item = itemsByPath.get(String(missingPath).replaceAll("\\", "/"));
        if (item) await analyseOne(item.file);
      }
    }
  };

  async function worker() {
    while (true) {
      const unitIndex = nextUnitIndex;
      nextUnitIndex += 1;
      if (unitIndex >= units.length) return;

      const unit = units[unitIndex];
      const firstPath = unit.files[0]?.path ?? null;
      updateFileProgress({
        currentFile: firstPath,
        message: unit.type === "batch"
          ? `Analysing ${unit.files.length} related files in one AI batch.`
          : `Analysing ${firstPath}`,
      });

      if (unit.type === "batch") {
        try {
          await analyseBatch(unit.files);
        } catch (error) {
          /*
           * Batch structured output is an optimisation, never a correctness
           * dependency. If one batch is unsuitable/provider-invalid, fall back
           * to the existing detailed path for every file in that batch.
           */
          batchStats.batchFallbacks += 1;
          if (process.env.NODE_ENV !== "production") {
            console.warn("[Repository Batch Analysis] Falling back to detailed file analysis.", {
              files: unit.files.map((file) => file.path),
              code: error?.code ?? null,
              message: error?.message ?? null,
            });
          }
          /*
           * A failed compact batch must not turn into a serial N-file penalty.
           * The global Gemini scheduler already enforces provider safety, so
           * detailed fallbacks can run concurrently and are still bounded by
           * MAX_IN_FLIGHT / provider backoff.
           */
          await Promise.all(unit.files.map((file) => analyseOne(file)));
        }
      } else {
        await analyseOne(unit.files[0]);
      }

      processedFiles += unit.files.reduce(
        (sum, file) => sum + 1 + (duplicatePlan.aliasesByCanonical.get(file.path)?.length ?? 0),
        0,
      );
      updateFileProgress({
        currentFile: unit.files.at(-1)?.path ?? firstPath,
        message: `Analysed ${processedFiles} of ${files.length} files.`,
      });
    }
  }

  const workerCount = Math.min(ANALYSIS_CONCURRENCY, Math.max(1, units.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const resultByPath = new Map(results.map((result) => [result.filePath, result]));
  const failureByPath = new Map(failures.map((failure) => [failure.filePath, failure]));
  for (const [canonicalPath, aliases] of duplicatePlan.aliasesByCanonical.entries()) {
    const canonicalResult = resultByPath.get(canonicalPath);
    const canonicalFailure = failureByPath.get(canonicalPath);
    for (const aliasFile of aliases) {
      if (canonicalResult) {
        results.push({
          ...cloneDuplicateAnalysisResult({ canonicalResult, aliasFile, canonicalPath }),
          repositoryFileIndex: fileIndexes.get(aliasFile.path) ?? 0,
          analysisStatus: "completed",
        });
      } else if (canonicalFailure) {
        failures.push({
          ...canonicalFailure,
          filePath: aliasFile.path,
          deduplicatedFrom: canonicalPath,
        });
      } else {
        // Defensive fail-open: if a canonical result disappeared unexpectedly,
        // report the alias as a failure rather than silently dropping coverage.
        failures.push({
          filePath: aliasFile.path,
          category: aliasFile.category,
          language: aliasFile.language,
          status: "failed",
          code: "DUPLICATE_CANONICAL_ANALYSIS_MISSING",
          message: `Canonical duplicate analysis result '${canonicalPath}' was unavailable.`,
          executionTimeMs: 0,
        });
      }
    }
  }

  results.sort((first, second) => first.repositoryFileIndex - second.repositoryFileIndex);
  return { results, failures, batchStats };
}

/*
 * =========================================================
 * BUILD REPOSITORY SUMMARY
 * =========================================================
 */
function buildRepositorySummary({
  files,
  fileResults,
  failures,
}) {
  const severityCounts =
    createEmptySeverityCounts();

  const categoryCounts =
    createCategoryCounts();

  const usage =
    createEmptyUsage();

  let totalIssues =
    0;

  let filesWithIssues =
    0;

  let autoFixableIssues =
    0;

  let onDemandRepairIssues =
    0;

  let repairConflictIssues =
    0;

  let engineeringIssues =
    0;

  let securityIssues =
    0;

  for (
    const file
    of fileResults
  ) {
    totalIssues +=
      file.issueCount ??
      0;

    if (
      isProgrammingSourceFile(
        file.filePath,
        {
          language: file.language,
          category: file.fileCategory ?? file.category,
        },
      )
    ) {
      onDemandRepairIssues +=
        Number(
          file.issueCount ??
          0,
        );
    }

    if (
      (
        file.issueCount ??
        0
      ) >
      0
    ) {
      filesWithIssues +=
        1;
    }

    autoFixableIssues +=
      file.autoFixableCount ??
      0;

    repairConflictIssues +=
      file.repairConflictCount ??
      0;

    engineeringIssues +=
      file.engineeringIssueCount ??
      0;

    securityIssues +=
      file.securityIssueCount ??
      0;

    /*
     * Severity aggregation.
     */
    for (
      const [
        severity,
        count,
      ]
      of Object.entries(
        file.severityCounts ??
        {},
      )
    ) {
      if (
        Object.hasOwn(
          severityCounts,
          severity,
        )
      ) {
        severityCounts[
          severity
        ] +=
          Number(
            count ??
            0,
          );
      }
    }

    /*
     * Category aggregation.
     */
    for (
      const issue
      of file.findings ??
      []
    ) {
      const categories =
        Array.isArray(
          issue.categories,
        )
          ? issue.categories
          : [
              issue
                .primaryCategory,
            ];

      for (
        const category
        of categories
      ) {
        addCategoryCount(
          categoryCounts,
          category,
        );
      }
    }

    /*
     * Token usage.
     */
    addUsage(
      usage,

      file.metrics
        ?.totalUsage,
    );
  }

  const sortedCategoryCounts =
    Object.fromEntries(
      Object.entries(
        categoryCounts,
      ).sort(
        (
          [, firstCount],
          [, secondCount],
        ) =>
          secondCount -
          firstCount,
      ),
    );

  return {
    repositoryFilesSelected:
      files.length,

    filesAnalysed:
      fileResults.length,

    filesFailed:
      failures.length,

    filesWithIssues,

    filesWithoutIssues:
      Math.max(
        0,

        fileResults.length -
        filesWithIssues,
      ),

    totalIssues,

    engineeringIssues,

    securityIssues,

    autoFixableIssues,

    repairConflictIssues,

    /*
     * Manual Review is no longer a blocking repair state. Any issue in
     * a programming source file can be sent to the fresh Gemini repair
     * endpoint when the user clicks Apply Repair.
     */
    manualReviewIssues:
      0,

    onDemandRepairIssues,

    severityCounts,

    categoryCounts:
      sortedCategoryCounts,

    usage,
  };
}

/*
 * =========================================================
 * HIGHEST FILE SEVERITY
 * =========================================================
 */
function getHighestFileSeverity(
  file,
) {
  let highest =
    "info";

  let highestRank =
    0;

  for (
    const [
      severity,
      count,
    ]
    of Object.entries(
      file.severityCounts ??
      {},
    )
  ) {
    if (
      Number(count) <=
      0
    ) {
      continue;
    }

    const rank =
      SEVERITY_RANK[
        severity
      ] ??
      0;

    if (
      rank >
      highestRank
    ) {
      highest =
        severity;

      highestRank =
        rank;
    }
  }

  return highest;
}

/*
 * =========================================================
 * SORT FILE RESULTS
 * =========================================================
 */
function sortFileResults(
  fileResults,
) {
  return [
    ...fileResults,
  ].sort(
    (
      first,
      second,
    ) => {
      const secondSeverity =
        getHighestFileSeverity(
          second,
        );

      const firstSeverity =
        getHighestFileSeverity(
          first,
        );

      const severityDifference =
        (
          SEVERITY_RANK[
            secondSeverity
          ] ??
          0
        ) -
        (
          SEVERITY_RANK[
            firstSeverity
          ] ??
          0
        );

      if (
        severityDifference !==
        0
      ) {
        return severityDifference;
      }

      return (
        (
          second.issueCount ??
          0
        ) -
        (
          first.issueCount ??
          0
        )
      );
    },
  );
}

/*
 * =========================================================
 * USER-FACING FILE SUMMARY
 * =========================================================
 */
function createFileSummary(
  result,
  fileScore = null,
) {
  return {
    filePath:
      result.filePath,

    category:
      result.fileCategory,

    language:
      result.language,

    analysisRoute:
      result.analysisRoute ??
      "combined",

    securityRelevant:
      result.securityRelevant ??
      true,

    routingReason:
      result.routingReason ??
      null,

    chunkCount:
      result.chunkCount,

    executionTimeMs:
      Number.isFinite(
        Number(result.executionTimeMs),
      )
        ? Number(result.executionTimeMs)
        : null,

    issueCount:
      result.issueCount,

    engineeringIssueCount:
      result.engineeringIssueCount,

    securityIssueCount:
      result.securityIssueCount,

    autoFixableCount:
      result.autoFixableCount,

    repairConflictCount:
      result.repairConflictCount,

    severityCounts:
      result.severityCounts,

    highestSeverity:
      getHighestFileSeverity(
        result,
      ),

    /*
     * File health score.
     */
    score:
      fileScore
        ? {
            overallScore:
              fileScore
                .overallScore,

            overallBand:
              fileScore
                .overallBand,

            dimensions:
              fileScore
                .dimensions,
          }
        : null,

    /*
     * Fresh Gemini repair is available for analysed programming files
     * even when the initial analysis did not produce a replacementCode
     * or deterministic repair anchor. The repair endpoint sends the
     * current file + selected issue(s) to Gemini again.
     */
    repairAvailable:
      isProgrammingSourceFile(
        result.filePath,
        {
          language: result.language,
          category: result.fileCategory,
        },
      ) &&
      Number(result.issueCount ?? 0) > 0,

    repairMode:
      "fresh-gemini-targeted",

    /*
     * Complete issues.
     */
    /*
     * Persisted for dissertation evaluation only.
     * The HTTP status controller removes this before returning files to the
     * normal frontend.
     */
    internalMetrics:
      result.metrics ?? null,

    issues:
      (result.findings ?? []).map(
        (issue) => ({
          ...issue,
          repairAvailable:
            isProgrammingSourceFile(
              result.filePath,
              {
                language: result.language,
                category: result.fileCategory,
              },
            ) &&
            typeof issue?.issueId ===
              "string" &&
            issue.issueId.length > 0,
          repairMode:
            "fresh-gemini-targeted",
        }),
      ),
  };
}

/*
 * =========================================================
 * MAIN REPOSITORY WIDE ANALYSIS
 * =========================================================
 */
export async function analyseRepositoryWide({
  repositoryId,
  workspaceRepositoryId = repositoryId,
  metadata,
  analysisId,
  diagnosticAnalysisId = null,
  analysisProfile = REPOSITORY_ANALYSIS_PROFILE.EFFICIENT,
  analysisFilePaths = null,
}) {
  const startedAt =
    Date.now();

  const executionTimer =
    createExecutionTimer();

  const resolvedAnalysisProfile =
    normaliseAnalysisProfile(analysisProfile);

  /*
   * =====================================================
   * 5% PREPARING
   * =====================================================
   */
  updateRepositoryAnalysisProgress(
    analysisId,
    {
      progress:
        5,

      stage:
        "preparing",

      message:
        "Preparing repository analysis.",

      processedFiles:
        0,

      currentFile:
        null,
    },
  );

  /*
   * =====================================================
   * SELECT ALL ELIGIBLE FILES
   * =====================================================
   */
  const files =
    executionTimer.measureSync(
      "fileSelectionMs",
      () => {
        const selectedFiles = selectAnalysisFiles(metadata);

        if (!Array.isArray(analysisFilePaths)) {
          return selectedFiles;
        }

        const requestedPaths = new Set(
          analysisFilePaths
            .map((filePath) => normaliseRepositoryPath(filePath))
            .filter(Boolean),
        );

        return selectedFiles.filter((file) =>
          requestedPaths.has(normaliseRepositoryPath(file.path)),
        );
      },
    );

  updateRepositoryAnalysisProgress(
    analysisId,
    {
      progress:
        10,

      stage:
        "selecting-files",

      message:
        `Selected ${files.length} relevant files for analysis.`,

      totalFiles:
        files.length,

      processedFiles:
        0,

      currentFile:
        null,
    },
  );

  /*
   * =====================================================
   * NO FILES
   * =====================================================
   */
  if (
    files.length ===
    0
  ) {
    return {
      status:
        "completed",

      repositoryId,

      overall: {
        repositoryFilesSelected:
          0,

        filesAnalysed:
          0,

        filesFailed:
          0,

        filesWithIssues:
          0,

        filesWithoutIssues:
          0,

        totalIssues:
          0,

        engineeringIssues:
          0,

        securityIssues:
          0,

        autoFixableIssues:
          0,

        repairConflictIssues:
          0,

        manualReviewIssues:
          0,

        onDemandRepairIssues:
          0,

        severityCounts:
          createEmptySeverityCounts(),

        categoryCounts:
          {},

        usage:
          createEmptyUsage(),
      },

      files:
        [],

      failures:
        [],

      executionTimeMs:
        Date.now() -
        startedAt,

      metrics: {
        executionTime:
          executionTimer.snapshot({
            fileStatistics:
              summariseDurations([]),
          }),
      },

      analysisConcurrency:
        ANALYSIS_CONCURRENCY,
    };
  }

  /*
   * =====================================================
   * 15% START ANALYSIS
   * =====================================================
   */
  updateRepositoryAnalysisProgress(
    analysisId,
    {
      progress:
        15,

      stage:
        "file-analysis",

      message:
        "Engineering and security analysis started.",

      totalFiles:
        files.length,

      processedFiles:
        0,

      currentFile:
        files[0]
          ?.path ??
        null,
    },
  );

  /*
   * =====================================================
   * ANALYSE ALL FILES
   * =====================================================
   */
  const {
    results:
      rawFileResults,

    failures,

    batchStats,
  } =
    await executionTimer.measure(
      "fileAnalysisMs",
      () => runAnalysisWorkers({
        repositoryId,
        workspaceRepositoryId,
        metadata,
        analysisId,
        diagnosticAnalysisId,
        files,
        analysisProfile:
          resolvedAnalysisProfile,
      }),
    );

  /*
   * =====================================================
   * 90% BUILD SUMMARY
   * =====================================================
   */
  updateRepositoryAnalysisProgress(
    analysisId,
    {
      progress:
        90,

      stage:
        "building-summary",

      message:
        "Building repository-wide issue summary.",

      totalFiles:
        files.length,

      processedFiles:
        files.length,

      currentFile:
        null,
    },
  );

  const overall =
    executionTimer.measureSync(
      "summaryAggregationMs",
      () => buildRepositorySummary({
        files,

        fileResults:
          rawFileResults,

        failures,
      }),
    );

  /*
   * =====================================================
   * SCORE REPOSITORY FILES
   * =====================================================
   *
   * No additional Gemini request.
   */
  const scores =
    executionTimer.measureSync(
      "scoringMs",
      () => calculateRepositoryScores({
        fileResults:
          rawFileResults,
      }),
    );

  const fileScoreMap =
    new Map(
      (
        scores.files ??
        []
      ).map(
        (fileScore) => [
          fileScore
            .filePath,

          fileScore,
        ],
      ),
    );

  /*
   * Problematic files first.
   */
  const sortedResults =
    sortFileResults(
      rawFileResults,
    );

  /*
   * Attach correct score to each file.
   */
  const fileResults =
    sortedResults.map(
      (result) => {
        const summary =
          createFileSummary(
            result,

            fileScoreMap.get(
              result.filePath,
            ) ??
            null,
          );

        return {
          ...summary,
          detailsUrl:
            `/api/repositories/${encodeURIComponent(
              repositoryId,
            )}/analyses/${encodeURIComponent(
              analysisId,
            )}/files/detail?filePath=${encodeURIComponent(
              result.filePath,
            )}`,
        };
      },
    );

  /*
   * =====================================================
   * 95% CATEGORY SUMMARY
   * =====================================================
   */
  updateRepositoryAnalysisProgress(
    analysisId,
    {
      progress:
        95,

      stage:
        "category-summary",

      message:
        "Preparing severity and category results.",

      totalFiles:
        files.length,

      processedFiles:
        files.length,

      currentFile:
        null,
    },
  );

  /*
   * =====================================================
   * 98% FINALISING
   * =====================================================
   */
  updateRepositoryAnalysisProgress(
    analysisId,
    {
      progress:
        98,

      stage:
        "finalising",

      message:
        "Finalising repository analysis report.",

      totalFiles:
        files.length,

      processedFiles:
        files.length,

      currentFile:
        null,
    },
  );

  /*
   * =====================================================
   * FINAL RESULT
   * =====================================================
   */
  return {
    status:
      "completed",

    repositoryId,

    analysisProfile:
      resolvedAnalysisProfile,

    analysisScope:
      Array.isArray(analysisFilePaths)
        ? {
            mode: "selected-files",
            requestedFileCount: analysisFilePaths.length,
            selectedFileCount: files.length,
          }
        : {
            mode: "full-repository",
            requestedFileCount: null,
            selectedFileCount: files.length,
          },

    methodology:
      resolvedAnalysisProfile === REPOSITORY_ANALYSIS_PROFILE.BASELINE
        ? {
            context: "broad-related-context",
            routing: "engineering-and-security-for-every-eligible-file",
            concurrency: ANALYSIS_CONCURRENCY,
          }
        : {
            context: "adaptive-structural-batch-context",
            routing: "deterministic-security-relevance-routing",
            concurrency: ANALYSIS_CONCURRENCY,
            batching: {
              enabled: true,
              maxFilesPerBatch: ANALYSIS_BATCH_MAX_FILES,
              maxBatchCharacters: ANALYSIS_BATCH_MAX_CHARACTERS,
              maxBatchFileBytes: ANALYSIS_BATCH_FILE_MAX_BYTES,
              ...(batchStats ?? {}),
            },
          },

    overall,

    files:
      fileResults,

    failures,

    executionTimeMs:
      Date.now() -
      startedAt,

    metrics: {
      executionTime:
        executionTimer.snapshot({
          fileStatistics:
            summariseDurations(
              rawFileResults.map(
                (file) =>
                  file.executionTimeMs,
              ),
            ),
        }),
    },

    analysisConcurrency:
      ANALYSIS_CONCURRENCY,

    highSpeedAnalysis: {
      enabled:
        resolvedAnalysisProfile !== REPOSITORY_ANALYSIS_PROFILE.BASELINE,
      ...(batchStats ?? {}),
      configuredBatchMaxFiles: ANALYSIS_BATCH_MAX_FILES,
      configuredBatchMaxCharacters: ANALYSIS_BATCH_MAX_CHARACTERS,
      unifiedSingleEnabled: ANALYSIS_UNIFIED_SINGLE_ENABLED,
    },
  };
}