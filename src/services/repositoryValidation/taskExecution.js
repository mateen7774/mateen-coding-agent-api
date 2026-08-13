import {
  dockerPackageIsolationEnabled,
  dockerPackageIsolationStrict,
  executeDockerValidation,
} from "../repositoryDockerExecutionService.js";
import { buildPythonNativeRecoveryToolchain } from "../repositoryDockerToolchainRegistryService.js";
import {
  recordRepositoryAdaptiveAiEvent,
} from "../repositoryAdaptiveExecutionPlannerService.js";
import { interpretRepositoryExecutionOutcome } from "../repositoryExecutionOutcomeInterpreterService.js";
import {
  buildPackageCacheHydrationInvocationForTesting,
  directRuntimeLocalFallbackEnabled,
  maxOutputChars,
  packageCacheRecoveryEnabled,
} from "./validationPolicy.js";
import { runProcess } from "./processExecutor.js";
import { deterministicTestExecutionInterpretation } from "./deterministicExecutionOutcome.js";

function executionCommandUnavailable(execution) {
  // Only trust structured process/container failures here. Human-readable
  // stdout/stderr is interpreted dynamically by Gemini instead of a
  // language/tool-specific string table.
  const code = String(execution?.error?.code ?? execution?.failureKind ?? "").toUpperCase();
  return [
    "ENOENT",
    "DOCKER_UNAVAILABLE",
    "DOCKER_IMAGE_UNAVAILABLE",
    "ADAPTIVE_DOCKER_PROFILE_UNAVAILABLE",
    "TOOLCHAIN_EXECUTABLE_UNAVAILABLE",
  ].includes(code);
}

function compactRunnerReason(execution, fallback = "Test runner failed.") {
  if (!execution) return fallback;
  if (execution?.error?.message) return String(execution.error.message).trim().slice(0, 800);
  if (execution?.timedOut) return "Test command timed out.";
  const stderr = String(execution?.stderr ?? "").trim();
  if (stderr) return stderr.split(/\r?\n/).filter(Boolean).slice(0, 4).join(" | ").slice(0, 800);
  const stdout = String(execution?.stdout ?? "").trim();
  if (stdout && execution?.exitCode !== 0) return stdout.split(/\r?\n/).filter(Boolean).slice(-4).join(" | ").slice(0, 800);
  if (execution?.exitCode !== null && execution?.exitCode !== undefined) return `Test command exited with code ${execution.exitCode}.`;
  return fallback;
}

