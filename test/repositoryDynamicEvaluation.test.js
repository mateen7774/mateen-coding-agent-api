import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";

import { storagePaths } from "../src/config/storagePaths.js";
import { saveRepositoryMetadata } from "../src/services/repositoryMetadataService.js";
import { saveCompletedRepositoryAnalysis } from "../src/services/repositoryAnalysisPersistenceService.js";
import {
  buildBenchmarkGroundTruthDraft,
  evaluateBenchmark,
  summariseBenchmarkEvaluations,
} from "../src/services/repositoryBenchmarkEvaluationService.js";

async function cleanup(repositoryId) {
  await rm(path.join(storagePaths.metadata, `${repositoryId}.json`), { force: true });
  await rm(path.join(process.cwd(), "storage", "analysis", "results", repositoryId), { recursive: true, force: true });
  await rm(path.join(process.cwd(), "storage", "evaluation", "ground-truth", repositoryId), { recursive: true, force: true });
}

test("dynamic ground-truth draft is created from current AI findings without auto-saving labels", async () => {
  const repositoryId = randomUUID();
  const analysisId = randomUUID();
  try {
    await saveRepositoryMetadata({ repositoryId, originalName: "arbitrary.zip", scan: { projectRoot: "." } });
    await saveCompletedRepositoryAnalysis({
      repositoryId,
      analysisId,
      result: {
        files: [{
          filePath: "src/a.js",
          issues: [{
            issueId: "AI-1",
            filePath: "src/a.js",
            primaryCategory: "correctness",
            lineStart: 7,
            lineEnd: 7,
            title: "Potential bug",
            description: "Potential bug",
            evidence: "return value + 1",
          }],
        }],
      },
    });

    const draft = await buildBenchmarkGroundTruthDraft({ repositoryId, analysisId });
    assert.equal(draft.source, "ai-review-draft");
    assert.equal(draft.requiresIndependentReview, true);
    assert.equal(draft.knownIssues.length, 1);
    assert.equal(draft.knownIssues[0].filePath, "src/a.js");
  } finally {
    await cleanup(repositoryId);
  }
});

test("objective-only evaluations do not contaminate ground-truth precision/recall aggregates", () => {
  const summary = summariseBenchmarkEvaluations([
    {
      evaluationMode: "ground-truth",
      groundTruth: { available: true },
      detection: { truePositives: 8, falsePositives: 2, falseNegatives: 2 },
      repair: { attemptedKnownRepairs: 5, successfullyRepairedKnownIssues: 4 },
      tests: { objectiveRepairVerified: true },
      efficiency: { totalTokens: 1000 },
    },
    {
      evaluationMode: "objective-only",
      groundTruth: { available: false },
      detection: { truePositives: null, falsePositives: null, falseNegatives: null },
      repair: { attemptedKnownRepairs: 0, successfullyRepairedKnownIssues: 0 },
      tests: { objectiveRepairVerified: true },
      efficiency: { totalTokens: 500 },
    },
  ]);

  assert.equal(summary.benchmarkCount, 2);
  assert.equal(summary.groundTruthBenchmarkCount, 1);
  assert.equal(summary.objectiveOnlyCount, 1);
  assert.equal(summary.detection.weightedPrecisionPercent, 80);
  assert.equal(summary.detection.weightedRecallPercent, 80);
});

test("arbitrary repository can be evaluated without a benchmark manifest", async () => {
  const repositoryId = randomUUID();
  const analysisId = randomUUID();
  try {
    await saveRepositoryMetadata({ repositoryId, originalName: "ordinary-project.zip", scan: { projectRoot: "." } });
    await saveCompletedRepositoryAnalysis({
      repositoryId,
      analysisId,
      result: {
        files: [{
          filePath: "src/a.js",
          issues: [{
            issueId: "AI-1",
            filePath: "src/a.js",
            primaryCategory: "correctness",
            lineStart: 7,
            title: "Potential bug",
          }],
        }],
        summary: {},
      },
    });

    const result = await evaluateBenchmark({ repositoryId, analysisId });
    assert.equal(result.evaluationMode, "objective-only");
    assert.equal(result.groundTruth.available, false);
    assert.equal(result.detection.aiFindingCount, 1);
    assert.equal(result.detection.precisionPercent, null);
    assert.equal(result.detection.falsePositives, null);
  } finally {
    await cleanup(repositoryId);
  }
});
