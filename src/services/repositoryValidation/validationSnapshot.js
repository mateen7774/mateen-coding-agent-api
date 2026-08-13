import { readFile } from "node:fs/promises";

import {
  objectiveRepairRefinementEnabled,
  objectiveRepairRefinementMaxAttempts,
  validateIdentifier,
} from "./validationPolicy.js";
import { baselineTaskKey, taskExecutedRealTests } from "./objectiveContract.js";
import { atomicWriteJson, recordPath } from "./validationStorage.js";
import { baselineLifecycleRuns } from "./validationLifecycleState.js";

function sumNullable(values) {
  const known = values.filter((value) => Number.isFinite(value));
  if (known.length === 0) return null;
  return known.reduce((sum, value) => sum + value, 0);
}

function rawTaskDurationMs(task = {}) {
  const value = Number(task?.durationMs ?? 0);
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function commandDurationMs(task = {}) {
  const commands = Array.isArray(task?.commands) ? task.commands : [];
  return commands.reduce((sum, command) => {
    const value = Number(command?.durationMs ?? 0);
    return sum + (Number.isFinite(value) && value >= 0 ? value : 0);
  }, 0);
}

function canonicalTaskDurationMs(task = {}) {
  // A task can expose both a runner-reported duration and a wider container /
  // preparation wall clock. Never publish a shorter unlabelled number as the
  // canonical duration when stronger measured evidence is available.
  return Math.max(rawTaskDurationMs(task), commandDurationMs(task));
}

function timingSummary(tasks = []) {
  const runnerReportedDurationMs = tasks.reduce((sum, task) => sum + rawTaskDurationMs(task), 0);
  const commandMeasuredDurationMs = tasks.reduce((sum, task) => sum + commandDurationMs(task), 0);
  const canonicalDurationMs = tasks.reduce((sum, task) => sum + canonicalTaskDurationMs(task), 0);
  return {
    durationMs: canonicalDurationMs,
    canonicalDurationMs,
    runnerReportedDurationMs,
    commandMeasuredDurationMs,
    timingSource: commandMeasuredDurationMs > runnerReportedDurationMs ? "command-wall-clock" : "task-wall-clock",
  };
}


function taskRunnerOutcome(task = {}) {
  const canonicalFailureKind = String(
    task?.executionInterpretation?.canonicalFailureKind ??
    task?.canonicalFailureKind ??
    task?.runnerError?.canonicalFailureKind ??
    "",
  ).trim().toUpperCase() || null;

  let status = "FAIL";
  if (task?.successful === true) status = "PASS";
  else if (task?.noTestsDiscovered === true) status = "NO_TESTS";
  else if (task?.toolchainUnavailable === true) status = canonicalFailureKind ?? "TOOLCHAIN_ERROR";
  else if (task?.executionInterpretation?.environmentFailure === true) status = canonicalFailureKind ?? "ENVIRONMENT_ERROR";
  else if (task?.failureKind === "test-failures") status = "TEST_FAILURE";
  else if (task?.failureKind === "outcome-unclassified" || task?.executionState === "execution-unclassified") status = "UNCLASSIFIED";

  return {
    taskKey: baselineTaskKey(task),
    projectPath: task?.projectPath ?? task?.root ?? null,
    label: task?.label ?? task?.name ?? task?.runner ?? null,
    evidenceType: task?.evidenceType ?? "tests",
    status,
    successful: task?.successful === true,
    canonicalFailureKind,
    failureKind: task?.failureKind ?? null,
    totalTests: Number.isFinite(Number(task?.counts?.total)) ? Number(task.counts.total) : null,
    passedTests: Number.isFinite(Number(task?.counts?.passed)) ? Number(task.counts.passed) : null,
    failedTests: Number.isFinite(Number(task?.counts?.failed)) ? Number(task.counts.failed) : null,
    durationMs: canonicalTaskDurationMs(task),
  };
}

function aggregateTestVerdict({
  runnable,
  successfulTasks,
  environmentFailureTasks,
  unavailableTasks,
  noTestsTasks,
  unclassifiedTasks,
  testFailureTasks,
  failedTasks,
  failed,
}) {
  if (runnable <= 0) return "NOT_RUN";
  const blocked = environmentFailureTasks + unavailableTasks + noTestsTasks + unclassifiedTasks;
  const hardFailures = testFailureTasks + failedTasks + (Number.isFinite(failed) && failed > 0 ? 1 : 0);
  if (successfulTasks === runnable && hardFailures === 0 && blocked === 0) return "PASS";
  if (successfulTasks > 0 && (hardFailures > 0 || blocked > 0)) return "PARTIAL";
  if (hardFailures > 0) return "FAIL";
  if (environmentFailureTasks > 0 || unavailableTasks > 0) return "ENVIRONMENT_LIMITED";
  if (unclassifiedTasks > 0 || noTestsTasks > 0) return "INCONCLUSIVE";
  return "FAIL";
}

function canonicalFailureKindsForTasks(tasks = []) {
  const values = [...new Set(tasks.map((task) => String(
    task?.executionInterpretation?.canonicalFailureKind ??
    task?.canonicalFailureKind ??
    task?.runnerError?.canonicalFailureKind ??
    "",
  ).trim().toUpperCase()).filter(Boolean))];
  const precedence = [
    "TOOLCHAIN_VERSION_MISMATCH",
    "DEPENDENCY_SETUP_ERROR",
    "WRAPPER_PERMISSION_ERROR",
    "EXECUTION_PERMISSION_ERROR",
    "VALIDATION_TIMEOUT",
    "TOOLCHAIN_ERROR",
    "ENVIRONMENT_ERROR",
  ];
  const primary = precedence.find((kind) => values.includes(kind)) ?? values[0] ?? null;
  return { canonicalFailureKinds: values, primaryCanonicalFailureKind: primary };
}

export function summariseTasks(tasks) {
  const staticMode = tasks.length > 0 && tasks.every((task) => task?.evidenceType === "static-validation");

  if (staticMode) {
    const total = sumNullable(tasks.map((task) => task.validationCounts?.total)) ?? 0;
    const passed = sumNullable(tasks.map((task) => task.validationCounts?.passed)) ?? 0;
    const failed = sumNullable(tasks.map((task) => task.validationCounts?.failed)) ?? 0;
    const unavailableChecks = sumNullable(tasks.map((task) => task.validationCounts?.unavailable)) ?? 0;
    const unavailableTasks = tasks.filter((task) => task.toolchainUnavailable).length;
    const failedTasks = tasks.filter((task) => !task.successful && !task.toolchainUnavailable).length;
    return {
      evidenceType: "static-validation",
      runnerCount: 0,
      validatorCount: tasks.length,
      successfulRunnerCount: 0,
      failedRunnerCount: 0,
      unavailableRunnerCount: 0,
      noTestsRunnerCount: 0,
      executableRunnerCount: 0,
      totalTests: null,
      passedTests: null,
      failedTests: null,
      skippedTests: null,
      totalValidationChecks: total,
      passedValidationChecks: passed,
      failedValidationChecks: failed,
      unavailableValidationChecks: unavailableChecks,
      failedValidatorCount: failedTasks,
      unavailableValidatorCount: unavailableTasks,
      allCommandsPassed: failedTasks === 0 && unavailableTasks === 0,
      allTestsPassed: false,
      allValidationPassed: total > 0 && failed === 0 && unavailableTasks === 0,
      ...canonicalFailureKindsForTasks(tasks),
      ...timingSummary(tasks),
    };
  }

  const runnable = tasks.length;
  const successfulTasks = tasks.filter((task) => task.successful).length;
  const unavailableTasks = tasks.filter((task) => task.toolchainUnavailable).length;
  const noTestsTasks = tasks.filter((task) => task.noTestsDiscovered).length;
  const environmentFailureTasks = tasks.filter((task) => task?.executionInterpretation?.environmentFailure === true || task?.failureKind === "environment-error").length;
  const unclassifiedTasks = tasks.filter((task) => task?.failureKind === "outcome-unclassified" || task?.executionState === "execution-unclassified").length;
  const testFailureTasks = tasks.filter((task) => task?.failureKind === "test-failures").length;
  const failedTasks = tasks.filter((task) =>
    !task.successful &&
    !task.toolchainUnavailable &&
    !task.noTestsDiscovered &&
    task?.failureKind !== "outcome-unclassified" &&
    task?.executionInterpretation?.environmentFailure !== true
  ).length;
  const total = sumNullable(tasks.map((task) => task.counts?.total));
  const passed = sumNullable(tasks.map((task) => task.counts?.passed));
  const failed = sumNullable(tasks.map((task) => task.counts?.failed));
  const skipped = sumNullable(tasks.map((task) => task.counts?.skipped));
  const environmentFailureKinds = [...new Set(tasks
    .filter((task) => task?.executionInterpretation?.environmentFailure === true)
    .map((task) => String(task?.failureKind ?? "environment-error"))
    .filter(Boolean))].sort();

  const runnerOutcomes = tasks.map((task) => taskRunnerOutcome(task));
  const aggregateVerdict = aggregateTestVerdict({
    runnable,
    successfulTasks,
    environmentFailureTasks,
    unavailableTasks,
    noTestsTasks,
    unclassifiedTasks,
    testFailureTasks,
    failedTasks,
    failed,
  });

  return {
    evidenceType: "tests",
    aggregateVerdict,
    runnerOutcomes,
    runnerCount: runnable,
    validatorCount: 0,
    successfulRunnerCount: successfulTasks,
    failedRunnerCount: failedTasks,
    unavailableRunnerCount: unavailableTasks,
    environmentFailureRunnerCount: environmentFailureTasks,
    environmentFailureKinds,
    unclassifiedRunnerCount: unclassifiedTasks,
    testFailureRunnerCount: testFailureTasks,
    noTestsRunnerCount: noTestsTasks,
    executableRunnerCount: Math.max(0, runnable - unavailableTasks - noTestsTasks),
    totalTests: total,
    passedTests: passed,
    failedTests: failed,
    skippedTests: skipped,
    totalValidationChecks: null,
    passedValidationChecks: null,
    failedValidationChecks: null,
    unavailableValidationChecks: null,
    allCommandsPassed: runnable > 0 && successfulTasks === runnable,
    allTestsPassed: runnable > 0 && failedTasks === 0 && unavailableTasks === 0 && environmentFailureTasks === 0 && unclassifiedTasks === 0 && testFailureTasks === 0 && noTestsTasks === 0 && (failed === null || failed === 0),
    allValidationPassed: false,
    ...canonicalFailureKindsForTasks(tasks),
    ...timingSummary(tasks),
  };
}

function finalExecutedCommand(task = {}) {
  const commands = Array.isArray(task?.commands) ? task.commands : [];
  if (commands.length === 0) return null;
  const wantedEnvironment = String(task?.executionEnvironment ?? "").toLowerCase();
  const matching = [...commands].reverse().find((command) => {
    const environment = String(command?.environment ?? "").toLowerCase();
    return wantedEnvironment.includes("docker") ? environment.includes("docker") : environment === wantedEnvironment;
  });
  return matching ?? commands.at(-1);
}

function normaliseObjectiveCommand(command = {}) {
  const raw = String(command?.command ?? "").trim().replaceAll("\\", "/");
  const executable = raw.split("/").at(-1)?.replace(/\.(?:cmd|bat|exe)$/i, "").toLowerCase() ?? raw.toLowerCase();
  const args = Array.isArray(command?.args) ? command.args.map((value) => String(value).trim().replaceAll("\\", "/")) : [];
  return { executable, args };
}

export function buildExecutedObjectiveContract(snapshot = null) {
  const evidenceType = snapshot?.summary?.evidenceType ?? snapshot?.evidenceType ?? null;
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : [];
  return {
    evidenceType,
    tasks: tasks.map((task) => {
      const command = finalExecutedCommand(task);
      const environment = String(task?.executionEnvironment ?? "unknown").toLowerCase();
      return {
        taskKey: baselineTaskKey(task),
        command: normaliseObjectiveCommand(command),
        environment,
        dockerImage: environment.includes("docker") ? (task?.dockerImage ?? command?.image ?? null) : null,
        runtimeVersion: task?.runtimeRequirement?.selectedVersion ?? task?.runtimeRequirement?.toolchainVersion ?? null,
      };
    }).sort((a, b) => a.taskKey.localeCompare(b.taskKey)),
  };
}

export function compareExecutedObjectiveContracts(baseline, postRepair) {
  const before = buildExecutedObjectiveContract(baseline);
  const after = buildExecutedObjectiveContract(postRepair);
  const comparable = JSON.stringify(before) === JSON.stringify(after);
  return { comparable, before, after };
}

function preferredEnvironmentFailureStatus(snapshot, prefix = "test") {
  const kinds = new Set(snapshot?.summary?.environmentFailureKinds ?? []);

  // Deterministic concrete blockers outrank later generic timeout symptoms.
  if (kinds.has("toolchain-version-mismatch")) return `${prefix}-toolchain-version-mismatch`;
  if (kinds.has("dependency-system-package-missing") || kinds.has("dependency-setup-error")) return `${prefix}-dependency-setup-error`;
  if (kinds.has("wrapper-permission-error") || kinds.has("execution-permission-error")) return `${prefix}-execution-permission-error`;
  if (kinds.has("dependency-setup-timeout") || kinds.has("dependency-timeout")) return `${prefix}-dependency-timeout`;
  if (kinds.has("workspace-preparation-timeout")) return `${prefix}-workspace-timeout`;
  if (kinds.has("docker-preflight-timeout")) return `${prefix}-docker-preflight-timeout`;
  if (kinds.has("validation-timeout") || kinds.has("test-timeout")) return `${prefix}-timeout`;
  if (kinds.has("toolchain-probe-timeout")) return `${prefix}-toolchain-probe-timeout`;
  if (kinds.has("docker-unavailable")) return `${prefix}-docker-unavailable`;
  if (kinds.has("docker-image-unavailable")) return `${prefix}-docker-image-unavailable`;
  if (kinds.has("toolchain-unavailable")) return `${prefix}-toolchain-unavailable`;
  return snapshot?.summary?.environmentFailureRunnerCount > 0 ? `${prefix}-environment-limited` : null;
}

export function compareTestSnapshots(baseline, postRepair) {
  if (!baseline && !postRepair) {
    return { status: "not-run", objectiveRepairVerified: false, objectiveValidationVerified: false, regressionDetected: false };
  }
  if (!baseline) {
    return { status: "baseline-missing", objectiveRepairVerified: false, objectiveValidationVerified: false, regressionDetected: false };
  }
  if (!postRepair) {
    return { status: "post-repair-missing", objectiveRepairVerified: false, objectiveValidationVerified: false, regressionDetected: false };
  }

  if (postRepair.testSuiteIntegrity?.status === "FAIL") {
    return {
      status: "test-integrity-failed",
      evidenceType: postRepair.summary?.evidenceType ?? "tests",
      objectiveRepairVerified: false,
      objectiveValidationVerified: false,
      regressionDetected: false,
      testSuiteIntegrity: postRepair.testSuiteIntegrity,
      note: "Post-repair objective evidence is not treated as a controlled before/after result because the evaluation test suite changed.",
    };
  }

  const beforeEvidenceType = baseline.summary?.evidenceType ?? "tests";
  const afterEvidenceType = postRepair.summary?.evidenceType ?? "tests";
  const objectiveContract = compareExecutedObjectiveContracts(baseline, postRepair);

  const postRepairExplicitlyLostTests = (postRepair.tasks ?? []).some((task) => Boolean(
    task?.noTestsDiscovered === true ||
    task?.failureKind === "no-tests-discovered" ||
    task?.failureKind === "test-discovery-regression" ||
    task?.executionInterpretation?.verdict === "no-tests"
  ));
  if (beforeEvidenceType === "tests" && afterEvidenceType === "tests" && !objectiveContract.comparable && !postRepairExplicitlyLostTests) {
    return {
      status: "objective-plan-changed",
      evidenceType: "tests",
      objectiveRepairVerified: false,
      objectiveValidationVerified: false,
      regressionDetected: false,
      objectiveContract,
      note: "Before/after execution used different objective commands, runtime profiles, environments or Docker images, so the result is not treated as a controlled repair comparison.",
    };
  }

  if (beforeEvidenceType === "static-validation" && afterEvidenceType === "static-validation") {
    const beforeFailed = baseline.summary?.failedValidationChecks;
    const afterFailed = postRepair.summary?.failedValidationChecks;
    const beforePassed = baseline.summary?.allValidationPassed === true;
    const afterPassed = postRepair.summary?.allValidationPassed === true;
    let status = "static-validation-inconclusive";
    if (afterPassed && Number(beforeFailed) > 0) status = "static-validation-repaired";
    else if (afterPassed && beforePassed) status = "static-validation-passing-before-and-after";
    else if (Number.isFinite(beforeFailed) && Number.isFinite(afterFailed) && afterFailed < beforeFailed) status = "static-validation-improved";
    else if (Number.isFinite(beforeFailed) && Number.isFinite(afterFailed) && afterFailed > beforeFailed) status = "static-validation-regression";
    else if (Number.isFinite(afterFailed) && afterFailed > 0) status = "static-validation-still-failing";
    else if (postRepair.summary?.unavailableValidatorCount > 0) status = "static-validation-toolchain-unavailable";

    return {
      status,
      evidenceType: "static-validation",
      objectiveRepairVerified: false,
      objectiveValidationVerified: status === "static-validation-repaired",
      regressionDetected: status === "static-validation-regression",
      beforeFailedTests: null,
      afterFailedTests: null,
      failedTestDelta: null,
      beforePassedTests: null,
      afterPassedTests: null,
      beforeFailedValidationChecks: Number.isFinite(beforeFailed) ? beforeFailed : null,
      afterFailedValidationChecks: Number.isFinite(afterFailed) ? afterFailed : null,
      failedValidationDelta: Number.isFinite(beforeFailed) && Number.isFinite(afterFailed) ? afterFailed - beforeFailed : null,
      beforePassedValidationChecks: baseline.summary?.passedValidationChecks ?? null,
      afterPassedValidationChecks: postRepair.summary?.passedValidationChecks ?? null,
      note: "Static validation is executable syntax/compile/build evidence, not a real test-suite result.",
    };
  }

  if (beforeEvidenceType !== afterEvidenceType) {
    return {
      status: "evidence-mode-changed",
      evidenceType: `${beforeEvidenceType}->${afterEvidenceType}`,
      objectiveRepairVerified: false,
      objectiveValidationVerified: false,
      regressionDetected: false,
    };
  }

  const baselineEstablishedTestTasks = (baseline.tasks ?? []).filter((task) => taskExecutedRealTests(task));
  const postRepairNoTestKeys = new Set(
    (postRepair.tasks ?? [])
      .filter((task) => Boolean(
        task?.noTestsDiscovered === true ||
        task?.failureKind === "no-tests-discovered" ||
        task?.failureKind === "test-discovery-regression" ||
        task?.executionInterpretation?.verdict === "no-tests"
      ))
      .map((task) => baselineTaskKey(task)),
  );
  const disappearedBaselineTasks = baselineEstablishedTestTasks.filter((task) => postRepairNoTestKeys.has(baselineTaskKey(task)));
  if (disappearedBaselineTasks.length > 0) {
    return {
      status: "test-discovery-regression",
      evidenceType: "tests",
      objectiveRepairVerified: false,
      objectiveValidationVerified: false,
      regressionDetected: true,
      beforeFailedTests: Number.isFinite(baseline.summary?.failedTests) ? baseline.summary.failedTests : null,
      afterFailedTests: null,
      failedTestDelta: null,
      beforePassedTests: baseline.summary?.passedTests ?? null,
      afterPassedTests: null,
      expectedBaselineTestTasks: disappearedBaselineTasks.map((task) => ({
        taskKey: baselineTaskKey(task),
        totalTests: Number.isFinite(Number(task?.counts?.total)) ? Number(task.counts.total) : null,
      })),
      note: "The immutable baseline executed a real test suite, but the corresponding post-repair objective discovered no tests. This is a validation regression, not evidence that the repository has no tests.",
    };
  }

  const beforeFailureStatus = preferredEnvironmentFailureStatus(baseline, "baseline");
  const afterFailureStatus = preferredEnvironmentFailureStatus(postRepair, "test");
  if (afterFailureStatus) {
    return {
      status: afterFailureStatus,
      evidenceType: "tests",
      objectiveRepairVerified: false,
      objectiveValidationVerified: false,
      regressionDetected: false,
      environmentLimited: true,
      beforeEnvironmentStatus: beforeFailureStatus,
      afterEnvironmentStatus: afterFailureStatus,
    };
  }
  if (beforeFailureStatus && postRepair.summary?.allTestsPassed === true) {
    return {
      status: "baseline-environment-limited",
      evidenceType: "tests",
      objectiveRepairVerified: false,
      objectiveValidationVerified: false,
      regressionDetected: false,
      environmentLimited: true,
      beforeEnvironmentStatus: beforeFailureStatus,
      afterEnvironmentStatus: null,
      note: "Post-repair tests passed, but the immutable baseline did not produce comparable executable test evidence because the baseline environment was limited.",
    };
  }

  const beforeFailed = baseline.summary?.failedTests;
  const afterFailed = postRepair.summary?.failedTests;
  const beforeAllPassed = baseline.summary?.allTestsPassed === true;
  const afterAllPassed = postRepair.summary?.allTestsPassed === true;
  const beforeSemanticFailure = Boolean(
    baseline.summary?.testFailureRunnerCount > 0 ||
    (baseline.tasks ?? []).some((task) =>
      task?.failureKind === "test-failures" ||
      task?.executionState === "tests-executed-failing" ||
      task?.executionInterpretation?.verdict === "tests-failing"
    )
  );
  const afterSemanticFailure = Boolean(
    postRepair.summary?.testFailureRunnerCount > 0 ||
    (postRepair.tasks ?? []).some((task) =>
      task?.failureKind === "test-failures" ||
      task?.executionState === "tests-executed-failing" ||
      task?.executionInterpretation?.verdict === "tests-failing"
    )
  );

  let status = "inconclusive";
  // Exact numeric counts are strongest when available, but custom runners may
  // provide only semantic execution evidence. A verified tests-failing verdict
  // is still objective FAIL evidence and must never be downgraded to
  // INCONCLUSIVE merely because pass/fail totals are unavailable.
  if (afterAllPassed && (Number(beforeFailed) > 0 || beforeSemanticFailure)) status = "repaired-and-passing";
  else if (afterAllPassed && beforeAllPassed) status = "passing-before-and-after";
  else if (Number.isFinite(beforeFailed) && Number.isFinite(afterFailed) && afterFailed < beforeFailed) status = "improved-but-failing";
  else if (Number.isFinite(beforeFailed) && Number.isFinite(afterFailed) && afterFailed > beforeFailed) status = "regression";
  else if (beforeAllPassed && afterSemanticFailure) status = "regression";
  else if ((Number.isFinite(afterFailed) && afterFailed > 0) || afterSemanticFailure) status = "still-failing";
  else if (postRepair.summary?.unavailableRunnerCount > 0 && !Number.isFinite(afterFailed)) status = "test-toolchain-unavailable";
  else if (postRepair.summary?.noTestsRunnerCount > 0 && !Number.isFinite(afterFailed)) status = "no-tests-discovered";
  else if (postRepair.summary?.failedRunnerCount > 0 && !Number.isFinite(afterFailed)) status = "test-runner-failed";

  return {
    status,
    evidenceType: "tests",
    objectiveRepairVerified: status === "repaired-and-passing",
    objectiveValidationVerified: false,
    regressionDetected: status === "regression",
    beforeFailedTests: Number.isFinite(beforeFailed) ? beforeFailed : null,
    afterFailedTests: Number.isFinite(afterFailed) ? afterFailed : null,
    failedTestDelta: Number.isFinite(beforeFailed) && Number.isFinite(afterFailed) ? afterFailed - beforeFailed : null,
    beforePassedTests: baseline.summary?.passedTests ?? null,
    afterPassedTests: postRepair.summary?.passedTests ?? null,
  };
}

function repositoryValidationState({ repositoryId, analysisId, record, baseline, postRepair, comparison }) {
  const key = `${repositoryId}:${analysisId}`;
  const baselineRunning = baselineLifecycleRuns.has(key);
  const persisted = record?.validationLifecycle ?? null;

  if (postRepair) {
    return {
      status: "completed",
      baselineStatus: baseline ? "completed" : "missing",
      postRepairStatus: "completed",
      verdict: comparison?.status ?? "inconclusive",
      invalidatedAt: persisted?.invalidatedAt ?? null,
      reason: persisted?.reason ?? null,
      source: "objective-evidence-record",
    };
  }
  if (baselineRunning) {
    return {
      status: "baseline-running",
      baselineStatus: "running",
      postRepairStatus: "not-run",
      verdict: null,
      invalidatedAt: persisted?.invalidatedAt ?? null,
      reason: persisted?.reason ?? null,
      source: "objective-evidence-lifecycle",
    };
  }
  if (baseline) {
    return {
      status: "ready",
      baselineStatus: "completed",
      postRepairStatus: "not-run",
      verdict: null,
      invalidatedAt: persisted?.invalidatedAt ?? null,
      reason: persisted?.reason ?? null,
      source: "objective-evidence-record",
    };
  }
  return {
    status: persisted?.status === "needs-validation" ? "needs-validation" : "not-run",
    baselineStatus: "not-run",
    postRepairStatus: "not-run",
    verdict: null,
    invalidatedAt: persisted?.invalidatedAt ?? null,
    reason: persisted?.reason ?? null,
    source: persisted ? "objective-evidence-lifecycle" : "objective-evidence-record",
  };
}

export async function getRepositoryTestVerification({ repositoryId, analysisId }) {
  let record = null;
  try {
    record = JSON.parse(await readFile(recordPath(repositoryId, analysisId), "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  const baseline = record?.baseline ?? null;
  const postRepair = record?.postRepair ?? null;
  const comparison = compareTestSnapshots(baseline, postRepair);
  return {
    schemaVersion: "1.4",
    repositoryId,
    analysisId,
    baseline,
    postRepair,
    objectiveRefinement: record?.objectiveRefinement ?? null,
    validationLifecycle: record?.validationLifecycle ?? null,
    comparison,
    validationState: repositoryValidationState({ repositoryId, analysisId, record, baseline, postRepair, comparison }),
  };
}


export async function restoreRepositoryTestVerification({ repositoryId, analysisId, verification, reason = "repair-transaction-rollback" }) {
  const safeRepositoryId = validateIdentifier(repositoryId, "Repository ID");
  const safeAnalysisId = validateIdentifier(analysisId, "Analysis ID");
  const restored = {
    schemaVersion: "1.4",
    repositoryId: safeRepositoryId,
    analysisId: safeAnalysisId,
    updatedAt: new Date().toISOString(),
    baseline: verification?.baseline ?? null,
    postRepair: verification?.postRepair ?? null,
    objectiveRefinement: verification?.objectiveRefinement ?? null,
    validationLifecycle: verification?.validationLifecycle ?? {
      status: verification?.postRepair ? "completed" : "needs-validation",
      reason,
    },
  };
  restored.comparison = compareTestSnapshots(restored.baseline, restored.postRepair);
  await atomicWriteJson(recordPath(safeRepositoryId, safeAnalysisId), restored);
  return getRepositoryTestVerification({ repositoryId: safeRepositoryId, analysisId: safeAnalysisId });
}

export async function invalidateRepositoryPostRepairValidation({ repositoryId, analysisId, reason = "repository-source-changed" }) {
  const safeRepositoryId = validateIdentifier(repositoryId, "Repository ID");
  const safeAnalysisId = validateIdentifier(analysisId, "Analysis ID");
  let record = null;
  try {
    record = JSON.parse(await readFile(recordPath(safeRepositoryId, safeAnalysisId), "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  // A repair changes only the post-repair state. The immutable original
  // baseline remains scientifically valid and must never be replaced by the
  // repaired workspace. Clearing stale post-repair evidence ensures every UI
  // and API consumer sees one canonical "needs validation" state.
  const next = {
    schemaVersion: "1.4",
    repositoryId: safeRepositoryId,
    analysisId: safeAnalysisId,
    updatedAt: new Date().toISOString(),
    baseline: record?.baseline ?? null,
    postRepair: null,
    objectiveRefinement: {
      enabled: objectiveRepairRefinementEnabled(),
      maxAttempts: objectiveRepairRefinementMaxAttempts(),
      status: "not-needed",
      attempts: [],
    },
    validationLifecycle: {
      status: "needs-validation",
      invalidatedAt: new Date().toISOString(),
      reason: String(reason ?? "repository-source-changed"),
    },
  };
  next.comparison = compareTestSnapshots(next.baseline, next.postRepair);
  await atomicWriteJson(recordPath(safeRepositoryId, safeAnalysisId), next);
  return getRepositoryTestVerification({ repositoryId: safeRepositoryId, analysisId: safeAnalysisId });
}


export function baselineContainsOnlyEnvironmentFailure(snapshot) {
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : [];
  if (tasks.length === 0) return false;
  return tasks.every((task) => Boolean(
    task?.toolchainUnavailable === true ||
    task?.executionInterpretation?.environmentFailure === true ||
    [
      "environment-error",
      "toolchain-unavailable",
      "validator-environment-unavailable",
      "docker-unavailable",
      "docker-image-unavailable",
      "adaptive-docker-profile-unavailable",
      "toolchain-executable-unavailable",
      "toolchain-probe-failed",
      "adaptive-plan-rejected",
    ].includes(task?.failureKind)
  ));
}

export function baselineContainsOnlyEnvironmentFailureForTesting(snapshot) {
  return baselineContainsOnlyEnvironmentFailure(snapshot);
}
