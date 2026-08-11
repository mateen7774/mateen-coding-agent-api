import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";

import {
  saveCompletedRepositoryAnalysis,
} from "../src/services/repositoryAnalysisPersistenceService.js";
import {
  getRepositoryTokenUsageMetrics,
} from "../src/services/repositoryTokenUsageMetricsService.js";

const storageRoot = path.resolve(process.cwd(), "storage");

test("token metrics aggregate analysis and repair Gemini usage", async () => {
  const repositoryId = randomUUID();
  const analysisId = randomUUID();

  try {
    await saveCompletedRepositoryAnalysis({
      repositoryId,
      analysisId,
      result: {
        status: "completed",
        repositoryId,
        overall: {
          filesAnalysed: 2,
          totalIssues: 4,
          usage: {
            inputTokens: 1500,
            outputTokens: 500,
            thinkingTokens: 100,
            totalTokens: 2100,
            requestCount: 3,
          },
        },
        files: [
          {
            filePath: "src/a.js",
            language: "javascript",
            chunkCount: 1,
            issueCount: 3,
            engineeringIssueCount: 2,
            securityIssueCount: 1,
            internalMetrics: {
              engineering: {
                usage: {
                  inputTokens: 500,
                  outputTokens: 150,
                  thinkingTokens: 25,
                  totalTokens: 675,
                  requestCount: 1,
                },
              },
              security: {
                usage: {
                  inputTokens: 400,
                  outputTokens: 150,
                  thinkingTokens: 25,
                  totalTokens: 575,
                  requestCount: 1,
                },
              },
              totalUsage: {
                inputTokens: 900,
                outputTokens: 300,
                thinkingTokens: 50,
                totalTokens: 1250,
                requestCount: 2,
              },
            },
          },
          {
            filePath: "src/b.py",
            language: "python",
            chunkCount: 1,
            issueCount: 1,
            engineeringIssueCount: 1,
            securityIssueCount: 0,
            analysisRoute: "engineering",
            internalMetrics: {
              engineering: {
                usage: {
                  inputTokens: 600,
                  outputTokens: 200,
                  thinkingTokens: 50,
                  totalTokens: 850,
                  requestCount: 1,
                },
              },
              security: {
                skipped: true,
                usage: {
                  inputTokens: 0,
                  outputTokens: 0,
                  thinkingTokens: 0,
                  totalTokens: 0,
                  requestCount: 0,
                },
              },
              totalUsage: {
                inputTokens: 600,
                outputTokens: 200,
                thinkingTokens: 50,
                totalTokens: 850,
                requestCount: 1,
              },
            },
          },
        ],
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
        repairEngine: "fresh-gemini-windowed-large-file",
        repairScope: "file",
        filePath: "src/a.js",
        status: "applied",
        changed: true,
        requestedIssueIds: ["1", "2"],
        addressedIssueIds: ["1", "2"],
        unresolvedIssueIds: [],
        repairWindows: [
          { startLine: 10, endLine: 30 },
          { startLine: 60, endLine: 80 },
        ],
        metrics: {
          usage: {
            inputTokens: 300,
            outputTokens: 100,
            thinkingTokens: 20,
            totalTokens: 420,
            requestCount: 2,
          },
        },
        createdAt: "2026-08-08T12:00:00.000Z",
      }),
      "utf8",
    );

    const metrics = await getRepositoryTokenUsageMetrics({
      repositoryId,
      analysisId,
    });

    assert.equal(metrics.analysis.total.totalTokens, 2100);
    assert.equal(metrics.analysis.total.requestCount, 3);
    assert.equal(metrics.analysis.engineering.totalTokens, 1525);
    assert.equal(metrics.analysis.security.totalTokens, 575);
    assert.equal(metrics.repairs.total.totalTokens, 420);
    assert.equal(metrics.repairs.total.requestCount, 2);
    assert.equal(metrics.total.totalTokens, 2520);
    assert.equal(metrics.total.requestCount, 5);
    assert.equal(metrics.computationalUsage.modelRequestCount, 5);
    assert.equal(metrics.computationalUsage.repairOperationCount, 1);
    assert.equal(metrics.computationalUsage.appliedRepairOperationCount, 1);
    assert.equal(metrics.computationalUsage.changedRepairOperationCount, 1);
    assert.equal(metrics.computationalUsage.consistency.requestCountReconciled, true);
    assert.equal(metrics.computationalUsage.consistency.tokenCountReconciled, true);
    assert.equal(metrics.efficiency.tokensPerAnalysedFile, 1260);
    assert.equal(metrics.efficiency.totalTokensPerAnalysedFile, 1260);
    assert.equal(metrics.efficiency.analysisTokensPerAnalysedFile, 1050);
    assert.equal(metrics.efficiency.tokensPerDetectedIssue, 630);
    assert.equal(metrics.efficiency.tokensPerAppliedRepair, 420);
  } finally {
    await rm(path.join(storageRoot, "analysis", "results", repositoryId), {
      recursive: true,
      force: true,
    });
    await rm(path.join(storageRoot, "analysis", "repairs", repositoryId), {
      recursive: true,
      force: true,
    });
  }
});
