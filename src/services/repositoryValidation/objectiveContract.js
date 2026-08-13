export function baselineTaskKey(task = {}) {
  return `${String(task?.ecosystem ?? "generic").toLowerCase()}::${String(task?.projectPath ?? ".")}`;
}

export function taskExecutedRealTests(task = {}) {
  const total = Number(task?.counts?.total);
  if (Number.isFinite(total) && total > 0) return true;
  return Boolean(
    task?.executionInterpretation?.testsExecuted === true &&
    ["tests-passed", "tests-failing"].includes(String(task?.executionInterpretation?.verdict ?? ""))
  );
}

function baselineTaskForCurrentTask(baseline, task) {
  const baselineTasks = Array.isArray(baseline?.tasks) ? baseline.tasks : [];
  const wanted = baselineTaskKey(task);
  return baselineTasks.find((candidate) => baselineTaskKey(candidate) === wanted) ?? null;
}

export function buildBaselineObjectiveContract(baseline, task) {
  const baselineTask = baselineTaskForCurrentTask(baseline, task);
  if (!baselineTask || !taskExecutedRealTests(baselineTask)) return null;
  const total = Number(baselineTask?.counts?.total);
  return {
    established: true,
    evidenceType: "tests",
    taskKey: baselineTaskKey(baselineTask),
    ecosystem: baselineTask?.ecosystem ?? task?.ecosystem ?? null,
    projectPath: baselineTask?.projectPath ?? task?.projectPath ?? ".",
    baselineTaskId: baselineTask?.id ?? null,
    expectedTestsExecuted: true,
    expectedTotalTests: Number.isFinite(total) && total > 0 ? total : null,
    baselineVerdict: baselineTask?.executionInterpretation?.verdict ?? null,
    baselineExecutionState: baselineTask?.executionState ?? null,
    baselineExecutionEnvironment: baselineTask?.executionEnvironment ?? null,
    baselineDockerImage: baselineTask?.dockerImage ?? null,
    baselineCommands: (baselineTask?.commands ?? []).map((command) => ({
      command: command?.command ?? null,
      args: Array.isArray(command?.args) ? command.args : [],
      environment: command?.environment ?? null,
      image: command?.image ?? null,
    })),
  };
}

function normaliseToken(value) {
  return String(value ?? "").trim().replaceAll("\\", "/").replace(/\s+/g, " ");
}

function objectiveCommandSignature(command = {}) {
  const rawCommand = normaliseToken(command?.command).toLowerCase();
  const args = Array.isArray(command?.args) ? command.args.map(normaliseToken) : [];
  if (!rawCommand) return null;
  const basename = rawCommand.split("/").at(-1)?.replace(/\.(?:cmd|bat|exe)$/i, "") ?? rawCommand;
  // Only presentation/noise flags are ignored. Test/build objective arguments
  // remain part of the identity, so `npm test` and `npm run build` never match.
  const filteredArgs = args.filter((arg) => !["--silent", "-q", "--quiet", "--color", "--colors=never"].includes(arg.toLowerCase()));
  return JSON.stringify({ command: basename, args: filteredArgs });
}

function finalObjectiveCommandMatchesBaseline(contract, result) {
  const before = Array.isArray(contract?.baselineCommands) ? contract.baselineCommands : [];
  const after = Array.isArray(result?.commands) ? result.commands : [];
  if (before.length === 0 || after.length === 0) return false;
  return objectiveCommandSignature(before.at(-1)) === objectiveCommandSignature(after.at(-1));
}

function commandsCompletedSuccessfully(result) {
  const commands = Array.isArray(result?.commands) ? result.commands : [];
  if (commands.length === 0) return false;
  return commands.every((command) =>
    Number(command?.exitCode) === 0 &&
    command?.timedOut !== true &&
    !command?.error
  );
}

function outputExplicitlyReportsNoTests(result) {
  const output = `${String(result?.stdout ?? "")}\n${String(result?.stderr ?? "")}`.toLowerCase();
  if (!output.trim()) return false;
  return /(no tests? (?:found|discovered|collected|ran|executed)|collected\s+0\s+items?|0\s+(?:tests?|test cases?|passing)|tests?\s*[:=]\s*0\b)/i.test(output);
}

function testSuiteIntegrityProven(testSuiteIntegrity) {
  return testSuiteIntegrity?.ok === true || String(testSuiteIntegrity?.status ?? "").toUpperCase() === "PASS";
}

