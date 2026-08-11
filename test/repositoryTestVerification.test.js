import test from "node:test";
import assert from "node:assert/strict";

import {
  compareTestSnapshots,
  parseTestOutput,
  runRepositoryTests,
  applyExecutionInterpretationToTask,
} from "../src/services/repositoryTestVerificationService.js";

test("parses Jest summary", () => {
  const result = parseTestOutput("Tests: 2 failed, 1 skipped, 5 passed, 8 total", 1);
  assert.deepEqual(result, { total: 8, passed: 5, failed: 2, skipped: 1 });
});

test("parses pytest summary", () => {
  const result = parseTestOutput("===== 1 failed, 4 passed, 2 skipped in 0.42s =====", 1);
  assert.deepEqual(result, { total: 7, passed: 4, failed: 1, skipped: 2 });
});

test("parses Maven Surefire summary", () => {
  const result = parseTestOutput("Tests run: 10, Failures: 1, Errors: 2, Skipped: 1", 1);
  assert.deepEqual(result, { total: 10, passed: 6, failed: 3, skipped: 1 });
});

test("marks repaired-and-passing objectively", () => {
  const comparison = compareTestSnapshots(
    { summary: { failedTests: 3, passedTests: 7, allTestsPassed: false } },
    { summary: { failedTests: 0, passedTests: 10, allTestsPassed: true } },
  );
  assert.equal(comparison.status, "repaired-and-passing");
  assert.equal(comparison.objectiveRepairVerified, true);
  assert.equal(comparison.failedTestDelta, -3);
});

test("detects regression objectively", () => {
  const comparison = compareTestSnapshots(
    { summary: { failedTests: 1, passedTests: 9, allTestsPassed: false } },
    { summary: { failedTests: 3, passedTests: 7, allTestsPassed: false } },
  );
  assert.equal(comparison.status, "regression");
  assert.equal(comparison.regressionDetected, true);
});

test("parses Node TAP summary", () => {
  const result = parseTestOutput("# tests 4\n# pass 3\n# fail 1\n# skipped 0", 1);
  assert.deepEqual(result, { total: 4, passed: 3, failed: 1, skipped: 0 });
});


test("parses Node spec-style summary", () => {
  const result = parseTestOutput("ℹ tests 5\nℹ pass 4\nℹ fail 1\nℹ skipped 0", 1);
  assert.deepEqual(result, { total: 5, passed: 4, failed: 1, skipped: 0 });
});

test("rejects post-repair verification when baseline is missing", async () => {
  process.env.RUN_REPOSITORY_TESTS = "true";
  await assert.rejects(
    () => runRepositoryTests({ repositoryId: "missing-baseline-repo", analysisId: "missing-baseline-analysis", stage: "post-repair" }),
    (error) => error?.code === "REPOSITORY_TEST_BASELINE_REQUIRED" && error?.statusCode === 409,
  );
});

test("parses PHPUnit summary", () => {
  const result = parseTestOutput("Tests: 5, Assertions: 7, Failures: 1, Errors: 1, Skipped: 1.", 1);
  assert.deepEqual(result, { total: 5, passed: 2, failed: 2, skipped: 1 });
});

test("parses RSpec summary", () => {
  const result = parseTestOutput("5 examples, 1 failure, 1 pending", 1);
  assert.deepEqual(result, { total: 5, passed: 3, failed: 1, skipped: 1 });
});

test("parses XCTest summary", () => {
  const result = parseTestOutput("Executed 6 tests, with 2 failures (0 unexpected) in 0.123 seconds", 1);
  assert.deepEqual(result, { total: 6, passed: 4, failed: 2, skipped: 0 });
});


test("dynamic AI interpretation treats assertion failures as executed failing tests, not a runner error", () => {
  const task = {
    successful: false,
    toolchainUnavailable: false,
    noTestsDiscovered: false,
    failureKind: "runner-failed",
    counts: { total: null, passed: null, failed: null, skipped: null },
    runnerError: { kind: "runner-failed", message: "process exited 1" },
    commands: [{ command: "python", args: ["-m", "pytest", "-q"], exitCode: 1, timedOut: false }],
    executionEnvironment: "docker",
  };

  const interpreted = applyExecutionInterpretationToTask(task, {
    verdict: "tests-failing",
    testsExecuted: true,
    environmentFailure: false,
    countsKnown: true,
    counts: { total: 6, passed: 1, failed: 5, skipped: 0 },
    confidence: "high",
    failureCategory: "assertion-failures",
    reason: "The test suite executed and five assertions failed.",
    evidenceMappings: [],
  });

  assert.equal(interpreted.successful, true);
  assert.equal(interpreted.failureKind, "test-failures");
  assert.equal(interpreted.runnerError, null);
  assert.deepEqual(interpreted.counts, { total: 6, passed: 1, failed: 5, skipped: 0 });
});

test("dynamic AI interpretation classifies a completed passing run without runner error", () => {
  const task = {
    successful: true,
    toolchainUnavailable: false,
    noTestsDiscovered: false,
    failureKind: null,
    executionState: "process-completed-unclassified",
    counts: { total: 4, passed: 4, failed: 0, skipped: 0 },
    runnerError: null,
    commands: [{ command: "future-runner", args: ["verify"], exitCode: 0, timedOut: false }],
    executionEnvironment: "docker-adaptive",
  };

  const interpreted = applyExecutionInterpretationToTask(task, {
    verdict: "tests-passed",
    testsExecuted: true,
    environmentFailure: false,
    countsKnown: true,
    counts: { total: 4, passed: 4, failed: 0, skipped: 0 },
    confidence: "high",
    failureCategory: "none",
    reason: "All repository tests executed successfully.",
    evidenceMappings: [],
  });

  assert.equal(interpreted.successful, true);
  assert.equal(interpreted.failureKind, null);
  assert.equal(interpreted.executionState, "tests-executed-passing");
  assert.equal(interpreted.runnerError, null);
});

test("dynamic AI interpretation leaves ambiguous executions unclassified instead of guessing runner failure", () => {
  const task = {
    successful: false,
    toolchainUnavailable: false,
    noTestsDiscovered: false,
    failureKind: "outcome-unclassified",
    counts: { total: 3, passed: 2, failed: 1, skipped: 0 },
    runnerError: null,
    commands: [{ command: "future-runner", args: ["verify"], exitCode: 7, timedOut: false }],
    executionEnvironment: "docker-adaptive",
  };

  const interpreted = applyExecutionInterpretationToTask(task, {
    verdict: "unknown",
    testsExecuted: false,
    environmentFailure: false,
    countsKnown: false,
    counts: null,
    confidence: "low",
    failureCategory: "unresolved",
    reason: "The output does not establish whether repository tests executed.",
    evidenceMappings: [],
  });

  assert.equal(interpreted.successful, false);
  assert.equal(interpreted.failureKind, "outcome-unclassified");
  assert.equal(interpreted.executionState, "execution-unclassified");
  assert.equal(interpreted.runnerError, null);
  assert.deepEqual(interpreted.counts, { total: null, passed: null, failed: null, skipped: null });
});
