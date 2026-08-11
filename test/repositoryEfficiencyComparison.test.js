import test from "node:test";
import assert from "node:assert/strict";
import { buildEfficiencyComparisonRecord, summariseEfficiencyComparisons } from "../src/services/repositoryEfficiencyComparisonService.js";

function result({ tokens, requests, time, issues }) {
  return {
    executionTimeMs: time,
    analysisConcurrency: 2,
    methodology: {},
    overall: {
      filesAnalysed: 2,
      filesFailed: 0,
      totalIssues: issues.length,
      engineeringIssues: issues.length,
      securityIssues: 0,
      usage: {
        inputTokens: Math.floor(tokens * 0.8),
        outputTokens: Math.floor(tokens * 0.2),
        thinkingTokens: 0,
        totalTokens: tokens,
        requestCount: requests,
      },
    },
    files: [
      {
        filePath: "src/a.js",
        issues,
      },
    ],
  };
}

const issueA = {
  filePath: "src/a.js",
  lineStart: 4,
  lineEnd: 4,
  title: "Missing null guard",
  description: "Value may be null before property access.",
  evidence: "value.name",
  primaryCategory: "reliability",
};

const issueB = {
  filePath: "src/a.js",
  lineStart: 10,
  lineEnd: 10,
  title: "Repeated expensive calculation",
  description: "The same expensive operation is repeated in a loop.",
  evidence: "calculateTotal()",
  primaryCategory: "performance",
};

test("buildEfficiencyComparisonRecord calculates controlled reductions and finding retention", () => {
  const record = buildEfficiencyComparisonRecord({
    comparisonId: "11111111-1111-4111-8111-111111111111",
    repositoryId: "22222222-2222-4222-8222-222222222222",
    analysisId: "33333333-3333-4333-8333-333333333333",
    metadata: {
      ownerUserId: "user-1",
      originalName: "sample.zip",
      scan: { analysisFiles: [{}, {}] },
      projectDetection: { primaryProjectType: "Node.js", detectedLanguages: ["javascript"] },
    },
    baselineResult: result({ tokens: 1000, requests: 10, time: 2000, issues: [issueA, issueB] }),
    efficientResult: result({ tokens: 600, requests: 6, time: 1500, issues: [issueA] }),
    runOrder: ["baseline", "efficient"],
    linkedRepairEvidence: { repairSuccessPercent: 90, requestedTargets: 10, resolvedTargets: 9 },
  });

  assert.equal(record.comparison.tokenReductionPercent, 40);
  assert.equal(record.comparison.modelRequestReductionPercent, 40);
  assert.equal(record.comparison.wallClockReductionPercent, 25);
  assert.equal(record.comparison.matchedBaselineFindings, 1);
  assert.equal(record.comparison.findingRetentionPercent, 50);
  assert.equal(record.interpretation.canClaimObservedResourceReduction, true);
  assert.equal(record.controlledDesign.baselineIsGroundTruth, false);
});

test("summariseEfficiencyComparisons aggregates paired resource usage", () => {
  const summary = summariseEfficiencyComparisons([
    {
      baseline: { totalTokens: 1000, modelRequests: 10, executionTimeMs: 2000 },
      efficient: { totalTokens: 600, modelRequests: 6, executionTimeMs: 1500 },
      comparison: { findingRetentionPercent: 95 },
      linkedRepairEvidence: { repairSuccessPercent: 90 },
    },
    {
      baseline: { totalTokens: 2000, modelRequests: 20, executionTimeMs: 3000 },
      efficient: { totalTokens: 1000, modelRequests: 10, executionTimeMs: 2000 },
      comparison: { findingRetentionPercent: 92 },
      linkedRepairEvidence: { repairSuccessPercent: 80 },
    },
  ]);

  assert.equal(summary.comparisonCount, 2);
  assert.equal(summary.resourceUsage.baselineTotalTokens, 3000);
  assert.equal(summary.resourceUsage.efficientTotalTokens, 1600);
  assert.equal(summary.resourceUsage.aggregateTokenReductionPercent, 46.67);
  assert.equal(summary.qualityRetention.comparisonsAtOrAbove90Percent, 2);
  assert.equal(summary.linkedRepairEvidence.averageRepairSuccessPercent, 85);
});
