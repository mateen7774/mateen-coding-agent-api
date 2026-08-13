import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import { storagePaths } from "../config/storagePaths.js";

function exactDuplicateReuseEnabled(analysisProfile) {
  if (analysisProfile !== "efficient") return false;
  return String(process.env.REPOSITORY_ANALYSIS_EXACT_DUPLICATE_REUSE ?? "true").trim().toLowerCase() !== "false";
}

function exactDuplicateMinBytes() {
  const parsed = Number.parseInt(String(process.env.REPOSITORY_ANALYSIS_EXACT_DUPLICATE_REUSE_MIN_BYTES ?? "8000"), 10);
  return Number.isInteger(parsed) ? Math.max(1000, Math.min(parsed, 2_000_000)) : 8000;
}

function mappedRuntimeEvidencePaths(repositoryRuntimeEvidence) {
  return new Set((repositoryRuntimeEvidence?.items ?? [])
    .map((entry) => String(entry?.filePath ?? "").replaceAll("\\", "/").replace(/^\.\//, ""))
    .filter(Boolean));
}

/**
 * Collapse only high-confidence exact duplicates:
 *   same bytes + basename + language + category, no mapped runtime evidence.
 * This is deliberately conservative because identical bytes can still have
 * path-sensitive semantics. Read/hash failure always falls back to full AI
 * analysis, so this optimisation never reduces coverage.
 */
export async function buildExactDuplicateReusePlan({
  workspaceRepositoryId,
  metadata,
  files,
  analysisProfile,
  repositoryRuntimeEvidence,
}) {
  if (!exactDuplicateReuseEnabled(analysisProfile) || files.length < 2) {
    return { canonicalFiles: files, aliasesByCanonical: new Map(), duplicateFileCount: 0, duplicateBytesAvoided: 0 };
  }

  const projectRoot = String(metadata?.scan?.projectRoot ?? ".");
  const repositoryRoot = path.resolve(storagePaths.workspaces, workspaceRepositoryId, projectRoot === "." ? "" : projectRoot);
  const evidencePaths = mappedRuntimeEvidencePaths(repositoryRuntimeEvidence);
  const minimumBytes = exactDuplicateMinBytes();
  const candidates = files.filter((file) =>
    Number(file?.sizeBytes ?? 0) >= minimumBytes &&
    !evidencePaths.has(String(file?.path ?? "").replaceAll("\\", "/")),
  );
  if (candidates.length < 2) {
    return { canonicalFiles: files, aliasesByCanonical: new Map(), duplicateFileCount: 0, duplicateBytesAvoided: 0 };
  }

  const groups = new Map();
  for (const file of candidates) {
    const portablePath = String(file?.path ?? "").replaceAll("\\", "/");
    const absolute = path.resolve(repositoryRoot, portablePath);
    const safePrefix = repositoryRoot.endsWith(path.sep) ? repositoryRoot : `${repositoryRoot}${path.sep}`;
    if (absolute !== repositoryRoot && !absolute.startsWith(safePrefix)) continue;
    try {
      const content = await readFile(absolute);
      const hash = createHash("sha256").update(content).digest("hex");
      const identity = [
        hash,
        path.basename(portablePath).toLowerCase(),
        String(file?.language ?? ""),
        String(file?.category ?? ""),
      ].join("|");
      const list = groups.get(identity) ?? [];
      list.push(file);
      groups.set(identity, list);
    } catch {
      // Efficiency optimisation only; normal analysis remains authoritative.
    }
  }

  const aliasPathSet = new Set();
  const aliasesByCanonical = new Map();
  let duplicateBytesAvoided = 0;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const [canonical, ...aliases] = group;
    aliasesByCanonical.set(canonical.path, aliases);
    for (const alias of aliases) {
      aliasPathSet.add(alias.path);
      duplicateBytesAvoided += Number(alias?.sizeBytes ?? 0);
    }
  }

  return {
    canonicalFiles: files.filter((file) => !aliasPathSet.has(file.path)),
    aliasesByCanonical,
    duplicateFileCount: aliasPathSet.size,
    duplicateBytesAvoided,
  };
}

export function cloneDuplicateAnalysisResult({ canonicalResult, aliasFile, canonicalPath }) {
  const clonedFindings = (canonicalResult?.findings ?? []).map((finding) => ({
    ...finding,
    issueId: randomUUID(),
    sourceIssueIds: (finding?.sourceIssueIds ?? [finding?.issueId ?? randomUUID()]).map(() => randomUUID()),
    filePath: aliasFile.path,
  }));
  const zeroUsage = { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, totalTokens: 0, requestCount: 0 };
  const canonicalMetrics = canonicalResult?.metrics ?? {};
  return {
    ...canonicalResult,
    filePath: aliasFile.path,
    fileCategory: aliasFile.category ?? canonicalResult?.fileCategory ?? null,
    language: aliasFile.language ?? canonicalResult?.language ?? null,
    findings: clonedFindings,
    autoFixableCount: clonedFindings.filter((finding) => finding?.autoFixable === true).length,
    executionTimeMs: 0,
    totalUsage: zeroUsage,
    metrics: {
      ...canonicalMetrics,
      executionTimeMs: 0,
      totalUsage: zeroUsage,
      batchUnified: canonicalMetrics?.batchUnified
        ? {
            ...canonicalMetrics.batchUnified,
            cacheHit: true,
            usage: zeroUsage,
            executionTimeMs: 0,
          }
        : canonicalMetrics?.batchUnified,
      engineering: canonicalMetrics?.engineering
        ? { ...canonicalMetrics.engineering, usage: zeroUsage, executionTimeMs: 0 }
        : canonicalMetrics?.engineering,
      security: canonicalMetrics?.security
        ? { ...canonicalMetrics.security, usage: zeroUsage, executionTimeMs: 0 }
        : canonicalMetrics?.security,
      exactDuplicateReuse: {
        reused: true,
        canonicalFilePath: canonicalPath,
        reason: "exact-content-hash+basename+language+category",
      },
    },
  };
}
