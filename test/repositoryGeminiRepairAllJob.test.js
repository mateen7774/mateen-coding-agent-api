import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";

import { storagePaths } from "../src/config/storagePaths.js";
import { saveRepositoryMetadata } from "../src/services/repositoryMetadataService.js";
import { saveCompletedRepositoryAnalysis } from "../src/services/repositoryAnalysisPersistenceService.js";
import {
  startRepositoryGeminiRepairJob,
  getRepositoryGeminiRepairJob,
} from "../src/services/repositoryGeminiRepairJobService.js";

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

test("repository-wide repair job repairs each programming file and exposes repaired ZIP URL", async () => {
  const repositoryId = randomUUID();
  const analysisId = randomUUID();
  const projectRoot = "wrapper-project";

  const files = [
    {
      filePath: "src/A.java",
      issueId: randomUUID(),
      original: "public class A { int value() { return 1; } }\n",
      repaired: "public class A { int value() { return 2; } }\n",
    },
    {
      filePath: "src/B.java",
      issueId: randomUUID(),
      original: "public class B { boolean ok() { return false; } }\n",
      repaired: "public class B { boolean ok() { return true; } }\n",
    },
  ];

  const workspaceRoot = path.join(storagePaths.workspaces, repositoryId);
  const projectPath = path.join(workspaceRoot, projectRoot);

  await mkdir(storagePaths.metadata, { recursive: true });

  for (const file of files) {
    const absolutePath = path.join(projectPath, ...file.filePath.split("/"));
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, file.original, "utf8");
  }

  await saveRepositoryMetadata({
    schemaVersion: 1,
    repositoryId,
    originalName: "wrapper-project.zip",
    scan: {
      projectRoot,
      analysisFiles: files.map((file) => ({
        path: file.filePath,
        category: "source",
        language: "java",
        sizeBytes: Buffer.byteLength(file.original),
      })),
    },
    projectDetection: {
      primaryProjectType: "java",
      detectedProjectTypes: ["java"],
      detectedLanguages: ["java"],
    },
  });

  await saveCompletedRepositoryAnalysis({
    repositoryId,
    analysisId,
    result: {
      status: "completed",
      repositoryId,
      overall: { totalIssues: 2 },
      files: files.map((file) => ({
        filePath: file.filePath,
        category: "source",
        language: "java",
        issueCount: 1,
        issues: [
          {
            issueId: file.issueId,
            filePath: file.filePath,
            lineStart: 1,
            lineEnd: 1,
            categories: ["bug"],
            primaryCategory: "bug",
            severity: "medium",
            title: "Test issue",
            description: "Synthetic issue for repair job test.",
            evidence: file.original.trim(),
            suggestedFix: "Use repaired implementation.",
          },
        ],
      })),
      failures: [],
    },
  });

  const fakeGeminiRepair = async ({ filePath, issues }) => {
    const target = files.find((file) => file.filePath === filePath);
    return {
      filePath,
      changed: true,
      repairedCode: target.repaired,
      summary: `Repaired ${filePath}`,
      addressedIssueIds: issues.map((issue) => issue.issueId),
      unresolvedIssueIds: [],
      confidence: "high",
      notes: "",
      metrics: {
        executionTimeMs: 1,
        usage: {
          inputTokens: 5,
          outputTokens: 5,
          thinkingTokens: 0,
          totalTokens: 10,
        },
      },
    };
  };

  try {
    const started = await startRepositoryGeminiRepairJob({
      repositoryId,
      analysisId,
      generateRepair: fakeGeminiRepair,
    });

    assert.equal(started.status, "queued");
    assert.match(started.statusUrl, /repair\/all\/status/);

    let job = started;

    for (let attempt = 0; attempt < 100; attempt += 1) {
      job = await getRepositoryGeminiRepairJob({
        repositoryId,
        analysisId,
        repairJobId: started.repairJobId,
      });

      if (job.status === "completed" || job.status === "failed") break;
      await sleep(10);
    }

    assert.equal(job.status, "completed");
    assert.equal(job.result.changedFileCount, 2);
    assert.equal(job.result.failedFileCount, 0);
    assert.deepEqual(job.result.failedRepairs, []);
    assert.equal(job.result.addressedIssueCount, 2);
    assert.match(job.result.downloadUrl, /\/download$/);

    for (const file of files) {
      const absolutePath = path.join(projectPath, ...file.filePath.split("/"));
      assert.equal(await readFile(absolutePath, "utf8"), file.repaired);
    }
  } finally {
    await rm(path.join(storagePaths.workspaces, repositoryId), {
      recursive: true,
      force: true,
    });
    await rm(path.join(storagePaths.outputs, repositoryId), {
      recursive: true,
      force: true,
    });
    await rm(path.join(storagePaths.analysis, "results", repositoryId), {
      recursive: true,
      force: true,
    });
    await rm(path.join(storagePaths.analysis, "repairs", repositoryId), {
      recursive: true,
      force: true,
    });
    await rm(path.join(storagePaths.analysis, "repair-jobs", repositoryId), {
      recursive: true,
      force: true,
    });
    await rm(path.resolve(process.cwd(), "storage", "backups", repositoryId), {
      recursive: true,
      force: true,
    });
    await rm(path.join(storagePaths.metadata, `${repositoryId}.json`), {
      force: true,
    });
  }
});
