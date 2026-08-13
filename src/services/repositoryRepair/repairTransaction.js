import path from "node:path";
import { readFile, writeFile } from "node:fs/promises";

import { storagePaths } from "../../config/storagePaths.js";
import { evaluateRepairCandidateValidation } from "./repairAcceptancePolicy.js";
import { runRepositoryTargetedValidationPair } from "../repositoryValidation/targetedValidation.js";

const REPAIR_RECORD_ROOT = path.resolve(process.cwd(), "storage", "analysis", "repairs");

function portable(value) {
  return String(value ?? "").replaceAll("\\", "/").replace(/^\/+/, "").trim();
}

function resolveInside(root, relativePath) {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, portable(relativePath));
  if (resolved !== resolvedRoot && !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error("Repair transaction target escaped the repository workspace.");
  }
  return resolved;
}

function repositoryRoot({ repositoryId, metadata }) {
  const projectRoot = metadata?.scan?.projectRoot && metadata.scan.projectRoot !== "."
    ? metadata.scan.projectRoot
    : "";
  return path.resolve(storagePaths.workspaces, repositoryId, projectRoot);
}

export function repairTransactionValidationMode() {
  const explicit = String(process.env.REPOSITORY_REPAIR_VALIDATION_MODE ?? "").trim().toLowerCase();
  const legacyEnabled = String(
    process.env.REPOSITORY_REPAIR_TRANSACTIONAL_VALIDATION ?? "true",
  ).trim().toLowerCase() !== "false";

  if (!legacyEnabled || explicit === "off" || explicit === "false" || explicit === "disabled") {
    return "off";
  }

  if (["per-file", "per_file", "file", "legacy"].includes(explicit)) {
    return "per-file";
  }

  // Fast-by-default: generated source is protected by the lightweight local
  // syntax/structure gate, then one TARGETED batch validation checks only the
  // repaired files and dynamically related tests/modules against the immutable
  // baseline. Full repository validation stays a separate manual AUTO action.
  return "batch";
}

export function repairTransactionValidationEnabled() {
  return repairTransactionValidationMode() !== "off";
}

export async function captureRepairFileSnapshot({ repositoryId, metadata, filePath }) {
  const absolutePath = resolveInside(repositoryRoot({ repositoryId, metadata }), filePath);
  return {
    filePath: portable(filePath),
    absolutePath,
    content: await readFile(absolutePath, "utf8"),
  };
}

