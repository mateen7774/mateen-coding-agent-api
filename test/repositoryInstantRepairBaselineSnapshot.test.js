import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";

import { storagePaths } from "../src/config/storagePaths.js";
import {
  cleanupRepositoryRepairBaselineExecutionWorkspace,
  createRepositoryRepairBaselineExecutionWorkspace,
  createRepositoryRepairBaselineSnapshot,
} from "../src/services/repositoryRepairBaselineSnapshotService.js";

const repositoryId = "123e4567-e89b-42d3-a456-426614174111";
const analysisId = "instantbaseline";
const repairJobId = "instantrepairjob";

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

test("instant Repair All snapshot preserves original source while baseline uses a separate writable copy", async () => {
  const workspace = path.join(storagePaths.workspaces, repositoryId);
  const metadataPath = path.join(storagePaths.metadata, `${repositoryId}.json`);
  const analysisPath = path.join(storagePaths.analysis, repositoryId);

  await rm(workspace, { recursive: true, force: true });
  await rm(metadataPath, { force: true });
  await rm(analysisPath, { recursive: true, force: true });

  await mkdir(path.join(workspace, "src"), { recursive: true });
  await mkdir(path.join(workspace, "node_modules", "ignored-package"), { recursive: true });
  await mkdir(storagePaths.metadata, { recursive: true });
  await writeFile(path.join(workspace, "src", "app.js"), "export const value = 1;\n", "utf8");
  await writeFile(path.join(workspace, "node_modules", "ignored-package", "index.js"), "ignored\n", "utf8");
  await writeFile(metadataPath, JSON.stringify({
    repositoryId,
    scan: {
      projectRoot: ".",
      analysisFiles: [
        { path: "src/app.js", category: "source", language: "javascript" },
      ],
    },
  }), "utf8");

  try {
    const snapshot = await createRepositoryRepairBaselineSnapshot({
      repositoryId,
      analysisId,
      repairJobId,
    });

    assert.equal(await exists(path.join(snapshot.immutableWorkspace, "src", "app.js")), true);
    assert.equal(await exists(path.join(snapshot.immutableWorkspace, "node_modules")), false);

    const execution = await createRepositoryRepairBaselineExecutionWorkspace(snapshot);
    const executionFile = path.join(execution.repositoryRoot, "src", "app.js");
    await writeFile(executionFile, "export const value = 2;\n", "utf8");

    const immutableContent = await readFile(
      path.join(snapshot.immutableRepositoryRoot, "src", "app.js"),
      "utf8",
    );
    assert.equal(immutableContent, "export const value = 1;\n");

    await cleanupRepositoryRepairBaselineExecutionWorkspace(snapshot);
    assert.equal(await exists(execution.executionWorkspace), false);
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(metadataPath, { force: true });
    await rm(analysisPath, { recursive: true, force: true });
  }
});


test("repeated repair jobs reuse the canonical original snapshot instead of snapshotting already-repaired code", async () => {
  const repo = "123e4567-e89b-42d3-a456-426614174112";
  const analysis = "canonicalbaseline";
  const workspace = path.join(storagePaths.workspaces, repo);
  const metadataPath = path.join(storagePaths.metadata, `${repo}.json`);
  const analysisPath = path.join(storagePaths.analysis, repo);

  await rm(workspace, { recursive: true, force: true });
  await rm(metadataPath, { force: true });
  await rm(analysisPath, { recursive: true, force: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(storagePaths.metadata, { recursive: true });
  await writeFile(path.join(workspace, "app.js"), "export const value = 1;\n", "utf8");
  await writeFile(metadataPath, JSON.stringify({
    repositoryId: repo,
    scan: { projectRoot: ".", analysisFiles: [{ path: "app.js", category: "source", language: "javascript" }] },
  }), "utf8");

  try {
    const first = await createRepositoryRepairBaselineSnapshot({ repositoryId: repo, analysisId: analysis, repairJobId: "firstjob" });
    await writeFile(path.join(workspace, "app.js"), "export const value = 2;\n", "utf8");
    const second = await createRepositoryRepairBaselineSnapshot({ repositoryId: repo, analysisId: analysis, repairJobId: "secondjob" });

    assert.equal(second.reused, true);
    assert.equal(second.repairJobId, first.repairJobId);
    const original = await readFile(path.join(second.immutableRepositoryRoot, "app.js"), "utf8");
    assert.equal(original, "export const value = 1;\n");
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(metadataPath, { force: true });
    await rm(analysisPath, { recursive: true, force: true });
  }
});
