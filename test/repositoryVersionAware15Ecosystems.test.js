import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";

import { detectProjectRuntimeRequirement, runtimeVersionSupport } from "../src/services/repositoryRuntimeVersionDetectionService.js";
import { getDockerValidationToolchain } from "../src/services/repositoryDockerToolchainRegistryService.js";

async function withProject(files, fn) {
  const root = await mkdtemp(path.join(os.tmpdir(), "runtime-aware-"));
  try {
    for (const [relative, content] of Object.entries(files)) {
      const full = path.join(root, ...relative.split("/"));
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content, "utf8");
    }
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const cases = [
  {
    name: "Node",
    ecosystem: "node",
    files: { "package.json": JSON.stringify({ engines: { node: ">=18 <20" } }) },
    expectedVersion: "18",
    expectedImage: "node:18",
  },
  {
    name: "Python",
    ecosystem: "python",
    files: { "pyproject.toml": '[project]\nrequires-python = ">=3.10,<3.12"\n' },
    expectedVersion: "3.11",
    expectedImage: "python:3.11-slim",
  },
  {
    name: "Java Maven",
    ecosystem: "java-maven",
    files: { "pom.xml": '<project><properties><maven.compiler.release>17</maven.compiler.release></properties></project>' },
    expectedVersion: "17",
    expectedImage: "maven:3.9.9-eclipse-temurin-17",
  },
  {
    name: "Kotlin Gradle/JVM",
    ecosystem: "java-gradle",
    files: { "build.gradle.kts": 'plugins { kotlin("jvm") version "1.9.24" }\njava { toolchain { languageVersion.set(JavaLanguageVersion.of(17)) } }\n' },
    expectedVersion: "17",
    expectedImage: "gradle:jdk17",
  },
  {
    name: ".NET",
    ecosystem: "dotnet",
    files: { "App.csproj": '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net6.0</TargetFramework></PropertyGroup></Project>' },
    expectedVersion: "6.0",
    expectedImage: "mcr.microsoft.com/dotnet/sdk:6.0",
  },
  {
    name: "Go",
    ecosystem: "go",
    files: { "go.mod": 'module example.com/demo\n\ngo 1.22\n' },
    expectedVersion: "1.22",
    expectedImage: "golang:1.22",
  },
  {
    name: "Rust",
    ecosystem: "rust",
    files: { "rust-toolchain.toml": '[toolchain]\nchannel = "1.78.0"\n', "Cargo.toml": '[package]\nname="demo"\nversion="0.1.0"\n' },
    expectedVersion: "1.78",
    expectedImage: "rust:1.78",
  },
  {
    name: "PHP",
    ecosystem: "php",
    files: { "composer.json": JSON.stringify({ require: { php: ">=8.1 <8.3" } }) },
    expectedVersion: "8.2",
    expectedImage: "php:8.2-cli",
  },
  {
    name: "Ruby",
    ecosystem: "ruby",
    files: { ".ruby-version": "3.1.4\n", "Gemfile": "source 'https://rubygems.org'\n" },
    expectedVersion: "3.1",
    expectedImage: "ruby:3.1",
  },
  {
    name: "Dart legacy",
    ecosystem: "dart",
    files: { "pubspec.yaml": "name: demo\nenvironment:\n  sdk: '>=2.10.0 <3.0.0'\n" },
    expectedVersion: "2.19.6",
    expectedImage: "efficient-ai-dart-sdk:2.19.6",
  },
  {
    name: "Swift",
    ecosystem: "swift",
    files: { "Package.swift": "// swift-tools-version: 5.9\n" },
    expectedVersion: "5.9",
    expectedImage: "swift:5.9",
  },
  {
    name: "Elixir",
    ecosystem: "elixir",
    files: { "mix.exs": 'def project, do: [elixir: "~> 1.14"]\n' },
    expectedVersion: "1.18",
    expectedImage: "elixir:1.18",
  },
];

for (const entry of cases) {
  test(`${entry.name} manifest selects a version-aware Docker image`, async () => {
    await withProject(entry.files, async (root) => {
      const requirement = await detectProjectRuntimeRequirement({ ecosystem: entry.ecosystem, repositoryRoot: root, projectPath: "." });
      assert.equal(requirement.compatible, true);
      assert.equal(requirement.selectedVersion, entry.expectedVersion);
      const spec = getDockerValidationToolchain(requirement.dockerEcosystem ?? entry.ecosystem, { runtimeVersion: requirement.selectedVersion, runtimeRequirement: requirement });
      assert.equal(spec.image, entry.expectedImage);
      assert.equal(spec.network, "none");
    });
  });
}


test("Java without a declared runtime keeps declaration fields empty while selecting the supported default JDK", async () => {
  await withProject({ "Login.java": "public class Login {}\n" }, async (root) => {
    const requirement = await detectProjectRuntimeRequirement({ ecosystem: "java", repositoryRoot: root, projectPath: "." });
    assert.equal(requirement.declaredConstraint, null);
    assert.equal(requirement.languageVersion, null);
    assert.equal(requirement.source, null);
    assert.equal(requirement.resolutionMode, "default");
    assert.equal(requirement.selectedVersion, "21");
    assert.equal(requirement.toolchainVersion, "21");
    assert.equal(getDockerValidationToolchain("java", { runtimeVersion: requirement.selectedVersion })?.image, "eclipse-temurin:21-jdk");
  });
});

test("Scala version is detected but remains project-managed by sbt", async () => {
  await withProject({ "build.sbt": 'scalaVersion := "2.13.14"\n' }, async (root) => {
    const requirement = await detectProjectRuntimeRequirement({ ecosystem: "scala", repositoryRoot: root });
    assert.equal(requirement.selectedVersion, "2.13.14");
    assert.equal(requirement.resolutionMode, "project-managed");
    const spec = getDockerValidationToolchain("scala", { runtimeVersion: requirement.selectedVersion });
    assert.match(spec.image, /^sbtscala\/scala-sbt:/);
  });
});

test("C++ language standard is detected and mapped to the managed GCC toolchain", async () => {
  await withProject({ "CMakeLists.txt": "cmake_minimum_required(VERSION 3.16)\nset(CMAKE_CXX_STANDARD 20)\n" }, async (root) => {
    const requirement = await detectProjectRuntimeRequirement({ ecosystem: "cpp-cmake", repositoryRoot: root });
    assert.equal(requirement.languageVersion, "c++20");
    assert.equal(requirement.toolchainVersion, "gcc-14");
    assert.equal(getDockerValidationToolchain("cpp-cmake")?.image, "efficient-ai-cpp-cmake:3");
  });
});

test("15 requested language families are declared version-aware", () => {
  assert.deepEqual(runtimeVersionSupport.versionAwareFamilies, [
    "node", "python", "java", "kotlin", "c", "cpp", "dotnet", "go", "rust",
    "php", "ruby", "dart", "swift", "elixir", "scala",
  ]);
});

test("PHP Composer gets a PHP-version-specific managed image", () => {
  const spec = getDockerValidationToolchain("php-composer", { runtimeVersion: "8.1" });
  assert.equal(spec.image, "efficient-ai-php-composer:8.1");
  assert.match(spec.managedBuild?.dockerfile ?? "", /docker[\\/]php-composer[\\/]Dockerfile$/);
  assert.equal(spec.managedBuild?.buildArgs?.PHP_VERSION, "8.1");
});
