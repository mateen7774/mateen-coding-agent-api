import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";

import {
  createZipFromDirectory,
} from "../src/services/zipArchiveService.js";

test("creates a ZIP archive from nested repository files", async () => {
  const temporaryRoot =
    await mkdtemp(
      path.join(
        os.tmpdir(),
        "coding-agent-zip-test-",
      ),
    );

  try {
    const sourceDirectory =
      path.join(
        temporaryRoot,
        "repository",
      );

    await mkdir(
      path.join(
        sourceDirectory,
        "src",
      ),
      {
        recursive: true,
      },
    );

    await writeFile(
      path.join(
        sourceDirectory,
        "src",
        "index.js",
      ),
      "export const ok = true;\n",
      "utf8",
    );

    await writeFile(
      path.join(
        sourceDirectory,
        "README.md",
      ),
      "# Test\n",
      "utf8",
    );

    const outputPath =
      path.join(
        temporaryRoot,
        "repository.zip",
      );

    const result =
      await createZipFromDirectory({
        sourceDirectory,
        outputPath,
      });

    assert.equal(
      result.fileCount,
      2,
    );

    const buffer =
      await readFile(
        outputPath,
      );

    assert.equal(
      buffer.readUInt32LE(0),
      0x04034b50,
    );

    assert.ok(
      buffer.length > 22,
    );
  } finally {
    await rm(
      temporaryRoot,
      {
        recursive: true,
        force: true,
      },
    );
  }
});

test("can exclude dependency preparation directories from repaired ZIP output", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "zip-exclude-test-"));
  const sourceDirectory = path.join(root, "source");
  const outputPath = path.join(root, "result.zip");

  try {
    await mkdir(path.join(sourceDirectory, "node_modules", "pkg"), { recursive: true });
    await mkdir(path.join(sourceDirectory, ".ai-agent-venv", "bin"), { recursive: true });
    await writeFile(path.join(sourceDirectory, "index.js"), "export const ok = true;\n", "utf8");
    await writeFile(path.join(sourceDirectory, "node_modules", "pkg", "index.js"), "generated", "utf8");
    await writeFile(path.join(sourceDirectory, ".ai-agent-venv", "bin", "python"), "generated", "utf8");

    await createZipFromDirectory({
      sourceDirectory,
      outputPath,
      excludeDirectoryNames: ["node_modules", ".ai-agent-venv"],
    });

    const archive = await readFile(outputPath);
    const archiveText = archive.toString("latin1");
    assert.match(archiveText, /index\.js/);
    assert.doesNotMatch(archiveText, /node_modules/);
    assert.doesNotMatch(archiveText, /\.ai-agent-venv/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
