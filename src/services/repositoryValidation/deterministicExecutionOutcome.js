import { parseTestOutput } from "./testOutputParsers/index.js";

function finalCommand(result) {
  const commands = Array.isArray(result?.commands) ? result.commands : [];
  if (commands.length === 0) return null;
  const environment = String(result?.executionEnvironment ?? "").toLowerCase();
  if (environment === "local") {
    return [...commands].reverse().find((command) => String(command?.environment ?? "").toLowerCase() === "local") ?? commands.at(-1);
  }
  if (environment.includes("docker")) {
    return [...commands].reverse().find((command) => String(command?.environment ?? "").toLowerCase().includes("docker")) ?? commands.at(-1);
  }
  return commands.at(-1) ?? null;
}

function combinedOutput(result) {
  return `${String(result?.stdout ?? "")}\n${String(result?.stderr ?? "")}`
    .replace(/\x1B\[[0-?]*[ -\/]*[@-~]/g, "");
}

function explicitNoTestsSignal(output) {
  const text = String(output ?? "");
  if (!text.trim()) return false;
  return /(?:no\s+tests?\s+(?:found|discovered|collected|ran|executed)|no\s+test\s+files?\s+found|collected\s+0\s+items?|0\s+(?:tests?|test\s+cases?)\s+(?:found|collected|executed|ran)|tests?\s*[:=]\s*0\b)/i.test(text);
}

function genericAssertionFailureSignal(output) {
  const text = String(output ?? "");
  if (!text.trim()) return false;
  return /(?:\bassertion(?:failed|failure|error)\b|\bassertionfailederror\b|\bassertionerror\b|\bassertion\b[^\n]{0,240}\bfailed\b|\bexpected\b[^\n]{0,180}\b(?:actual|but\s+(?:was|got|found)|to\s+(?:be|equal|contain|match))\b|\btest(?:s|\s+case(?:s)?)?\s+(?:completed\s*,\s*)?\d*\s*failed\b)/i.test(text);
}


function concreteInfrastructureFailureSignal(output) {
  const text = String(output ?? "");
  if (!text.trim()) return null;

  if (/global\.json/i.test(text) && /\.net\s+sdk|sdk\s+version/i.test(text)) {
    const requiredSdk = text.match(/(?:requires?|requests?|configured\s+to\s+require)[^\n]{0,120}?(?:\.net\s+)?sdk(?:\s+version)?\s+(\d+\.\d+(?:\.\d+)?)/i)?.[1]
      ?? text.match(/(?:\.net\s+)?sdk\s+version\s+(\d+\.\d+(?:\.\d+)?)/i)?.[1]
      ?? text.match(/global\.json[^\n]{0,240}?(\d+\.\d+(?:\.\d+)?)/i)?.[1]
      ?? null;
    const availableSdk = text.match(/(?:only\s+(?:contains|has)|current\s+environment[^\n]{0,120}?)(?:[^\n]{0,80}?version)?\s+(\d+\.\d+(?:\.\d+)?)/i)?.[1]
      ?? null;
    const mismatchSignal = /not\s+installed|not\s+found|only\s+(?:contains|has)|current\s+environment/i.test(text);
    if (requiredSdk && mismatchSignal) {
      return {
        category: "toolchain-version-mismatch",
        canonicalFailureKind: "TOOLCHAIN_VERSION_MISMATCH",
        reason: availableSdk
          ? `Repository toolchain evidence requires .NET SDK ${requiredSdk}, but the selected execution environment provides ${availableSdk}.`
          : `Repository toolchain evidence requires .NET SDK ${requiredSdk}, but the selected execution environment does not provide that required SDK version.`,
      };
    }
  }

  if (/pg_config executable not found/i.test(text) || (/psycopg2(?:-binary)?/i.test(text) && /pg_config/i.test(text) && /(?:failed|error|not found|required)/i.test(text))) {
    return {
      category: "dependency-system-package-missing",
      canonicalFailureKind: "DEPENDENCY_SETUP_ERROR",
      reason: "Python dependency preparation requires the PostgreSQL pg_config system tool, but it is missing from the selected execution environment.",
    };
  }

  if (/(?:\.\/)?(?:gradlew|mvnw|[^\s/]+\.sh)[^\n]{0,120}permission denied|permission denied[^\n]{0,120}(?:gradlew|mvnw|\.sh\b)/i.test(text)) {
    return {
      category: "wrapper-permission-error",
      canonicalFailureKind: "WRAPPER_PERMISSION_ERROR",
      reason: "A repository-owned executable wrapper could not run because its POSIX execute permission was unavailable in the validation workspace.",
    };
  }

  if (/(?:failed to build|could not build|subprocess-exited-with-error)[\s\S]{0,700}?(?:pip|wheel|requirements|pyproject|setup\.py)|(?:pip|wheel|requirements|pyproject|setup\.py)[\s\S]{0,700}?(?:failed to build|subprocess-exited-with-error)/i.test(text)) {
    return {
      category: "dependency-setup-error",
      canonicalFailureKind: "DEPENDENCY_SETUP_ERROR",
      reason: "Repository dependency preparation failed before the test objective could execute.",
    };
  }

  return null;
}

function genericEnvironmentFailureSignal(output) {
  const text = String(output ?? "").toLowerCase();
  if (!text.trim()) return null;
  const patterns = [
    ["read-only-filesystem", /read-only file system|erofs/],
    ["permission-denied", /permission denied|eacces/],
    ["disk-space", /no space left on device|enospc/],
    ["memory-exhausted", /out of memory|cannot allocate memory|enomem/],
    ["executable-unavailable", /command not found|not recognized as an internal or external command|executable file not found|no such file or directory[^\n]{0,160}(?:command|executable)/],
  ];
  for (const [category, pattern] of patterns) {
    if (pattern.test(text)) return category;
  }
  return null;
}

function countsAreObjective(counts) {
  return Number.isInteger(counts?.total) && counts.total > 0 &&
    Number.isInteger(counts?.failed) && counts.failed >= 0 &&
    Number.isInteger(counts?.passed) && counts.passed >= 0;
}

function interpretation({ verdict, counts = null, reason, source, environmentFailure = false, failureCategory = "", canonicalFailureKind = null }) {
  const countsKnown = countsAreObjective(counts);
  return {
    verdict,
    testsExecuted: ["tests-passed", "tests-failing"].includes(verdict),
    environmentFailure,
    countsKnown,
    counts: countsKnown ? counts : null,
    confidence: "high",
    failureCategory,
    canonicalFailureKind,
    reason,
    evidenceMappings: [],
    source,
  };
}

/**
 * Generic test-outcome classifier used before any AI fallback.
 *
 * The caller only supplies repository-owned test objectives discovered from
 * repository evidence. Therefore a clean exit is meaningful CI evidence even
 * when a runner is silent or its summary format is unknown. Non-zero exits are
 * treated more conservatively: they become test failures only when numeric
 * runner counts or assertion/test-failure evidence proves that tests executed;
 * otherwise the result stays ambiguous for the bounded AI fallback.
 */
export function deterministicTestExecutionInterpretation(result) {
  if (!result) return null;

  const command = finalCommand(result);
  const exitCode = command?.exitCode ?? null;
  const timedOut = Boolean(command?.timedOut);
  const output = combinedOutput(result);

  // Concrete deterministic infrastructure evidence outranks generic timeout or
  // later AI interpretation. This prevents a known SDK/dependency/permission
  // failure from being overwritten by a secondary deadline exhaustion.
  const concreteInfrastructureFailure = concreteInfrastructureFailureSignal(output);
  if (concreteInfrastructureFailure) {
    return interpretation({
      verdict: "environment-error",
      environmentFailure: true,
      failureCategory: concreteInfrastructureFailure.category,
      canonicalFailureKind: concreteInfrastructureFailure.canonicalFailureKind,
      reason: concreteInfrastructureFailure.reason,
      source: "deterministic-infrastructure-signal",
    });
  }

  if (result?.dockerPreflight?.timedOut === true || String(command?.error?.code ?? "").toUpperCase() === "DOCKER_PREFLIGHT_TIMEOUT") {
    return interpretation({
      verdict: "environment-error",
      environmentFailure: true,
      failureCategory: "docker-preflight-timeout",
      canonicalFailureKind: "VALIDATION_TIMEOUT",
      reason: "Docker preflight exceeded the remaining validation budget. This is a timeout, not evidence that Docker is unavailable.",
      source: "deterministic-structured-process",
    });
  }

  if (result.toolchainUnavailable === true) {
    return interpretation({
      verdict: "environment-error",
      environmentFailure: true,
      failureCategory: "toolchain-unavailable",
      canonicalFailureKind: "TOOLCHAIN_ERROR",
      reason: result?.runnerError?.message || "The required test toolchain was unavailable before the repository-owned objective could run.",
      source: "deterministic-structured-process",
    });
  }

  if (timedOut) {
    const packageStage = String(result?.packageIsolation?.stage ?? "").trim().toLowerCase();
    if (packageStage === "seed") {
      return interpretation({
        verdict: "environment-error",
        environmentFailure: true,
        failureCategory: "workspace-seed-timeout",
        canonicalFailureKind: "VALIDATION_TIMEOUT",
        reason: "The isolated validation workspace could not be prepared within its bounded time.",
        source: "deterministic-structured-process",
      });
    }
    if (packageStage === "prepare" || packageStage === "cache-hydration") {
      return interpretation({
        verdict: "environment-error",
        environmentFailure: true,
        failureCategory: "dependency-preparation-timeout",
        canonicalFailureKind: "DEPENDENCY_SETUP_ERROR",
        reason: "Repository dependency/toolchain preparation exceeded its bounded execution time before tests could run.",
        source: "deterministic-structured-process",
      });
    }
    if (packageStage === "toolchain-probe") {
      return interpretation({
        verdict: "environment-error",
        environmentFailure: true,
        failureCategory: "toolchain-probe-timeout",
        canonicalFailureKind: "VALIDATION_TIMEOUT",
        reason: "The isolated toolchain capability probe exceeded its bounded execution time before tests could run.",
        source: "deterministic-structured-process",
      });
    }
    return interpretation({
      verdict: "environment-error",
      environmentFailure: true,
      failureCategory: "execution-timeout",
      canonicalFailureKind: "VALIDATION_TIMEOUT",
      reason: "The repository-owned test objective exceeded its bounded execution time.",
      source: "deterministic-structured-process",
    });
  }

  if (command?.error) {
    return interpretation({
      verdict: "environment-error",
      environmentFailure: true,
      failureCategory: "process-error",
      canonicalFailureKind: "ENVIRONMENT_ERROR",
      reason: String(command.error?.message ?? command.error ?? "The test process could not be executed.").slice(0, 1000),
      source: "deterministic-structured-process",
    });
  }

  // Cross-platform infrastructure errors are not test failures and do not
  // require an LLM to recognise them. These signals are OS/filesystem level,
  // not framework/repository-specific output rules.
  const environmentFailureCategory = genericEnvironmentFailureSignal(output);
  if (environmentFailureCategory) {
    return interpretation({
      verdict: "environment-error",
      environmentFailure: true,
      failureCategory: environmentFailureCategory,
      canonicalFailureKind: environmentFailureCategory === "permission-denied" ? "EXECUTION_PERMISSION_ERROR" : "ENVIRONMENT_ERROR",
      reason: `The repository-owned objective could not complete because the execution environment reported ${environmentFailureCategory.replaceAll("-", " ")}.`,
      source: "deterministic-environment-signal",
    });
  }

  const counts = parseTestOutput(output, exitCode);
  if (countsAreObjective(counts)) {
    const failed = Number(counts.failed);
    return interpretation({
      verdict: failed > 0 ? "tests-failing" : "tests-passed",
      counts,
      reason: failed > 0
        ? `Repository-owned test output reported ${failed} failing test(s).`
        : `Repository-owned test output reported ${counts.passed} passing test(s) and no failures.`,
      source: "deterministic-test-summary",
      failureCategory: failed > 0 ? "test-failures" : "",
    });
  }

  if (explicitNoTestsSignal(output)) {
    return interpretation({
      verdict: "no-tests",
      reason: "The repository-owned test command explicitly reported that no tests were discovered or executed.",
      source: "deterministic-no-tests-signal",
      failureCategory: "no-tests",
    });
  }

  if (Number(exitCode) === 0) {
    return interpretation({
      verdict: "tests-passed",
      reason: "The repository-owned test objective completed with exit code 0. Exact test counts were not available from its output.",
      source: "deterministic-exit-code",
    });
  }

  if (Number.isInteger(Number(exitCode)) && Number(exitCode) !== 0 && genericAssertionFailureSignal(output)) {
    return interpretation({
      verdict: "tests-failing",
      reason: "The repository-owned test objective exited non-zero and its output contains direct assertion/test-failure evidence. Exact counts were not available.",
      source: "deterministic-assertion-evidence",
      failureCategory: "test-failures",
    });
  }

  return null;
}

export function deterministicTestExecutionInterpretationForTesting(result) {
  return deterministicTestExecutionInterpretation(result);
}
