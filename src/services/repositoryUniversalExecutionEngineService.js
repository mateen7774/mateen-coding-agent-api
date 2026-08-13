import {
  buildDockerPackageBootstrapScript,
  executeDockerCommandSequence,
} from "./repositoryDockerExecutionService.js";

const INFRASTRUCTURE_FAILURE_KINDS = new Set([
  "docker-unavailable",
  "docker-image-unavailable",
  "adaptive-docker-profile-unavailable",
  "toolchain-executable-unavailable",
  "toolchain-probe-failed",
  "adaptive-bootstrap-failed",
  "adaptive-workspace-seed-failed",
  "adaptive-volume-create-failed",
]);

function safeSteps(steps = []) {
  return (Array.isArray(steps) ? steps : []).map((step) => ({
    phase: String(step?.phase ?? "").trim() || null,
    purpose: String(step?.purpose ?? "").trim() || null,
    command: String(step?.command ?? "").trim(),
    args: Array.isArray(step?.args) ? step.args.map((value) => String(value)) : [],
    network: step?.phase === "prepare" && step?.network === true,
  }));
}

export function normaliseUniversalStepsForTesting(steps = []) {
  return safeSteps(steps);
}

export function isUniversalInfrastructureFailure(execution) {
  return Boolean(
    !execution ||
    execution?.dockerUnavailable === true ||
    execution?.imageUnavailable === true ||
    execution?.toolchainUnavailable === true ||
    INFRASTRUCTURE_FAILURE_KINDS.has(String(execution?.failureKind ?? "")),
  );
}

/**
 * Single repository execution primitive for dependency preparation, builds,
 * static validation, tests and custom objective verification.
 *
 * Repository-specific decisions (project path, image/profile, commands and
 * phases) are supplied by the evidence-driven planner. This engine knows only
 * how to execute an already validated plan inside one isolated writable Docker
 * workspace. It deliberately contains no language/framework command table.
 */
export async function executeRepositoryUniversalPlan({
  repositoryRoot,
  cwd,
  spec,
  steps = [],
  useStandardBootstrap = false,
  bootstrapObjective = null,
}) {
  const normalisedSteps = safeSteps(steps);
  if (!repositoryRoot || !cwd || !spec?.image || normalisedSteps.length === 0) {
    return {
      successful: false,
      failureKind: "universal-plan-incomplete",
      executionEnvironment: "docker-unified",
      dockerImage: spec?.image ?? null,
      commands: [],
      steps: [],
      stdout: "",
      stderr: "Unified execution requires repositoryRoot, cwd, Docker image and at least one validated step.",
      durationMs: 0,
    };
  }

  const objectiveStep = bootstrapObjective
    ?? normalisedSteps.find((step) => ["test", "static", "build"].includes(step.phase))
    ?? normalisedSteps.at(-1);
  const bootstrapScript = useStandardBootstrap
    ? buildDockerPackageBootstrapScript({
        ecosystem: spec.packageIsolationEcosystem ?? spec.ecosystem ?? "generic",
        command: objectiveStep?.command,
        args: objectiveStep?.args ?? [],
        allowLifecycleScripts: false,
      })
    : null;

  const execution = await executeDockerCommandSequence({
    repositoryRoot,
    cwd,
    spec,
    steps: normalisedSteps,
    bootstrapScript,
  });

  const commandResults = (execution?.steps ?? []).map((step) => ({
    phase: step.phase ?? null,
    purpose: step.purpose ?? null,
    command: step.command,
    args: step.args ?? [],
    exitCode: step.exitCode,
    timedOut: Boolean(step.timedOut),
    durationMs: Number(step.durationMs ?? 0),
    error: step.error ?? null,
    environment: "docker-unified",
    network: Boolean(step.network),
  }));

  return {
    ...execution,
    successful: execution?.successful === true,
    failureKind: execution?.successful === true ? null : (execution?.failureKind ?? "universal-execution-failed"),
    executionEnvironment: "docker-unified",
    dockerImage: execution?.dockerImage ?? spec.image,
    commands: commandResults,
    infrastructureFailure: isUniversalInfrastructureFailure(execution),
  };
}