export async function executeTask(task) {
  const localStepResults = [];
  const preferVersionPinnedDocker = Boolean(task.dockerSpec && task.runtimeRequirement?.selectedVersion);
  const preferPackageIsolatedDocker = Boolean(task.dockerSpec?.packageIsolation && dockerPackageIsolationEnabled());
  const preferDockerExecution = preferVersionPinnedDocker || preferPackageIsolatedDocker;
  let localSuccessful = !preferDockerExecution;
  let localUnavailable = false;

  if (!preferDockerExecution) {
    for (const step of task.steps) {
      let execution = await runProcess({ ...step, cwd: task.cwd });

      if (executionCommandUnavailable(execution) && task.fallbackCommand) {
        execution = await runProcess({ command: task.fallbackCommand, args: step.args, cwd: task.cwd });
      }

      localStepResults.push(execution);
      if (execution.exitCode !== 0 || execution.timedOut || execution.error) {
        localSuccessful = false;
        localUnavailable = executionCommandUnavailable(execution);
        break;
      }
    }
  }

  let dockerExecution = null;
  if (preferDockerExecution || (!localSuccessful && localUnavailable && task.dockerSpec)) {
    dockerExecution = await executeDockerValidation({
      repositoryRoot: task.repositoryRoot ?? task.cwd,
      cwd: task.cwd,
      spec: task.dockerSpec,
      command: task.dockerCommand ?? task.dockerSpec.command,
      args: task.dockerArgs ?? [],
    });
  }

  const dockerExecuted = Boolean(dockerExecution);
  const dockerUsable = Boolean(
    dockerExecution &&
    !dockerExecution.dockerUnavailable &&
    !dockerExecution.imageUnavailable &&
    !executionCommandUnavailable(dockerExecution),
  );

  let packageIsolationLocalFallback = false;
  const shouldTryLocalFallback = Boolean(
    dockerExecuted &&
    !dockerUsable &&
    (
      (preferPackageIsolatedDocker && !dockerPackageIsolationStrict()) ||
      (task.directRuntimeRunner === true && directRuntimeLocalFallbackEnabled())
    )
  );
  if (shouldTryLocalFallback) {
    packageIsolationLocalFallback = true;
    localSuccessful = true;
    localUnavailable = false;
    for (const step of task.steps) {
      let execution = await runProcess({ ...step, cwd: task.cwd });
      if (executionCommandUnavailable(execution) && task.fallbackCommand) {
        execution = await runProcess({ command: task.fallbackCommand, args: step.args, cwd: task.cwd });
      }
      localStepResults.push(execution);
      if (execution.exitCode !== 0 || execution.timedOut || execution.error) {
        localSuccessful = false;
        localUnavailable = executionCommandUnavailable(execution);
        break;
      }
    }
  }

  const useDockerResult = dockerExecuted && !packageIsolationLocalFallback;
  const successful = useDockerResult
    ? dockerUsable && dockerExecution.exitCode === 0 && !dockerExecution.timedOut && !dockerExecution.error
    : localSuccessful;

  // Raw process evidence is captured first. A separate generic deterministic
  // classifier then decides timeout/environment/no-test/pass/fail from the
  // structured exit state and portable runner summaries. Gemini is only a
  // bounded fallback when a non-zero execution remains genuinely ambiguous.
  const counts = { total: null, passed: null, failed: null, skipped: null };
  const runtimeProfileUnavailable = Boolean(
    task.runtimeRequirement?.compatible === false && !localSuccessful && !useDockerResult,
  );
  const toolchainUnavailable = Boolean(
    runtimeProfileUnavailable ||
    (useDockerResult && !dockerUsable) ||
    (!useDockerResult && localUnavailable),
  );
  const noTestsDiscovered = false;
  const failureKind = toolchainUnavailable
    ? "toolchain-unavailable"
    : (!successful ? "outcome-unclassified" : null);

  const commands = localStepResults.map((step) => ({
    command: step.command,
    args: step.args,
    exitCode: step.exitCode,
    timedOut: step.timedOut,
    durationMs: step.durationMs,
    error: step.error,
    environment: "local",
  }));
  if (dockerExecution) {
    commands.push({
      command: task.dockerCommand ?? task.dockerSpec?.command ?? "docker",
      args: task.dockerArgs ?? [],
      exitCode: dockerExecution.exitCode,
      timedOut: dockerExecution.timedOut,
      durationMs: dockerExecution.durationMs,
      error: dockerExecution.error,
      environment: "docker",
      image: dockerExecution.dockerImage ?? task.dockerSpec?.image ?? null,
    });
  }

  const failedExecution = useDockerResult ? dockerExecution : localStepResults.at(-1) ?? dockerExecution ?? null;
  return {
    id: task.id,
    ecosystem: task.ecosystem,
    label: task.label,
    cwd: task.cwd,
    projectPath: task.projectPath ?? ".",
    successful: successful && !noTestsDiscovered,
    toolchainUnavailable,
    noTestsDiscovered,
    failureKind,
    executionEnvironment: useDockerResult ? "docker" : "local",
    dockerFallbackAttempted: dockerExecuted,
    dockerImage: dockerExecution?.dockerImage ?? task.dockerSpec?.image ?? null,
    durationMs: localStepResults.reduce((sum, step) => sum + Number(step.durationMs ?? 0), 0) + Number(dockerExecution?.durationMs ?? 0),
    counts,
    commands,
    runnerError: failureKind === "toolchain-unavailable"
      ? {
          kind: failureKind,
          message: runtimeProfileUnavailable
            ? task.runtimeRequirement.selectionReason
            : compactRunnerReason(failedExecution, "Required execution toolchain is unavailable."),
          command: useDockerResult ? (task.dockerCommand ?? task.dockerSpec?.command ?? "docker") : failedExecution?.command ?? null,
          exitCode: failedExecution?.exitCode ?? null,
          timedOut: Boolean(failedExecution?.timedOut),
          environment: useDockerResult ? "docker" : "local",
          dockerImage: dockerExecution?.dockerImage ?? task.dockerSpec?.image ?? null,
        }
      : null,
    executionState: successful ? "process-completed-unclassified" : (toolchainUnavailable ? "environment-error" : "process-failed-unclassified"),
    stdout: String(useDockerResult ? dockerExecution?.stdout ?? "" : localStepResults.map((step) => step.stdout).filter(Boolean).join("\n")).slice(0, maxOutputChars()),
    stderr: String(useDockerResult ? dockerExecution?.stderr ?? "" : localStepResults.map((step) => step.stderr).filter(Boolean).join("\n")).slice(0, maxOutputChars()),
    runtimeRequirement: task.runtimeRequirement ?? null,
  };
}


