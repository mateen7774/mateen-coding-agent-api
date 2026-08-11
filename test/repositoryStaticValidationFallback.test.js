import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";

import { ensureStorageDirectories, storagePaths } from "../src/config/storagePaths.js";
import { saveRepositoryMetadata } from "../src/services/repositoryMetadataService.js";
import { getRepositoryCapabilities } from "../src/services/repositoryCapabilityService.js";
import {
  discoverRepositoryTestPlan,
  getRepositoryTestVerification,
  runRepositoryTests,
} from "../src/services/repositoryTestVerificationService.js";
import { getRepositoryRuntimeEvidence, parseRuntimeEvidenceText } from "../src/services/repositoryRuntimeEvidenceService.js";
import {
  executeRepositoryStaticValidation,
  discoverRepositoryStaticValidationPlan,
} from "../src/services/repositoryStaticValidationService.js";
import {
  buildNodeDependencyBootstrapScript,
  normaliseDockerWorkspaceSpec,
} from "../src/services/repositoryDockerExecutionService.js";

async function cleanup(repositoryId) {
  await rm(path.join(storagePaths.workspaces, repositoryId), { recursive: true, force: true });
  await rm(path.join(storagePaths.metadata, `${repositoryId}.json`), { force: true });
  await rm(path.join(process.cwd(), "storage", "analysis", "test-verification", repositoryId), { recursive: true, force: true });
  await rm(path.join(process.cwd(), "storage", "analysis", "dependency-preparation", repositoryId), { recursive: true, force: true });
}

test("testless repository keeps static validation separate and never turns missing Docker into source failure", async () => {
  await ensureStorageDirectories();
  const previousRun = process.env.RUN_REPOSITORY_TESTS;
  const previousAiMode = process.env.REPOSITORY_AI_EXECUTION_MODE;
  const previousDocker = process.env.REPOSITORY_DOCKER_VALIDATION;
  process.env.RUN_REPOSITORY_TESTS = "true";
  process.env.REPOSITORY_AI_EXECUTION_MODE = "off";
  process.env.REPOSITORY_DOCKER_VALIDATION = "false";

  const repositoryId = randomUUID();
  const analysisId = randomUUID();
  const root = path.join(storagePaths.workspaces, repositoryId, "repo");

  try {
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "app.js"), "function broken( { return 1; }\n", "utf8");
    await writeFile(path.join(root, "styles.css"), "body { color: red; }\n", "utf8");

    await saveRepositoryMetadata({
      repositoryId,
      scan: {
        projectRoot: "repo",
        detectedProjectTypes: ["javascript"],
        statistics: {
          analysisFileCount: 2,
          categoryCounts: { source: 2, test: 0, configuration: 0, documentation: 0, "runtime-log": 0 },
          languageCounts: { javascript: 1, css: 1 },
        },
        analysisFiles: [
          { path: "app.js", category: "source", language: "javascript" },
          { path: "styles.css", category: "source", language: "css" },
        ],
      },
      projectDetection: {
        primaryProjectType: "javascript",
        detectedProjectTypes: ["javascript"],
        detectedLanguages: ["javascript", "css"],
        packageProjects: [],
        analysisMode: "specialised",
      },
    });

    const plan = await discoverRepositoryTestPlan({ repositoryId });
    assert.equal(plan.detected, true);
    assert.equal(plan.runnerCount, 0);
    assert.equal(plan.realTestRunnerDetected, false);
    assert.equal(plan.staticValidationFallbackDetected, true);
    assert.equal(plan.mode, "static-validation");

    const capabilities = await getRepositoryCapabilities({ repositoryId });
    assert.equal(capabilities.testing.mode, "static-validation");
    assert.equal(capabilities.testing.realTestsAvailable, false);

    const baselineRecord = await runRepositoryTests({ repositoryId, analysisId, stage: "baseline" });
    assert.equal(baselineRecord.baseline.evidenceType, "static-validation");
    assert.equal(baselineRecord.baseline.summary.failedValidationChecks, 0);
    assert.equal(baselineRecord.baseline.summary.unavailableValidationChecks, 1);
    assert.equal(baselineRecord.baseline.summary.unavailableValidatorCount, 1);

    const runtimeBefore = await getRepositoryRuntimeEvidence({ repositoryId, analysisId });
    const environment = runtimeBefore.items.find((item) => item.source === "static-validation" && item.errorType === "EnvironmentError");
    assert.ok(environment);
    assert.equal(environment.filePath, null);
    assert.doesNotMatch(environment.message, /WSL|execvpe\(\/bin\/bash\)/i);
  } finally {
    if (previousRun === undefined) delete process.env.RUN_REPOSITORY_TESTS; else process.env.RUN_REPOSITORY_TESTS = previousRun;
    if (previousAiMode === undefined) delete process.env.REPOSITORY_AI_EXECUTION_MODE; else process.env.REPOSITORY_AI_EXECUTION_MODE = previousAiMode;
    if (previousDocker === undefined) delete process.env.REPOSITORY_DOCKER_VALIDATION; else process.env.REPOSITORY_DOCKER_VALIDATION = previousDocker;
    await cleanup(repositoryId);
  }
});


