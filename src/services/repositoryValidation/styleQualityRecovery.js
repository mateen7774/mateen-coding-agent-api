import { isProgrammingSourceFile } from "../repositoryRepairEligibilityService.js";
import { isEvaluationTestFile } from "../../utils/repositoryRepairFilePolicy.js";
import {
  fastValidationOnlyActive,
  validationRemainingBudgetMs,
} from "./validationExecutionContext.js";
import { atomicWriteJson, recordPath } from "./validationStorage.js";
import { compareTestSnapshots } from "./validationSnapshot.js";

function intEnv(name, fallback, minimum, maximum) {
  const value = Number.parseInt(String(process.env[name] ?? ""), 10);
  if (!Number.isInteger(value)) return fallback;
  return Math.max(minimum, Math.min(maximum, value));
}

function portable(value) {
  return String(value ?? "").replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "").trim();
}

const STYLE_FAILURE_PATTERN = /(?:\beslint\b|\bprettier\b|\bstylelint\b|\bbiome\b|\blint(?:ing)?\b|\bmax-len\b|\bline[- ]length\b|\bspacing\b|\bindent(?:ation)?\b|\bcheckstyle\b|\bspotless\b|\bktlint\b|\bdetekt\b|\bruff\b|\bblack\b|\bflake8\b|\brubocop\b|\brustfmt\b|\bgofmt\b|\bphpcs\b|\bscalafmt\b|\bswiftlint\b|\bswiftformat\b|\bformatter\b|\bformatting\b)/i;

export function isRepositoryStyleFailureEvidence(item) {
  if (!item || typeof item !== "object") return false;
  if ([
    "environmenterror", "toolchainversionmismatch", "toolchainerror",
    "dependencysetuperror", "validationtimeout", "executionpermissionerror",
  ].includes(String(item?.errorType ?? "").toLowerCase())) return false;
  if (String(item?.canonicalFailureKind ?? "").trim()) return false;
  if (String(item?.errorType ?? "").toLowerCase() === "linterror") return true;
  const text = [
    item?.errorType,
    item?.message,
    item?.excerpt,
    item?.sourceLabel,
  ].filter(Boolean).join("\n");
  return STYLE_FAILURE_PATTERN.test(text);
}

function comparisonNeedsStyleRecovery(comparison) {
  return [
    "still-failing",
    "improved-but-failing",
    "regression",
    "static-validation-still-failing",
    "static-validation-improved",
    "static-validation-regression",
  ].includes(String(comparison?.status ?? ""));
}

function sourceEntryFor(metadata, filePath) {
  const wanted = portable(filePath);
  return (metadata?.scan?.analysisFiles ?? []).find(
    (file) => portable(file?.path) === wanted,
  ) ?? null;
}

export function selectStyleRecoveryTargets({ metadata, evidence = [], maximum = 3, allowedFilePaths = null }) {
  const seen = new Set();
  const allowed = Array.isArray(allowedFilePaths)
    ? new Set(allowedFilePaths.map(portable).filter(Boolean))
    : null;
  const targets = [];
  for (const item of evidence) {
    const filePath = portable(item?.filePath);
    if (!filePath || seen.has(filePath)) continue;
    if (allowed && !allowed.has(filePath)) continue;
    const source = sourceEntryFor(metadata, filePath);
    if (!source) continue;
    if (isEvaluationTestFile(filePath, { category: source?.category ?? source?.fileCategory })) continue;
    if (!isProgrammingSourceFile(filePath, {
      language: source?.language,
      category: source?.category ?? source?.fileCategory,
    })) continue;
    seen.add(filePath);
    targets.push(filePath);
    if (targets.length >= maximum) break;
  }
  return targets;
}

function minimumRecoveryBudgetMs() {
  return intEnv("REPOSITORY_STYLE_QUALITY_RECOVERY_MIN_BUDGET_MS", 35_000, 10_000, 120_000);
}

function maxRecoveryFiles() {
  return intEnv("REPOSITORY_STYLE_QUALITY_RECOVERY_MAX_FILES", 3, 1, 5);
}

function recoveryEnabled() {
  const raw = String(process.env.REPOSITORY_STYLE_QUALITY_RECOVERY ?? "true").trim().toLowerCase();
  return !["0", "false", "no", "off"].includes(raw);
}

