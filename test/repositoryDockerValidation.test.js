import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";

import { ensureStorageDirectories, storagePaths } from "../src/config/storagePaths.js";
import { saveRepositoryMetadata } from "../src/services/repositoryMetadataService.js";
import { discoverRepositoryStaticValidationPlan } from "../src/services/repositoryStaticValidationService.js";
import { discoverRepositoryTestPlan } from "../src/services/repositoryTestVerificationService.js";
import { buildDockerRunArgs } from "../src/services/repositoryDockerExecutionService.js";
import { getDockerValidationToolchain } from "../src/services/repositoryDockerToolchainRegistryService.js";

async function cleanup(repositoryId) {
  await rm(path.join(storagePaths.workspaces, repositoryId), { recursive: true, force: true });
  await rm(path.join(storagePaths.metadata, `${repositoryId}.json`), { force: true });
}

test("Docker toolchain registry provides pinned compiler images for Java, C++, and .NET", () => {
  assert.equal(getDockerValidationToolchain("java")?.image, "eclipse-temurin:21-jdk");
  assert.equal(getDockerValidationToolchain("cpp")?.image, "gcc:14");
  assert.equal(getDockerValidationToolchain("c")?.image, "gcc:14");
  assert.equal(getDockerValidationToolchain("dotnet")?.image, "mcr.microsoft.com/dotnet/sdk:8.0");
  const cmake = getDockerValidationToolchain("cpp-cmake");
  assert.equal(cmake?.image, "efficient-ai-cpp-cmake:3");
  assert.equal(cmake?.workspaceMode, "package-isolated");
  assert.match(cmake?.managedBuild?.dockerfile ?? "", /docker[\/]cpp-cmake[\/]Dockerfile$/);
});

test("Docker validation command is isolated and mounts source read-only", () => {
  const spec = getDockerValidationToolchain("cpp");
  const args = buildDockerRunArgs({
    cwd: path.resolve("/tmp/example-repo"),
    image: spec.image,
    command: spec.command,
    args: ["-fsyntax-only", "main.cpp"],
    spec,
  });
  const joined = args.join(" ");
  assert.match(joined, /--network none/);
  assert.match(joined, /--cap-drop ALL/);
  assert.match(joined, /no-new-privileges:true/);
  assert.match(joined, /target=\/workspace,readonly/);
  assert.match(joined, /--read-only/);
  assert.match(joined, /gcc:14 g\+\+ -fsyntax-only main\.cpp/);
});

test("C++ static-validation plan advertises Docker-isolated execution without host fallback", async () => {
  await ensureStorageDirectories();
  const repositoryId = randomUUID();
  const root = path.join(storagePaths.workspaces, repositoryId, "repo");
  try {
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "main.cpp"), "int main(){return 0;}\n", "utf8");
    await saveRepositoryMetadata({
      repositoryId,
      scan: {
        projectRoot: "repo",
        statistics: {
          analysisFileCount: 1,
          categoryCounts: { source: 1, test: 0, configuration: 0, documentation: 0, "runtime-log": 0 },
          languageCounts: { cpp: 1 },
        },
        analysisFiles: [{ path: "main.cpp", category: "source", language: "cpp" }],
      },
      projectDetection: {
        primaryProjectType: "cpp",
        detectedProjectTypes: ["cpp"],
        detectedLanguages: ["cpp"],
      },
    });
    const plan = await discoverRepositoryStaticValidationPlan({ repositoryId });
    const cpp = plan.validators.find((validator) => validator.ecosystem === "cpp");
    assert.ok(cpp);
    assert.equal(cpp.dockerFallbackAvailable, true);
    assert.equal(cpp.dockerImage, "gcc:14");
    assert.equal(cpp.executionStrategy, "docker-isolated");
    assert.equal(cpp.hostExecutionAllowed, false);
  } finally {
    await cleanup(repositoryId);
  }
});


test("CMake test plan advertises managed Docker fallback when local CMake is unavailable", async () => {
  await ensureStorageDirectories();
  const repositoryId = randomUUID();
  const root = path.join(storagePaths.workspaces, repositoryId, "repo");
  try {
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "CMakeLists.txt"), "cmake_minimum_required(VERSION 3.15)\nproject(Demo CXX)\nenable_testing()\nadd_executable(demo main.cpp)\nadd_test(NAME demo_runs COMMAND demo)\n", "utf8");
    await writeFile(path.join(root, "main.cpp"), "int main(){return 0;}\n", "utf8");
    await saveRepositoryMetadata({
      repositoryId,
      scan: {
        projectRoot: "repo",
        statistics: {
          analysisFileCount: 2,
          categoryCounts: { source: 1, test: 0, configuration: 1, documentation: 0, "runtime-log": 0 },
          languageCounts: { cpp: 1, "unknown-programming": 1 },
        },
        analysisFiles: [
          { path: "CMakeLists.txt", category: "configuration", language: "unknown-programming" },
          { path: "main.cpp", category: "source", language: "cpp" },
        ],
      },
      projectDetection: {
        primaryProjectType: "cpp-cmake",
        detectedProjectTypes: ["cpp-cmake"],
        detectedLanguages: ["cpp"],
      },
    });
    const plan = await discoverRepositoryTestPlan({ repositoryId });
    const cmake = plan.runners.find((runner) => runner.ecosystem === "cpp-cmake");
    assert.ok(cmake);
    assert.equal(cmake.dockerFallbackAvailable, true);
    assert.equal(cmake.dockerImage, "efficient-ai-cpp-cmake:3");
    assert.deepEqual(cmake.commands.map((command) => command.command), ["cmake", "cmake", "ctest"]);
  } finally {
    await cleanup(repositoryId);
  }
});