export async function tryPackageCacheHydrationRecovery({
  repositoryId,
  analysisId,
  stage,
  metadata,
  task,
  interpretedResult,
}) {
  if (!task?.dockerSpec?.packageIsolation || interpretedResult?.executionInterpretation?.environmentFailure !== true) return null;

  // Evidence-driven Python native dependency recovery. The base slim image is
  // kept cheap for ordinary repositories; only a concrete missing system build
  // tool signal (for example pg_config) activates the managed native profile.
  // The repository source is never modified by this recovery.
  if (
    String(task?.dockerSpec?.packageIsolationEcosystem ?? task?.ecosystem ?? "").toLowerCase() === "python" &&
    interpretedResult?.failureKind === "dependency-system-package-missing" &&
    task?.dockerSpec?.pythonNativeRecoveryAttempt !== true
  ) {
    const nativeSpec = buildPythonNativeRecoveryToolchain(task.dockerSpec);
    if (nativeSpec) {
      let nativeRetry = await executeDockerValidation({
        repositoryRoot: task.repositoryRoot ?? task.cwd,
        cwd: task.cwd,
        spec: nativeSpec,
        command: task.dockerCommand ?? nativeSpec.command,
        args: task.dockerArgs ?? [],
      });
      nativeRetry = {
        ...interpretedResult,
        ...nativeRetry,
        id: task.id,
        ecosystem: task.ecosystem,
        label: task.label,
        cwd: task.cwd,
        projectPath: task.projectPath ?? ".",
        runtimeRequirement: task.runtimeRequirement ?? null,
        dockerImage: nativeRetry?.dockerImage ?? nativeSpec.image,
        executionEnvironment: "docker",
        commands: [{
          command: task.dockerCommand ?? nativeSpec.command,
          args: task.dockerArgs ?? [],
          exitCode: nativeRetry?.exitCode ?? null,
          timedOut: Boolean(nativeRetry?.timedOut),
          durationMs: Number(nativeRetry?.durationMs ?? 0),
          error: nativeRetry?.error ?? null,
          environment: "docker",
          image: nativeRetry?.dockerImage ?? nativeSpec.image,
        }],
        executionInterpretation: null,
      };
      nativeRetry = await applyDynamicExecutionInterpretation({
        repositoryId, analysisId, stage, metadata, result: nativeRetry,
      });
      nativeRetry.pythonNativeDependencyRecovery = {
        attempted: true,
        trigger: "dependency-system-package-missing",
        image: nativeSpec.image,
        successful: nativeRetry?.successful === true && nativeRetry?.executionInterpretation?.environmentFailure !== true,
      };
      return nativeRetry;
    }
  }

  if (!packageCacheRecoveryEnabled()) return null;

  // Generic package-cache recovery: hydrate the exact already-selected
  // objective once with temporary network access, using the same persistent
  // package cache volumes, then rerun the objective offline. This fixes cases
  // where package-manager "prepare" completed but a test/build plugin is
  // resolved lazily only when the real command starts (Maven providers are one
  // example). No language/repository-specific stderr table is required.
  const hydrationSpec = {
    ...task.dockerSpec,
    packageCacheHydrationOnly: true,
    network: "bridge",
  };
  const hydrationInvocation = buildPackageCacheHydrationInvocationForTesting({
    command: task.dockerCommand ?? task.dockerSpec.command,
    args: task.dockerArgs ?? [],
  });
  const hydration = await executeDockerValidation({
    repositoryRoot: task.repositoryRoot ?? task.cwd,
    cwd: task.cwd,
    spec: hydrationSpec,
    command: hydrationInvocation.command,
    args: hydrationInvocation.args,
  });

  let retry = await executeTask(task);
  retry = await applyDynamicExecutionInterpretation({
    repositoryId,
    analysisId,
    stage,
    metadata,
    result: retry,
  });
  retry.packageCacheRecovery = {
    attempted: true,
    hydrationEnvironment: "docker-networked-preparation",
    hydrationExitCode: hydration?.exitCode ?? null,
    hydrationDurationMs: Number(hydration?.durationMs ?? 0),
    hydrationImage: hydration?.dockerImage ?? task.dockerSpec?.image ?? null,
    objectiveRerunOffline: true,
    recovered: retry?.executionInterpretation?.environmentFailure !== true,
  };
  return retry;
}

