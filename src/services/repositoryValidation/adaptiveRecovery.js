import {
  adaptiveExecutionEnabled,
  executeRepositoryAdaptivePlan,
  recoverRepositoryExecution,
  recordRepositoryAdaptiveAiEvent,
} from "../repositoryAdaptiveExecutionPlannerService.js";
import { interpretRepositoryExecutionOutcome } from "../repositoryExecutionOutcomeInterpreterService.js";
import { normalisePlanObjectiveKind } from "../repositoryEnvironment/environmentPlanPolicy.js";
import { maxOutputChars } from "./validationPolicy.js";

export function adaptiveTaskFromExecution({ recovery, fallbackProjectPath = ".", previousTask = null }) {
  const execution = recovery?.execution ?? null;
  const plan = recovery?.plan ?? execution?.plan ?? null;
  const planSteps = Array.isArray(plan?.steps) ? plan.steps : [];
  const hasTestObjective = planSteps.some((step) => step?.phase === "test");
  const hasStaticObjective = !hasTestObjective && planSteps.some((step) => step?.phase === "static");
  const objectiveKind = normalisePlanObjectiveKind(plan) ?? (hasTestObjective ? "test" : "static");
  const commands = Array.isArray(execution?.commands) ? execution.commands : [];
  const lastCommand = commands.at(-1) ?? null;
  const interpretation = execution?.interpretation
    ?? recovery?.attempts?.at(-1)?.execution?.interpretation
    ?? null;
  const ecosystem = plan?.ecosystem ?? previousTask?.ecosystem ?? "generic";

  const infrastructureFailureKinds = new Set([
    "docker-unavailable",
    "docker-image-unavailable",
    "adaptive-docker-profile-unavailable",
    "toolchain-executable-unavailable",
    "toolchain-probe-failed",
    "adaptive-bootstrap-failed",
    "adaptive-workspace-seed-failed",
    "adaptive-volume-create-failed",
    "runtime-evidence-required",
  ]);
  const environmentFailure = Boolean(
    interpretation?.environmentFailure === true ||
    execution?.toolchainUnavailable === true ||
    infrastructureFailureKinds.has(execution?.failureKind),
  );

  if (hasStaticObjective) {
    // A static/build plan is objective evidence even though it does not execute
    // a test suite. Treat the container result as a validation result, not as a
    // failed test runner. A non-zero command is a source/build validation
    // failure unless the structured execution state says the environment or
    // toolchain was unavailable.
    const staticPassed = recovery?.successful === true || execution?.successful === true;
    const staticUnavailable = !staticPassed && environmentFailure;
    const staticFailed = !staticPassed && !staticUnavailable && Boolean(execution);
    return {
      id: `adaptive-static:${plan?.projectPath ?? fallbackProjectPath}`,
      ecosystem,
      label: `AI-adaptive ${objectiveKind} validation (${plan?.projectPath ?? fallbackProjectPath})`,
      cwd: previousTask?.cwd ?? null,
      projectPath: plan?.projectPath ?? fallbackProjectPath,
      evidenceType: "static-validation",
      validationType: plan?.objectiveKind ?? previousTask?.validationType ?? "static",
      successful: staticPassed,
      toolchainUnavailable: staticUnavailable,
      noTestsDiscovered: true,
      failureKind: staticUnavailable
        ? "validator-environment-unavailable"
        : staticFailed
          ? "static-validation-failed"
          : null,
      executionEnvironment: "docker-adaptive",
      dockerFallbackAttempted: true,
      dockerImage: execution?.dockerImage ?? null,
      durationMs: Number(execution?.durationMs ?? 0),
      validationCounts: {
        total: staticUnavailable ? 0 : 1,
        passed: staticPassed ? 1 : 0,
        failed: staticFailed ? 1 : 0,
        unavailable: staticUnavailable ? 1 : 0,
      },
      checks: [],
      counts: { total: null, passed: null, failed: null, skipped: null },
      commands,
      runnerError: null,
      executionState: staticPassed
        ? "static-validation-passed"
        : staticUnavailable
          ? "validator-environment-unavailable"
          : "static-validation-failed",
      stdout: String(execution?.stdout ?? "").slice(0, maxOutputChars()),
      stderr: String(execution?.stderr ?? "").slice(0, maxOutputChars()),
      runtimeRequirement: execution?.runtimeRequirement ?? previousTask?.runtimeRequirement ?? null,
      executionInterpretation: interpretation ? {
        attempted: true,
        available: true,
        ...interpretation,
      } : null,
      hostExecutionAttempted: false,
      adaptiveExecution: {
        attempted: recovery?.attempted === true,
        successful: recovery?.successful === true,
        plan: plan ?? null,
        attemptCount: recovery?.attempts?.length ?? 0,
        attempts: (recovery?.attempts ?? []).map((attempt) => ({
          attempt: attempt.attempt,
          plan: attempt.plan ?? null,
          plannerError: attempt.plannerError ?? null,
          metrics: attempt.metrics ?? null,
          execution: attempt.execution ? {
            successful: attempt.execution.successful === true,
            failureKind: attempt.execution.failureKind ?? null,
            reason: attempt.execution.reason ?? null,
            dockerImage: attempt.execution.dockerImage ?? null,
            durationMs: Number(attempt.execution.durationMs ?? 0),
            commands: attempt.execution.commands ?? [],
            interpretation: attempt.execution.interpretation ?? null,
          } : null,
        })),
      },
    };
  }

  let counts = interpretation?.countsKnown && interpretation?.counts
    ? interpretation.counts
    : { total: null, passed: null, failed: null, skipped: null };
  const noTestsDiscovered = interpretation?.verdict === "no-tests";
  if (noTestsDiscovered) counts = { total: null, passed: null, failed: null, skipped: null };

  const runnerSuccessful = Boolean(
    !noTestsDiscovered &&
    interpretation?.testsExecuted === true &&
    ["tests-passed", "tests-failing"].includes(interpretation?.verdict),
  );
  const testsFailing = interpretation?.verdict === "tests-failing";

  return {
    id: `adaptive:${plan?.projectPath ?? fallbackProjectPath}`,
    ecosystem,
    label: `AI-adaptive verification (${plan?.projectPath ?? fallbackProjectPath})`,
    cwd: previousTask?.cwd ?? null,
    projectPath: plan?.projectPath ?? fallbackProjectPath,
    evidenceType: "tests",
    successful: runnerSuccessful,
    toolchainUnavailable: environmentFailure,
    noTestsDiscovered,
    failureKind: runnerSuccessful
      ? (testsFailing ? "test-failures" : null)
      : noTestsDiscovered
        ? "no-tests-discovered"
        : environmentFailure
          ? "environment-error"
          : execution?.failureKind ?? "outcome-unclassified",
    executionEnvironment: "docker-adaptive",
    dockerFallbackAttempted: true,
    dockerImage: execution?.dockerImage ?? null,
    durationMs: Number(execution?.durationMs ?? 0),
    counts,
    commands,
    runnerError: runnerSuccessful || (!interpretation && !environmentFailure)
      ? null
      : execution?.runnerError ?? {
          kind: environmentFailure ? "environment-error" : (execution?.failureKind ?? "adaptive-execution-error"),
          message: String(interpretation?.reason || execution?.reason || execution?.stderr || execution?.stdout || "Adaptive execution could not be classified as a completed test run.").trim().slice(0, 800),
          command: lastCommand?.command ?? null,
          exitCode: lastCommand?.exitCode ?? null,
          timedOut: Boolean(lastCommand?.timedOut),
          environment: "docker-adaptive",
          dockerImage: execution?.dockerImage ?? null,
        },
    executionState: runnerSuccessful
      ? (testsFailing ? "tests-executed-failing" : "tests-executed-passing")
      : noTestsDiscovered
        ? "tests-not-discovered"
        : environmentFailure
          ? "environment-error"
          : "execution-unclassified",
    stdout: String(execution?.stdout ?? "").slice(0, maxOutputChars()),
    stderr: String(execution?.stderr ?? "").slice(0, maxOutputChars()),
    runtimeRequirement: execution?.runtimeRequirement ?? previousTask?.runtimeRequirement ?? null,
    executionInterpretation: interpretation ? {
      attempted: true,
      available: true,
      ...interpretation,
    } : null,
    hostExecutionAttempted: false,
    adaptiveExecution: {
      attempted: recovery?.attempted === true,
      successful: recovery?.successful === true,
      plan: plan ?? null,
      attemptCount: recovery?.attempts?.length ?? 0,
      attempts: (recovery?.attempts ?? []).map((attempt) => ({
        attempt: attempt.attempt,
        plan: attempt.plan ?? null,
        plannerError: attempt.plannerError ?? null,
        metrics: attempt.metrics ?? null,
        execution: attempt.execution ? {
          successful: attempt.execution.successful === true,
          failureKind: attempt.execution.failureKind ?? null,
          reason: attempt.execution.reason ?? null,
          dockerImage: attempt.execution.dockerImage ?? null,
          durationMs: Number(attempt.execution.durationMs ?? 0),
          commands: attempt.execution.commands ?? [],
          interpretation: attempt.execution.interpretation ?? null,
        } : null,
      })),
    },
  };
}

