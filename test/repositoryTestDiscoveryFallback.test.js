import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";

import { ensureStorageDirectories, storagePaths } from "../src/config/storagePaths.js";
import { saveRepositoryMetadata } from "../src/services/repositoryMetadataService.js";
import { runRepositoryTests } from "../src/services/repositoryTestVerificationService.js";

async function cleanup(repositoryId) {
  await rm(path.join(storagePaths.workspaces, repositoryId), { recursive: true, force: true });
  await rm(path.join(storagePaths.metadata, `${repositoryId}.json`), { force: true });
  await rm(path.join(process.cwd(), "storage", "evaluation", "test-verification", repositoryId), { recursive: true, force: true });
}

test("detects package.json test script even when projectDetection is absent", async () => {
  await ensureStorageDirectories();
  process.env.RUN_REPOSITORY_TESTS = "true";
  const originalExecutionMode = process.env.REPOSITORY_AI_EXECUTION_MODE;
  // This test intentionally covers deterministic compatibility discovery.
  process.env.REPOSITORY_AI_EXECUTION_MODE = "fallback";

  const repositoryId = randomUUID();
  const analysisId = randomUUID();
  const repositoryRoot = path.join(storagePaths.workspaces, repositoryId, "project");

  try {
    await mkdir(path.join(repositoryRoot, "test"), { recursive: true });
    await writeFile(
      path.join(repositoryRoot, "package.json"),
      JSON.stringify({ name: "fallback-test", private: true, type: "module", scripts: { test: "node --test" } }),
      "utf8",
    );
    await writeFile(path.join(repositoryRoot, "math.js"), "export const add = (a, b) => a + b;\n", "utf8");
    await writeFile(
      path.join(repositoryRoot, "test", "math.test.js"),
      "import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from '../math.js'; test('add', () => assert.equal(add(2,3), 5));\n",
      "utf8",
    );

    await saveRepositoryMetadata({
      repositoryId,
      scan: {
        projectRoot: "project",
        detectedProjectTypes: [],
        analysisFiles: [
          { path: "package.json" },
          { path: "math.js" },
          { path: "test/math.test.js" },
        ],
      },
    });

    const result = await runRepositoryTests({ repositoryId, analysisId, stage: "baseline" });
    assert.equal(result.baseline.dependencyPreparation.status, "ready");
    assert.equal(result.baseline.dependencyPreparation.summary.projectCount, 1);
    assert.equal(result.baseline.dependencyPreparation.summary.readyProjectCount, 1);
    assert.equal(result.baseline.summary.runnerCount, 1);
    // Dynamic-only test outcome classification is intentionally unavailable
    // in this unit test because no Gemini key is configured. Discovery and
    // command construction are still verified without inventing a verdict.
    assert.equal(result.baseline.summary.successfulRunnerCount, 0);
    assert.equal(result.baseline.summary.unclassifiedRunnerCount, 1);
    assert.equal(result.baseline.tasks[0].id, "node:.");
    assert.equal(result.baseline.tasks[0].commands[0].command, "npm");
    assert.deepEqual(result.baseline.tasks[0].commands[0].args, ["test"]);
  } finally {
    if (originalExecutionMode === undefined) delete process.env.REPOSITORY_AI_EXECUTION_MODE;
    else process.env.REPOSITORY_AI_EXECUTION_MODE = originalExecutionMode;
    await cleanup(repositoryId);
  }
});
