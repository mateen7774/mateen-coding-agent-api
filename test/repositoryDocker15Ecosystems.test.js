import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";

import { ensureStorageDirectories, storagePaths } from "../src/config/storagePaths.js";
import { saveRepositoryMetadata } from "../src/services/repositoryMetadataService.js";
import { discoverRepositoryTestPlan } from "../src/services/repositoryTestVerificationService.js";
import { getDockerValidationToolchain, listDockerValidationToolchains } from "../src/services/repositoryDockerToolchainRegistryService.js";

async function cleanup(repositoryId) {
  await rm(path.join(storagePaths.workspaces, repositoryId), { recursive: true, force: true });
  await rm(path.join(storagePaths.metadata, `${repositoryId}.json`), { force: true });
}

test("Docker registry covers mainstream language/runtime ecosystems", () => {
  const required = [
    "node", "python", "java-maven", "java-gradle", "c", "cpp", "cpp-cmake",
    "dotnet", "go", "rust", "php", "php-composer", "ruby", "dart", "swift",
    "elixir", "scala",
  ];
  for (const ecosystem of required) {
    const profile = getDockerValidationToolchain(ecosystem);
    assert.ok(profile, `missing Docker profile: ${ecosystem}`);
    assert.ok(profile.image, `missing Docker image: ${ecosystem}`);
    assert.equal(profile.network, "none");
  }
  assert.ok(listDockerValidationToolchains().length >= 15);
  assert.equal(getDockerValidationToolchain("node")?.image, "node:22-bookworm-slim");
  assert.equal(getDockerValidationToolchain("java-maven")?.image, "maven:3.9.6-eclipse-temurin-21");
  assert.equal(getDockerValidationToolchain("java-gradle")?.image, "gradle:jdk21-corretto");
  assert.equal(getDockerValidationToolchain("cpp-cmake")?.image, "efficient-ai-cpp-cmake:3");
  assert.equal(getDockerValidationToolchain("go")?.image, "golang:latest");
  assert.equal(getDockerValidationToolchain("rust")?.image, "rust:latest");
  assert.equal(getDockerValidationToolchain("dart")?.image, "dart:latest");
  assert.equal(getDockerValidationToolchain("swift")?.image, "swift:latest");
  assert.equal(getDockerValidationToolchain("elixir")?.image, "elixir:latest");
  assert.match(getDockerValidationToolchain("scala")?.image ?? "", /^sbtscala\/scala-sbt:/);
});

test("polyglot test discovery advertises Docker fallback for common non-local toolchains", async () => {
  await ensureStorageDirectories();
  const repositoryId = randomUUID();
  const root = path.join(storagePaths.workspaces, repositoryId, "repo");
  try {
    const files = [
      ["go/go.mod", "module example.com/demo\n\ngo 1.22\n"],
      ["rust/Cargo.toml", "[package]\nname='demo'\nversion='0.1.0'\nedition='2021'\n"],
      ["dart/pubspec.yaml", "name: demo\nenvironment:\n  sdk: '>=3.0.0 <4.0.0'\n"],
      ["swift/Package.swift", "// swift-tools-version: 5.9\n"],
      ["elixir/mix.exs", "defmodule Demo.MixProject do\n  use Mix.Project\n  def project, do: [app: :demo, version: \"0.1.0\"]\nend\n"],
      ["scala/build.sbt", "scalaVersion := \"2.13.18\"\n"],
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
        analysisFiles: files.map(([filePath]) => ({ path: filePath, category: "configuration", language: "unknown-programming" })),
      },
      projectDetection: { detectedProjectTypes: [], detectedLanguages: [] },
    });
    const plan = await discoverRepositoryTestPlan({ repositoryId });
    const byEcosystem = new Map(plan.runners.map((runner) => [runner.ecosystem, runner]));
    for (const ecosystem of ["go", "rust", "dart", "swift", "elixir", "scala"]) {
      assert.equal(byEcosystem.get(ecosystem)?.dockerFallbackAvailable, true, `${ecosystem} should advertise Docker fallback`);
      assert.ok(byEcosystem.get(ecosystem)?.dockerImage);
    }
  } finally {
    await cleanup(repositoryId);
  }
});
