import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";

import { storagePaths } from "../src/config/storagePaths.js";
import { saveRepositoryMetadata } from "../src/services/repositoryMetadataService.js";
import { saveCompletedRepositoryAnalysis } from "../src/services/repositoryAnalysisPersistenceService.js";
import { repairRepositoryFileWithGemini } from "../src/services/repositoryGeminiRepairService.js";
import {
  getRepairedRepositoryFileDownload,
  getRepairedRepositoryDownload,
} from "../src/services/repositoryRepairDownloadService.js";

test("fresh Gemini file repair applies validated complete-file output and enables file/ZIP download", async () => {
  const repositoryId = randomUUID();
  const analysisId = randomUUID();
  const issueId = randomUUID();
  const projectRoot = "sample-project";
  const filePath = "src/App.java";

  const workspaceRoot = path.join(storagePaths.workspaces, repositoryId);
  const projectPath = path.join(workspaceRoot, projectRoot);
  const absoluteFilePath = path.join(projectPath, "src", "App.java");

  const originalCode = [
    "public class App {",
    "  public static int divide(int a, int b) {",
    "    return a / b;",
    "  }",
    "}",
    "",
  ].join("\n");

  const repairedCode = [
    "public class App {",
    "  public static int divide(int a, int b) {",
    "    if (b == 0) {",
    "      throw new IllegalArgumentException(\"b must not be zero\");",
    "    }",
    "    return a / b;",
    "  }",
    "}",
    "",
  ].join("\n");

  await mkdir(path.dirname(absoluteFilePath), { recursive: true });
  await mkdir(storagePaths.metadata, { recursive: true });
  await writeFile(absoluteFilePath, originalCode, "utf8");

  const metadata = {
    schemaVersion: 1,
    repositoryId,
    originalName: "sample-project.zip",
    scan: {
      projectRoot,
      analysisFiles: [
        {
          path: filePath,
          category: "source",
          language: "java",
          sizeBytes: Buffer.byteLength(originalCode),
        },
      ],
    },
    projectDetection: {
      primaryProjectType: "java",
      detectedProjectTypes: ["java"],
      detectedLanguages: ["java"],
    },
  };

  const analysisResult = {
    status: "completed",
    repositoryId,
    overall: {
      totalIssues: 1,
    },
    files: [
      {
        filePath,
        category: "source",
        language: "java",
        issueCount: 1,
        issues: [
          {
            issueId,
            filePath,
            lineStart: 2,
            lineEnd: 4,
            categories: ["reliability"],
            primaryCategory: "reliability",
            severity: "high",
            title: "Division by zero is not handled",
            description: "The method can throw an uncontrolled ArithmeticException.",
            evidence: "return a / b;",
            suggestedFix: "Validate b before division.",
          },
        ],
      },
    ],
    failures: [],
  };

  await saveRepositoryMetadata(metadata);
  await saveCompletedRepositoryAnalysis({
    repositoryId,
    analysisId,
    result: analysisResult,
  });

  const fakeGeminiRepair = async ({ filePath: requestedFilePath, issues }) => ({
    filePath: requestedFilePath,
    changed: true,
    repairedCode,
    summary: "Added explicit zero divisor validation.",
    addressedIssueIds: issues.map((issue) => issue.issueId),
    unresolvedIssueIds: [],
    confidence: "high",
    notes: "",
    metrics: {
      executionTimeMs: 1,
      usage: {
        inputTokens: 10,
        outputTokens: 10,
        thinkingTokens: 0,
        totalTokens: 20,
      },
    },
  });

  try {
    const repair = await repairRepositoryFileWithGemini({
      repositoryId,
      analysisId,
      filePath,
      generateRepair: fakeGeminiRepair,
    });

    assert.equal(repair.status, "applied");
    assert.equal(repair.changed, true);
    assert.deepEqual(repair.addressedIssueIds, [issueId]);
    assert.equal(await readFile(absoluteFilePath, "utf8"), repairedCode);

    const fileDownload = await getRepairedRepositoryFileDownload({
      repositoryId,
      analysisId,
      filePath,
    });

    assert.equal(fileDownload.absolutePath, absoluteFilePath);
    assert.equal(fileDownload.downloadName, "App.java");

    const repositoryDownload = await getRepairedRepositoryDownload({
      repositoryId,
      analysisId,
    });

    assert.equal(repositoryDownload.downloadName, "sample-project-repaired.zip");
    assert.equal(repositoryDownload.fileCount, 1);
    assert.ok(repositoryDownload.sizeBytes > 0);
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
    await rm(path.resolve(process.cwd(), "storage", "backups", repositoryId), {
      recursive: true,
      force: true,
    });
    await rm(path.join(storagePaths.metadata, `${repositoryId}.json`), {
      force: true,
    });
  }
});
