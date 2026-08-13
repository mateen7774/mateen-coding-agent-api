import {
  matchIssuesDeterministically,
} from "./repositoryIssueDeterministicMatchingService.js";

function numberOrZero(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : 0;
}

function percentage(numerator, denominator) {
  const safeDenominator = numberOrZero(denominator);
  if (safeDenominator <= 0) return null;
  return Number(((numberOrZero(numerator) / safeDenominator) * 100).toFixed(2));
}

function normalisePortablePath(value) {
  return String(value ?? "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\/+/, "")
    .toLowerCase();
}

function normaliseText(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[`'"()[\]{}<>:;,.!?/\\|=_+\-*#@$%^&~]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "to", "of", "in", "on", "for", "with",
  "is", "are", "be", "this", "that", "from", "by", "as", "at", "it", "its",
  "can", "could", "may", "might", "should", "would", "code", "issue", "file",
]);

function tokens(value) {
  return new Set(
    normaliseText(value)
      .split(" ")
      .filter((token) => token.length >= 3 && !STOP_WORDS.has(token)),
  );
}

function jaccard(firstValue, secondValue) {
  const first = tokens(firstValue);
  const second = tokens(secondValue);

  if (first.size === 0 && second.size === 0) return 1;
  if (first.size === 0 || second.size === 0) return 0;

  let intersection = 0;
  for (const token of first) {
    if (second.has(token)) intersection += 1;
  }

  const union = first.size + second.size - intersection;
  return union <= 0 ? 0 : intersection / union;
}

function categories(issue) {
  const values = [
    ...(Array.isArray(issue?.categories) ? issue.categories : []),
    issue?.primaryCategory,
    issue?.category,
  ]
    .map((value) => normaliseText(value))
    .filter(Boolean);

  return new Set(values);
}

function categorySimilarity(first, second) {
  const a = categories(first);
  const b = categories(second);

  if (a.size === 0 || b.size === 0) return 0;
  for (const value of a) {
    if (b.has(value)) return 1;
  }
  return 0;
}

function safeLine(value) {
  const numeric = Number.parseInt(String(value ?? ""), 10);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : null;
}

function lineSimilarity(first, second) {
  const firstStart = safeLine(first?.lineStart);
  const firstEnd = safeLine(first?.lineEnd) ?? firstStart;
  const secondStart = safeLine(second?.lineStart);
  const secondEnd = safeLine(second?.lineEnd) ?? secondStart;

  if (!firstStart || !firstEnd || !secondStart || !secondEnd) return 0;

  const overlaps = firstStart <= secondEnd && secondStart <= firstEnd;
  if (overlaps) return 1;

  const distance = Math.min(
    Math.abs(firstStart - secondEnd),
    Math.abs(secondStart - firstEnd),
  );

  if (distance <= 3) return 0.9;
  if (distance <= 8) return 0.75;
  if (distance <= 20) return 0.45;
  return 0;
}

function issueText(issue) {
  return [
    issue?.description,
    issue?.evidence,
    issue?.suggestedFix,
    issue?.securityDetails?.description,
    issue?.engineeringDetails?.description,
  ]
    .filter(Boolean)
    .join(" ");
}

function issueSimilarity(first, second) {
  if (
    normalisePortablePath(first?.filePath) !==
    normalisePortablePath(second?.filePath)
  ) {
    return 0;
  }

  const title = jaccard(first?.title, second?.title);
  const description = jaccard(issueText(first), issueText(second));
  const category = categorySimilarity(first, second);
  const line = lineSimilarity(first, second);

  const weighted =
    title * 0.45 +
    description * 0.25 +
    category * 0.15 +
    line * 0.15;

  /*
   * Line numbers can move after a repair, so title/category/description are
   * intentionally more important than exact line identity.
   */
  const strongTitleMatch = title >= 0.62 && (category > 0 || description >= 0.2);
  const strongContextMatch =
    category > 0 && line >= 0.75 && (title >= 0.25 || description >= 0.28);

  return strongTitleMatch || strongContextMatch || weighted >= 0.56
    ? Number(weighted.toFixed(4))
    : 0;
}

function flattenIssues(result) {
  const output = [];

  for (const file of result?.files ?? []) {
    for (const issue of file?.issues ?? []) {
      if (!issue || typeof issue !== "object") continue;

      output.push({
        ...issue,
        filePath: issue.filePath ?? file.filePath ?? null,
        language: file.language ?? null,
        fileScore: file.score?.overallScore ?? null,
      });
    }
  }

  return output;
}

function matchIssues(beforeIssues, afterIssues) {
  const candidates = [];

  for (let beforeIndex = 0; beforeIndex < beforeIssues.length; beforeIndex += 1) {
    for (let afterIndex = 0; afterIndex < afterIssues.length; afterIndex += 1) {
      const score = issueSimilarity(beforeIssues[beforeIndex], afterIssues[afterIndex]);
      if (score > 0) {
        candidates.push({ beforeIndex, afterIndex, score });
      }
    }
  }

  candidates.sort((first, second) => second.score - first.score);

  const usedBefore = new Set();
  const usedAfter = new Set();
  const pairs = [];

  for (const candidate of candidates) {
    if (
      usedBefore.has(candidate.beforeIndex) ||
      usedAfter.has(candidate.afterIndex)
    ) {
      continue;
    }

    usedBefore.add(candidate.beforeIndex);
    usedAfter.add(candidate.afterIndex);
    pairs.push(candidate);
  }

  return { pairs, usedBefore, usedAfter };
}

function collectRepairTargetState(repairRecords) {
  const requested = new Set();
  const claimedAddressed = new Set();
  const claimedUnresolved = new Set();
  const changedFiles = new Set();
  let appliedRepairOperations = 0;

  for (const record of repairRecords ?? []) {
    if (record?.status !== "applied") continue;

    appliedRepairOperations += 1;
    if (record?.changed === true && record?.filePath) {
      changedFiles.add(normalisePortablePath(record.filePath));
    }

    for (const id of record?.requestedIssueIds ?? []) {
      if (typeof id === "string" && id.trim()) requested.add(id.trim());
    }
    for (const id of record?.addressedIssueIds ?? []) {
      if (typeof id === "string" && id.trim()) claimedAddressed.add(id.trim());
    }
    for (const id of record?.unresolvedIssueIds ?? []) {
      if (typeof id === "string" && id.trim()) claimedUnresolved.add(id.trim());
    }
  }

  return {
    requested,
    claimedAddressed,
    claimedUnresolved,
    changedFiles,
    appliedRepairOperations,
  };
}

function severityCounts(issues) {
  const counts = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
  };

  for (const issue of issues) {
    const severity = normaliseText(issue?.severity) || "info";
    if (Object.hasOwn(counts, severity)) counts[severity] += 1;
    else counts.info += 1;
  }

  return counts;
}

function scoreAverage(result) {
  const values = (result?.files ?? [])
    .map((file) => Number(file?.score?.overallScore))
    .filter((value) => Number.isFinite(value));

  if (values.length === 0) return null;
  return Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(2));
}

export function compareRepairAccuracy({
  beforeResult,
  afterResult,
  repairRecords = [],
}) {
  const beforeIssues = flattenIssues(beforeResult);
  const afterIssues = flattenIssues(afterResult);
  const matching = matchIssuesDeterministically(beforeIssues, afterIssues);

  const persistentBeforeIndexes = matching.usedBefore;
  const persistentAfterIndexes = matching.usedAfter;

  const resolvedBefore = beforeIssues.filter(
    (_, index) => !persistentBeforeIndexes.has(index),
  );
  const newAfter = afterIssues.filter(
    (_, index) => !persistentAfterIndexes.has(index),
  );

  const repairState = collectRepairTargetState(repairRecords);
  const beforeByIssueId = new Map(
    beforeIssues
      .filter((issue) => typeof issue?.issueId === "string")
      .map((issue) => [issue.issueId, issue]),
  );

  const persistentBeforeIssueIds = new Set(
    matching.pairs
      .map((pair) => beforeIssues[pair.beforeIndex]?.issueId)
      .filter(Boolean),
  );

  const requestedKnownIds = [...repairState.requested].filter((id) =>
    beforeByIssueId.has(id),
  );
  const claimedAddressedKnownIds = [...repairState.claimedAddressed].filter((id) =>
    beforeByIssueId.has(id),
  );

  const resolvedRequestedIds = requestedKnownIds.filter(
    (id) => !persistentBeforeIssueIds.has(id),
  );
  const persistentRequestedIds = requestedKnownIds.filter((id) =>
    persistentBeforeIssueIds.has(id),
  );

  const validatedAddressedIds = claimedAddressedKnownIds.filter(
    (id) => !persistentBeforeIssueIds.has(id),
  );
  const falselyClaimedAddressedIds = claimedAddressedKnownIds.filter((id) =>
    persistentBeforeIssueIds.has(id),
  );

  const beforeCount = beforeIssues.length;
  const afterCount = afterIssues.length;

  const filePaths = new Set([
    ...beforeIssues.map((issue) => normalisePortablePath(issue.filePath)),
    ...afterIssues.map((issue) => normalisePortablePath(issue.filePath)),
  ]);

  const perFile = [...filePaths]
    .filter(Boolean)
    .map((filePath) => {
      const before = beforeIssues.filter(
        (issue) => normalisePortablePath(issue.filePath) === filePath,
      );
      const after = afterIssues.filter(
        (issue) => normalisePortablePath(issue.filePath) === filePath,
      );
      const filePersistentPairs = matching.pairs.filter((pair) =>
        normalisePortablePath(beforeIssues[pair.beforeIndex]?.filePath) === filePath,
      );
      const filePersistentIssues = filePersistentPairs.length;
      const fileResolvedOriginalIssues = before.length - filePersistentIssues;
      const fileNewlyDetectedAfterReanalysis = after.length - filePersistentIssues;
      const fileRequested = requestedKnownIds.filter(
        (id) => normalisePortablePath(beforeByIssueId.get(id)?.filePath) === filePath,
      );
      const fileResolvedRequested = fileRequested.filter(
        (id) => !persistentBeforeIssueIds.has(id),
      );
      const fileStillDetectedRequested = fileRequested.filter(
        (id) => persistentBeforeIssueIds.has(id),
      );

      return {
        filePath,
        wasChangedByRepair: repairState.changedFiles.has(filePath),
        issuesBefore: before.length,
        issuesAfter: after.length,
        issueDelta: after.length - before.length,
        persistentOriginalIssues: filePersistentIssues,
        resolvedOriginalIssues: fileResolvedOriginalIssues,
        newlyDetectedAfterReanalysis: fileNewlyDetectedAfterReanalysis,
        requestedRepairTargets: fileRequested.length,
        resolvedRepairTargets: fileResolvedRequested.length,
        stillDetectedRepairTargets: fileStillDetectedRequested.length,
        repairTargetResolutionRatePercent: percentage(
          fileResolvedRequested.length,
          fileRequested.length,
        ),
        consistency: {
          beforeReconciled:
            before.length === fileResolvedOriginalIssues + filePersistentIssues,
          afterReconciled:
            after.length === filePersistentIssues + fileNewlyDetectedAfterReanalysis,
          repairTargetsReconciled:
            fileRequested.length ===
            fileResolvedRequested.length + fileStillDetectedRequested.length,
        },
      };
    })
    .sort((first, second) => {
      if (first.wasChangedByRepair !== second.wasChangedByRepair) {
        return first.wasChangedByRepair ? -1 : 1;
      }
      return second.issuesBefore - first.issuesBefore;
    });

  const persistentIssueCount = matching.pairs.length;
  const resolvedOriginalIssueCount = resolvedBefore.length;
  const newlyDetectedAfterReanalysisCount = newAfter.length;
  const repairTargetsRequestedCount = requestedKnownIds.length;
  const repairTargetsResolvedCount = resolvedRequestedIds.length;
  const repairTargetsStillDetectedCount = persistentRequestedIds.length;

  const consistency = {
    beforeIssueAccounting: {
      reportedTotal: beforeCount,
      resolvedOriginalIssues: resolvedOriginalIssueCount,
      persistentOriginalIssues: persistentIssueCount,
      calculatedTotal: resolvedOriginalIssueCount + persistentIssueCount,
      matches:
        beforeCount === resolvedOriginalIssueCount + persistentIssueCount,
    },
    afterIssueAccounting: {
      reportedTotal: afterCount,
      persistentOriginalIssues: persistentIssueCount,
      newlyDetectedAfterReanalysis: newlyDetectedAfterReanalysisCount,
      calculatedTotal:
        persistentIssueCount + newlyDetectedAfterReanalysisCount,
      matches:
        afterCount === persistentIssueCount + newlyDetectedAfterReanalysisCount,
    },
    repairTargetAccounting: {
      requested: repairTargetsRequestedCount,
      resolved: repairTargetsResolvedCount,
      stillDetected: repairTargetsStillDetectedCount,
      calculatedRequested:
        repairTargetsResolvedCount + repairTargetsStillDetectedCount,
      matches:
        repairTargetsRequestedCount ===
        repairTargetsResolvedCount + repairTargetsStillDetectedCount,
    },
  };

  consistency.allConsistent =
    consistency.beforeIssueAccounting.matches &&
    consistency.afterIssueAccounting.matches &&
    consistency.repairTargetAccounting.matches;

  return {
    methodology: {
      name: "before-after-deterministic-issue-matching-v3",
      description:
        "Re-analyses the repaired workspace and deterministically matches before/after findings using tiered evidence identity, CWE/security identity, code anchors, category, location and controlled semantic context. A global one-to-one assignment prevents greedy duplicate matching. Repair target success is the percentage of requested repair targets no longer detected after re-analysis. Unmatched findings in the fresh post-repair pass are reported as newly detected after re-analysis; this does not by itself prove the repair introduced them.",
    },
    summary: {
      issuesBefore: beforeCount,
      issuesAfter: afterCount,
      issueDelta: afterCount - beforeCount,

      // Exact issue accounting identities:
      // before = resolved original + persistent original
      // after  = persistent original + newly detected after re-analysis
      resolvedIssues: resolvedOriginalIssueCount,
      resolvedOriginalIssues: resolvedOriginalIssueCount,
      persistentIssues: persistentIssueCount,
      persistentOriginalIssues: persistentIssueCount,
      newlyDetectedAfterReanalysis: newlyDetectedAfterReanalysisCount,

      // Backward-compatible field retained for older frontends. Prefer
      // newlyDetectedAfterReanalysis because a fresh LLM pass can vary.
      newIssuesIntroduced: newlyDetectedAfterReanalysisCount,

      overallIssueReductionRatePercent:
        beforeCount > 0
          ? Number((((beforeCount - afterCount) / beforeCount) * 100).toFixed(2))
          : null,
      appliedRepairOperations: repairState.appliedRepairOperations,
      changedFileCount: repairState.changedFiles.size,
      repairTargetsRequested: repairTargetsRequestedCount,
      repairTargetsResolved: repairTargetsResolvedCount,
      repairTargetsStillDetected: repairTargetsStillDetectedCount,
      repairAccuracyPercent: percentage(
        repairTargetsResolvedCount,
        repairTargetsRequestedCount,
      ),
      repairAccuracyFormula: {
        numeratorResolvedTargets: repairTargetsResolvedCount,
        denominatorRequestedTargets: repairTargetsRequestedCount,
        percent: percentage(
          repairTargetsResolvedCount,
          repairTargetsRequestedCount,
        ),
      },
      claimedAddressedTargets: claimedAddressedKnownIds.length,
      validatedAddressedTargets: validatedAddressedIds.length,
      addressedClaimValidationPercent: percentage(
        validatedAddressedIds.length,
        claimedAddressedKnownIds.length,
      ),
      addressedClaimsStillDetected: falselyClaimedAddressedIds.length,
      beforeAverageFileScore: scoreAverage(beforeResult),
      afterAverageFileScore: scoreAverage(afterResult),
      consistency,
      matchingDiagnostics: matching.diagnostics,
    },
    matching: {
      ...matching.diagnostics,
      pairs: matching.pairs.map((pair) => ({
        beforeIssueId: beforeIssues[pair.beforeIndex]?.issueId ?? null,
        afterIssueId: afterIssues[pair.afterIndex]?.issueId ?? null,
        filePath: beforeIssues[pair.beforeIndex]?.filePath ?? null,
        score: pair.score,
        matchMode: pair.matchMode,
        beforeFingerprint: pair.beforeFingerprint,
        afterFingerprint: pair.afterFingerprint,
      })),
    },
    severity: {
      before: severityCounts(beforeIssues),
      after: severityCounts(afterIssues),
    },
    repairTargets: {
      requestedIssueIds: requestedKnownIds,
      resolvedIssueIds: resolvedRequestedIds,
      stillDetectedIssueIds: persistentRequestedIds,
      claimedAddressedIssueIds: claimedAddressedKnownIds,
      validatedAddressedIssueIds: validatedAddressedIds,
      addressedClaimsStillDetectedIssueIds: falselyClaimedAddressedIds,
      originallyMarkedUnresolvedIssueIds: [...repairState.claimedUnresolved],
    },
    regressions: newAfter.map((issue) => ({
      issueId: issue.issueId ?? null,
      filePath: issue.filePath ?? null,
      title: issue.title ?? null,
      severity: issue.severity ?? null,
      primaryCategory: issue.primaryCategory ?? issue.category ?? null,
      lineStart: issue.lineStart ?? null,
      lineEnd: issue.lineEnd ?? null,
    })),
    perFile,
  };
}
