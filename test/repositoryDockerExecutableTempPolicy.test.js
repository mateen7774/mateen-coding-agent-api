import test from "node:test";
import assert from "node:assert/strict";
import {
  buildDockerExecutableTmpfsSpec,
  buildDockerRunArgs,
  buildNodeDependencyContainerArgs,
} from "../src/services/repositoryDockerExecutionService.js";

test("temporary execution policy is ecosystem-agnostic and explicitly executable", () => {
  const spec = buildDockerExecutableTmpfsSpec("256m");
  assert.equal(spec, "/tmp:rw,exec,nosuid,nodev,size=256m");
  assert.match(spec, /(?:^|,)exec(?:,|$)/);
  assert.doesNotMatch(spec, /(?:^|,)noexec(?:,|$)/);
});

test("generic bind validation gets executable isolated tmpfs", () => {
  const args = buildDockerRunArgs({
    repositoryRoot: "/tmp/repo",
    cwd: "/tmp/repo",
    image: "example/toolchain:1",
    command: "future-test-tool",
    args: ["test"],
    spec: {},
  });
  const i = args.indexOf("--tmpfs");
  assert.notEqual(i, -1);
  assert.equal(args[i + 1], "/tmp:rw,exec,nosuid,nodev,size=256m");
});

test("dependency containers use the same executable temp policy", () => {
  const args = buildNodeDependencyContainerArgs({
    cwd: "/tmp/repo",
    image: "example/toolchain:1",
    spec: {},
    volumeName: "ai-agent-test-volume",
    command: "future-test-tool",
    args: ["test"],
  });
  const i = args.indexOf("--tmpfs");
  assert.notEqual(i, -1);
  assert.equal(args[i + 1], "/tmp:rw,exec,nosuid,nodev,size=256m");
});
