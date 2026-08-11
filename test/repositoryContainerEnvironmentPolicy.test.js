import test from "node:test";
import assert from "node:assert/strict";

import {
  buildDockerExecutableProbeCommandArgs,
  buildDockerExecutableProbeScript,
  dockerSystemShellArgs,
} from "../src/services/repositoryDockerExecutionService.js";

test("backend-owned Docker scripts use a non-login shell so image PATH is preserved", () => {
  assert.deepEqual(dockerSystemShellArgs("echo ok"), ["-c", "echo ok"]);
  assert.equal(dockerSystemShellArgs("echo ok").includes("-l"), false);
  assert.equal(dockerSystemShellArgs("echo ok").includes("-lc"), false);
});

test("generic Docker executable probe is language-agnostic and parameterised", () => {
  const probe = buildDockerExecutableProbeCommandArgs("future-tool");
  assert.equal(probe.command, "sh");
  assert.equal(probe.args[0], "-c");
  assert.equal(probe.args.at(-1), "future-tool");
  assert.equal(probe.args[1].includes("future-tool"), false, "planned executable must not be interpolated into shell code");
  assert.match(buildDockerExecutableProbeScript(), /command -v/);
  assert.match(buildDockerExecutableProbeScript(), /effective PATH/);
});

test("generic Docker executable probe supports repository-owned relative tools without ecosystem rules", () => {
  const probe = buildDockerExecutableProbeCommandArgs("./tools/verify");
  assert.equal(probe.command, "sh");
  assert.equal(probe.args.at(-1), "./tools/verify");
  assert.match(probe.args[1], /\*\/\*/);
  assert.match(probe.args[1], /-x/);
});
