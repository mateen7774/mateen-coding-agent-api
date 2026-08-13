import path from "node:path";
import { stat } from "node:fs/promises";

import { storagePaths } from "../../config/storagePaths.js";
import { getRepositoryMetadata } from "../repositoryMetadataService.js";
import {
  captureRepositoryTestSuiteSnapshot,
  compareRepositoryTestSuiteSnapshots,
} from "../repositoryTestIntegrityService.js";
import { ensureRepositoryDependenciesPrepared } from "../repositoryDependencyPreparationService.js";
import { getDockerAvailability } from "../repositoryDockerExecutionService.js";
import {
  discoverRepositoryStaticValidationPlan,
} from "../repositoryStaticValidationService.js";
import {
  adaptiveExecutionEnabled,
  repositoryAiExecutionMode,
} from "../repositoryAdaptiveExecutionPlannerService.js";
import {
  cleanupRepositoryRepairBaselineExecutionWorkspace,
  createRepositoryRepairBaselineExecutionWorkspace,
  findCanonicalRepositoryRepairBaselineSnapshot,
} from "../repositoryRepairBaselineSnapshotService.js";

import {
  capabilityFirstExecutionEnabled,
  createTestError,
  discoveredTasksNeedDependencyPreparation,
  discoveredTasksOwnDependencyPreparation,
  staticPlanOwnsDependencyPreparation,
  normaliseStage,
  objectiveRepairRefinementEnabled,
  objectiveRepairRefinementMaxAttempts,
  skippedDependencyPreparation,
  staticPlanIsDependencyFree,
  validateIdentifier,
} from "./validationPolicy.js";
import { atomicWriteJson, recordPath, safeResolveInside } from "./validationStorage.js";
import { baselineLifecycleRuns } from "./validationLifecycleState.js";
import {
  fastValidationBaselineBudgetMs,
  fastValidationOnlyActive,
  withValidationPhaseBudget,
} from "./validationExecutionContext.js";
import { discoverTasks } from "./deterministicPlanDiscovery.js";
import {
  baselineContainsOnlyEnvironmentFailure,
  compareTestSnapshots,
  getRepositoryTestVerification,
  summariseTasks,
  buildExecutedObjectiveContract,
} from "./validationSnapshot.js";
import { processObjectiveRefinement } from "./objectiveRefinement.js";
import { processStyleQualityRecovery } from "./styleQualityRecovery.js";
import { executeValidationObjective } from "./validationObjectiveRunner.js";

export async function ensureRepositoryOriginalBaseline({
  repositoryId,
  analysisId,
  snapshot = null,
  reason = "objective-validation",
  retryEnvironmentFailure = false,
}) {
  const safeRepositoryId = validateIdentifier(repositoryId, "Repository ID");
  const safeAnalysisId = validateIdentifier(analysisId, "Analysis ID");
  const key = `${safeRepositoryId}:${safeAnalysisId}`;

  const existing = await getRepositoryTestVerification({
    repositoryId: safeRepositoryId,
    analysisId: safeAnalysisId,
  });
  if (existing?.baseline && !(retryEnvironmentFailure && baselineContainsOnlyEnvironmentFailure(existing.baseline))) return existing;

  const active = baselineLifecycleRuns.get(key);
  if (active) return active;

  const lifecycle = (async () => {
    // Re-check after taking ownership of the lifecycle because another request
    // may have persisted the baseline between the first read and this turn.
    const rechecked = await getRepositoryTestVerification({
      repositoryId: safeRepositoryId,
      analysisId: safeAnalysisId,
    });
    if (rechecked?.baseline && !(retryEnvironmentFailure && baselineContainsOnlyEnvironmentFailure(rechecked.baseline))) return rechecked;

    const resolvedSnapshot = snapshot ?? await findCanonicalRepositoryRepairBaselineSnapshot({
      repositoryId: safeRepositoryId,
      analysisId: safeAnalysisId,
    });

    if (!resolvedSnapshot) {
      throw createTestError(
        "The immutable original repository snapshot is unavailable, so a trustworthy pre-repair baseline cannot be reconstructed.",
        409,
        "REPOSITORY_TEST_BASELINE_SNAPSHOT_REQUIRED",
        { reason, repositoryId: safeRepositoryId, analysisId: safeAnalysisId },
      );
    }

    const execution = await createRepositoryRepairBaselineExecutionWorkspace(resolvedSnapshot);
    try {
      return await runRepositoryTests({
        repositoryId: safeRepositoryId,
        analysisId: safeAnalysisId,
        stage: "baseline",
        repositoryRootOverride: execution.repositoryRoot,
        metadataOverride: resolvedSnapshot.metadata ?? await getRepositoryMetadata(safeRepositoryId),
        allowObjectiveRefinement: false,
      });
    } finally {
      await cleanupRepositoryRepairBaselineExecutionWorkspace(resolvedSnapshot).catch(() => false);
    }
  })();

  baselineLifecycleRuns.set(key, lifecycle);
  try {
    return await lifecycle;
  } finally {
    if (baselineLifecycleRuns.get(key) === lifecycle) baselineLifecycleRuns.delete(key);
  }
}

