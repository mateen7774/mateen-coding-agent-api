import {
  clampTimeoutToValidationBudget,
  fastValidationOnlyActive,
} from "./validationExecutionContext.js";

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT = 20_000;
const ALLOWED_STAGES = new Set(["baseline", "post-repair"]);

export function createTestError(message, statusCode, code, details = null) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  error.details = details;
  return error;
}

export function validateIdentifier(value, name) {
  const text = String(value ?? "").trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(text)) {
    throw createTestError(`${name} is invalid.`, 400, "REPOSITORY_TEST_IDENTIFIER_INVALID");
  }
  return text;
}

export function safeInteger(value, fallback, min, max) {
  const numeric = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isInteger(numeric)) return fallback;
  return Math.min(max, Math.max(min, numeric));
}

export function testTimeoutMs() {
  if (fastValidationOnlyActive()) return clampTimeoutToValidationBudget(90_000);
  return safeInteger(process.env.REPOSITORY_TEST_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, 5_000, 300_000);
}

export function maxOutputChars() {
  return safeInteger(process.env.REPOSITORY_TEST_MAX_OUTPUT_CHARS, DEFAULT_MAX_OUTPUT, 2_000, 100_000);
}

function booleanEnv(name, fallback) {
  const raw = String(process.env[name] ?? "").trim().toLowerCase();
  if (!raw) return fallback;
  return !["0", "false", "no", "off"].includes(raw);
}

export function objectiveRepairRefinementEnabled() {
  if (fastValidationOnlyActive()) return false;
  return booleanEnv("REPOSITORY_OBJECTIVE_REPAIR_REFINEMENT", false);
}

/**
 * v4.31: deterministic ecosystem recipes are compatibility fallbacks only.
 * The default path is repository-evidence -> AI plan -> universal Docker engine.
 */
export function capabilityFirstExecutionEnabled() {
  if (fastValidationOnlyActive()) return true;
  return booleanEnv("REPOSITORY_CAPABILITY_FIRST_EXECUTION", true);
}

export function packageCacheRecoveryEnabled() {
  return booleanEnv("REPOSITORY_PACKAGE_CACHE_RECOVERY", true);
}

export function directRuntimeLocalFallbackEnabled() {
  return booleanEnv("REPOSITORY_DIRECT_RUNTIME_LOCAL_FALLBACK", true);
}

const NETWORK_ISOLATION_ARGUMENTS = new Set(["-o", "--offline", "offline"]);

