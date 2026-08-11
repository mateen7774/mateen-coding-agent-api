import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";

import { ensureStorageDirectories, storagePaths } from "../src/config/storagePaths.js";
import { saveRepositoryMetadata } from "../src/services/repositoryMetadataService.js";
import { discoverRepositoryDependencyPlan } from "../src/services/repositoryDependencyPreparationService.js";
import { getRepositoryCapabilities } from "../src/services/repositoryCapabilityService.js";

async function cleanup(repositoryId) {
  await rm(path.join(storagePaths.workspaces, repositoryId), { recursive: true, force: true });
  await rm(path.join(storagePaths.metadata, `${repositoryId}.json`), { force: true });
  await rm(path.join(process.cwd(), "storage", "analysis", "dependency-preparation", repositoryId), { recursive: true, force: true });
}

test("dependency plan is derived dynamically from nested repository markers", async () => {
  await ensureStorageDirectories();
  const repositoryId = randomUUID();
  const root = path.join(storagePaths.workspaces, repositoryId, "repo");

  try {
    await mkdir(path.join(root, "web"), { recursive: true });
    await mkdir(path.join(root, "python-api"), { recursive: true });
    await mkdir(path.join(root, "service"), { recursive: true });

    await writeFile(path.join(root, "web", "package.json"), JSON.stringify({ packageManager: "npm@10", scripts: { test: "jest" }, devDependencies: { jest: "^30.0.0" } }), "utf8");
    await writeFile(path.join(root, "web", "package-lock.json"), JSON.stringify({ name: "web", lockfileVersion: 3, packages: {} }), "utf8");
    await writeFile(path.join(root, "python-api", "requirements.txt"), "pytest==8.3.0\n", "utf8");
    await writeFile(path.join(root, "service", "pom.xml"), "<project></project>", "utf8");

    await saveRepositoryMetadata({
      repositoryId,
      scan: {
        projectRoot: "repo",
        detectedProjectTypes: ["nodejs", "python", "java-maven"],
        analysisFiles: [
          { path: "web/package.json", category: "configuration" },
          { path: "web/package-lock.json", category: "configuration" },
          { path: "python-api/requirements.txt", category: "configuration" },
          { path: "service/pom.xml", category: "configuration" },
        ],
        statistics: { analysisFileCount: 4, categoryCounts: { source: 0, test: 0, configuration: 4 }, languageCounts: { javascript: 1, python: 1, java: 1 } },
      },
      projectDetection: { detectedProjectTypes: ["nodejs", "python", "java-maven"], detectedLanguages: ["javascript", "python", "java"] },
    });

    const plan = await discoverRepositoryDependencyPlan({ repositoryId });
    assert.equal(plan.detected, true);
    assert.equal(plan.automaticBeforeTests, true);
    assert.ok(plan.projects.some((project) => project.id === "node:web" && project.manager === "npm"));
    assert.ok(plan.projects.some((project) => project.id === "python:python-api"));
    assert.ok(plan.projects.some((project) => project.id === "maven:service"));

    const nodeProject = plan.projects.find((project) => project.id === "node:web");
    assert.deepEqual(nodeProject.commands[0].args.slice(0, 2), ["ci", "--no-audit"]);
    assert.ok(nodeProject.commands[0].args.includes("--ignore-scripts"));

    const capabilities = await getRepositoryCapabilities({ repositoryId });
    assert.equal(capabilities.dependencies.available, true);
    assert.equal(capabilities.dependencies.automaticBeforeTests, true);
    assert.equal(capabilities.dynamicFlow.dependencyPlanAutoDetection, true);
  } finally {
    await cleanup(repositoryId);
  }
});
