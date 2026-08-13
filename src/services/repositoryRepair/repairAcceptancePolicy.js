function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function evidenceType(snapshot) {
  return snapshot?.summary?.evidenceType ?? snapshot?.evidenceType ?? null;
}

function hasTestDiscoveryRegression(snapshot) {
  return (snapshot?.tasks ?? []).some((task) =>
    task?.noTestsDiscovered === true ||
    task?.failureKind === "no-tests-discovered" ||
    task?.failureKind === "test-discovery-regression" ||
    task?.executionInterpretation?.verdict === "no-tests"
  );
}

function compareStatic(previous, candidate) {
  const before = previous?.summary ?? {};
  const after = candidate?.summary ?? {};
  const beforeFailed = finiteNumber(before.failedValidationChecks);
  const afterFailed = finiteNumber(after.failedValidationChecks);
  const beforePassed = finiteNumber(before.passedValidationChecks);
  const afterPassed = finiteNumber(after.passedValidationChecks);
  const beforeUnavailable = finiteNumber(before.unavailableValidationChecks) ?? 0;
  const afterUnavailable = finiteNumber(after.unavailableValidationChecks) ?? 0;
  const beforeTotal = finiteNumber(before.totalValidationChecks);
  const afterTotal = finiteNumber(after.totalValidationChecks);

  if (beforeTotal !== null && afterTotal !== null && beforeTotal !== afterTotal) {
    return { accepted: false, reason: "validation-surface-changed" };
  }
  if (afterUnavailable > beforeUnavailable) {
    return { accepted: false, reason: "validator-availability-regressed" };
  }
  if (beforeFailed !== null && afterFailed !== null && afterFailed > beforeFailed) {
    return { accepted: false, reason: "static-failures-increased" };
  }
  if (
    beforeFailed !== null && afterFailed !== null && afterFailed === beforeFailed &&
    beforePassed !== null && afterPassed !== null && afterPassed < beforePassed
  ) {
    return { accepted: false, reason: "static-passes-decreased" };
  }

  return {
    accepted: true,
    reason: beforeFailed !== null && afterFailed !== null && afterFailed < beforeFailed
      ? "static-validation-improved"
      : "static-validation-not-worse",
  };
}

function compareTests(previous, candidate) {
  const before = previous?.summary ?? {};
  const after = candidate?.summary ?? {};

  if (candidate?.testSuiteIntegrity?.status === "FAIL") {
    return { accepted: false, reason: "test-suite-integrity-changed" };
  }
  if (hasTestDiscoveryRegression(candidate)) {
    return { accepted: false, reason: "test-discovery-regressed" };
  }

  const beforeTotal = finiteNumber(before.totalTests);
  const afterTotal = finiteNumber(after.totalTests);
  const beforeFailed = finiteNumber(before.failedTests);
  const afterFailed = finiteNumber(after.failedTests);
  const beforePassed = finiteNumber(before.passedTests);
  const afterPassed = finiteNumber(after.passedTests);
  const beforeUnavailable = finiteNumber(before.unavailableRunnerCount) ?? 0;
  const afterUnavailable = finiteNumber(after.unavailableRunnerCount) ?? 0;
  const beforeEnvironment = finiteNumber(before.environmentFailureRunnerCount) ?? 0;
  const afterEnvironment = finiteNumber(after.environmentFailureRunnerCount) ?? 0;
  const beforeNoTests = finiteNumber(before.noTestsRunnerCount) ?? 0;
  const afterNoTests = finiteNumber(after.noTestsRunnerCount) ?? 0;

  if (beforeTotal !== null && afterTotal !== null && beforeTotal !== afterTotal) {
    return { accepted: false, reason: "test-count-changed" };
  }
  if (afterUnavailable > beforeUnavailable || afterEnvironment > beforeEnvironment) {
    return { accepted: false, reason: "test-environment-regressed" };
  }
  if (afterNoTests > beforeNoTests) {
    return { accepted: false, reason: "test-discovery-regressed" };
  }
  if (beforeFailed !== null && afterFailed !== null && afterFailed > beforeFailed) {
    return { accepted: false, reason: "test-failures-increased" };
  }
  if (before.allTestsPassed === true && after.allTestsPassed !== true) {
    return { accepted: false, reason: "previously-passing-tests-regressed" };
  }
  if (
    beforeFailed !== null && afterFailed !== null && afterFailed === beforeFailed &&
    beforePassed !== null && afterPassed !== null && afterPassed < beforePassed
  ) {
    return { accepted: false, reason: "test-passes-decreased" };
  }

  return {
    accepted: true,
    reason: beforeFailed !== null && afterFailed !== null && afterFailed < beforeFailed
      ? "test-evidence-improved"
      : "test-evidence-not-worse",
  };
}

export function evaluateRepairCandidateValidation({ previousSnapshot, candidateSnapshot }) {
  if (!previousSnapshot && !candidateSnapshot) {
    return {
      accepted: true,
      verified: false,
      reason: "objective-evidence-unavailable",
    };
  }

  // Once the immutable baseline established objective evidence, a candidate
  // repair is never allowed to erase that evidence and still be accepted.
  // Transactional repair will roll the candidate back and may retry with the
  // captured validation failure.
  if (previousSnapshot && !candidateSnapshot) {
    return {
      accepted: false,
      verified: false,
      reason: "candidate-objective-evidence-unavailable",
    };
  }

  if (!previousSnapshot && candidateSnapshot) {
    return {
      accepted: true,
      verified: false,
      reason: "baseline-objective-evidence-unavailable",
    };
  }

  const beforeType = evidenceType(previousSnapshot);
  const afterType = evidenceType(candidateSnapshot);

  if (beforeType && !afterType) {
    return { accepted: false, verified: false, reason: "candidate-objective-evidence-type-unavailable" };
  }
  if (!beforeType || !afterType) {
    return { accepted: true, verified: false, reason: "objective-evidence-type-unavailable" };
  }
  if (beforeType !== afterType) {
    return { accepted: false, verified: true, reason: "objective-evidence-mode-changed" };
  }

  const result = beforeType === "static-validation"
    ? compareStatic(previousSnapshot, candidateSnapshot)
    : compareTests(previousSnapshot, candidateSnapshot);

  return { ...result, verified: true, evidenceType: beforeType };
}
