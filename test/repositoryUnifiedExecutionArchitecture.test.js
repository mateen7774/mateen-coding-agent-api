import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";

import {
  normaliseUniversalStepsForTesting,
  isUniversalInfrastructureFailure,
} from "../src/services/repositoryUniversalExecutionEngineService.js";
import { prepareRepositoryDependencies } from "../src/services/repositoryDependencyPreparationService.js";

const PREPARATION_ROOT = path.resolve(process.cwd(), "storage", "analysis", "dependency-preparation");

test("unified engine preserves arbitrary evidence-backed command names without language branches", () => {
  const steps = normaliseUniversalStepsForTesting([
    { phase: "prepare", command: "future-pkg", args: ["sync"], network: true },
    { phase: "test", command: "future-runner", args: ["verify"], network: true },
  ]);

  assert.equal(steps[0].command, "future-pkg");
  assert.equal(steps[0].network, true);
  assert.equal(steps[1].command, "future-runner");
  assert.equal(steps[1].network, false, "objective steps never gain network access");
});

test("unified infrastructure classification is independent of language and runner output", () => {
  assert.equal(isUniversalInfrastructureFailure({ failureKind: "toolchain-executable-unavailable" }), true);
  assert.equal(isUniversalInfrastructureFailure({ failureKind: "adaptive-command-failed", exitCode: 1 }), false);
  assert.equal(isUniversalInfrastructureFailure({ successful: true, exitCode: 0 }), false);
});

test("AI-first dependency endpoint delegates preparation to the unified execution plan", async () => {
  const repositoryId = randomUUID();
  const analysisId = randomUUID();
  const previousMode = process.env.REPOSITORY_AI_EXECUTION_MODE;
  process.env.REPOSITORY_AI_EXECUTION_MODE = "always";
  try {
    const result = await prepareRepositoryDependencies({ repositoryId, analysisId, reason: "architecture-test" });
    assert.equal(result.status, "not-required");
    assert.equal(result.executionMode, "unified-adaptive");
    assert.equal(result.tasks.length, 0);
    assert.match(result.message, /unified Docker execution plan/i);
  } finally {
    if (previousMode === undefined) delete process.env.REPOSITORY_AI_EXECUTION_MODE;
    else process.env.REPOSITORY_AI_EXECUTION_MODE = previousMode;
    await rm(path.join(PREPARATION_ROOT, repositoryId), { recursive: true, force: true });
  }
});
