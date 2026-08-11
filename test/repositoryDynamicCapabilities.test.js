import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";

import { ensureStorageDirectories, storagePaths } from "../src/config/storagePaths.js";
import { saveRepositoryMetadata } from "../src/services/repositoryMetadataService.js";
import { discoverRepositoryTestPlan } from "../src/services/repositoryTestVerificationService.js";
import { getRepositoryCapabilities } from "../src/services/repositoryCapabilityService.js";

async function cleanup(repositoryId) {
  await rm(path.join(storagePaths.workspaces, repositoryId), { recursive: true, force: true });
  await rm(path.join(storagePaths.metadata, `${repositoryId}.json`), { force: true });
}

test("dynamic test plan detects multiple nested ecosystems without a benchmark-specific repo", async () => {
  await ensureStorageDirectories();
  const repositoryId = randomUUID();
  const root = path.join(storagePaths.workspaces, repositoryId, "repo");

  try {
    await mkdir(path.join(root, "web"), { recursive: true });
    await mkdir(path.join(root, "service"), { recursive: true });
    await mkdir(path.join(root, "python-api", "tests"), { recursive: true });

    await writeFile(path.join(root, "web", "package.json"), JSON.stringify({ scripts: { test: "node --test" } }), "utf8");
    await writeFile(path.join(root, "service", "pom.xml"), "<project></project>", "utf8");
    await writeFile(path.join(root, "python-api", "pyproject.toml"), "[project]\nname='api'\n", "utf8");
    await writeFile(path.join(root, "python-api", "tests", "test_app.py"), "def test_smoke():\n    assert True\n", "utf8");

    await saveRepositoryMetadata({
      repositoryId,
      scan: {
        projectRoot: "repo",
        detectedProjectTypes: ["nodejs", "java-maven", "python"],
        statistics: {
          analysisFileCount: 7,
          categoryCounts: { source: 3, test: 1, configuration: 3, documentation: 0, "runtime-log": 0 },
          languageCounts: { javascript: 1, java: 1, python: 1 },
        },
        analysisFiles: [
          { path: "web/package.json", category: "configuration" },
          { path: "web/index.js", category: "source", language: "javascript" },
          { path: "service/pom.xml", category: "configuration" },
          { path: "service/src/Main.java", category: "source", language: "java" },
          { path: "python-api/pyproject.toml", category: "configuration" },
          { path: "python-api/app.py", category: "source", language: "python" },
          { path: "python-api/tests/test_app.py", category: "test", language: "python" },
        ],
      },
      projectDetection: {
        primaryProjectType: "nodejs",
        detectedProjectTypes: ["nodejs", "java-maven", "python"],
        detectedLanguages: ["javascript", "java", "python"],
        packageProjects: [{ path: "web", packageManager: "npm", availableScripts: ["test"] }],
        analysisMode: "specialised",
      },
    });

    const plan = await discoverRepositoryTestPlan({ repositoryId });
    assert.equal(plan.detected, true);
    assert.ok(plan.runners.some((runner) => runner.id === "node:web"));
    assert.ok(plan.runners.some((runner) => runner.id === "maven:service"));
    assert.ok(plan.runners.some((runner) => runner.id === "python:python-api"));

    const capabilities = await getRepositoryCapabilities({ repositoryId });
    assert.equal(capabilities.repositoryShape, "polyglot-monorepo");
    assert.equal(capabilities.testing.available, true);
    assert.ok(capabilities.projectRoots.length >= 3);
    assert.equal(capabilities.dynamicFlow.arbitraryZipSupported, true);
    assert.equal(capabilities.benchmark.groundTruthRequiredForPrecisionRecall, true);
  } finally {
    await cleanup(repositoryId);
  }
});

test("embedded benchmark labels are optional and capability detection reports them when present", async () => {
  await ensureStorageDirectories();
  const repositoryId = randomUUID();
  const root = path.join(storagePaths.workspaces, repositoryId, "repo");

  try {
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, ".ai-agent-benchmark.json"), JSON.stringify({ benchmarkName: "x", knownIssues: [] }), "utf8");
    await saveRepositoryMetadata({
      repositoryId,
      scan: {
        projectRoot: "repo",
        statistics: { analysisFileCount: 1, categoryCounts: { source: 1, test: 0, configuration: 0, documentation: 0, "runtime-log": 0 }, languageCounts: { javascript: 1 } },
        analysisFiles: [{ path: "index.js", category: "source", language: "javascript" }],
      },
      projectDetection: { detectedLanguages: ["javascript"], detectedProjectTypes: ["javascript"], analysisMode: "specialised" },
    });

    const capabilities = await getRepositoryCapabilities({ repositoryId });
    assert.equal(capabilities.benchmark.embeddedGroundTruthAvailable, true);
    assert.equal(capabilities.benchmark.embeddedGroundTruthPath, "repo/.ai-agent-benchmark.json");
    assert.equal(capabilities.testing.available, true);
    assert.equal(capabilities.testing.realTestsAvailable, false);
    assert.equal(capabilities.testing.staticValidationFallbackAvailable, true);
    assert.equal(capabilities.testing.mode, "static-validation");
  } finally {
    await cleanup(repositoryId);
  }
});