test("TypeScript static validation fallback is Docker-only and never executes a host node_modules shim", async () => {
  await ensureStorageDirectories();
  const repositoryId = randomUUID();
  const root = path.join(storagePaths.workspaces, repositoryId, "repo");
  const previousDocker = process.env.REPOSITORY_DOCKER_VALIDATION;
  process.env.REPOSITORY_DOCKER_VALIDATION = "false";

  try {
    await mkdir(path.join(root, "src"), { recursive: true });
    await mkdir(path.join(root, "node_modules", ".bin"), { recursive: true });
    await writeFile(path.join(root, "src", "app.ts"), "const value: number = 'wrong';\n", "utf8");
    await writeFile(path.join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true }, include: ["src/**/*.ts"] }), "utf8");
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "ts-diagnostic-fixture", private: true, devDependencies: { typescript: "^5.8.0" } }), "utf8");
    const fakeTsc = path.join(root, "node_modules", ".bin", "tsc");
    await writeFile(fakeTsc, "#!/bin/sh\necho HOST_SHIM_MUST_NOT_RUN >&2\nexit 9\n", "utf8");
    await chmod(fakeTsc, 0o755);

    const metadata = {
      repositoryId,
      scan: {
        projectRoot: "repo",
        detectedProjectTypes: ["nodejs"],
        analysisFiles: [
          { path: "src/app.ts", category: "source", language: "typescript" },
          { path: "tsconfig.json", category: "configuration", language: "json" },
          { path: "package.json", category: "configuration", language: "json" },
        ],
      },
      projectDetection: {
        primaryProjectType: "nodejs",
        detectedProjectTypes: ["nodejs"],
        detectedLanguages: ["typescript"],
        packageProjects: [{ path: "package.json", projectPath: "." }],
        analysisMode: "specialised",
      },
    };
    await saveRepositoryMetadata(metadata);

    const result = await executeRepositoryStaticValidation({ repositoryId, metadata, repositoryRoot: root });
    const tsTask = result.tasks.find((task) => task.ecosystem === "typescript");
    assert.ok(tsTask);
    assert.equal(tsTask.hostExecutionAttempted, false);
    assert.equal(tsTask.toolchainUnavailable, true);
    assert.equal(tsTask.validationCounts.failed, 0);
    assert.equal(tsTask.validationCounts.unavailable, 1);
    assert.doesNotMatch(`${tsTask.stdout}\n${tsTask.stderr}`, /HOST_SHIM_MUST_NOT_RUN/);
  } finally {
    if (previousDocker === undefined) delete process.env.REPOSITORY_DOCKER_VALIDATION;
    else process.env.REPOSITORY_DOCKER_VALIDATION = previousDocker;
    await cleanup(repositoryId);
  }
});

test("TypeScript Docker bootstrap installs Linux-native optional dependencies from the project lockfile", () => {
  const script = buildNodeDependencyBootstrapScript();
  assert.match(script, /npm ci --include=optional --no-audit --no-fund --ignore-scripts/);
  assert.match(script, /package-lock\.json/);
  assert.match(script, /node_modules\/\.bin\/tsc/);
  assert.doesNotMatch(script, /typescript-linux-x64/);
});

test("legacy TypeScript Node isolation is migrated to the universal writable package workspace", () => {
  const migrated = normaliseDockerWorkspaceSpec({
    image: "node:22-bookworm-slim",
    workspaceMode: "node-isolated-dependencies",
    packageIsolation: false,
  });

  assert.equal(migrated.workspaceMode, "package-isolated");
  assert.equal(migrated.packageIsolation, true);
  assert.equal(migrated.packageIsolationEcosystem, "node");
});

test("TypeScript static validation plan keeps the registry package-isolated workspace", async () => {
  await ensureStorageDirectories();
  const repositoryId = randomUUID();
  const root = path.join(storagePaths.workspaces, repositoryId, "repo");
  try {
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "src", "app.ts"), "export const value: number = 1;\n", "utf8");
    await writeFile(path.join(root, "tsconfig.json"), JSON.stringify({ include: ["src/**/*.ts"] }), "utf8");
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "ts-workspace-fixture", devDependencies: { typescript: "^5.8.0" } }), "utf8");

    const metadata = {
      repositoryId,
      scan: {
        projectRoot: "repo",
        detectedProjectTypes: ["nodejs"],
        analysisFiles: [
          { path: "src/app.ts", category: "source", language: "typescript" },
          { path: "tsconfig.json", category: "configuration", language: "json" },
          { path: "package.json", category: "configuration", language: "json" },
        ],
      },
      projectDetection: {
        primaryProjectType: "nodejs",
        detectedProjectTypes: ["nodejs"],
        detectedLanguages: ["typescript"],
        packageProjects: [{ path: "package.json", projectPath: "." }],
      },
    };
    await saveRepositoryMetadata(metadata);

    const plan = await discoverRepositoryStaticValidationPlan({ repositoryId, metadata, repositoryRoot: root });
    const tsValidator = plan.validators.find((item) => item.ecosystem === "typescript");
    assert.ok(tsValidator);
    assert.equal(tsValidator.executionStrategy, "docker-package-isolated");
    assert.equal(tsValidator.dockerImage, "node:22-bookworm-slim");
  } finally {
    await cleanup(repositoryId);
  }
});
