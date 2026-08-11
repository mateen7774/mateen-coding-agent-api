import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";

import { ensureStorageDirectories, storagePaths } from "../src/config/storagePaths.js";
import { saveRepositoryMetadata } from "../src/services/repositoryMetadataService.js";
import { discoverRepositoryDependencyPlan } from "../src/services/repositoryDependencyPreparationService.js";
import { buildDockerPackageBootstrapScript } from "../src/services/repositoryDockerExecutionService.js";
import { getDockerValidationToolchain } from "../src/services/repositoryDockerToolchainRegistryService.js";

const packageEcosystems = [
  "node", "python", "java-maven", "java-gradle", "dotnet", "go", "rust",
  "php-composer", "ruby", "dart", "swift", "elixir", "scala", "cpp-cmake",
];

test("package-managed Docker profiles use isolated Linux workspaces", () => {
  for (const ecosystem of packageEcosystems) {
    const profile = getDockerValidationToolchain(ecosystem);
    assert.ok(profile, `missing profile ${ecosystem}`);
    assert.equal(profile.packageIsolation, true, `${ecosystem} should isolate packages`);
    assert.equal(profile.workspaceMode, "package-isolated", `${ecosystem} should use package workspace`);
    assert.ok(profile.packageIsolationEcosystem);
  }
  assert.notEqual(getDockerValidationToolchain("cpp")?.workspaceMode, "package-isolated");
  assert.notEqual(getDockerValidationToolchain("java")?.workspaceMode, "package-isolated");
});

test("universal package bootstrap covers mainstream package managers", () => {
  const expected = new Map([
    ["node", "npm ci"],
    ["python", "python -m venv"],
    ["java-maven", "dependency:go-offline"],
    ["java-gradle", "dependencies --console=plain"],
    ["dotnet", "dotnet restore"],
    ["go", "go mod download"],
    ["rust", "cargo fetch"],
    ["php-composer", "composer install"],
    ["ruby", "bundle install"],
    ["dart", "dart pub get"],
    ["swift", "swift package resolve"],
    ["elixir", "mix deps.get"],
    ["scala", "sbt -Dsbt.supershell=false update"],
    ["cpp-cmake", "CMake + Conan/vcpkg/FetchContent"],
  ]);
  for (const [ecosystem, fragment] of expected) {
    const script = buildDockerPackageBootstrapScript({ ecosystem, command: ecosystem === "python" ? "python" : null, args: ecosystem === "python" ? ["-m", "pytest", "-q"] : [] });
    assert.match(script ?? "", new RegExp(fragment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `${ecosystem} bootstrap missing ${fragment}`);
  }
  assert.match(buildDockerPackageBootstrapScript({ ecosystem: "python", command: "python", args: ["-m", "pytest"] }), /pip install[^\n]*pytest/);
});

async function cleanup(repositoryId) {
  await rm(path.join(storagePaths.workspaces, repositoryId), { recursive: true, force: true });
  await rm(path.join(storagePaths.metadata, `${repositoryId}.json`), { force: true });
}

test("dependency plan advertises Docker package isolation for a polyglot repository", async () => {
  await ensureStorageDirectories();
  const repositoryId = randomUUID();
  const root = path.join(storagePaths.workspaces, repositoryId, "repo");
  try {
    const files = [
      ["web/package.json", '{"name":"web","devDependencies":{"typescript":"^5.8.0"}}'],
      ["api/requirements.txt", "pytest==8.3.0\n"],
      ["java/pom.xml", "<project></project>"],
      ["go/go.mod", "module example.com/demo\n\ngo 1.22\n"],
      ["rust/Cargo.toml", "[package]\nname='demo'\nversion='0.1.0'\n"],
    ];
    for (const [relative, content] of files) {
      const full = path.join(root, ...relative.split("/"));
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content, "utf8");
    }
    await saveRepositoryMetadata({
      repositoryId,
      scan: {
        projectRoot: "repo",
        detectedProjectTypes: ["nodejs", "python", "java-maven", "go", "rust"],
        analysisFiles: files.map(([filePath]) => ({ path: filePath, category: "configuration" })),
      },
      projectDetection: { detectedProjectTypes: ["nodejs", "python", "java-maven", "go", "rust"], detectedLanguages: [] },
    });
    const plan = await discoverRepositoryDependencyPlan({ repositoryId });
    for (const project of plan.projects.filter((item) => ["node", "python", "java-maven", "go", "rust"].includes(item.ecosystem))) {
      assert.equal(project.dockerPackageIsolation, true, `${project.id} should advertise Docker package isolation`);
    }
  } finally {
    await cleanup(repositoryId);
  }
});