test("Java capability profile distinguishes an undeclared version from the selected default JDK", async () => {
  await ensureStorageDirectories();
  const repositoryId = randomUUID();
  const root = path.join(storagePaths.workspaces, repositoryId, "repo");

  try {
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "Login.java"), "public class Login { public static boolean ok(){ return true; } }\n", "utf8");

    await saveRepositoryMetadata({
      repositoryId,
      scan: {
        projectRoot: "repo",
        primaryProjectType: "java",
        statistics: {
          analysisFileCount: 1,
          categoryCounts: { source: 1, test: 0, configuration: 0, documentation: 0, "runtime-log": 0 },
          languageCounts: { java: 1 },
        },
        analysisFiles: [{ path: "Login.java", category: "source", language: "java" }],
      },
      projectDetection: {
        primaryProjectType: "java",
        detectedProjectTypes: ["java"],
        detectedLanguages: ["java"],
        analysisMode: "specialised",
      },
    });

    const capabilities = await getRepositoryCapabilities({ repositoryId });
    assert.equal(capabilities.runtimeProfiles.length, 1);
    const profile = capabilities.runtimeProfiles[0];
    assert.equal(profile.technology.name, "Java");
    assert.equal(profile.technology.version, null);
    assert.equal(profile.technology.versionSource, null);
    assert.equal(profile.runtime.declaredConstraint, null);
    assert.equal(profile.runtime.languageVersion, null);
    assert.equal(profile.runtime.selectedVersion, "21");
    assert.equal(profile.runtime.toolchainVersion, "21");
    assert.equal(profile.runtime.resolutionMode, "default");
    assert.equal(profile.dockerFallback.image, "eclipse-temurin:21-jdk");
  } finally {
    await cleanup(repositoryId);
  }
});

test("capability panel exposes framework version, required runtime, selected runtime and Docker fallback", async () => {
  await ensureStorageDirectories();
  const repositoryId = randomUUID();
  const root = path.join(storagePaths.workspaces, repositoryId, "repo");

  try {
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      name: "react-version-demo",
      dependencies: { react: "^18.3.1", "react-dom": "^18.3.1" },
      engines: { node: ">=18 <20" },
      scripts: { build: "vite build" },
    }), "utf8");
    await writeFile(path.join(root, "src", "App.jsx"), "export default function App(){ return <main>ok</main>; }\n", "utf8");

    await saveRepositoryMetadata({
      repositoryId,
      scan: {
        projectRoot: "repo",
        primaryProjectType: "react",
        statistics: {
          analysisFileCount: 2,
          categoryCounts: { source: 1, test: 0, configuration: 1, documentation: 0, "runtime-log": 0 },
          languageCounts: { "javascript-react": 1 },
        },
        analysisFiles: [
          { path: "package.json", category: "configuration" },
          { path: "src/App.jsx", category: "source", language: "javascript-react" },
        ],
      },
      projectDetection: {
        primaryProjectType: "react",
        detectedProjectTypes: ["react", "nodejs"],
        detectedLanguages: ["javascript-react"],
        packageProjects: [{ path: ".", packageManager: "npm", availableScripts: ["build"], projectTypes: ["nodejs", "react"] }],
        analysisMode: "specialised",
      },
    });

    const capabilities = await getRepositoryCapabilities({ repositoryId });
    assert.equal(capabilities.schemaVersion, "1.3");
    assert.equal(capabilities.dynamicFlow.runtimeVersionAutoDetection, true);
    assert.equal(capabilities.dynamicFlow.dockerRuntimeProfileAutoSelection, true);
    assert.equal(capabilities.runtimeProfiles.length, 1);

    const profile = capabilities.runtimeProfiles[0];
    assert.equal(profile.technology.name, "React");
    assert.equal(profile.technology.version, "^18.3.1");
    assert.equal(profile.technology.versionSource, "package.json");
    assert.equal(profile.runtime.family, "node");
    assert.equal(profile.runtime.declaredConstraint, ">=18 <20");
    assert.equal(profile.runtime.selectedVersion, "18");
    assert.equal(profile.dockerFallback.image, "node:18");
    assert.equal(profile.executionStrategy, "local-first-docker-fallback");
  } finally {
    await cleanup(repositoryId);
  }
});


test("strongest repository runtime evidence wins over a weaker duplicate profile for the same root and runtime family", async () => {
  await ensureStorageDirectories();
  const repositoryId = randomUUID();
  const root = path.join(storagePaths.workspaces, repositoryId, "repo");

  try {
    await mkdir(path.join(root, "src", "main", "java"), { recursive: true });
    await writeFile(path.join(root, "pom.xml"), `
<project>
  <modelVersion>4.0.0</modelVersion>
  <groupId>example</groupId>
  <artifactId>demo</artifactId>
  <version>1.0.0</version>
  <properties><maven.compiler.release>21</maven.compiler.release></properties>
</project>
`, "utf8");
    await writeFile(path.join(root, "src", "main", "java", "App.java"), "public class App {}\n", "utf8");

    await saveRepositoryMetadata({
      repositoryId,
      scan: {
        projectRoot: "repo",
        primaryProjectType: "java-maven",
        statistics: {
          analysisFileCount: 2,
          categoryCounts: { source: 1, test: 0, configuration: 1, documentation: 0, "runtime-log": 0 },
          languageCounts: { java: 1 },
        },
        analysisFiles: [
          { path: "pom.xml", category: "configuration" },
          { path: "src/main/java/App.java", category: "source", language: "java" },
        ],
      },
      projectDetection: {
        primaryProjectType: "java-maven",
        detectedProjectTypes: ["java-maven"],
        detectedLanguages: ["java"],
        analysisMode: "specialised",
      },
    });

    const capabilities = await getRepositoryCapabilities({ repositoryId });
    assert.equal(capabilities.runtimeProfiles.length, 1);
    const profile = capabilities.runtimeProfiles[0];
    assert.equal(profile.projectPath, ".");
    assert.equal(profile.runtime.family, "java");
    assert.equal(profile.runtime.selectedVersion, "21");
    assert.equal(profile.runtime.source, "pom.xml");
    assert.equal(profile.runtime.resolutionMode, "manifest");
    assert.equal(profile.dockerFallback.image, "maven:3.9.9-eclipse-temurin-21");
  } finally {
    await cleanup(repositoryId);
  }
});
