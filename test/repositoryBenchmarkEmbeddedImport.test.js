import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";

import { ensureStorageDirectories, storagePaths } from "../src/config/storagePaths.js";
import { saveRepositoryMetadata } from "../src/services/repositoryMetadataService.js";
import { importEmbeddedBenchmarkGroundTruth } from "../src/services/repositoryBenchmarkEvaluationService.js";

async function cleanup(repositoryId) {
  await rm(path.join(storagePaths.workspaces, repositoryId), { recursive: true, force: true });
  await rm(path.join(storagePaths.metadata, `${repositoryId}.json`), { force: true });
  await rm(path.join(process.cwd(), "storage", "evaluation", "ground-truth", repositoryId), { recursive: true, force: true });
}

test("imports embedded benchmark manifest through wrapper directory", async () => {
  await ensureStorageDirectories();
  const repositoryId = randomUUID();
  const analysisId = randomUUID();
  const repositoryRoot = path.join(storagePaths.workspaces, repositoryId, "wrapper", "project");

  try {
    await mkdir(repositoryRoot, { recursive: true });
    await writeFile(
      path.join(repositoryRoot, ".ai-agent-benchmark.json"),
      JSON.stringify({
        benchmarkName: "Five issue benchmark",
        knownIssues: Array.from({ length: 5 }, (_, index) => ({
          id: `BUG-${index + 1}`,
          filePath: "src/example.js",
          category: "correctness",
          lineStart: index + 1,
          title: `Known bug ${index + 1}`,
          evidence: `anchor-${index + 1}`,
        })),
      }),
      "utf8",
    );

    await saveRepositoryMetadata({
      repositoryId,
      scan: {
        projectRoot: "wrapper/project",
        analysisFiles: [{ path: "src/example.js" }],
        detectedProjectTypes: ["nodejs"],
      },
    });

    const groundTruth = await importEmbeddedBenchmarkGroundTruth({ repositoryId, analysisId });
    assert.equal(groundTruth.knownIssues.length, 5);
    assert.equal(groundTruth.source, "embedded");
    assert.equal(groundTruth.embeddedManifestPath, "wrapper/project/.ai-agent-benchmark.json");
  } finally {
    await cleanup(repositoryId);
  }
});
