import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";

import { storagePaths, ensureStorageDirectories } from "../src/config/storagePaths.js";
import {
  adaptiveTaskFromExecutionForTesting,
} from "../src/services/repositoryTestVerificationService.js";
import {
  discoverRepositoryStaticValidationPlan,
  executeRepositoryStaticValidation,
} from "../src/services/repositoryStaticValidationService.js";

function staticPlan() {
  return {
    outcome: "execute",
    ecosystem: "unseen-toolchain",
    projectPath: ".",
    steps: [
      { phase: "static", command: "repo-validator", args: ["check"], evidencePath: "tooling.conf", network: false },
    ],
  };
}

test("AI static objective is represented as static validation rather than a failed test runner", () => {
  const passed = adaptiveTaskFromExecutionForTesting({
    recovery: {
      attempted: true,
      successful: true,
      plan: staticPlan(),
      execution: {
        successful: true,
        dockerImage: "example/toolchain:1",
        durationMs: 25,
        commands: [{ phase: "static", command: "repo-validator", args: ["check"], exitCode: 0, timedOut: false }],
        stdout: "validation ok",
        stderr: "",
      },
      attempts: [],
    },
  });

  assert.equal(passed.evidenceType, "static-validation");
  assert.equal(passed.successful, true);
  assert.equal(passed.validationCounts.passed, 1);
  assert.equal(passed.validationCounts.failed, 0);
  assert.equal(passed.runnerError, null);
  assert.equal(passed.executionState, "static-validation-passed");
});

test("non-zero AI static objective is a validation failure when the environment actually ran", () => {
  const failed = adaptiveTaskFromExecutionForTesting({
    recovery: {
      attempted: true,
      successful: false,
      plan: staticPlan(),
      execution: {
        successful: false,
        failureKind: "adaptive-command-failed",
        dockerImage: "example/toolchain:1",
        durationMs: 25,
        commands: [{ phase: "static", command: "repo-validator", args: ["check"], exitCode: 1, timedOut: false }],
        stdout: "",
        stderr: "source syntax invalid",
        interpretation: { environmentFailure: false, verdict: "execution-error", reason: "Validator ran and rejected source." },
      },
      attempts: [],
    },
  });

  assert.equal(failed.evidenceType, "static-validation");
  assert.equal(failed.successful, false);
  assert.equal(failed.toolchainUnavailable, false);
  assert.equal(failed.failureKind, "static-validation-failed");
  assert.equal(failed.validationCounts.failed, 1);
  assert.equal(failed.validationCounts.unavailable, 0);
});

test("environment failure is not counted as failed source validation", () => {
  const unavailable = adaptiveTaskFromExecutionForTesting({
    recovery: {
      attempted: true,
      successful: false,
      plan: staticPlan(),
      execution: {
        successful: false,
        failureKind: "toolchain-executable-unavailable",
        dockerImage: "example/toolchain:1",
        durationMs: 10,
        commands: [{ phase: "static", command: "repo-validator", args: ["check"], exitCode: 127, timedOut: false }],
        stdout: "",
        stderr: "planned executable unavailable",
        interpretation: { environmentFailure: true, verdict: "environment-error", reason: "Validator executable is unavailable." },
      },
      attempts: [],
    },
  });

  assert.equal(unavailable.evidenceType, "static-validation");
  assert.equal(unavailable.successful, false);
  assert.equal(unavailable.toolchainUnavailable, true);
  assert.equal(unavailable.failureKind, "validator-environment-unavailable");
  assert.equal(unavailable.validationCounts.failed, 0);
  assert.equal(unavailable.validationCounts.unavailable, 1);
});

test("deterministic static fallback never invokes host/WSL validators when Docker is unavailable", async () => {
  await ensureStorageDirectories();
  const repositoryId = randomUUID();
  const root = path.join(storagePaths.workspaces, repositoryId, "repo");
  const previousDocker = process.env.REPOSITORY_DOCKER_VALIDATION;
  process.env.REPOSITORY_DOCKER_VALIDATION = "false";

  const metadata = {
    repositoryId,
    scan: {
      projectRoot: "repo",
      analysisFiles: [
        { path: ".github/scripts/build.sh", category: "source", language: "bash" },
      ],
    },
    projectDetection: {
      primaryProjectType: "generic",
      detectedProjectTypes: ["generic"],
      detectedLanguages: ["bash"],
    },
  };

  try {
    await mkdir(path.join(root, ".github", "scripts"), { recursive: true });
    await writeFile(path.join(root, ".github", "scripts", "build.sh"), "#!/usr/bin/env bash\necho ok\n", "utf8");

    const plan = await discoverRepositoryStaticValidationPlan({ repositoryId, metadata, repositoryRoot: root });
    const shell = plan.validators.find((item) => item.ecosystem === "shell");
    assert.ok(shell);
    assert.equal(shell.hostExecutionAllowed, false);
    assert.match(shell.executionStrategy, /docker|unavailable/i);

    const result = await executeRepositoryStaticValidation({ repositoryId, metadata, repositoryRoot: root });
    const task = result.tasks.find((item) => item.ecosystem === "shell");
    assert.ok(task);
    assert.equal(task.hostExecutionAttempted, false);
    assert.equal(task.toolchainUnavailable, true);
    assert.equal(task.failureKind, "validator-environment-unavailable");
    assert.equal(task.validationCounts.failed, 0);
    assert.equal(task.validationCounts.unavailable, 1);
    assert.doesNotMatch(`${task.stdout}\n${task.stderr}`, /WSL|execvpe\(\/bin\/bash\)/i);
  } finally {
    if (previousDocker === undefined) delete process.env.REPOSITORY_DOCKER_VALIDATION;
    else process.env.REPOSITORY_DOCKER_VALIDATION = previousDocker;
    await rm(path.join(storagePaths.workspaces, repositoryId), { recursive: true, force: true });
  }
});
