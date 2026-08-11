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

test("a shell-file repair can be applied without any host shell validator", async () => {
  const repositoryId = randomUUID();
  const analysisId = randomUUID();
  const issueId = randomUUID();
  const projectRoot = "portable-project";
  const filePath = ".github/scripts/update.sh";
  const absoluteFilePath = path.join(
    storagePaths.workspaces,
    repositoryId,
    projectRoot,
    filePath,
  );
  const originalCode = "#!/usr/bin/env bash\necho old\n";

  await mkdir(path.dirname(absoluteFilePath), { recursive: true });
  await mkdir(storagePaths.metadata, { recursive: true });
  await writeFile(absoluteFilePath, originalCode, "utf8");

  await saveRepositoryMetadata({
    schemaVersion: 1,
    repositoryId,
    originalName: "portable-project.zip",
    scan: {
      projectRoot,
      analysisFiles: [
        {
          path: filePath,
          category: "source",
          language: "shell",
          sizeBytes: Buffer.byteLength(originalCode),
        },
      ],
    },
    projectDetection: {
      primaryProjectType: "generic",
      detectedProjectTypes: ["generic"],
      detectedLanguages: ["shell"],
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
          language: "shell",
          issues: [
            {
              issueId,
              filePath,
              lineStart: 2,
              lineEnd: 2,
              categories: ["reliability"],
              primaryCategory: "reliability",
              severity: "low",
              title: "Update message",
              description: "The generated fixture intentionally requires a small source repair.",
              evidence: "echo old",
              suggestedFix: "Replace the stale output text.",
            },
          ],
        },
      ],
    },
  });

  const fakeRepair = async ({ filePath: requestedFilePath, issues }) => ({
    filePath: requestedFilePath,
    changed: true,
    repairedCode: "#!/usr/bin/env bash\necho new\n",
    summary: "Updated the stale output text.",
    addressedIssueIds: issues.map((issue) => issue.issueId),
    unresolvedIssueIds: [],
    confidence: "high",
    notes: "",
    metrics: metrics(),
  });

  try {
    const result = await repairRepositoryFileWithGemini({
      repositoryId,
      analysisId,
      filePath,
      generateRepair: fakeRepair,
    });

    assert.equal(result.status, "applied");
    assert.equal(result.changed, true);
    assert.equal(result.validation?.syntax?.validationMode, "host-independent-prewrite-safety");
    assert.equal(result.validation?.syntax?.objectiveValidationDeferred, true);
    assert.notEqual(result.validation?.syntax?.validator, "bash-n");
    assert.equal(await readFile(absoluteFilePath, "utf8"), "#!/usr/bin/env bash\necho new\n");
  } finally {
    await rm(path.join(storagePaths.workspaces, repositoryId), { recursive: true, force: true });
    await rm(path.join(storagePaths.analysis, "results", repositoryId), { recursive: true, force: true });
    await rm(path.join(storagePaths.analysis, "repairs", repositoryId), { recursive: true, force: true });
    await rm(path.resolve(process.cwd(), "storage", "backups", repositoryId), { recursive: true, force: true });
    await rm(path.join(storagePaths.metadata, `${repositoryId}.json`), { force: true });
  }
});