function environmentFailureKind(interpretation = {}) {
  const category = String(interpretation?.failureCategory ?? "").trim().toLowerCase();
  const mapping = {
    "execution-timeout": "test-timeout",
    "dependency-preparation-timeout": "dependency-timeout",
    "workspace-seed-timeout": "workspace-preparation-timeout",
    "toolchain-probe-timeout": "toolchain-probe-timeout",
    "docker-preflight-timeout": "docker-preflight-timeout",
    "toolchain-version-mismatch": "toolchain-version-mismatch",
    "dependency-system-package-missing": "dependency-system-package-missing",
    "dependency-setup-error": "dependency-setup-error",
    "wrapper-permission-error": "wrapper-permission-error",
    "permission-denied": "execution-permission-error",
    "toolchain-unavailable": "toolchain-unavailable",
    "executable-unavailable": "toolchain-unavailable",
    "process-error": "process-error",
  };
  return mapping[category] ?? (category || "environment-error");
}

function failureKindMeansToolchainUnavailable(kind) {
  return [
    "toolchain-unavailable",
    "toolchain-executable-unavailable",
    "docker-unavailable",
    "docker-image-unavailable",
    "adaptive-docker-profile-unavailable",
  ].includes(String(kind ?? "").toLowerCase());
}

export function applyExecutionInterpretationToTask(result, interpretation) {
  if (!result || !interpretation) return result;

  result.executionInterpretation = {
    attempted: true,
    available: true,
    ...interpretation,
  };
  if (interpretation.countsKnown && interpretation.counts) {
    result.counts = interpretation.counts;
  } else {
    result.counts = { total: null, passed: null, failed: null, skipped: null };
  }

  if (["tests-passed", "tests-failing"].includes(interpretation.verdict) && interpretation.testsExecuted) {
    // "successful" here means the runner reached and executed the test suite.
    // Failing assertions belong in test counts, never in runnerError.
    result.successful = true;
    result.toolchainUnavailable = false;
    result.noTestsDiscovered = false;
    result.failureKind = interpretation.verdict === "tests-failing" ? "test-failures" : null;
    result.runnerError = null;
    result.executionState = interpretation.verdict === "tests-failing" ? "tests-executed-failing" : "tests-executed-passing";
  } else if (interpretation.verdict === "no-tests") {
    result.successful = false;
    result.noTestsDiscovered = true;
    result.toolchainUnavailable = false;
    result.failureKind = "no-tests-discovered";
    result.executionState = "tests-not-discovered";
    result.runnerError = {
      kind: "no-tests-discovered",
      message: interpretation.reason || "The executed command did not discover a real test suite.",
      command: result.commands?.at(-1)?.command ?? null,
      exitCode: result.commands?.at(-1)?.exitCode ?? null,
      timedOut: Boolean(result.commands?.at(-1)?.timedOut),
      environment: result.executionEnvironment ?? null,
      dockerImage: result.dockerImage ?? null,
    };
  } else if (interpretation.environmentFailure) {
    const preciseFailureKind = environmentFailureKind(interpretation);
    result.successful = false;
    result.noTestsDiscovered = false;
    result.failureKind = preciseFailureKind;
    result.toolchainUnavailable = failureKindMeansToolchainUnavailable(preciseFailureKind);
    result.executionState = preciseFailureKind;
    result.canonicalFailureKind = interpretation.canonicalFailureKind || null;
    result.runnerError = {
      kind: preciseFailureKind,
      message: interpretation.reason || "The execution environment prevented objective validation from completing.",
      command: result.commands?.at(-1)?.command ?? null,
      exitCode: result.commands?.at(-1)?.exitCode ?? null,
      timedOut: Boolean(result.commands?.at(-1)?.timedOut),
      environment: result.executionEnvironment ?? null,
      dockerImage: result.executionEnvironment?.includes?.("docker") ? (result.dockerImage ?? null) : null,
      failureCategory: interpretation.failureCategory || null,
      canonicalFailureKind: interpretation.canonicalFailureKind || null,
    };
  } else {
    // If the model cannot establish that tests ran, do not turn an exit code
    // into a guessed runner/test verdict. Keep the outcome explicitly unknown.
    result.successful = false;
    result.toolchainUnavailable = false;
    result.noTestsDiscovered = false;
    result.failureKind = "outcome-unclassified";
    result.executionState = "execution-unclassified";
    result.runnerError = null;
    result.counts = { total: null, passed: null, failed: null, skipped: null };
  }
  return result;
}