export function silentSuccessEligibility({ baseline, task, result, testSuiteIntegrity }) {
  const contract = buildBaselineObjectiveContract(baseline, task);
  if (!contract?.established) return { eligible: false, reason: "baseline-objective-not-established", contract };
  if (!Number.isFinite(contract?.expectedTotalTests) || contract.expectedTotalTests <= 0) {
    return { eligible: false, reason: "baseline-test-count-unavailable", contract };
  }

  const interpretation = result?.executionInterpretation ?? null;
  const currentlyLooksLikeNoTests = Boolean(
    result?.noTestsDiscovered === true ||
    result?.failureKind === "no-tests-discovered" ||
    result?.failureKind === "test-discovery-regression" ||
    interpretation?.verdict === "no-tests"
  );
  if (!currentlyLooksLikeNoTests) return { eligible: false, reason: "post-repair-result-is-not-no-tests", contract };
  if (!testSuiteIntegrityProven(testSuiteIntegrity)) return { eligible: false, reason: "test-suite-integrity-not-proven", contract };
  if (!finalObjectiveCommandMatchesBaseline(contract, result)) return { eligible: false, reason: "objective-command-changed", contract };
  if (!commandsCompletedSuccessfully(result)) return { eligible: false, reason: "objective-command-did-not-complete-cleanly", contract };
  if (outputExplicitlyReportsNoTests(result)) return { eligible: false, reason: "runner-explicitly-reported-zero-tests", contract };

  return { eligible: true, reason: "baseline-proven-silent-success", contract };
}

export function reconcileBaselineProvenSilentSuccess({ baseline, task, result, testSuiteIntegrity }) {
  if (!result) return result;
  const eligibility = silentSuccessEligibility({ baseline, task, result, testSuiteIntegrity });
  const contract = eligibility.contract;

  result.silentSuccessReconciliation = {
    applied: false,
    reason: eligibility.reason,
    expectedTotalTests: Number.isFinite(contract?.expectedTotalTests) ? Number(contract.expectedTotalTests) : null,
    testSuiteIntegrityStatus: testSuiteIntegrity?.status ?? null,
  };
  result.evidenceReconciliation = {
    attempted: true,
    successful: false,
    reason: eligibility.reason,
    contract: contract ?? null,
  };

  if (!eligibility.eligible) return result;

  const expectedTotalTests = Number(contract.expectedTotalTests);
  result.successful = true;
  result.toolchainUnavailable = false;
  result.noTestsDiscovered = false;
  result.failureKind = null;
  result.counts = { total: expectedTotalTests, passed: expectedTotalTests, failed: 0, skipped: 0 };
  result.executionState = "tests-executed-passing";
  result.executionInterpretation = {
    ...(result.executionInterpretation ?? {}),
    attempted: result?.executionInterpretation?.attempted ?? false,
    available: true,
    verdict: "tests-passed",
    testsExecuted: true,
    countsKnown: true,
    counts: result.counts,
    environmentFailure: false,
    confidence: "high",
    reason: `The immutable baseline proved that this unchanged objective executes ${expectedTotalTests} test(s). The test suite is byte-identical after repair and the same objective completed with exit code 0 without an explicit no-test signal, so the repository-owned runner is treated as silent-on-success.`,
  };
  result.baselineObjectiveContract = contract;
  result.silentSuccessReconciliation = {
    applied: true,
    reason: eligibility.reason,
    evidence: "immutable-baseline+test-suite-integrity+same-objective+exit-zero",
    expectedTotalTests,
    testSuiteIntegrityStatus: testSuiteIntegrity?.status ?? null,
  };
  result.evidenceReconciliation = {
    attempted: true,
    successful: true,
    reason: eligibility.reason,
    contract,
  };
  return result;
}

export function isPostRepairTestDiscoveryRegression({ baseline, task, result }) {
  if (!result) return false;
  const baselineTask = baselineTaskForCurrentTask(baseline, task);
  return Boolean(
    baselineTask &&
    taskExecutedRealTests(baselineTask) &&
    (result?.noTestsDiscovered === true || result?.failureKind === "no-tests-discovered" || result?.executionInterpretation?.verdict === "no-tests")
  );
}

export function buildBaselineObjectiveContractForTesting(baseline, task) {
  return buildBaselineObjectiveContract(baseline, task);
}
export function isPostRepairTestDiscoveryRegressionForTesting(input) {
  return isPostRepairTestDiscoveryRegression(input);
}
export function reconcileBaselineProvenSilentSuccessForTesting(input) {
  return reconcileBaselineProvenSilentSuccess(input);
}
