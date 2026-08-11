import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";

import { ensureStorageDirectories, storagePaths } from "../src/config/storagePaths.js";
import { saveRepositoryMetadata } from "../src/services/repositoryMetadataService.js";
import { prepareRepositoryDependencies } from "../src/services/repositoryDependencyPreparationService.js";

async function cleanup(repositoryId, tempRoot) {
  await rm(path.join(storagePaths.workspaces, repositoryId), { recursive: true, force: true });
  await rm(path.join(storagePaths.metadata, `${repositoryId}.json`), { force: true });
  await rm(path.join(process.cwd(), "storage", "analysis", "dependency-preparation", repositoryId), { recursive: true, force: true });
  await rm(tempRoot, { recursive: true, force: true });
}

test("npm ERESOLVE automatically retries with --legacy-peer-deps and remains auditable", async () => {
  if (process.platform === "win32") return;

  await ensureStorageDirectories();
  process.env.REPOSITORY_DEPENDENCY_INSTALLS = "true";
  process.env.REPOSITORY_DEPENDENCY_ALLOW_SCRIPTS = "false";
  const originalDockerPackageIsolation = process.env.REPOSITORY_DOCKER_PACKAGE_ISOLATION;
  const originalExecutionMode = process.env.REPOSITORY_AI_EXECUTION_MODE;
  process.env.REPOSITORY_DOCKER_PACKAGE_ISOLATION = "false";
  // This regression verifies the retained legacy compatibility behaviour.
  process.env.REPOSITORY_AI_EXECUTION_MODE = "fallback";

  const repositoryId = randomUUID();
  const analysisId = randomUUID();
  const root = path.join(storagePaths.workspaces, repositoryId, "repo");
  const tempRoot = path.join(os.tmpdir(), `ai-agent-fake-npm-${randomUUID()}`);
  const fakeBin = path.join(tempRoot, "bin");
  const fakeNpm = path.join(fakeBin, "npm");
  const originalPath = process.env.PATH;

  try {
    await mkdir(root, { recursive: true });
    await mkdir(fakeBin, { recursive: true });
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      name: "peer-conflict-demo",
      private: true,
      dependencies: { react: "18.1.0", "react-beautiful-dnd": "13.1.0" },
    }), "utf8");

    await writeFile(fakeNpm, `#!/bin/sh\ncase " $* " in\n  *" --legacy-peer-deps "*) mkdir -p node_modules; echo "legacy peer fallback ok"; exit 0 ;;\n  *) echo "npm error code ERESOLVE" 1>&2; echo "npm error ERESOLVE unable to resolve dependency tree" 1>&2; echo "npm error peer dependency conflict" 1>&2; exit 1 ;;\nesac\n`, "utf8");
    await chmod(fakeNpm, 0o755);

    process.env.PATH = `${fakeBin}${path.delimiter}${originalPath ?? ""}`;

    await saveRepositoryMetadata({
      repositoryId,
      scan: {
        projectRoot: "repo",
        detectedProjectTypes: ["nodejs"],
        analysisFiles: [{ path: "package.json", category: "configuration" }],
      },
      projectDetection: { detectedProjectTypes: ["nodejs"], packageProjects: [{ path: ".", packageManager: "npm", availableScripts: [] }] },
    });

    const result = await prepareRepositoryDependencies({ repositoryId, analysisId, reason: "test" });
    assert.equal(result.status, "ready");
    assert.equal(result.summary.readyProjectCount, 1);
    assert.equal(result.summary.failedProjectCount, 0);
    assert.equal(result.summary.warningProjectCount, 1);
    assert.equal(result.summary.fallbackProjectCount, 1);
    assert.equal(result.tasks[0].status, "ready");
    assert.equal(result.tasks[0].fallbackUsed, true);
    assert.equal(result.tasks[0].commands.length, 2);
    assert.equal(result.tasks[0].commands[0].exitCode, 1);
    assert.equal(result.tasks[0].commands[1].exitCode, 0);
    assert.ok(result.tasks[0].commands[1].args.includes("--legacy-peer-deps"));
    assert.ok(result.tasks[0].commands[1].args.includes("--ignore-scripts"));
    assert.equal(result.tasks[0].warnings[0].code, "NPM_ERESOLVE_LEGACY_PEER_FALLBACK");
  } finally {
    process.env.PATH = originalPath;
    process.env.REPOSITORY_DOCKER_PACKAGE_ISOLATION = originalDockerPackageIsolation;
    if (originalExecutionMode === undefined) delete process.env.REPOSITORY_AI_EXECUTION_MODE;
    else process.env.REPOSITORY_AI_EXECUTION_MODE = originalExecutionMode;
    await cleanup(repositoryId, tempRoot);
  }
});