export async function processStyleQualityRecovery({
  stage,
  allowStyleQualityRecovery = true,
  record,
  repositoryId,
  analysisId,
  metadata,
  repositoryRootOverride,
  rerunValidation,
}) {
  if (
    stage !== "post-repair" ||
    !allowStyleQualityRecovery ||
    !recoveryEnabled() ||
    !comparisonNeedsStyleRecovery(record?.comparison) ||
    !["tests", "static-validation"].includes(record?.postRepair?.summary?.evidenceType) ||
    record?.postRepair?.testSuiteIntegrity?.status === "FAIL"
  ) {
    return record;
  }

  if (fastValidationOnlyActive()) {
    const remaining = validationRemainingBudgetMs();
    if (remaining != null && remaining < minimumRecoveryBudgetMs()) {
      record.styleQualityRecovery = {
        enabled: true,
        status: "skipped-time-budget",
        remainingBudgetMs: remaining,
        minimumRequiredMs: minimumRecoveryBudgetMs(),
        attempts: [],
      };
      await atomicWriteJson(recordPath(repositoryId, analysisId), record);
      return record;
    }
  }

  try {
    const [{ getRepositoryRuntimeEvidence }, { refineRepositoryFileFromObjectiveFailure, listAppliedRepositoryRepairFilePaths }] = await Promise.all([
      import("../repositoryRuntimeEvidenceService.js"),
      import("../repositoryGeminiRepairService.js"),
    ]);

    const [runtimeEvidence, appliedRepairFilePaths] = await Promise.all([
      getRepositoryRuntimeEvidence({ repositoryId, analysisId, metadata }),
      listAppliedRepositoryRepairFilePaths({ repositoryId, analysisId }),
    ]);
    const styleEvidence = (runtimeEvidence?.items ?? []).filter(
      (item) => item?.stage === "post-repair" && isRepositoryStyleFailureEvidence(item),
    );
    const targets = selectStyleRecoveryTargets({
      metadata,
      evidence: styleEvidence,
      maximum: maxRecoveryFiles(),
      allowedFilePaths: appliedRepairFilePaths,
    });

    if (styleEvidence.length === 0 || targets.length === 0) {
      record.styleQualityRecovery = {
        enabled: true,
        status: styleEvidence.length === 0 ? "not-style-failure" : "style-evidence-not-in-repaired-source",
        mappedTargetCount: targets.length,
        evidenceCount: styleEvidence.length,
        attempts: [],
      };
      await atomicWriteJson(recordPath(repositoryId, analysisId), record);
      return record;
    }

    const attempts = [];
    let changedCount = 0;
    for (let index = 0; index < targets.length; index += 1) {
      if (fastValidationOnlyActive()) {
        const remaining = validationRemainingBudgetMs();
        if (remaining != null && remaining < 12_000) break;
      }

      const filePath = targets[index];
      const relevantEvidence = styleEvidence.filter(
        (item) => !item?.filePath || portable(item.filePath) === filePath,
      ).slice(0, 12);
      try {
        const repair = await refineRepositoryFileFromObjectiveFailure({
          repositoryId,
          analysisId,
          filePath,
          failureEvidence: relevantEvidence.length > 0 ? relevantEvidence : styleEvidence.slice(0, 12),
          refinementAttempt: index + 1,
        });
        const changed = repair?.changed === true;
        if (changed) changedCount += 1;
        attempts.push({
          filePath,
          status: changed ? "repair-applied" : "no-change",
          repairId: repair?.repairId ?? null,
          summary: repair?.summary ?? null,
        });
      } catch (error) {
        attempts.push({
          filePath,
          status: "failed",
          error: {
            code: error?.code ?? "STYLE_QUALITY_RECOVERY_FAILED",
            message: error?.message ?? "Style-quality recovery failed.",
          },
        });
      }
    }

    record.styleQualityRecovery = {
      enabled: true,
      status: changedCount > 0 ? "rerunning-validation" : "no-change",
      evidenceCount: styleEvidence.length,
      mappedTargetCount: targets.length,
      changedFileCount: changedCount,
      attempts,
    };

    if (changedCount === 0) {
      await atomicWriteJson(recordPath(repositoryId, analysisId), record);
      return record;
    }

    record.postRepair = null;
    record.comparison = compareTestSnapshots(record.baseline, null);
    record.validationLifecycle = {
      status: "needs-validation",
      invalidatedAt: new Date().toISOString(),
      reason: "repository-style-quality-recovery",
    };
    await atomicWriteJson(recordPath(repositoryId, analysisId), record);

    return rerunValidation({
      repositoryId,
      analysisId,
      stage: "post-repair",
      repositoryRootOverride,
      metadataOverride: metadata,
      allowObjectiveRefinement: false,
      allowStyleQualityRecovery: false,
    });
  } catch (error) {
    record.styleQualityRecovery = {
      enabled: true,
      status: "failed",
      attempts: [],
      error: {
        code: error?.code ?? "STYLE_QUALITY_RECOVERY_FAILED",
        message: error?.message ?? "Style-quality recovery failed.",
      },
    };
    await atomicWriteJson(recordPath(repositoryId, analysisId), record);
    return record;
  }
}