function removeOfflineTokensFromShellArgument(value) {
  return String(value ?? "")
    .replace(/(^|\s)--offline(?=\s|&&|;|$)/g, "$1")
    .replace(/(^|\s)-o(?=\s|&&|;|$)/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function buildPackageCacheHydrationInvocationForTesting({ command, args = [] } = {}) {
  const safeCommand = String(command ?? "").trim();
  const safeArgs = Array.isArray(args) ? args.map((value) => String(value)) : [];
  const hydratedArgs = [];

  for (let index = 0; index < safeArgs.length; index += 1) {
    const value = safeArgs[index];
    const lower = value.trim().toLowerCase();
    if (NETWORK_ISOLATION_ARGUMENTS.has(lower)) continue;
    if (index > 0 && safeArgs[index - 1] === "-c") {
      hydratedArgs.push(removeOfflineTokensFromShellArgument(value));
      continue;
    }
    hydratedArgs.push(value);
  }

  return { command: safeCommand, args: hydratedArgs };
}

export function staticPlanIsDependencyFree(plan) {
  const validators = Array.isArray(plan?.validators) ? plan.validators : [];
  return Boolean(
    plan?.detected === true &&
    validators.length > 0 &&
    validators.every((validator) => String(validator?.validationType ?? "").toLowerCase() === "syntax")
  );
}

export function staticExecutableCheckCount(tasks = []) {
  return (Array.isArray(tasks) ? tasks : []).reduce(
    (total, item) => total + Number(item?.validationCounts?.total ?? 0),
    0,
  );
}

export function staticValidatorNeedsAdaptiveRecovery(task) {
  return Boolean(task?.evidenceType === "static-validation" && task?.toolchainUnavailable === true);
}

export function staticValidatorNeedsAdaptiveRecoveryForTesting(task) {
  return staticValidatorNeedsAdaptiveRecovery(task);
}

export function repositoryBackedRuntimeRequirement(requirement = null) {
  if (!requirement || typeof requirement !== "object") return requirement ?? null;
  if (String(requirement.resolutionMode ?? "").toLowerCase() !== "default") return requirement;
  return {
    ...requirement,
    selectedVersion: null,
    toolchainVersion: null,
    selectionReason: "No repository-backed runtime version has been established; adaptive recovery must infer one from repository evidence or remain unresolved.",
  };
}

export function staticRecoveryDeterministicPlan({ task, dependencyPreparation = null } = {}) {
  return {
    testsDetected: false,
    objectiveType: "static-validation",
    validator: {
      id: task?.id ?? null,
      ecosystem: task?.ecosystem ?? null,
      projectPath: task?.projectPath ?? ".",
      label: task?.label ?? null,
      validationType: task?.validationType ?? null,
      objectiveHint: task?.objectiveHint ?? null,
      runtimeRequirement: repositoryBackedRuntimeRequirement(task?.runtimeRequirement ?? null),
    },
    dependencyPreparation: {
      status: dependencyPreparation?.status ?? null,
      summary: dependencyPreparation?.summary ?? null,
    },
  };
}

export function staticRecoveryDeterministicPlanForTesting(input) {
  return staticRecoveryDeterministicPlan(input);
}

export function discoveredTasksNeedDependencyPreparation(tasks = []) {
  const items = Array.isArray(tasks) ? tasks : [];
  return items.length === 0 || items.some((task) => task?.dependencyPreparationRequired !== false);
}

export function discoveredTasksOwnDependencyPreparation(tasks = []) {
  const items = Array.isArray(tasks) ? tasks : [];
  return items.length > 0 && items.every((task) =>
    task?.dependencyPreparationRequired === false ||
    (task?.dockerSpec?.packageIsolation === true && task?.dockerSpec?.workspaceMode === "package-isolated")
  );
}

export function staticPlanOwnsDependencyPreparation(plan) {
  const validators = Array.isArray(plan?.validators) ? plan.validators : [];
  return Boolean(
    plan?.detected === true && validators.length > 0 &&
    validators.every((validator) =>
      String(validator?.validationType ?? "").toLowerCase() === "syntax" ||
      validator?.integratedDependencyPreparation === true
    )
  );
}

export function skippedDependencyPreparation({ repositoryId, analysisId, reason, executionMode = "capability-first-skip" }) {
  return {
    schemaVersion: "2.1",
    repositoryId,
    analysisId,
    status: "not-required",
    executionMode,
    summary: {
      projectCount: 0, readyProjectCount: 0, failedProjectCount: 0,
      unavailableProjectCount: 0, cachedProjectCount: 0, allReady: true, durationMs: 0,
    },
    tasks: [],
    message: reason,
  };
}

export function objectiveRepairRefinementMaxAttempts() {
  if (fastValidationOnlyActive()) return 0;
  return safeInteger(process.env.REPOSITORY_OBJECTIVE_REPAIR_REFINEMENT_MAX_ATTEMPTS, 0, 0, 3);
}

export function comparisonNeedsObjectiveRefinement(comparison) {
  return [
    "still-failing",
    "improved-but-failing",
    "regression",
    "static-validation-still-failing",
    "static-validation-improved",
    "static-validation-regression",
  ].includes(String(comparison?.status ?? ""));
}

export function configuredMaxRunners() {
  return safeInteger(process.env.REPOSITORY_TEST_MAX_RUNNERS, 16, 1, 32);
}

export function normaliseStage(stage) {
  const value = String(stage ?? "").trim().toLowerCase();
  if (!ALLOWED_STAGES.has(value)) {
    throw createTestError(
      'Test stage must be "baseline" or "post-repair".',
      400,
      "REPOSITORY_TEST_STAGE_INVALID",
    );
  }
  return value;
}
