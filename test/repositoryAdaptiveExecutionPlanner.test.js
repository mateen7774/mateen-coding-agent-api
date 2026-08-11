import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import { validateRepositoryAdaptivePlanForTesting } from "../src/services/repositoryAdaptiveExecutionPlannerService.js";

async function nodeProject() {
  const root = await mkdtemp(path.join(tmpdir(), "adaptive-plan-"));
  await writeFile(path.join(root, "package.json"), JSON.stringify({
    scripts: {
      "test:unit": "vitest run",
      build: "vite build",
    },
    devDependencies: { vitest: "^2.0.0" },
  }), "utf8");
  return root;
}

test("adaptive planner accepts a declared Node test script in an isolated plan", async () => {
  const repositoryRoot = await nodeProject();
  const result = await validateRepositoryAdaptivePlanForTesting({
    repositoryRoot,
    plan: {
      outcome: "execute",
      projectPath: ".",
      ecosystem: "node",
      useStandardBootstrap: true,
      runtimeVersion: "",
      confidence: "high",
      reason: "package.json declares test:unit",
      steps: [{
        phase: "test",
        command: "npm",
        args: ["run", "test:unit", "--", "--run"],
        network: false,
        purpose: "run repository-declared unit tests",
      }],
      notes: "",
    },
  });
  assert.equal(result.valid, true);
});

test("adaptive planner keeps objective commands framework-agnostic while rejecting shell metacharacters", async () => {
  const repositoryRoot = await nodeProject();
  const undeclared = await validateRepositoryAdaptivePlanForTesting({
    repositoryRoot,
    plan: {
      outcome: "execute",
      projectPath: ".",
      ecosystem: "node",
      useStandardBootstrap: true,
      runtimeVersion: "20",
      confidence: "medium",
      reason: "bad plan",
      steps: [{ phase: "test", command: "npm", args: ["run", "not-real"], network: false, purpose: "bad" }],
      notes: "",
    },
  });
  // The safety layer no longer carries a Node-script allow-list. An unknown or
  // mistaken objective target is allowed into the isolated no-network runner,
  // where the generic executable/result interpreter and Gemini recovery can
  // classify it from real repository evidence instead of needing a backend
  // source-code patch.
  assert.equal(undeclared.valid, true);

  const injection = await validateRepositoryAdaptivePlanForTesting({
    repositoryRoot,
    plan: {
      outcome: "execute",
      projectPath: ".",
      ecosystem: "node",
      useStandardBootstrap: false,
      runtimeVersion: "20",
      confidence: "low",
      reason: "bad plan",
      steps: [{ phase: "prepare", command: "npm", args: ["install", ";rm"], network: true, purpose: "bad" }, { phase: "test", command: "npm", args: ["run", "test:unit"], network: false, purpose: "test" }],
      notes: "",
    },
  });
  assert.equal(injection.valid, false);
});

test("adaptive planner rejects path traversal and networked test steps", async () => {
  const repositoryRoot = await nodeProject();
  const traversal = await validateRepositoryAdaptivePlanForTesting({
    repositoryRoot,
    plan: {
      outcome: "execute",
      projectPath: "../outside",
      ecosystem: "node",
      useStandardBootstrap: true,
      runtimeVersion: "",
      confidence: "low",
      reason: "bad path",
      steps: [{ phase: "test", command: "npm", args: ["run", "test:unit"], network: false, purpose: "test" }],
      notes: "",
    },
  });
  assert.equal(traversal.valid, false);

  const networkedTest = await validateRepositoryAdaptivePlanForTesting({
    repositoryRoot,
    plan: {
      outcome: "execute",
      projectPath: ".",
      ecosystem: "node",
      useStandardBootstrap: true,
      runtimeVersion: "",
      confidence: "low",
      reason: "network test",
      steps: [{ phase: "test", command: "npm", args: ["run", "test:unit"], network: true, purpose: "test" }],
      notes: "",
    },
  });
  assert.equal(networkedTest.valid, false);
});

