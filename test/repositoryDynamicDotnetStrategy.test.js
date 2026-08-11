import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";

import { discoverDotnetRepositoryStrategy, isDotnetToolchainUnavailableOutput } from "../src/services/dotnetRepositoryStrategyService.js";
import { parseRuntimeEvidenceText } from "../src/services/repositoryRuntimeEvidenceService.js";
import { parseTestOutput, discoverRepositoryTestPlan } from "../src/services/repositoryTestVerificationService.js";
import { discoverRepositoryDependencyPlan } from "../src/services/repositoryDependencyPreparationService.js";
import { ensureStorageDirectories, storagePaths } from "../src/config/storagePaths.js";
import { saveRepositoryMetadata } from "../src/services/repositoryMetadataService.js";
import { getRepositoryCapabilities } from "../src/services/repositoryCapabilityService.js";

async function tempRoot() {
  return mkdtemp(path.join(os.tmpdir(), "ai-agent-dotnet-"));
}

async function cleanupRepository(repositoryId) {
  await rm(path.join(storagePaths.workspaces, repositoryId), { recursive: true, force: true });
  await rm(path.join(storagePaths.metadata, `${repositoryId}.json`), { force: true });
}

test(".NET strategy collapses duplicate nested solutions and does not invent tests", async () => {
  const root = await tempRoot();
  try {
    await mkdir(path.join(root, "CalcMachine"), { recursive: true });
    await writeFile(
      path.join(root, "CalcMachine.sln"),
      'Project("{A}") = "CalcMachine", "CalcMachine\\CalcMachine.csproj", "{B}"\nEndProject\n',
      "utf8",
    );
    await writeFile(
      path.join(root, "CalcMachine", "CalcMachine.sln"),
      'Project("{A}") = "CalcMachine", "CalcMachine.csproj", "{B}"\nEndProject\n',
      "utf8",
    );
    await writeFile(
      path.join(root, "CalcMachine", "CalcMachine.csproj"),
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>',
      "utf8",
    );

    const analysisFiles = [
      { path: "CalcMachine.sln", category: "configuration" },
      { path: "CalcMachine/CalcMachine.sln", category: "configuration" },
      { path: "CalcMachine/CalcMachine.csproj", category: "configuration" },
    ];
    const strategy = await discoverDotnetRepositoryStrategy({ repositoryRoot: root, analysisFiles });

    assert.equal(strategy.detected, true);
    assert.equal(strategy.selectedSolutions.length, 1);
    assert.equal(strategy.selectedSolutions[0].path, "CalcMachine.sln");
    assert.equal(strategy.duplicateSolutionCount, 1);
    assert.equal(strategy.restoreTargets.length, 1);
    assert.equal(strategy.restoreTargets[0].path, "CalcMachine.sln");
    assert.equal(strategy.testTargets.length, 0);
    assert.equal(strategy.noTestProjectDetected, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(".NET strategy detects real test project and targets it once", async () => {
  const root = await tempRoot();
  try {
    await mkdir(path.join(root, "src", "App"), { recursive: true });
    await mkdir(path.join(root, "tests", "App.Tests"), { recursive: true });
    await writeFile(
      path.join(root, "App.sln"),
      [
        'Project("{A}") = "App", "src\\App\\App.csproj", "{B}"',
        "EndProject",
        'Project("{A}") = "App.Tests", "tests\\App.Tests\\App.Tests.csproj", "{C}"',
        "EndProject",
      ].join("\n"),
      "utf8",
    );
    await writeFile(path.join(root, "src", "App", "App.csproj"), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>', "utf8");
    await writeFile(
      path.join(root, "tests", "App.Tests", "App.Tests.csproj"),
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.10.0" /><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup></Project>',
      "utf8",
    );

    const analysisFiles = [
      { path: "App.sln", category: "configuration" },
      { path: "src/App/App.csproj", category: "configuration" },
      { path: "tests/App.Tests/App.Tests.csproj", category: "configuration" },
    ];
    const strategy = await discoverDotnetRepositoryStrategy({ repositoryRoot: root, analysisFiles });

    assert.equal(strategy.restoreTargets.length, 1);
    assert.equal(strategy.restoreTargets[0].path, "App.sln");
    assert.equal(strategy.testTargets.length, 1);
    assert.equal(strategy.testTargets[0].path, "tests/App.Tests/App.Tests.csproj");
    assert.ok(strategy.testTargets[0].testReasons.includes("IsTestProject=true"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("dynamic .NET dependency/test plans dedupe solution and only expose actual test project", async () => {
  await ensureStorageDirectories();
  const repositoryId = randomUUID();
  const root = path.join(storagePaths.workspaces, repositoryId, "repo");
  try {
    await mkdir(path.join(root, "src", "App"), { recursive: true });
    await mkdir(path.join(root, "tests", "App.Tests"), { recursive: true });
    await writeFile(path.join(root, "App.sln"), 'Project("{A}") = "App.Tests", "tests\\App.Tests\\App.Tests.csproj", "{C}"\nEndProject\n', "utf8");
    await writeFile(path.join(root, "tests", "App.Tests", "App.Tests.csproj"), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.10.0" /></ItemGroup></Project>', "utf8");
    await writeFile(path.join(root, "src", "App", "App.csproj"), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>', "utf8");

    await saveRepositoryMetadata({
      repositoryId,
      scan: {
        projectRoot: "repo",
        detectedProjectTypes: ["dotnet"],
        analysisFiles: [
          { path: "App.sln", category: "configuration" },
          { path: "src/App/App.csproj", category: "configuration" },
          { path: "tests/App.Tests/App.Tests.csproj", category: "configuration" },
        ],
        statistics: { analysisFileCount: 3, categoryCounts: { configuration: 3 }, languageCounts: { csharp: 2 } },
      },
      projectDetection: { primaryProjectType: "dotnet", detectedProjectTypes: ["dotnet"], detectedLanguages: ["csharp"] },
    });

    const deps = await discoverRepositoryDependencyPlan({ repositoryId });
    assert.equal(deps.projectCount, 1);
    assert.equal(deps.projects[0].id, "dotnet:App.sln");
    assert.deepEqual(deps.projects[0].commands[0].args, ["--version"]);
    assert.deepEqual(deps.projects[0].commands[1].args, ["restore", "App.sln", "--nologo"]);

    const tests = await discoverRepositoryTestPlan({ repositoryId });
    assert.equal(tests.runnerCount, 1);
    assert.equal(tests.runners[0].id, "dotnet:tests/App.Tests/App.Tests.csproj");
    assert.deepEqual(tests.runners[0].commands[0].args, ["test", "App.Tests.csproj", "--nologo", "--verbosity", "minimal", "--no-restore"]);
  } finally {
    await cleanupRepository(repositoryId);
  }
});

test("C# compiler and .NET exception evidence map to repository files", () => {
  const metadata = {
    scan: {
      analysisFiles: [
        { path: "CalcMachine/Calculator.cs", category: "source" },
        { path: "CalcMachine/Program.cs", category: "source" },
      ],
    },
  };
  const text = [
    'C:\\repo\\CalcMachine\\Calculator.cs(12,34): error CS1002: ; expected [C:\\repo\\CalcMachine\\CalcMachine.csproj]',
    'System.InvalidOperationException: bad state',
    '   at CalcMachine.Program.Main() in C:\\repo\\CalcMachine\\Program.cs:line 27',
  ].join("\n");
  const items = parseRuntimeEvidenceText({ text, metadata, source: "test-runner", stage: "baseline", ecosystem: "dotnet" });
  assert.ok(items.some((item) => item.filePath === "CalcMachine/Calculator.cs" && item.line === 12 && item.errorType === "CS1002"));
  assert.ok(items.some((item) => item.filePath === "CalcMachine/Program.cs" && item.line === 27 && item.errorType === "InvalidOperationException"));
});

test("parses alternate VSTest summary", () => {
  const counts = parseTestOutput("Total tests: 4. Passed: 3. Failed: 1. Skipped: 0.", 1);
  assert.deepEqual(counts, { total: 4, passed: 3, failed: 1, skipped: 0 });
});


test("CalcMachine-style app-only .NET repo reports one project root and no invented test runner", async () => {
  await ensureStorageDirectories();
  const repositoryId = randomUUID();
  const root = path.join(storagePaths.workspaces, repositoryId, "repo");
  try {
    await mkdir(path.join(root, "CalcMachine"), { recursive: true });
    await writeFile(path.join(root, "CalcMachine.sln"), 'Project("{A}") = "CalcMachine", "CalcMachine\\CalcMachine.csproj", "{B}"\nEndProject\n', "utf8");
    await writeFile(path.join(root, "CalcMachine", "CalcMachine.sln"), 'Project("{A}") = "CalcMachine", "CalcMachine.csproj", "{B}"\nEndProject\n', "utf8");
    await writeFile(path.join(root, "CalcMachine", "CalcMachine.csproj"), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><OutputType>Exe</OutputType></PropertyGroup></Project>', "utf8");
    await writeFile(path.join(root, "CalcMachine", "Program.cs"), 'Console.WriteLine("hello");\n', "utf8");

    await saveRepositoryMetadata({
      repositoryId,
      scan: {
        projectRoot: "repo",
        detectedProjectTypes: ["dotnet"],
        analysisFiles: [
          { path: "CalcMachine.sln", category: "configuration" },
          { path: "CalcMachine/CalcMachine.sln", category: "configuration" },
          { path: "CalcMachine/CalcMachine.csproj", category: "configuration" },
          { path: "CalcMachine/Program.cs", category: "source", language: "csharp" },
        ],
        statistics: { analysisFileCount: 4, categoryCounts: { configuration: 3, source: 1 }, languageCounts: { csharp: 1 } },
      },
      projectDetection: { primaryProjectType: "dotnet", detectedProjectTypes: ["dotnet"], detectedLanguages: ["csharp"] },
    });

    const capabilities = await getRepositoryCapabilities({ repositoryId });
    assert.equal(capabilities.projectCount, 1);
    assert.equal(capabilities.repositoryShape, "single-project");
    assert.equal(capabilities.projectRoots.filter((item) => item.ecosystem === "dotnet").length, 1);
    assert.equal(capabilities.testing.runnerCount, 0);
    assert.equal(capabilities.testing.available, true);
    assert.equal(capabilities.testing.realTestsAvailable, false);
    assert.equal(capabilities.testing.staticValidationFallbackAvailable, true);
    assert.equal(capabilities.testing.mode, "static-validation");
    assert.equal(capabilities.testing.dotnet.noTestProjectDetected, true);
    assert.equal(capabilities.testing.dotnet.duplicateSolutionsRemoved, 1);
  } finally {
    await cleanupRepository(repositoryId);
  }
});


test("recognises missing dotnet SDK/CLI output without treating it as a repository bug", () => {
  assert.equal(isDotnetToolchainUnavailableOutput("'dotnet' is not recognized as an internal or external command"), true);
  assert.equal(isDotnetToolchainUnavailableOutput("A compatible .NET SDK was not found."), true);
  assert.equal(isDotnetToolchainUnavailableOutput("Calculator.cs(2,3): error CS1002: ; expected"), false);
});
