import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";

import { ensureStorageDirectories, storagePaths } from "../src/config/storagePaths.js";
import { saveRepositoryMetadata } from "../src/services/repositoryMetadataService.js";
import { runRepositoryTests } from "../src/services/repositoryTestVerificationService.js";

async function cleanup(repositoryId) {
  await rm(path.join(storagePaths.workspaces, repositoryId), { recursive: true, force: true });
  await rm(path.join(storagePaths.metadata, `${repositoryId}.json`), { force: true });
  await rm(path.join(process.cwd(), "storage", "analysis", "dependency-preparation", repositoryId), { recursive: true, force: true });
  await rm(path.join(process.cwd(), "storage", "analysis", "test-verification", repositoryId), { recursive: true, force: true });
}

test("baseline tests automatically prepare a missing Node dependency before execution", async () => {
  await ensureStorageDirectories();
  process.env.RUN_REPOSITORY_TESTS = "true";
  process.env.REPOSITORY_DEPENDENCY_AUTO_PREPARE = "true";
  process.env.REPOSITORY_DEPENDENCY_INSTALLS = "true";
  const previousMode = process.env.REPOSITORY_AI_EXECUTION_MODE;
  // This regression intentionally exercises the retained compatibility path.
  // The production default (`always`) delegates dependency preparation to the
  // unified adaptive execution engine instead of running this legacy pass.
  process.env.REPOSITORY_AI_EXECUTION_MODE = "fallback";

  const repositoryId = randomUUID();
  const analysisId = randomUUID();
  const root = path.join(storagePaths.workspaces, repositoryId, "repo");
  const vendor = path.join(root, "vendor", "localtest");

  try {
    await mkdir(vendor, { recursive: true });
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      name: "auto-prep-test",
      private: true,
      scripts: { test: "localtest" },
      devDependencies: { localtest: "file:./vendor/localtest" },
    }), "utf8");
    await writeFile(path.join(vendor, "package.json"), JSON.stringify({
      name: "localtest",
      version: "1.0.0",
      bin: { localtest: "bin.js" },
    }), "utf8");
    await writeFile(path.join(vendor, "bin.js"), "#!/usr/bin/env node\nconsole.log('# tests 1\\n# pass 1\\n# fail 0\\n# skipped 0');\n", "utf8");
    await chmod(path.join(vendor, "bin.js"), 0o755);

    await saveRepositoryMetadata({
      repositoryId,
      scan: {
        projectRoot: "repo",
        detectedProjectTypes: ["nodejs"],
        analysisFiles: [
          { path: "package.json", category: "configuration" },
          { path: "vendor/localtest/package.json", category: "configuration" },
          { path: "vendor/localtest/bin.js", category: "source" },
        ],
      },
      projectDetection: { detectedProjectTypes: ["nodejs"], packageProjects: [{ path: ".", packageManager: "npm", availableScripts: ["test"] }] },
    });

    const result = await runRepositoryTests({ repositoryId, analysisId, stage: "baseline" });
    assert.equal(result.baseline.dependencyPreparation.status, "ready");
    assert.equal(result.baseline.dependencyPreparation.summary.readyProjectCount >= 1, true);
    // This test deliberately runs without a Gemini API key. Dependency
    // preparation and command execution must still succeed, but the new
    // dynamic-only outcome policy must not invent pass/fail counts using a
    // framework-specific parser when the interpreter is unavailable.
    assert.equal(result.baseline.summary.totalTests, null);
    assert.equal(result.baseline.summary.passedTests, null);
    assert.equal(result.baseline.summary.failedTests, null);
    assert.equal(result.baseline.summary.unclassifiedRunnerCount, 1);
  } finally {
    if (previousMode === undefined) delete process.env.REPOSITORY_AI_EXECUTION_MODE;
    else process.env.REPOSITORY_AI_EXECUTION_MODE = previousMode;
    await cleanup(repositoryId);
  }
});