test("adaptive planner accepts an unseen ecosystem when the repository provides its own safe runner", async () => {
  const repositoryRoot = await nodeProject();
  const { mkdir } = await import("node:fs/promises");
  await mkdir(path.join(repositoryRoot, "tools"), { recursive: true });
  await writeFile(path.join(repositoryRoot, "tools", "project-test"), "#!/usr/bin/env node\nprocess.exit(0);\n", "utf8");

  const result = await validateRepositoryAdaptivePlanForTesting({
    repositoryRoot,
    plan: {
      outcome: "execute",
      projectPath: ".",
      ecosystem: "future-custom-build-system",
      dockerProfile: "node",
      useStandardBootstrap: true,
      runtimeVersion: "",
      confidence: "high",
      reason: "Repository provides tools/project-test",
      steps: [{
        phase: "test",
        command: "./tools/project-test",
        args: [],
        network: false,
        purpose: "run the repository-provided test entrypoint",
      }],
      notes: "",
    },
  });

  assert.equal(result.valid, true);
  assert.equal(result.plan.dockerProfile, "node");
});

test("dynamic command policy still rejects dangerous executables", async () => {
  const repositoryRoot = await nodeProject();
  const result = await validateRepositoryAdaptivePlanForTesting({
    repositoryRoot,
    plan: {
      outcome: "execute",
      projectPath: ".",
      ecosystem: "future-custom-build-system",
      dockerProfile: "node",
      useStandardBootstrap: true,
      runtimeVersion: "",
      confidence: "low",
      reason: "unsafe",
      steps: [{ phase: "test", command: "bash", args: ["script.sh"], network: false, purpose: "unsafe" }],
      notes: "",
    },
  });
  assert.equal(result.valid, false);
});

test("universal adaptive profile accepts an unseen safe toolchain without a backend ecosystem branch", async () => {
  const repositoryRoot = await nodeProject();
  await writeFile(path.join(repositoryRoot, "README.md"), "Run verification with: zig build test\n", "utf8");

  const result = await validateRepositoryAdaptivePlanForTesting({
    repositoryRoot,
    plan: {
      outcome: "execute",
      projectPath: ".",
      ecosystem: "zig-future-project",
      dockerProfile: "universal",
      dockerImage: "",
      dockerImageEvidencePath: "",
      systemPackages: ["zig"],
      useStandardBootstrap: false,
      runtimeVersion: "",
      confidence: "high",
      reason: "README declares zig build test and universal Ubuntu can provision the tool",
      steps: [{
        phase: "test",
        command: "zig",
        args: ["build", "test"],
        network: false,
        purpose: "run repository verification",
        evidencePath: "README.md",
      }],
      notes: "",
    },
  });

  assert.equal(result.valid, true);
  assert.equal(result.plan.dockerProfile, "universal");
});

test("repository-image profile requires the exact image to be present in repository evidence", async () => {
  const repositoryRoot = await nodeProject();
  await writeFile(path.join(repositoryRoot, "Dockerfile"), "FROM julia:1.11\nWORKDIR /workspace\n", "utf8");

  const good = await validateRepositoryAdaptivePlanForTesting({
    repositoryRoot,
    plan: {
      outcome: "execute",
      projectPath: ".",
      ecosystem: "julia",
      dockerProfile: "repository-image",
      dockerImage: "julia:1.11",
      dockerImageEvidencePath: "Dockerfile",
      systemPackages: [],
      useStandardBootstrap: false,
      runtimeVersion: "1.11",
      confidence: "high",
      reason: "Dockerfile declares the execution image",
      steps: [{ phase: "test", command: "julia", args: ["--project=.", "test/runtests.jl"], network: false, purpose: "tests", evidencePath: "Dockerfile" }],
      notes: "",
    },
  });
  assert.equal(good.valid, true);

  const hallucinated = await validateRepositoryAdaptivePlanForTesting({
    repositoryRoot,
    plan: {
      outcome: "execute",
      projectPath: ".",
      ecosystem: "julia",
      dockerProfile: "repository-image",
      dockerImage: "julia:9.99",
      dockerImageEvidencePath: "Dockerfile",
      systemPackages: [],
      useStandardBootstrap: false,
      runtimeVersion: "",
      confidence: "low",
      reason: "invented image",
      steps: [{ phase: "test", command: "julia", args: ["test/runtests.jl"], network: false, purpose: "tests", evidencePath: "Dockerfile" }],
      notes: "",
    },
  });
  assert.equal(hallucinated.valid, false);
});

