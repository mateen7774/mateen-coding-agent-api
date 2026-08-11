import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";

import { storagePaths } from "../src/config/storagePaths.js";
import { saveRepositoryMetadata } from "../src/services/repositoryMetadataService.js";
import { saveCompletedRepositoryAnalysis } from "../src/services/repositoryAnalysisPersistenceService.js";
import { repairRepositoryFileWithGemini } from "../src/services/repositoryGeminiRepairService.js";

test("incomplete complete-file Gemini output automatically retries targeted window repair", async () => {
  const repositoryId = randomUUID();
  const analysisId = randomUUID();
  const issueId = randomUUID();
  const projectRoot = "fallback-project";
  const filePath = "src/Calculator.java";
  const workspaceRoot = path.join(storagePaths.workspaces, repositoryId);
  const absoluteFilePath = path.join(workspaceRoot, projectRoot, "src", "Calculator.java");

  const filler = Array.from({ length: 80 }, (_, index) => `  // filler ${index + 1}`).join("\n");
  const originalCode = [
    "public class Calculator {",
    filler,
    "  public static int divide(int a, int b) {",
    "    return a / b;",
    "  }",
    "}",
    "",
  ].join("\n");

  await mkdir(path.dirname(absoluteFilePath), { recursive: true });
  await mkdir(storagePaths.metadata, { recursive: true });
  await writeFile(absoluteFilePath, originalCode, "utf8");

  const issueLineStart = 82;
  const issueLineEnd = 84;

  const metadata = {
    schemaVersion: 1,
    repositoryId,
    originalName: "fallback-project.zip",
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
            lineStart: issueLineStart,
            lineEnd: issueLineEnd,
            categories: ["reliability"],
            primaryCategory: "reliability",
            severity: "high",
            title: "Division by zero",
            description: "The divisor is not checked.",
            evidence: "return a / b;",
            suggestedFix: "Validate b before division.",
          },
        ],
      },
    ],
  };

  await saveRepositoryMetadata(metadata);
  await saveCompletedRepositoryAnalysis({ repositoryId, analysisId, result: analysisResult });

  let callCount = 0;
  const fakeGeminiRepair = async ({
    filePath: requestedFilePath,
    currentCode,
    issues,
    repairMode = "complete-file",
  }) => {
    callCount += 1;

    if (repairMode !== "window") {
      return {
        filePath: requestedFilePath,
        changed: true,
        repairedCode: "if (b == 0) throw new IllegalArgumentException();",
        summary: "Incomplete snippet from simulated first attempt.",
        addressedIssueIds: issues.map((issue) => issue.issueId),
        unresolvedIssueIds: [],
        confidence: "high",
        notes: "",
        metrics: { usage: { inputTokens: 1, outputTokens: 1, thinkingTokens: 0, totalTokens: 2, requestCount: 1 } },
      };
    }

    const repairedWindow = currentCode.replace(
      "    return a / b;",
      [
        "    if (b == 0) {",
        "      throw new IllegalArgumentException(\"b must not be zero\");",
        "    }",
        "    return a / b;",
      ].join("\n"),
    );

    return {
      filePath: requestedFilePath,
      changed: true,
      repairedCode: repairedWindow,
      summary: "Applied targeted repair after incomplete complete-file response.",
      addressedIssueIds: issues.map((issue) => issue.issueId),
      unresolvedIssueIds: [],
      confidence: "high",
      notes: "",
      metrics: { usage: { inputTokens: 1, outputTokens: 1, thinkingTokens: 0, totalTokens: 2, requestCount: 1 } },
    };
  };

  try {
    const repair = await repairRepositoryFileWithGemini({
      repositoryId,
      analysisId,
      filePath,
      generateRepair: fakeGeminiRepair,
    });

    assert.equal(callCount, 2);
    assert.equal(repair.status, "applied");
    assert.equal(repair.repairMode, "windowed-large-file");
    assert.equal(repair.metrics.usage.totalTokens, 4);
    assert.equal(repair.metrics.usage.requestCount, 2);
    assert.equal(repair.fallbackFrom, "complete-file-magnitude-rejected");

    const stored = await readFile(absoluteFilePath, "utf8");
    assert.match(stored, /b must not be zero/);
    assert.match(stored, /return a \/ b;/);
  } finally {
    await rm(path.join(storagePaths.workspaces, repositoryId), { recursive: true, force: true });
    await rm(path.join(storagePaths.analysis, "results", repositoryId), { recursive: true, force: true });
    await rm(path.join(storagePaths.analysis, "repairs", repositoryId), { recursive: true, force: true });
    await rm(path.resolve(process.cwd(), "storage", "backups", repositoryId), { recursive: true, force: true });
    await rm(path.join(storagePaths.metadata, `${repositoryId}.json`), { force: true });
  }
});