export function adaptiveTaskFromExecutionForTesting(input) {
  return adaptiveTaskFromExecution(input);
}

export function adaptiveAttemptProducedExecutableEvidence(task) {
  return Boolean(
    task &&
    task?.adaptiveExecution?.plan?.outcome === "execute" &&
    Number(task?.adaptiveExecution?.attemptCount ?? 0) > 0
  );
}

export function adaptiveAttemptProducedExecutableEvidenceForTesting(task) {
  return adaptiveAttemptProducedExecutableEvidence(task);
}

export async function tryAdaptiveRecovery({
  repositoryId,
  analysisId,
  repositoryRoot,
  metadata,
  task,
  mode,
  reusablePlan = null,
  deterministicPlan = null,
  failure = undefined,
}) {
  if (!adaptiveExecutionEnabled()) return null;

  if (reusablePlan?.outcome === "execute") {
    const execution = await executeRepositoryAdaptivePlan({
      repositoryRoot,
      plan: reusablePlan,
      expectedProjectPath: task?.projectPath ?? ".",
    });
    const interpreted = await interpretRepositoryExecutionOutcome({
      stage: mode,
      metadata,
      task: {
        ...task,
        ecosystem: reusablePlan.ecosystem ?? task?.ecosystem ?? null,
        projectPath: reusablePlan.projectPath ?? task?.projectPath ?? ".",
        commands: execution?.commands ?? [],
      },
      execution,
    });
    if (interpreted?.interpretation) execution.interpretation = interpreted.interpretation;
    const objectiveExecutionReached = Boolean(
      interpreted?.interpretation?.testsExecuted === true &&
      ["tests-passed", "tests-failing"].includes(interpreted?.interpretation?.verdict),
    );
    const reusableHasTestObjective = Array.isArray(reusablePlan?.steps) &&
      reusablePlan.steps.some((step) => step?.phase === "test");
    const reusableHasStaticObjective = Array.isArray(reusablePlan?.steps) &&
      !reusableHasTestObjective &&
      reusablePlan.steps.some((step) => step?.phase === "static");
    const reusableStaticEnvironmentFailure = Boolean(
      interpreted?.interpretation?.environmentFailure === true ||
      [
        "docker-unavailable",
        "docker-image-unavailable",
        "adaptive-docker-profile-unavailable",
        "toolchain-executable-unavailable",
        "toolchain-probe-failed",
      ].includes(execution?.failureKind),
    );
    const staticObjectiveReached = Boolean(
      reusableHasStaticObjective &&
      !reusableStaticEnvironmentFailure &&
      Array.isArray(execution?.commands) &&
      execution.commands.length > 0,
    );
    const reusableObjectiveReached = reusableHasTestObjective
      ? objectiveExecutionReached
      : Boolean(execution?.successful || objectiveExecutionReached || staticObjectiveReached);
    if (reusableObjectiveReached) {
      if (interpreted?.metrics?.usage?.requestCount > 0) {
        try {
          await recordRepositoryAdaptiveAiEvent({
            repositoryId,
            analysisId,
            mode: "interpret-reused-execution-plan",
            projectPath: reusablePlan.projectPath ?? ".",
            ecosystem: reusablePlan.ecosystem ?? null,
            successful: reusableHasTestObjective
              ? objectiveExecutionReached
              : Boolean(execution?.successful || objectiveExecutionReached),
            metrics: interpreted.metrics,
            details: interpreted.interpretation,
          });
        } catch {
          // Do not fail verification because the metrics audit could not persist.
        }
      }
      return adaptiveTaskFromExecution({
        recovery: {
          attempted: true,
          successful: reusableHasTestObjective
            ? objectiveExecutionReached
            : Boolean(execution?.successful || objectiveExecutionReached),
          attempts: [],
          plan: reusablePlan,
          execution,
        },
        fallbackProjectPath: task?.projectPath ?? reusablePlan.projectPath ?? ".",
        previousTask: task,
      });
    }
  }

  const recovery = await recoverRepositoryExecution({
    repositoryId,
    analysisId,
    mode,
    repositoryRoot,
    metadata,
    projectPath: task?.projectPath ?? reusablePlan?.projectPath ?? ".",
    deterministicPlan: deterministicPlan ?? task ?? null,
    failure: failure === undefined ? (task ?? null) : failure,
  });
  if (!recovery?.attempted) return null;
  return adaptiveTaskFromExecution({
    recovery,
    fallbackProjectPath: task?.projectPath ?? ".",
    previousTask: task,
  });
}

