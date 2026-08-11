import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";

import { storagePaths } from "../src/config/storagePaths.js";
import { scanRepository } from "../src/services/repositoryScanService.js";

test("scanner accepts C++ and other programming languages without a small whitelist", async () => {
  const repositoryId = randomUUID();
  const workspace = path.join(storagePaths.workspaces, repositoryId);

  const files = {
    "src/main.cpp": "#include <iostream>\nint main() { std::cout << \"ok\"; return 0; }\n",
    "src/lib.rs": "pub fn add(a: i32, b: i32) -> i32 { a + b }\n",
    "src/main.go": "package main\nfunc main() { println(\"ok\") }\n",
    "legacy/payroll.cob": "IDENTIFICATION DIVISION.\nPROGRAM-ID. PAYROLL.\nPROCEDURE DIVISION.\nSTOP RUN.\n",
    "tools/release": "#!/usr/bin/env python3\nprint('release')\n",
    "src/custom.qsrc": "fn main() {\n  let value = 1;\n  if value > 0 { return; }\n}\n",
  };

  try {
    for (const [relativePath, content] of Object.entries(files)) {
      const absolutePath = path.join(workspace, ...relativePath.split("/"));
      await mkdir(path.dirname(absolutePath), { recursive: true });
      await writeFile(absolutePath, content, "utf8");
    }

    const scan = await scanRepository({ repositoryId });
    const byPath = new Map(scan.analysisFiles.map((file) => [file.path, file]));

    assert.equal(byPath.get("src/main.cpp")?.language, "cpp");
    assert.equal(byPath.get("src/lib.rs")?.language, "rust");
    assert.equal(byPath.get("src/main.go")?.language, "go");
    assert.equal(byPath.get("legacy/payroll.cob")?.language, "cobol");
    assert.equal(byPath.get("tools/release")?.language, "python");
    assert.equal(byPath.get("src/custom.qsrc")?.language, "unknown-programming");
    assert.equal(scan.statistics.analysisFileCount, 6);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("scanner excludes embedded benchmark ground truth from AI analysis files", async () => {
  const repositoryId = randomUUID();
  const workspace = path.join(storagePaths.workspaces, repositoryId);

  try {
    await mkdir(path.join(workspace, "src"), { recursive: true });
    await writeFile(
      path.join(workspace, "src", "calculator.js"),
      "export function add(a, b) { return a + b; }\n",
      "utf8",
    );
    await writeFile(
      path.join(workspace, "package.json"),
      JSON.stringify({ name: "benchmark-test", type: "module", scripts: { test: "node --test" } }),
      "utf8",
    );
    await writeFile(
      path.join(workspace, ".ai-agent-benchmark.json"),
      JSON.stringify({ benchmarkName: "hidden ground truth", knownIssues: [{ id: "BUG-1", filePath: "src/calculator.js", category: "correctness" }] }),
      "utf8",
    );

    const scan = await scanRepository({ repositoryId });
    const paths = scan.analysisFiles.map((file) => file.path);

    assert.ok(paths.includes("src/calculator.js"));
    assert.ok(paths.includes("package.json"));
    assert.ok(!paths.includes(".ai-agent-benchmark.json"));
    assert.equal(scan.statistics.analysisFileCount, 2);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("scanner keeps unfamiliar text build/task metadata available for AI repository planning", async () => {
  const repositoryId = randomUUID();
  const workspace = path.join(storagePaths.workspaces, repositoryId);

  try {
    await mkdir(workspace, { recursive: true });
    await writeFile(path.join(workspace, "Justfile"), "test:\n    futuretool verify\n", "utf8");
    await writeFile(path.join(workspace, "project.buildspec"), "runtime = future-lang\ntest = futuretool verify\n", "utf8");

    const scan = await scanRepository({ repositoryId });
    const byPath = new Map(scan.analysisFiles.map((file) => [file.path, file]));

    assert.equal(byPath.get("Justfile")?.category, "configuration");
    assert.equal(byPath.get("project.buildspec")?.category, "configuration");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
