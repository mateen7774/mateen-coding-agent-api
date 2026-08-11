import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";

import { ensureStorageDirectories, storagePaths } from "../src/config/storagePaths.js";
import { saveRepositoryMetadata } from "../src/services/repositoryMetadataService.js";
import { createRepositoryRepairBaselineSnapshot } from "../src/services/repositoryRepairBaselineSnapshotService.js";
import { getRepositoryTestVerification, runRepositoryTests } from "../src/services/repositoryTestVerificationService.js";

async function cleanup(repositoryId) {
  await rm(path.join(storagePaths.workspaces, repositoryId), { recursive: true, force: true });
  await rm(path.join(storagePaths.metadata, `${repositoryId}.json`), { force: true });
  await rm(path.join(storagePaths.analysis, repositoryId), { recursive: true, force: true });
  await rm(path.join(process.cwd(), "storage", "analysis", "test-verification", repositoryId), { recursive: true, force: true });
}

test("post-repair validation automatically reconstructs a missing baseline from the immutable original snapshot", async () => {
  await ensureStorageDirectories();
  const repositoryId = randomUUID();
  const analysisId = `analysis-${randomUUID()}`.replaceAll("-", "").slice(0, 32);
  const repairJobId = `repair-${randomUUID()}`.replaceAll("-", "").slice(0, 32);
  const workspace = path.join(storagePaths.workspaces, repositoryId);

  const previousMode = process.env.REPOSITORY_AI_EXECUTION_MODE;
  const previousRun = process.env.RUN_REPOSITORY_TESTS;
  process.env.REPOSITORY_AI_EXECUTION_MODE = "off";
  process.env.RUN_REPOSITORY_TESTS = "true";

  try {
    await mkdir(path.join(workspace, "test"), { recursive: true });
    await writeFile(path.join(workspace, "package.json"), JSON.stringify({
      name: "baseline-lifecycle-demo",
      type: "module",
      scripts: { test: "node verify.mjs" },
    }), "utf8");
    await writeFile(path.join(workspace, "value.js"), "export const value = 0;\n", "utf8");
    await writeFile(path.join(workspace, "verify.mjs"), `
import { value } from "./value.js";
if (value === 1) {
  console.log("Tests: 0 failed, 1 passed, 1 total");
  process.exit(0);
}
console.log("Tests: 1 failed, 0 passed, 1 total");
process.exit(1);
`, "utf8");

    await saveRepositoryMetadata({
      repositoryId,
      scan: {
        projectRoot: ".",
        primaryProjectType: "nodejs",
        detectedProjectTypes: ["nodejs"],
        statistics: {
          analysisFileCount: 3,
          categoryCounts: { source: 2, test: 0, configuration: 1, documentation: 0, "runtime-log": 0 },
          languageCounts: { javascript: 2 },
        },
        analysisFiles: [
          { path: "package.json", category: "configuration" },
          { path: "value.js", category: "source", language: "javascript" },
          { path: "verify.mjs", category: "source", language: "javascript" },
        ],
      },
      projectDetection: {
        primaryProjectType: "nodejs",
        detectedProjectTypes: ["nodejs"],
        detectedLanguages: ["javascript"],
        packageProjects: [{ path: ".", packageManager: "npm", availableScripts: ["test"] }],
        analysisMode: "specialised",
      },
    });

    await createRepositoryRepairBaselineSnapshot({ repositoryId, analysisId, repairJobId });

    // Simulate a repair completing before the background baseline persisted.
    await writeFile(path.join(workspace, "value.js"), "export const value = 1;\n", "utf8");
    const before = await getRepositoryTestVerification({ repositoryId, analysisId });
    assert.equal(before.baseline, null);

    const result = await runRepositoryTests({ repositoryId, analysisId, stage: "post-repair" });
    assert.ok(result.baseline, "baseline should be recovered automatically");
    assert.ok(result.postRepair, "post-repair evidence should continue automatically");
    assert.match(result.baseline.tasks[0].stdout, /1 failed/);
    assert.match(result.postRepair.tasks[0].stdout, /0 failed/);
    assert.notEqual(result.baseline.tasks[0].cwd, result.postRepair.tasks[0].cwd);
  } finally {
    if (previousMode === undefined) delete process.env.REPOSITORY_AI_EXECUTION_MODE;
    else process.env.REPOSITORY_AI_EXECUTION_MODE = previousMode;
    if (previousRun === undefined) delete process.env.RUN_REPOSITORY_TESTS;
    else process.env.RUN_REPOSITORY_TESTS = previousRun;
    await cleanup(repositoryId);
  }
});