test("unfamiliar networked prepare tools require repository evidence while objective commands stay framework-agnostic", async () => {
  const repositoryRoot = await nodeProject();
  await writeFile(path.join(repositoryRoot, "README.md"), "Setup: uv sync --frozen\nTest: uv run pytest\n", "utf8");

  const supported = await validateRepositoryAdaptivePlanForTesting({
    repositoryRoot,
    plan: {
      outcome: "execute",
      projectPath: ".",
      ecosystem: "python-uv",
      dockerProfile: "universal",
      dockerImage: "",
      dockerImageEvidencePath: "",
      systemPackages: ["python3", "python3-pip"],
      useStandardBootstrap: false,
      runtimeVersion: "",
      confidence: "medium",
      reason: "README provides the custom package manager workflow",
      steps: [
        { phase: "prepare", command: "uv", args: ["sync", "--frozen"], network: true, purpose: "dependencies", evidencePath: "README.md" },
        { phase: "test", command: "uv", args: ["run", "pytest"], network: false, purpose: "tests", evidencePath: "README.md" },
      ],
      notes: "",
    },
  });
  assert.equal(supported.valid, true);

  const unsupported = await validateRepositoryAdaptivePlanForTesting({
    repositoryRoot,
    plan: {
      outcome: "execute",
      projectPath: ".",
      ecosystem: "unknown",
      dockerProfile: "universal",
      dockerImage: "",
      dockerImageEvidencePath: "",
      systemPackages: ["python3"],
      useStandardBootstrap: false,
      runtimeVersion: "",
      confidence: "low",
      reason: "unsupported prepare command",
      steps: [
        { phase: "prepare", command: "mysterypm", args: ["install"], network: true, purpose: "dependencies", evidencePath: "README.md" },
        { phase: "test", command: "mysterypm", args: ["test"], network: false, purpose: "tests", evidencePath: "README.md" },
      ],
      notes: "",
    },
  });
  assert.equal(unsupported.valid, false);
});

test("universal dynamic profile can run a repository-owned shell test script without granting arbitrary shell commands", async () => {
  const repositoryRoot = await nodeProject();
  const { mkdir } = await import("node:fs/promises");
  await mkdir(path.join(repositoryRoot, "scripts"), { recursive: true });
  await writeFile(path.join(repositoryRoot, "scripts", "verify.sh"), "#!/bin/sh\necho ok\n", "utf8");

  const safeScript = await validateRepositoryAdaptivePlanForTesting({
    repositoryRoot,
    plan: {
      outcome: "execute",
      projectPath: ".",
      ecosystem: "unknown-shell-driven-project",
      dockerProfile: "universal",
      systemPackages: ["bash"],
      useStandardBootstrap: false,
      runtimeVersion: "",
      confidence: "high",
      reason: "Repository contains its own verification script",
      steps: [{
        phase: "test",
        command: "bash",
        args: ["scripts/verify.sh"],
        network: false,
        purpose: "run repository-owned test script",
        evidencePath: "scripts/verify.sh",
      }],
      notes: "",
    },
  });
  assert.equal(safeScript.valid, true);

  const arbitraryShell = await validateRepositoryAdaptivePlanForTesting({
    repositoryRoot,
    plan: {
      outcome: "execute",
      projectPath: ".",
      ecosystem: "unknown-shell-driven-project",
      dockerProfile: "universal",
      systemPackages: ["bash"],
      useStandardBootstrap: false,
      runtimeVersion: "",
      confidence: "low",
      reason: "unsafe shell command",
      steps: [{
        phase: "test",
        command: "bash",
        args: ["-c", "echo unsafe"],
        network: false,
        purpose: "unsafe",
        evidencePath: "",
      }],
      notes: "",
    },
  });
  assert.equal(arbitraryShell.valid, false);
});
