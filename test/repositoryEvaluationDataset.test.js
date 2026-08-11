import test from "node:test";
import assert from "node:assert/strict";

import {
  buildEvaluationExperimentRecord,
  evaluationExperimentsToCsv,
  summariseEvaluationExperiments,
} from "../src/services/repositoryEvaluationDatasetService.js";

function fixture({
  evaluationId = "eval_1",
  repairAccuracyPercent = 90,
  requested = 10,
  resolved = 9,
  stillDetected = 1,
  totalTokens = 10000,
  analysisMs = 2500,
} = {}) {
  return buildEvaluationExperimentRecord({
    repositoryId: "11111111-1111-4111-8111-111111111111",
    analysisId: "analysis_1",
    evaluationJob: {
      evaluationId,
      afterAnalysisId: "analysis_2",
      status: "completed",
      completedAt: "2026-08-08T12:00:00.000Z",
      executionTimeMs: 4000,
      result: {
        evaluatedAt: "2026-08-08T12:00:00.000Z",
        summary: {
          issuesBefore: 12,
          issuesAfter: 14,
          resolvedOriginalIssues: 11,
          persistentOriginalIssues: 1,
          newlyDetectedAfterReanalysis: 13,
          repairTargetsRequested: requested,
          repairTargetsResolved: resolved,
          repairTargetsStillDetected: stillDetected,
          repairAccuracyPercent,
          appliedRepairOperations: 6,
          changedFileCount: 4,
          beforeAverageFileScore: 95.44,
          afterAverageFileScore: 97.44,
          consistency: {
            allConsistent: true,
          },
        },
      },
    },
    metadata: {
      originalName: "buggy-app.zip",
      uploadedSizeBytes: 12345,
      formattedUploadedSize: "0.01 MB",
      scan: {
        statistics: {
          analysisFileCount: 16,
        },
      },
      projectDetection: {
        projects: [{ type: "node" }],
      },
    },
    persistedAnalysis: {
      result: {
        overall: { health: 95 },
      },
    },
    executionMetrics: {
      summary: {
        uploadMs: 500,
        analysisMs,
        repairOperationsMs: 1000,
        measuredComputeMs: analysisMs + 1500,
        repairOperationCount: 6,
        appliedRepairOperationCount: 6,
        consistency: {
          repairStatusAccountingMatches: true,
        },
      },
    },
    tokenMetrics: {
      total: {
        inputTokens: 8000,
        outputTokens: 1800,
        thinkingTokens: 200,
        totalTokens,
        requestCount: 15,
      },
      computationalUsage: {
        modelRequestCount: 15,
        analysisRequestCount: 9,
        repairRequestCount: 6,
        consistency: {
          requestCountReconciled: true,
          tokenCountReconciled: true,
        },
      },
      efficiency: {
        tokensPerAnalysedFile: 625,
        tokensPerDetectedIssue: 833.33,
        tokensPerAppliedRepair: 1666.67,
      },
    },
  });
}

test("experiment record preserves exact issue and repair accounting", () => {
  const record = fixture();

  assert.equal(record.detection.originalIssueAccountingExact, true);
  assert.equal(record.detection.afterIssueAccountingExact, true);
  assert.equal(record.repairAccuracy.targetAccountingExact, true);
  assert.equal(record.repairAccuracy.successPercent, 90);
  assert.equal(record.scores.scoreDelta, 2);
  assert.equal(record.tokenUsage.totalTokens, 10000);
  assert.equal(record.executionTime.analysisMs, 2500);
});

test("summary uses weighted repair accuracy rather than misleading simple averaging", () => {
  const first = fixture({
    evaluationId: "eval_a",
    requested: 10,
    resolved: 9,
    stillDetected: 1,
    repairAccuracyPercent: 90,
    totalTokens: 10000,
  });
  const second = fixture({
    evaluationId: "eval_b",
    requested: 2,
    resolved: 1,
    stillDetected: 1,
    repairAccuracyPercent: 50,
    totalTokens: 5000,
  });

  const summary = summariseEvaluationExperiments([first, second]);

  assert.equal(summary.experimentCount, 2);
  assert.equal(summary.repairAccuracy.requestedTargets, 12);
  assert.equal(summary.repairAccuracy.resolvedTargets, 10);
  assert.equal(summary.repairAccuracy.weightedSuccessPercent, 83.33);
  assert.equal(summary.repairAccuracy.averagePerExperimentPercent, 70);
  assert.equal(summary.tokenUsage.totalTokens, 15000);
  assert.equal(summary.tokenUsage.averageTokensPerResolvedRepairTarget, 1500);
});

test("CSV export contains dissertation metrics in stable columns", () => {
  const csv = evaluationExperimentsToCsv([fixture()]);

  assert.match(csv, /^experimentId,repositoryId,analysisId,/);
  assert.match(csv, /repairSuccessPercent/);
  assert.match(csv, /totalTokens/);
  assert.match(csv, /modelRequestCount/);
  assert.match(csv, /buggy-app\.zip/);
  assert.match(csv, /,90,/);
});
