import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdir, rm, writeFile } from "node:fs/promises";

import { storagePaths } from "../src/config/storagePaths.js";
import { buildSingleFileContext } from "../src/services/repositoryFileContextService.js";

test("target file context retains full numbered content for repair anchors", async () => {
  const repositoryId = "repair-anchor-context-test";
  const repositoryRoot = path.join(storagePaths.workspaces, repositoryId);
  const filePath = "src/services/api.js";
  const absoluteFilePath = path.join(repositoryRoot, "src", "services", "api.js");

  await mkdir(path.dirname(absoluteFilePath), { recursive: true });
  await writeFile(
    absoluteFilePath,
    "export function add(a, b) {\n  return a - b;\n}\n",
    "utf8",
  );

  const metadata = {
    scan: {
      projectRoot: ".",
      analysisFiles: [
        {
          path: filePath,
          category: "source",
          language: "javascript",
          sizeBytes: 49,
        },
      ],
    },
    projectDetection: {
      primaryProjectType: "node",
      detectedProjectTypes: ["node"],
      detectedLanguages: ["javascript"],
    },
  };

  try {
    const context = await buildSingleFileContext({
      repositoryId,
      metadata,
      filePath,
    });

    assert.equal(typeof context.targetFile.content, "string");
    assert.match(context.targetFile.content, /^1 \| export function add\(a, b\)/m);
    assert.match(context.targetFile.content, /^2 \|   return a - b;/m);
    assert.ok(Array.isArray(context.targetFile.chunks));
    assert.ok(context.targetFile.chunks.length >= 1);
  } finally {
    await rm(repositoryRoot, { recursive: true, force: true });
  }
});
