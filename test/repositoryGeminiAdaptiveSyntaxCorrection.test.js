import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";

import { storagePaths } from "../src/config/storagePaths.js";
import { saveRepositoryMetadata } from "../src/services/repositoryMetadataService.js";
import { saveCompletedRepositoryAnalysis } from "../src/services/repositoryAnalysisPersistenceService.js";
import { repairRepositoryFileWithGemini } from "../src/services/repositoryGeminiRepairService.js";

function metrics() {
  return {
    usage: {
      inputTokens: 1,
      outputTokens: 1,
      thinkingTokens: 0,
      totalTokens: 2,
      requestCount: 1,
    },
  };
}

test("windowed repair gets one validator-feedback self-correction before an invalid Java candidate can be written", async () => {
  const repositoryId = randomUUID();
  const analysisId = randomUUID();
  const issueId = randomUUID();
  const projectRoot = "adaptive-java";
  const filePath = "src/App.java";
  const absoluteFilePath = path.join(
    storagePaths.workspaces,
    repositoryId,
    projectRoot,
    filePath,
  );

  const originalCode = [
    "public class App {",
    "  public static int divide(int a, int b) {",
    "    return a / b;",
    "  }",
    "}",
    "",
  ].join("\n");

  await mkdir(path.dirname(absoluteFilePath), { recursive: true });
  await mkdir(storagePaths.metadata, { recursive: true });
  await writeFile(absoluteFilePath, originalCode, "utf8");

  await saveRepositoryMetadata({
    schemaVersion: 1,
    repositoryId,
    originalName: "adaptive-java.zip",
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
  });

  await saveCompletedRepositoryAnalysis({
    repositoryId,
    analysisId,
    result: {
      status: "completed",
      repositoryId,
      files: [
        {
          filePath,
          category: "source",
          language: "java",
          issues: [
            {
              issueId,
              filePath,
              lineStart: 2,
              lineEnd: 4,
              categories: ["reliability"],
              primaryCategory: "reliability",
              severity: "high",
              title: "Division by zero",
              description: "The divisor is not validated.",
              evidence: "return a / b;",
              suggestedFix: "Validate b before division.",
            },
          ],
        },
      ],
    },
  });

  const calls = [];
  const fakeGeminiRepair = async ({
    filePath: requestedFilePath,
    currentCode,
    issues,
    repairMode = "complete-file",
    repairFeedback = null,
  }) => {
    calls.push({ repairMode, repairFeedback });

    const issueIds = issues.map((issue) => issue.issueId);

    if (repairMode === "complete-file") {
      return {
        filePath: requestedFilePath,
        changed: true,
        repairedCode: `${currentCode}}\n`,
        summary: "Simulated malformed complete-file repair.",
        addressedIssueIds: issueIds,
        unresolvedIssueIds: [],
        confidence: "high",
        notes: "",
        metrics: metrics(),
      };
    }

    if (repairMode === "window") {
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
        repairedCode: `${repairedWindow}\n}`,
        summary: "Simulated malformed window repair.",
        addressedIssueIds: issueIds,
        unresolvedIssueIds: [],
        confidence: "high",
        notes: "",
        metrics: metrics(),
      };
    }

    assert.equal(repairMode, "validation-correction");
    assert.equal(repairFeedback?.code, "GEMINI_REPAIR_STRUCTURE_INVALID");

    const lastBrace = currentCode.lastIndexOf("}");
    const corrected = `${currentCode.slice(0, lastBrace)}${currentCode.slice(lastBrace + 1)}`;

    return {
      filePath: requestedFilePath,
      changed: true,
      repairedCode: corrected,
      summary: "Removed only the validator-reported extra closing brace.",
      addressedIssueIds: issueIds,
      unresolvedIssueIds: [],
      confidence: "high",
      notes: "",
      metrics: metrics(),
    };
  };

  try {
    const result = await repairRepositoryFileWithGemini({
      repositoryId,
      analysisId,
      filePath,
      generateRepair: fakeGeminiRepair,
    });

    assert.equal(result.status, "applied");
    assert.equal(result.changed, true);
    assert.equal(result.repairMode, "windowed-large-file");
    assert.equal(result.validation?.selfCorrection?.attempted, true);
    assert.equal(result.validation?.selfCorrection?.succeeded, true);
    assert.deepEqual(
      calls.map((call) => call.repairMode),
      ["complete-file", "window", "validation-correction"],
    );
    assert.equal(result.metrics.usage.requestCount, 3);

    const stored = await readFile(absoluteFilePath, "utf8");
    assert.match(stored, /b must not be zero/);
    assert.doesNotMatch(stored, /\}\s*\}\s*\}\s*$/);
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
