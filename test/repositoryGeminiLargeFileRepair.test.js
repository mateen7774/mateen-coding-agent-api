import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";

import { storagePaths } from "../src/config/storagePaths.js";
import { saveRepositoryMetadata } from "../src/services/repositoryMetadataService.js";
import { saveCompletedRepositoryAnalysis } from "../src/services/repositoryAnalysisPersistenceService.js";
import { repairRepositoryFileWithGemini } from "../src/services/repositoryGeminiRepairService.js";

test("large analysed file is repaired through bounded Gemini windows instead of being rejected", async () => {
  const repositoryId = randomUUID();
  const analysisId = randomUUID();
  const issueId = randomUUID();
  const projectRoot = "large-java-project";
  const filePath = "src/LargeService.java";

  const workspaceRoot = path.join(storagePaths.workspaces, repositoryId);
  const projectPath = path.join(workspaceRoot, projectRoot);
  const absoluteFilePath = path.join(projectPath, "src", "LargeService.java");

  const bodyLines = [];
  for (let index = 1; index <= 6500; index += 1) {
    if (index === 3200) {
      bodyLines.push("  public int calculate(int value) { return value / 0; }");
    } else {
      bodyLines.push(`  // filler line ${String(index).padStart(4, "0")} xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`);
    }
  }

  const originalCode = [
    "public class LargeService {",
    ...bodyLines,
    "}",
    "",
  ].join("\n");

  assert.ok(originalCode.length > 100_000);

  await mkdir(path.dirname(absoluteFilePath), { recursive: true });
  await mkdir(storagePaths.metadata, { recursive: true });
  await writeFile(absoluteFilePath, originalCode, "utf8");

  const metadata = {
    schemaVersion: 1,
    repositoryId,
    originalName: "large-java-project.zip",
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
    overall: { totalIssues: 1 },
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
            lineStart: 3201,
            lineEnd: 3201,
            categories: ["bug"],
            primaryCategory: "bug",
            severity: "high",
            title: "Division by zero",
            description: "The method divides by a literal zero.",
            evidence: "public int calculate(int value) { return value / 0; }",
            suggestedFix: "Return the value without division by zero.",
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

  const fakeGeminiRepair = async ({ currentCode, issues, repairMode, repairWindow }) => {
    assert.equal(repairMode, "window");
    assert.ok(currentCode.length < 80_000);
    assert.ok(repairWindow.startLine < 3201);
    assert.ok(repairWindow.endLine > 3201);

    const repairedCode = currentCode.replace(
      "public int calculate(int value) { return value / 0; }",
      "public int calculate(int value) { return value; }",
    );

    return {
      filePath,
      changed: repairedCode !== currentCode,
      repairedCode,
      summary: "Removed literal division by zero.",
      addressedIssueIds: issues.map((issue) => issue.issueId),
      unresolvedIssueIds: [],
      confidence: "high",
      notes: "",
      metrics: {
        executionTimeMs: 1,
        usage: {
          inputTokens: 100,
          outputTokens: 100,
          thinkingTokens: 0,
          totalTokens: 200,
        },
      },
    };
  };

  try {
    const repair = await repairRepositoryFileWithGemini({
      repositoryId,
      analysisId,
      filePath,
      generateRepair: fakeGeminiRepair,
    });

    assert.equal(repair.status, "applied");
    assert.equal(repair.changed, true);
    assert.equal(repair.repairMode, "windowed-large-file");
    assert.equal(repair.repairWindowCount, 1);
    assert.deepEqual(repair.addressedIssueIds, [issueId]);

    const stored = await readFile(absoluteFilePath, "utf8");
    assert.match(stored, /public int calculate\(int value\) \{ return value; \}/);
    assert.doesNotMatch(stored, /return value \/ 0/);
    assert.ok(stored.length > 100_000);
  } finally {
    await rm(path.join(storagePaths.workspaces, repositoryId), {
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