async function markRepairRolledBack({ repositoryId, analysisId, repairResult, decision }) {
  if (!repairResult?.repairId) return;
  const auditPath = path.join(
    REPAIR_RECORD_ROOT,
    repositoryId,
    analysisId,
    "file-repairs",
    `${repairResult.repairId}.json`,
  );

  try {
    const record = JSON.parse(await readFile(auditPath, "utf8"));
    const next = {
      ...record,
      status: "rolled_back",
      changed: false,
      rollback: {
        at: new Date().toISOString(),
        reason: decision.reason,
        evidenceType: decision.evidenceType ?? null,
        verified: decision.verified === true,
      },
    };
    await writeFile(auditPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  } catch {
    // The source rollback is authoritative. Audit annotation is best-effort.
  }
}

function rolledBackRepairResult(repairResult, decision) {
  const requestedIds = [
    ...(repairResult?.addressedIssueIds ?? []),
    ...(repairResult?.unresolvedIssueIds ?? []),
  ].filter((value, index, values) => value && values.indexOf(value) === index);

  return {
    ...repairResult,
    status: "rolled_back",
    changed: false,
    addressedIssueCount: 0,
    unresolvedIssueCount: requestedIds.length || Number(repairResult?.requestedIssueCount ?? 0),
    addressedIssueIds: [],
    unresolvedIssueIds: requestedIds,
    validationGate: decision,
    rollbackReason: decision.reason,
  };
}

async function runTargetedRepairValidation({ repositoryId, analysisId, targetFiles }) {
  try {
    const targetedValidation = await runRepositoryTargetedValidationPair({
      repositoryId,
      analysisId,
      targetFiles,
    });
    const previousSnapshot = targetedValidation?.baseline ?? null;
    const candidateSnapshot = targetedValidation?.postRepair ?? null;

    if (!candidateSnapshot || candidateSnapshot?.summary?.targetedRunnerCount === 0) {
      return {
        targetedValidation,
        decision: {
          accepted: true,
          verified: false,
          evidenceType: "targeted-tests",
          reason: "targeted-test-objective-unavailable",
        },
      };
    }

    let decision = evaluateRepairCandidateValidation({ previousSnapshot, candidateSnapshot });
    const baselineLimited = Boolean(
      previousSnapshot?.summary?.environmentFailureRunnerCount > 0 ||
      previousSnapshot?.summary?.unavailableRunnerCount > 0 ||
      previousSnapshot?.summary?.unclassifiedRunnerCount > 0 ||
      previousSnapshot?.summary?.noTestsRunnerCount > 0
    );
    const candidateLimited = Boolean(
      candidateSnapshot?.summary?.environmentFailureRunnerCount > 0 ||
      candidateSnapshot?.summary?.unavailableRunnerCount > 0 ||
      candidateSnapshot?.summary?.unclassifiedRunnerCount > 0 ||
      candidateSnapshot?.summary?.noTestsRunnerCount > 0
    );

    // Targeted repair validation is stricter than broad regression safety.
    // A still-failing affected test scope must not be accepted merely because
    // it is "not worse". Keep the repair only when the targeted evidence passes
    // or objectively improves. Environment/toolchain-limited scopes remain
    // unverified instead of causing a false rollback.
    if (!candidateLimited && candidateSnapshot?.summary?.allTestsPassed !== true) {
      const beforeFailedRaw = previousSnapshot?.summary?.failedTests;
      const afterFailedRaw = candidateSnapshot?.summary?.failedTests;
      const beforeFailed = Number.isFinite(beforeFailedRaw) ? beforeFailedRaw : null;
      const afterFailed = Number.isFinite(afterFailedRaw) ? afterFailedRaw : null;
      const beforeFailureRunners = Number(previousSnapshot?.summary?.testFailureRunnerCount ?? 0);
      const afterFailureRunners = Number(candidateSnapshot?.summary?.testFailureRunnerCount ?? 0);
      const countsImproved = beforeFailed !== null && afterFailed !== null && afterFailed < beforeFailed;
      const runnerFailuresImproved = beforeFailed === null && afterFailed === null &&
        beforeFailureRunners > 0 && afterFailureRunners < beforeFailureRunners;

      if (!countsImproved && !runnerFailuresImproved) {
        decision = {
          accepted: false,
          verified: true,
          reason: "targeted-tests-still-failing",
          evidenceType: "tests",
        };
      }
    }

    return {
      targetedValidation,
      decision: {
        ...decision,
        verified: (baselineLimited || candidateLimited) ? false : decision.verified,
        evidenceType: "targeted-tests",
        validationScope: "targeted",
      },
    };
  } catch (error) {
    return {
      targetedValidation: null,
      decision: {
        accepted: true,
        verified: false,
        evidenceType: "targeted-tests",
        validationScope: "targeted",
        reason: "targeted-validation-execution-unavailable",
        error: {
          code: error?.code ?? "TARGETED_REPAIR_VALIDATION_FAILED",
          message: error?.message ?? "Targeted repair validation failed.",
        },
      },
    };
  }
}

function compactTargetedValidationForFile(targetedValidation, filePath) {
  if (!targetedValidation) return null;
  const safePath = portable(filePath);
  const mappings = targetedValidation?.baseline?.mapping ?? [];
  const mapping = mappings.find((item) => portable(item?.targetFile) === safePath) ?? null;
  return {
    scope: "targeted",
    targetFile: safePath,
    relatedTestFiles: (mapping?.relatedTests ?? []).map((item) => item?.filePath).filter(Boolean),
    baselineSummary: targetedValidation?.baseline?.summary ?? null,
    postRepairSummary: targetedValidation?.postRepair?.summary ?? null,
    fullRepositoryValidationAutomatic: false,
  };
}

export async function validateRepairTransaction({
  repositoryId,
  analysisId,
  repairResult,
  fileSnapshot,
  previousVerification,
}) {
  if (repairResult?.changed !== true) {
    return { accepted: true, repairResult, verification: previousVerification, decision: null };
  }

  const { targetedValidation, decision } = await runTargetedRepairValidation({
    repositoryId,
    analysisId,
    targetFiles: [repairResult?.filePath].filter(Boolean),
  });

  if (decision.accepted) {
    return {
      accepted: true,
      decision,
      verification: previousVerification,
      repairResult: {
        ...repairResult,
        validationGate: decision,
        targetedValidation,
      },
    };
  }

  await writeFile(fileSnapshot.absolutePath, fileSnapshot.content, "utf8");
  await markRepairRolledBack({ repositoryId, analysisId, repairResult, decision });
  return {
    accepted: false,
    decision,
    verification: previousVerification,
    repairResult: rolledBackRepairResult(repairResult, decision),
  };
}

export async function validateRepairBatch({
  repositoryId,
  analysisId,
  repairResults,
  fileSnapshots,
  previousVerification,
}) {
  const changedResults = (repairResults ?? []).filter((result) => result?.changed === true);
  if (changedResults.length === 0) {
    return {
      accepted: true,
      decision: null,
      verification: previousVerification,
      repairResults,
      validatedChangedFileCount: 0,
    };
  }

  const targetFiles = changedResults.map((result) => result?.filePath).filter(Boolean);
  const { targetedValidation, decision } = await runTargetedRepairValidation({
    repositoryId,
    analysisId,
    targetFiles,
  });

  if (decision.accepted) {
    return {
      accepted: true,
      decision,
      verification: previousVerification,
      targetedValidation,
      repairResults: (repairResults ?? []).map((result) =>
        result?.changed === true
          ? {
              ...result,
              validationGate: decision,
              validationMode: "targeted-batch-final",
              targetedValidation: compactTargetedValidationForFile(targetedValidation, result?.filePath),
            }
          : result,
      ),
      validatedChangedFileCount: changedResults.length,
    };
  }

  const snapshotByPath = new Map(
    (fileSnapshots ?? []).map((snapshot) => [portable(snapshot?.filePath), snapshot]),
  );

  for (const result of changedResults) {
    const snapshot = snapshotByPath.get(portable(result?.filePath));
    if (snapshot?.absolutePath) {
      await writeFile(snapshot.absolutePath, snapshot.content, "utf8");
    }
    await markRepairRolledBack({ repositoryId, analysisId, repairResult: result, decision });
  }

  return {
    accepted: false,
    decision,
    verification: previousVerification,
    targetedValidation,
    repairResults: (repairResults ?? []).map((result) =>
      result?.changed === true
        ? {
            ...rolledBackRepairResult(result, decision),
            targetedValidation: compactTargetedValidationForFile(targetedValidation, result?.filePath),
          }
        : result,
    ),
    validatedChangedFileCount: changedResults.length,
  };
}
