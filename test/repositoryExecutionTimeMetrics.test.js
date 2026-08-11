import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";

import {
  saveRepositoryMetadata,
} from "../src/services/repositoryMetadataService.js";
import {
  saveCompletedRepositoryAnalysis,
} from "../src/services/repositoryAnalysisPersistenceService.js";
import {
  getRepositoryExecutionTimeMetrics,
} from "../src/services/repositoryExecutionTimeMetricsService.js";

const storageRoot = path.resolve(process.cwd(), "storage");

test("execution metrics aggregate upload, analysis and repair timings", async () => {
  const repositoryId = randomUUID();
  const analysisId = randomUUID();

  await mkdir(path.join(storageRoot, "metadata"), { recursive: true });

  try {
    await saveRepositoryMetadata({
      schemaVersion: 1,
      repositoryId,
      originalName: "metrics-test.zip",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      metrics: {
        executionTime: {
          startedAt: "2026-08-08T10:00:00.000Z",
          completedAt: "2026-08-08T10:00:00.500Z",
          totalMs: 500,
          phases: {
            zipValidationMs: 10,
            secureExtractionMs: 200,
            repositoryScanMs: 150,
            projectDetectionMs: 100,
            metadataPersistenceMs: 40,
          },
        },
      },
    });

    await saveCompletedRepositoryAnalysis({
      repositoryId,
      analysisId,
      result: {
        status: "completed",
        repositoryId,
        executionTimeMs: 1200,
        metrics: {
          executionTime: {
            startedAt: "2026-08-08T10:01:00.000Z",
            completedAt: "2026-08-08T10:01:01.200Z",
            totalMs: 1200,
            phases: {
              fileSelectionMs: 5,
              fileAnalysisMs: 1100,
              summaryAggregationMs: 25,
              scoringMs: 20,
            },
          },
        },
        files: [
          {
            filePath: "src/a.js",
            language: "javascript",
            issueCount: 2,
            executionTimeMs: 400,
          },
          {
            filePath: "src/b.py",
            language: "python",
            issueCount: 1,
            executionTimeMs: 600,
          },
        ],
        failures: [],
      },
    });

    const repairDirectory = path.join(
      storageRoot,
      "analysis",
      "repairs",
      repositoryId,
      analysisId,
      "file-repairs",
    );
    await mkdir(repairDirectory, { recursive: true });
    await writeFile(
      path.join(repairDirectory, "repair-1.json"),
      JSON.stringify({
        repairId: "repair-1",
        filePath: "src/a.js",
        repairScope: "repository-file",
        repairEngine: "fresh-gemini-targeted",
        status: "applied",
        changed: true,
        executionTimeMs: 300,
        createdAt: "2026-08-08T10:02:00.000Z",
      }),
      "utf8",
    );

    // Historical/partial audit without a timing value must still count as a
    // repair operation. Timing statistics only include timed operations.
    await writeFile(
      path.join(repairDirectory, "repair-2.json"),
      JSON.stringify({
        repairId: "repair-2",
        filePath: "src/b.py",
        repairScope: "repository-file",
        repairEngine: "fresh-gemini-targeted",
        status: "applied",
        changed: true,
        createdAt: "2026-08-08T10:02:01.000Z",
      }),
      "utf8",
    );

    const metrics = await getRepositoryExecutionTimeMetrics({
      repositoryId,
      analysisId,
    });

    assert.equal(metrics.upload.totalMs, 500);
    assert.equal(metrics.analysis.totalMs, 1200);
    assert.equal(metrics.analysis.fileStatistics.count, 2);
    assert.equal(metrics.analysis.fileStatistics.averageMs, 500);
    assert.equal(metrics.repairs.operationCount, 2);
    assert.equal(metrics.repairs.timedOperationCount, 1);
    assert.equal(metrics.repairs.appliedCount, 2);
    assert.equal(metrics.repairs.changedCount, 2);
    assert.equal(metrics.repairs.statistics.totalMs, 300);
    assert.equal(metrics.repairs.consistency.statusAccountingMatches, true);
    assert.equal(metrics.summary.repairOperationCount, 2);
    assert.equal(metrics.summary.measuredComputeMs, 2000);
  } finally {
    await rm(path.join(storageRoot, "metadata", `${repositoryId}.json`), {
      force: true,
    });
    await rm(path.join(storageRoot, "analysis", "results", repositoryId), {
      recursive: true,
      force: true,
    });
    await rm(path.join(storageRoot, "analysis", "repairs", repositoryId), {
      recursive: true,
      force: true,
    });
    await rm(path.join(storageRoot, "analysis", "repair-jobs", repositoryId), {
      recursive: true,
      force: true,
    });
  }
});
