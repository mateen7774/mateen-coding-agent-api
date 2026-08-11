import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";

import { ensureStorageDirectories, storagePaths } from "../src/config/storagePaths.js";
import { saveRepositoryMetadata } from "../src/services/repositoryMetadataService.js";
import { discoverRepositoryTestPlan, parseTestOutput } from "../src/services/repositoryTestVerificationService.js";
import { discoverRepositoryDependencyPlan } from "../src/services/repositoryDependencyPreparationService.js";
import { getDockerValidationToolchain } from "../src/services/repositoryDockerToolchainRegistryService.js";
import { buildDockerRunArgs } from "../src/services/repositoryDockerExecutionService.js";
import { detectProjectRuntimeRequirement, versionSatisfiesConstraint } from "../src/services/repositoryRuntimeVersionDetectionService.js";

async function cleanup(repositoryId) {
  await rm(path.join(storagePaths.workspaces, repositoryId), { recursive: true, force: true });
  await rm(path.join(storagePaths.metadata, `${repositoryId}.json`), { force: true });
}

async function createLegacyDartRepository() {
  await ensureStorageDirectories();
  const repositoryId = randomUUID();
  const root = path.join(storagePaths.workspaces, repositoryId, "repo");
  await mkdir(path.join(root, "test"), { recursive: true });
  const pubspec = [
    "name: legacy_demo",
    "environment:",
    "  sdk: '>=2.10.0 <3.0.0'",
    "dev_dependencies:",
    "  test: ^1.16.0",
    "",
  ].join("\n");
  await writeFile(path.join(root, "pubspec.yaml"), pubspec, "utf8");
  await writeFile(path.join(root, "lib.dart"), "int add(int a, int b) => a + b;\n", "utf8");
  await writeFile(path.join(root, "test", "demo_test.dart"), "void main() {}\n", "utf8");
  await saveRepositoryMetadata({
    repositoryId,
    scan: {
      projectRoot: "repo",
      analysisFiles: [
        { path: "pubspec.yaml", category: "configuration", language: "unknown-programming" },
        { path: "lib.dart", category: "source", language: "dart" },
        { path: "test/demo_test.dart", category: "test", language: "dart" },
      ],
      detectedProjectTypes: ["dart"],
    },
    projectDetection: {
      primaryProjectType: "dart",
      detectedProjectTypes: ["dart"],
      detectedLanguages: ["dart"],
    },
  });
  return { repositoryId, root };
}

test("Dart SDK constraints select a compatible managed Dart 2 runtime", async () => {
  const { repositoryId, root } = await createLegacyDartRepository();
  try {
    const requirement = await detectProjectRuntimeRequirement({ ecosystem: "dart", repositoryRoot: root, projectPath: "." });
    assert.equal(requirement.declaredConstraint, ">=2.10.0 <3.0.0");
    assert.equal(requirement.family, "dart-2");
    assert.equal(requirement.selectedVersion, "2.19.6");
    assert.equal(requirement.compatible, true);
    assert.equal(versionSatisfiesConstraint("2.19.6", requirement.declaredConstraint), true);
    assert.equal(versionSatisfiesConstraint("3.12.2", requirement.declaredConstraint), false);

    const spec = getDockerValidationToolchain("dart", { runtimeVersion: requirement.selectedVersion });
    assert.equal(spec.image, "efficient-ai-dart-sdk:2.19.6");
    assert.match(spec.managedBuild?.dockerfile ?? "", /docker[\\/]dart-sdk[\\/]Dockerfile$/);
    assert.equal(spec.managedBuild?.buildArgs?.DART_VERSION, "2.19.6");
    assert.equal(spec.environment?.PUB_CACHE, "/cache/pub");
    assert.equal(spec.cacheVolumes?.[0]?.target, "/cache/pub");
  } finally {
    await cleanup(repositoryId);
  }
});

test("legacy Dart test and dependency plans share the pinned Docker runtime and cache", async () => {
  const { repositoryId } = await createLegacyDartRepository();
  try {
    const testPlan = await discoverRepositoryTestPlan({ repositoryId });
    const dartRunner = testPlan.runners.find((runner) => runner.ecosystem === "dart");
    assert.ok(dartRunner);
    assert.equal(dartRunner.dockerFallbackAvailable, true);
    assert.equal(dartRunner.dockerImage, "efficient-ai-dart-sdk:2.19.6");
    assert.equal(dartRunner.runtimeRequirement?.selectedVersion, "2.19.6");

    const dependencyPlan = await discoverRepositoryDependencyPlan({ repositoryId });
    const dartDependencies = dependencyPlan.projects.find((project) => project.ecosystem === "dart-flutter");
    assert.ok(dartDependencies);
    assert.equal(dartDependencies.dockerFallbackAvailable, true);
    assert.equal(dartDependencies.dockerImage, "efficient-ai-dart-sdk:2.19.6");
    assert.equal(dartDependencies.runtimeRequirement?.selectedVersion, "2.19.6");
  } finally {
    await cleanup(repositoryId);
  }
});

test("Dart Docker run args preserve isolation while mounting a version-specific package cache", () => {
  const spec = getDockerValidationToolchain("dart", { runtimeVersion: "2.19.6" });
  const args = buildDockerRunArgs({
    cwd: path.resolve("/tmp/legacy-dart"),
    image: spec.image,
    command: "sh",
    args: ["-c", "dart pub get --offline && dart test"],
    spec,
  });
  const joined = args.join(" ");
  assert.match(joined, /--network none/);
  assert.match(joined, /PUB_CACHE=\/cache\/pub/);
  assert.match(joined, /type=volume,source=efficient-ai-dart-pub-cache-2\.19\.6,target=\/cache\/pub/);
  assert.match(joined, /efficient-ai-dart-sdk:2\.19\.6 sh -c dart pub get --offline && dart test/);
});

test("Dart package:test output is counted when the summary is available", () => {
  assert.deepEqual(parseTestOutput("00:00 +4: All tests passed!\n", 0), { total: 4, passed: 4, failed: 0, skipped: 0 });
  assert.deepEqual(parseTestOutput("00:01 +3 -1: Some tests failed.\n", 1), { total: 4, passed: 3, failed: 1, skipped: 0 });
});