function deterministicStandardTestInterpretation(result) {
  return deterministicTestExecutionInterpretation(result);
}

export async function applyDynamicExecutionInterpretation({
  repositoryId,
  analysisId,
  stage,
  metadata,
  result,
}) {
  if (!result) return result;
  if (result?.executionInterpretation?.available === true) return result;

  // Generic deterministic fast path. Repository-owned test objectives are
  // classified from structured process evidence first: timeout/toolchain state,
  // explicit no-test signals, parsed counts and finally clean exit semantics.
  // Gemini is reserved for genuinely ambiguous non-zero executions.
  const deterministic = deterministicStandardTestInterpretation(result);
  if (deterministic) {
    applyExecutionInterpretationToTask(result, deterministic);
    return result;
  }

  const interpreted = await interpretRepositoryExecutionOutcome({
    stage,
    metadata,
    task: result,
    execution: result,
  });
  const interpretation = interpreted?.interpretation ?? null;
  if (!interpretation) {
    result.executionInterpretation = {
      attempted: interpreted?.attempted === true,
      available: false,
      error: interpreted?.metrics?.error ?? null,
    };
    // Dynamic classification is authoritative. If it is unavailable, preserve
    // scientific honesty and report an unresolved outcome instead of falling
    // back to a framework/language-specific guess.
    result.successful = false;
    result.toolchainUnavailable = false;
    result.noTestsDiscovered = false;
    result.failureKind = "outcome-unclassified";
    result.executionState = "execution-unclassified";
    result.runnerError = null;
    result.counts = { total: null, passed: null, failed: null, skipped: null };
    return result;
  }

  applyExecutionInterpretationToTask(result, interpretation);

  if (interpreted?.metrics?.usage?.requestCount > 0) {
    try {
      await recordRepositoryAdaptiveAiEvent({
        repositoryId,
        analysisId,
        mode: "interpret-execution-result",
        projectPath: result.projectPath ?? ".",
        ecosystem: result.ecosystem ?? null,
        successful: result.successful === true,
        metrics: interpreted.metrics,
        details: {
          verdict: interpretation.verdict,
          testsExecuted: interpretation.testsExecuted,
          environmentFailure: interpretation.environmentFailure,
          confidence: interpretation.confidence,
          reason: interpretation.reason,
        },
      });
    } catch {
      // Metrics/audit persistence must never invalidate objective execution.
    }
  }

  return result;
}


export function adaptiveEnvironmentFailure(task) {
  if (!task) return false;
  const interpretation = task?.executionInterpretation;
  if (interpretation?.available === true) {
    if (interpretation.environmentFailure === true) return true;
    if (interpretation.verdict === "no-tests") return true;
    if (interpretation.testsExecuted === true) return false;
    return true;
  }
  if (task.successful) return false;
  if (["toolchain-unavailable", "no-tests-discovered", "environment-error", "outcome-unclassified"].includes(task.failureKind)) return true;
  // No language/tool-specific stderr table: an unclassified failed execution
  // is sent back to adaptive recovery with the raw evidence.
  return true;
}

export function taskNeedsAdaptiveRecovery(task) {
  if (!task) return false;
  // A post-repair test-discovery regression is an objective-validation
  // failure even when the underlying command exited successfully. It must be
  // routed through the same repository-evidence-backed recovery loop instead
  // of being treated as an ordinary environment-only failure. This rule is
  // ecosystem-agnostic and relies only on the immutable baseline contract.
  if (task?.failureKind === "test-discovery-regression") return true;
  return adaptiveEnvironmentFailure(task);
}

export function taskNeedsAdaptiveRecoveryForTesting(task) {
  return taskNeedsAdaptiveRecovery(task);
}

