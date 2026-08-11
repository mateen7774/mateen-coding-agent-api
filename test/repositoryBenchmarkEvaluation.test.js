import test from "node:test";
import assert from "node:assert/strict";

import {
  buildGroundTruthBenchmarkMetrics,
  summariseBenchmarkEvaluations,
  validateGroundTruthPayload,
} from "../src/services/repositoryBenchmarkEvaluationService.js";

function aiIssue({ issueId, filePath, category, lineStart, title, evidence }) {
  return {
    issueId,
    filePath,
    primaryCategory: category,
    categories: [category],
    lineStart,
    lineEnd: lineStart,
    title,
    description: title,
    evidence,
  };
}

test("ground truth validation normalises known issues", () => {
  const result = validateGroundTruthPayload({
    benchmarkName: "demo",
    knownIssues: [{ id: "B1", filePath: "src\\a.js", category: "correctness", lineStart: 4, title: "Wrong total", evidence: "return total + 1" }],
  });
  assert.equal(result.knownIssues[0].filePath, "src/a.js");
  assert.equal(result.knownIssues[0].issueId, "B1");
});

test("benchmark calculates precision recall F1 and known repair success", () => {
  const groundTruth = validateGroundTruthPayload({
    benchmarkName: "demo",
    knownIssues: [
      { id: "B1", filePath: "src/a.js", category: "correctness", lineStart: 4, title: "Wrong total", evidence: "return total + 1" },
      { id: "B2", filePath: "src/b.js", category: "authorization", lineStart: 8, title: "Missing role check", evidence: "deleteUser(id)" },
    ],
  });

  const analysisResult = {
    files: [
      { filePath: "src/a.js", issues: [aiIssue({ issueId: "AI1", filePath: "src/a.js", category: "correctness", lineStart: 4, title: "Incorrect total", evidence: "return total + 1" })] },
      { filePath: "src/b.js", issues: [aiIssue({ issueId: "AI2", filePath: "src/b.js", category: "authorization", lineStart: 8, title: "Missing role check", evidence: "deleteUser(id)" })] },
      { filePath: "src/c.js", issues: [aiIssue({ issueId: "FP", filePath: "src/c.js", category: "performance", lineStart: 3, title: "Minor loop", evidence: "for (...)" })] },
    ],
  };

  const metrics = buildGroundTruthBenchmarkMetrics({
    groundTruth,
    analysisResult,
    repairAccuracyResult: {
      repairTargets: {
        resolvedIssueIds: ["AI1"],
        stillDetectedIssueIds: ["AI2"],
      },
    },
    testVerification: {
      comparison: { status: "repaired-and-passing", objectiveRepairVerified: true, regressionDetected: false },
    },
  });

  assert.equal(metrics.detection.truePositives, 2);
  assert.equal(metrics.detection.falsePositives, 1);
  assert.equal(metrics.detection.falseNegatives, 0);
  assert.equal(metrics.detection.precisionPercent, 66.67);
  assert.equal(metrics.detection.recallPercent, 100);
  assert.equal(metrics.detection.f1Percent, 80);
  assert.equal(metrics.repair.attemptedKnownRepairs, 2);
  assert.equal(metrics.repair.successfullyRepairedKnownIssues, 1);
  assert.equal(metrics.repair.knownRepairSuccessPercent, 50);
  assert.equal(metrics.tests.objectiveRepairVerified, true);
});

test("benchmark aggregate uses weighted counts", () => {
  const summary = summariseBenchmarkEvaluations([
    { detection: { truePositives: 8, falsePositives: 2, falseNegatives: 2 }, repair: { attemptedKnownRepairs: 5, successfullyRepairedKnownIssues: 4 }, tests: { objectiveRepairVerified: true }, efficiency: { totalTokens: 1000 } },
    { detection: { truePositives: 2, falsePositives: 3, falseNegatives: 0 }, repair: { attemptedKnownRepairs: 2, successfullyRepairedKnownIssues: 1 }, tests: { regressionDetected: true }, efficiency: { totalTokens: 500 } },
  ]);
  assert.equal(summary.detection.truePositives, 10);
  assert.equal(summary.detection.falsePositives, 5);
  assert.equal(summary.detection.falseNegatives, 2);
  assert.equal(summary.detection.weightedPrecisionPercent, 66.67);
  assert.equal(summary.detection.weightedRecallPercent, 83.33);
  assert.equal(summary.repair.weightedKnownRepairSuccessPercent, 71.43);
  assert.equal(summary.objectiveTests.verifiedRepairCount, 1);
  assert.equal(summary.objectiveTests.regressionCount, 1);
});
