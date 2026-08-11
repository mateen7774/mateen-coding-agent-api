import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";

import {
  buildDockerRunArgs,
  resolveDockerWorkspaceLayout,
} from "../src/services/repositoryDockerExecutionService.js";

async function nestedRepository(projectPath) {
  const root = await mkdtemp(path.join(tmpdir(), "full-tree-docker-"));
  const cwd = path.join(root, ...projectPath.split("/"));
  await mkdir(cwd, { recursive: true });
  return { root, cwd };
}

for (const fixture of [
  { name: ".NET nested tests", projectPath: "tests/Billing.Core.Tests" },
  { name: "Java nested module", projectPath: "modules/orders-service" },
  { name: "Node workspace package", projectPath: "packages/api" },
  { name: "Python src/test application", projectPath: "apps/inventory" },
]) {
  test(`Docker preserves the complete repository tree for ${fixture.name}`, async () => {
    const { root, cwd } = await nestedRepository(fixture.projectPath);
    const layout = resolveDockerWorkspaceLayout({ repositoryRoot: root, cwd });
    assert.equal(layout.relativeCwd.replaceAll("\\", "/"), fixture.projectPath);
    assert.equal(layout.containerWorkdir, `/workspace/${fixture.projectPath}`);

    const args = buildDockerRunArgs({
      repositoryRoot: root,
      cwd,
      image: "example/toolchain:latest",
      command: "tool",
      args: ["test"],
      spec: { network: "none", security: {} },
    });
    const joined = args.join(" ");
    assert.match(joined, new RegExp(`source=${root.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&")},target=/workspace,readonly`));
    assert.ok(args.includes(`/workspace/${fixture.projectPath}`));
    assert.equal(joined.includes(`source=${cwd},target=/workspace,readonly`), false);
  });
}

test("Docker workspace policy rejects an execution CWD outside the repository", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "full-tree-root-"));
  const outside = await mkdtemp(path.join(tmpdir(), "full-tree-outside-"));
  assert.throws(
    () => resolveDockerWorkspaceLayout({ repositoryRoot: root, cwd: outside }),
    /escaped the repository root/i,
  );
});