export async function runRepositoryTests({
  repositoryId,
  analysisId,
  stage,
  repositoryRootOverride = null,
  metadataOverride = null,
  allowObjectiveRefinement = false,
  allowStyleQualityRecovery = true,
}) {
  const validationWallStartedAt = Date.now();
  let validationPhaseMark = validationWallStartedAt;
  const phaseTimings = {
    baselineRecoveryMs: 0,
    preflightMs: 0,
    dependencyPreparationMs: 0,
    objectiveExecutionMs: 0,
    persistenceMs: 0,
    stageTotalMs: 0,
    lifecycleTotalMs: 0,
    totalMs: 0,
  };
  const safeStage = normaliseStage(stage);

  if (String(process.env.RUN_REPOSITORY_TESTS ?? "true").toLowerCase() === "false") {
    throw createTestError(
      "Repository test execution is disabled. Set RUN_REPOSITORY_TESTS=true for trusted benchmark repositories.",
      409,
      "REPOSITORY_TEST_EXECUTION_DISABLED",
    );
  }

  let existing = await getRepositoryTestVerification({ repositoryId, analysisId });
  if (
    safeStage === "post-repair" &&
    (!existing.baseline || baselineContainsOnlyEnvironmentFailure(existing.baseline))
  ) {
    const baselineRecoveryStartedAt = Date.now();
    try {
      existing = await (fastValidationOnlyActive()
        ? withValidationPhaseBudget(
            { maxMs: fastValidationBaselineBudgetMs(), phase: "baseline-reconstruction" },
            () => ensureRepositoryOriginalBaseline({
              repositoryId,
              analysisId,
              reason: "post-repair-auto-validation",
              retryEnvironmentFailure: true,
            }),
          )
        : ensureRepositoryOriginalBaseline({
            repositoryId,
            analysisId,
            reason: "post-repair-auto-validation",
            retryEnvironmentFailure: true,
          }));
    } catch (error) {
      if (error?.code === "REPOSITORY_TEST_BASELINE_SNAPSHOT_REQUIRED") {
        throw createTestError(
          "A trustworthy original baseline is unavailable. AUTO Validation will not fabricate BEFORE evidence from repaired code.",
          409,
          "REPOSITORY_TEST_BASELINE_REQUIRED",
          { cause: error?.details ?? null },
        );
      }
      throw error;
    } finally {
      phaseTimings.baselineRecoveryMs = Date.now() - baselineRecoveryStartedAt;
      // Baseline reconstruction is a separate phase. Do not report it as
      // post-repair preflight/execution time.
      validationPhaseMark = Date.now();
    }
  }

  const stageExecutionStartedAt = Date.now();
  const metadata = metadataOverride ?? await getRepositoryMetadata(repositoryId);
  const repositoryRoot = repositoryRootOverride
    ? path.resolve(repositoryRootOverride)
    : safeResolveInside(
        path.join(storagePaths.workspaces, repositoryId),
        metadata?.scan?.projectRoot && metadata.scan.projectRoot !== "."
          ? metadata.scan.projectRoot
          : ".",
      );

  try {
    const info = await stat(repositoryRoot);
    if (!info.isDirectory()) throw new Error("not-directory");
  } catch {
    throw createTestError(
      "Repository workspace is unavailable for test execution.",
      404,
      "REPOSITORY_TEST_WORKSPACE_NOT_FOUND",
    );
  }

  const currentTestSuiteSnapshot =
    await captureRepositoryTestSuiteSnapshot({
      repositoryRoot,
      metadata,
    });

  phaseTimings.preflightMs = Date.now() - validationPhaseMark;
  validationPhaseMark = Date.now();

  const testSuiteIntegrity =
    safeStage === "post-repair"
      ? compareRepositoryTestSuiteSnapshots(
          existing.baseline?.testSuiteSnapshot ?? null,
          currentTestSuiteSnapshot,
        )
      : null;

  const aiExecutionMode = repositoryAiExecutionMode();
  const capabilityFirst = capabilityFirstExecutionEnabled();
  // v4.23: safe executable capabilities already proven by repository evidence
  // run before Gemini orchestration. Gemini remains the universal fallback for
  // unknown runners/toolchains and environment recovery. Set
  // REPOSITORY_CAPABILITY_FIRST_EXECUTION=false only for research runs that
  // intentionally force AI-first planning.
  const forceAiPrimary = aiExecutionMode === "always" && !capabilityFirst;

  // Discovery still runs in AI-first mode, but only as evidence/hints. The
  // deterministic adapters do not execute first. This gives Gemini concrete
  // proof that real tests exist when they do, while preserving the universal
  // repository-evidence -> Docker plan as the primary automation path.
  const discoveredObjectiveHints = await discoverTasks({ metadata, repositoryRoot });
  const initiallyDiscovered = forceAiPrimary ? [] : discoveredObjectiveHints;
  const initialStaticPlan = discoveredObjectiveHints.length === 0
    ? await discoverRepositoryStaticValidationPlan({ repositoryId, metadata, repositoryRoot })
    : null;
  const directStaticFastPath = staticPlanIsDependencyFree(initialStaticPlan);
  const integratedStaticDependencies = staticPlanOwnsDependencyPreparation(initialStaticPlan);
  const directRunnerFastPath = initiallyDiscovered.length > 0 && !discoveredTasksNeedDependencyPreparation(initiallyDiscovered);
  const integratedRunnerDependencies = discoveredTasksOwnDependencyPreparation(initiallyDiscovered);
  const integratedDependencyDockerAvailable = (integratedRunnerDependencies || integratedStaticDependencies)
    ? Boolean((await getDockerAvailability()).available)
    : false;

  // Pure syntax/structural validation never installs project dependencies. This
  // is both faster and safer: JSON/CSS/managed syntax checks can execute
  // directly, while compile/build/test objectives still receive the normal
  // isolated dependency lifecycle.
  const dependencyPreparation = forceAiPrimary
    ? skippedDependencyPreparation({
        repositoryId, analysisId,
        reason: "Dependency preparation is owned by the forced AI-first unified Docker plan.",
        executionMode: "ai-first-unified",
      })
    : directStaticFastPath
      ? skippedDependencyPreparation({
          repositoryId, analysisId,
          reason: "Detected objective is dependency-free syntax/structural validation, so package installation is skipped.",
          executionMode: "capability-first-static",
        })
      : directRunnerFastPath
        ? skippedDependencyPreparation({
            repositoryId, analysisId,
            reason: "Repository evidence proves the selected test runner is a direct runtime command with no installable package dependencies, so package-manager bootstrap is skipped.",
            executionMode: "capability-first-direct-runner",
          })
      : integratedRunnerDependencies && integratedDependencyDockerAvailable
        ? skippedDependencyPreparation({
            repositoryId, analysisId,
            reason: "Dependency preparation is integrated into the same writable isolated Docker workspace that runs the repository-owned test objective, avoiding a duplicate install pass.",
            executionMode: "capability-first-integrated-test-dependencies",
          })
      : integratedStaticDependencies && integratedDependencyDockerAvailable
        ? skippedDependencyPreparation({
            repositoryId, analysisId,
            reason: "Dependency preparation is integrated into the same writable isolated Docker workspace that runs the repository-owned build/compile fallback, avoiding a duplicate install pass.",
            executionMode: "capability-first-integrated-static-dependencies",
          })
      : await ensureRepositoryDependenciesPrepared({
          repositoryId,
          analysisId,
          reason: safeStage === "baseline" ? "before-baseline-tests" : "before-post-repair-tests",
          repositoryRootOverride,
          metadataOverride: metadata,
        });

  phaseTimings.dependencyPreparationMs = Date.now() - validationPhaseMark;
  validationPhaseMark = Date.now();

  const startedAt = new Date().toISOString();
  const { tasks, evidenceType, adaptiveEvents } = await executeValidationObjective({
    repositoryId,
    analysisId,
    stage: safeStage,
    metadata,
    repositoryRoot,
    existing,
    dependencyPreparation,
    aiExecutionMode,
    forceAiPrimary,
    initialStaticPlan,
    initialTestHints: discoveredObjectiveHints,
    testSuiteIntegrity,
  });

  phaseTimings.objectiveExecutionMs = Date.now() - validationPhaseMark;
  validationPhaseMark = Date.now();
  const completedAt = new Date().toISOString();

  const snapshot = {
    stage: safeStage,
    evidenceType,
    startedAt,
    completedAt,
    phaseTimings,
    dependencyPreparation,
    adaptiveExecution: {
      enabled: adaptiveExecutionEnabled(),
      mode: aiExecutionMode,
      eventCount: adaptiveEvents.length,
      events: adaptiveEvents,
    },
    testSuiteSnapshot:
      currentTestSuiteSnapshot,
    testSuiteIntegrity:
      safeStage === "post-repair"
        ? testSuiteIntegrity
        : null,
    summary: summariseTasks(tasks),
    tasks,
  };
  snapshot.objectiveContract = buildExecutedObjectiveContract(snapshot);

  const record = {
    schemaVersion: "1.4",
    repositoryId,
    analysisId,
    updatedAt: completedAt,
    baseline: safeStage === "baseline" ? snapshot : existing.baseline,
    postRepair: safeStage === "post-repair" ? snapshot : existing.postRepair,
    objectiveRefinement: existing.objectiveRefinement ?? {
      enabled: objectiveRepairRefinementEnabled(),
      maxAttempts: objectiveRepairRefinementMaxAttempts(),
      status: "not-needed",
      attempts: [],
    },
    styleQualityRecovery: existing.styleQualityRecovery ?? null,
    validationLifecycle: safeStage === "post-repair"
      ? {
          status: "completed",
          completedAt,
          reason: "post-repair-objective-validation",
        }
      : (existing.validationLifecycle ?? null),
  };
  record.comparison = compareTestSnapshots(record.baseline, record.postRepair);
  phaseTimings.stageTotalMs = Date.now() - stageExecutionStartedAt;
  phaseTimings.lifecycleTotalMs = Date.now() - validationWallStartedAt;
  phaseTimings.totalMs = phaseTimings.stageTotalMs;
  await atomicWriteJson(recordPath(repositoryId, analysisId), record);
  phaseTimings.persistenceMs = Date.now() - validationPhaseMark;
  phaseTimings.stageTotalMs = Date.now() - stageExecutionStartedAt;
  phaseTimings.lifecycleTotalMs = Date.now() - validationWallStartedAt;
  phaseTimings.totalMs = phaseTimings.stageTotalMs;
  // Persist the measured timing breakdown after the first atomic write. This
  // second tiny JSON write contains no repository execution and lets the UI or
  // research metrics identify whether time was spent in preflight, dependency
  // preparation, objective execution, or persistence.
  await atomicWriteJson(recordPath(repositoryId, analysisId), record);

  const qualityRecovered = await processStyleQualityRecovery({
    stage: safeStage,
    allowStyleQualityRecovery,
    record,
    repositoryId,
    analysisId,
    metadata,
    repositoryRootOverride,
    rerunValidation: runRepositoryTests,
  });

  // A successful style-quality recovery reruns post-repair validation and
  // returns the fresh record. Avoid applying the wider objective-refinement
  // policy to the stale pre-recovery snapshot.
  if (qualityRecovered !== record) return qualityRecovered;

  return processObjectiveRefinement({
    stage: safeStage,
    allowObjectiveRefinement,
    record: qualityRecovered,
    repositoryId,
    analysisId,
    metadata,
    repositoryRootOverride,
    rerunValidation: runRepositoryTests,
  });
}
