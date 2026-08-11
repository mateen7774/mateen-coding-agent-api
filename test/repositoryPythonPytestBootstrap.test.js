import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";

import { ensureStorageDirectories, storagePaths } from "../src/config/storagePaths.js";
import { saveRepositoryMetadata } from "../src/services/repositoryMetadataService.js";
import { discoverRepositoryDependencyPlan } from "../src/services/repositoryDependencyPreparationService.js";
import { discoverRepositoryTestPlan } from "../src/services/repositoryTestVerificationService.js";
import { parseRuntimeEvidenceText } from "../src/services/repositoryRuntimeEvidenceService.js";

async function cleanup(repositoryId) {
  await rm(path.join(storagePaths.workspaces, repositoryId), { recursive: true, force: true });
  await rm(path.join(storagePaths.metadata, `${repositoryId}.json`), { force: true });
  await rm(path.join(process.cwd(), "storage", "analysis", "dependency-preparation", repositoryId), { recursive: true, force: true });
}

test("Python dependency preparation bootstraps and verifies pytest only for real pytest-style projects", async () => {
  await ensureStorageDirectories();
  const repositoryId = randomUUID();
  const root = path.join(storagePaths.workspaces, repositoryId, "repo");

  try {
    await mkdir(path.join(root, "tests"), { recursive: true });
    await writeFile(path.join(root, "app.py"), "def add(a, b):\n    return a + b\n", "utf8");
    await writeFile(path.join(root, "tests", "test_app.py"), "from app import add\n\ndef test_add():\n    assert add(1, 2) == 3\n", "utf8");

    await saveRepositoryMetadata({
      repositoryId,
      scan: {
        projectRoot: "repo",
        detectedProjectTypes: ["python"],
        analysisFiles: [
          { path: "app.py", category: "source", language: "python" },
          { path: "tests/test_app.py", category: "test", language: "python" },
        ],
      },
      projectDetection: { detectedProjectTypes: ["python"], detectedLanguages: ["python"] },
    });

    const dependencyPlan = await discoverRepositoryDependencyPlan({ repositoryId });
    const python = dependencyPlan.projects.find((project) => project.id === "python:.");
    assert.ok(python, "Python dependency plan should be present");
    assert.ok(python.commands.some((command) => command.args.includes("pytest") && command.args.includes("install")));
    assert.ok(python.commands.some((command) => command.args.includes("pytest") && command.args.includes("--version")));

    const testPlan = await discoverRepositoryTestPlan({ repositoryId });
    assert.equal(testPlan.realTestRunnerDetected, true);
    assert.ok(testPlan.runners.some((runner) => runner.ecosystem === "python"));
  } finally {
    await cleanup(repositoryId);
  }
});

test("plain Python source without pytest evidence is not misreported as a real pytest test suite", async () => {
  await ensureStorageDirectories();
  const repositoryId = randomUUID();
  const root = path.join(storagePaths.workspaces, repositoryId, "repo");

  try {
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "app.py"), "print('ok')\n", "utf8");
    await saveRepositoryMetadata({
      repositoryId,
      scan: {
        projectRoot: "repo",
        detectedProjectTypes: ["python"],
        analysisFiles: [{ path: "app.py", category: "source", language: "python" }],
      },
      projectDetection: { detectedProjectTypes: ["python"], detectedLanguages: ["python"] },
    });

    const testPlan = await discoverRepositoryTestPlan({ repositoryId });
    assert.equal(testPlan.realTestRunnerDetected, false);
    assert.notEqual(testPlan.mode, "tests");
  } finally {
    await cleanup(repositoryId);
  }
});

test("missing pytest is retained as unmapped runtime/test dependency evidence", () => {
  const evidence = parseRuntimeEvidenceText({
    text: "C:/repo/.ai-agent-venv/Scripts/python.exe: No module named pytest",
    metadata: { scan: { analysisFiles: [{ path: "app.py" }] } },
    source: "test-runner",
    stage: "baseline",
    ecosystem: "python",
  });

  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].errorType, "TestDependencyError");
  assert.equal(evidence[0].matchedRepositoryFile, false);
  assert.match(evidence[0].message, /No module named pytest/i);
});
