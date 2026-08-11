import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdtemp, mkdir, writeFile, readFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";

import {
  executeDockerValidation,
  getDockerAvailability,
} from "../src/services/repositoryDockerExecutionService.js";
import { getDockerValidationToolchain } from "../src/services/repositoryDockerToolchainRegistryService.js";

test("package-isolated Docker seeds the full repository and executes from nested project CWD", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "docker-topology-repo-"));
  const testProject = path.join(root, "tests", "Billing.Core.Tests");
  const sourceProject = path.join(root, "src", "Billing.Core");
  await mkdir(testProject, { recursive: true });
  await mkdir(sourceProject, { recursive: true });
  await writeFile(path.join(testProject, "Billing.Core.Tests.csproj"), '<Project><ItemGroup><ProjectReference Include="../../src/Billing.Core/Billing.Core.csproj" /></ItemGroup></Project>', "utf8");
  await writeFile(path.join(sourceProject, "Billing.Core.csproj"), "<Project />", "utf8");

  const fakeRoot = await mkdtemp(path.join(tmpdir(), "fake-docker-"));
  const fakeDocker = path.join(fakeRoot, "docker-fake.mjs");
  const logPath = path.join(fakeRoot, "calls.log");
  await writeFile(fakeDocker, `#!/usr/bin/env node\nimport { appendFileSync } from 'node:fs';\nconst args=process.argv.slice(2);\nappendFileSync(process.env.FAKE_DOCKER_LOG, JSON.stringify(args)+'\\n');\nif(args[0]==='version'){console.log('25.0.0');process.exit(0);}\nif(args[0]==='image'&&args[1]==='inspect'){process.exit(0);}\nif(args[0]==='volume'&&args[1]==='create'){console.log(args[2]||'volume');process.exit(0);}\nprocess.exit(0);\n`, "utf8");
  await chmod(fakeDocker, 0o755);

  const previousCommand = process.env.REPOSITORY_DOCKER_COMMAND;
  const previousLog = process.env.FAKE_DOCKER_LOG;
  process.env.REPOSITORY_DOCKER_COMMAND = fakeDocker;
  process.env.FAKE_DOCKER_LOG = logPath;
  try {
    await getDockerAvailability({ force: true });
    const spec = getDockerValidationToolchain("dotnet");
    const result = await executeDockerValidation({
      repositoryRoot: root,
      cwd: testProject,
      spec,
      command: "dotnet",
      args: ["test", "Billing.Core.Tests.csproj", "--nologo"],
    });
    assert.equal(result.exitCode, 0);

    const calls = (await readFile(logPath, "utf8")).trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
    const runCalls = calls.filter((args) => args[0] === "run");
    assert.ok(runCalls.length >= 3, "expected seed, restore and validation containers");

    const seed = runCalls.find((args) => args.some((arg) => String(arg).includes("target=/source,readonly")));
    assert.ok(seed, "full-repository seed container missing");
    assert.ok(seed.some((arg) => String(arg).includes(`source=${root},target=/source,readonly`)), "seed must mount repository root, not only test project");
    assert.ok(seed.includes("/workspace/tests/Billing.Core.Tests"), "seed workdir must preserve nested project path");

    const commandRuns = runCalls.filter((args) => !args.some((arg) => String(arg).includes("target=/source,readonly")));
    assert.ok(commandRuns.some((args) => args.includes("/workspace/tests/Billing.Core.Tests")), "restore/test commands must execute in nested project CWD");
  } finally {
    if (previousCommand === undefined) delete process.env.REPOSITORY_DOCKER_COMMAND; else process.env.REPOSITORY_DOCKER_COMMAND = previousCommand;
    if (previousLog === undefined) delete process.env.FAKE_DOCKER_LOG; else process.env.FAKE_DOCKER_LOG = previousLog;
  }
});

test("full-tree package workspace contract is shared by Node, Python, Java and .NET", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "docker-topology-polyglot-"));
  const projects = [
    { ecosystem: "node", projectPath: "apps/web", command: "npm", args: ["test"] },
    { ecosystem: "python", projectPath: "apps/python-api", command: "python", args: ["-m", "pytest", "-q"] },
    { ecosystem: "java-maven", projectPath: "modules/orders", command: "mvn", args: ["test", "-q"] },
    { ecosystem: "dotnet", projectPath: "tests/Billing.Core.Tests", command: "dotnet", args: ["test", "Billing.Core.Tests.csproj"] },
  ];
  for (const project of projects) await mkdir(path.join(root, ...project.projectPath.split("/")), { recursive: true });

  const fakeRoot = await mkdtemp(path.join(tmpdir(), "fake-docker-polyglot-"));
  const fakeDocker = path.join(fakeRoot, "docker-fake.mjs");
  const logPath = path.join(fakeRoot, "calls.log");
  await writeFile(fakeDocker, `#!/usr/bin/env node\nimport { appendFileSync } from 'node:fs';\nconst args=process.argv.slice(2);appendFileSync(process.env.FAKE_DOCKER_LOG, JSON.stringify(args)+'\\n');\nif(args[0]==='version') console.log('25.0.0');\nif(args[0]==='volume'&&args[1]==='create') console.log(args[2]||'volume');\nprocess.exit(0);\n`, "utf8");
  await chmod(fakeDocker, 0o755);

  const previousCommand = process.env.REPOSITORY_DOCKER_COMMAND;
  const previousLog = process.env.FAKE_DOCKER_LOG;
  process.env.REPOSITORY_DOCKER_COMMAND = fakeDocker;
  process.env.FAKE_DOCKER_LOG = logPath;
  try {
    await getDockerAvailability({ force: true });
    for (const project of projects) {
      const cwd = path.join(root, ...project.projectPath.split("/"));
      const result = await executeDockerValidation({
        repositoryRoot: root,
        cwd,
        spec: getDockerValidationToolchain(project.ecosystem),
        command: project.command,
        args: project.args,
      });
      assert.equal(result.exitCode, 0, project.ecosystem);
    }

    const calls = (await readFile(logPath, "utf8")).trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
    for (const project of projects) {
      const expectedWorkdir = `/workspace/${project.projectPath}`;
      assert.ok(calls.some((args) => args.includes(expectedWorkdir)), `${project.ecosystem} did not preserve nested execution CWD`);
    }
    const seedCalls = calls.filter((args) => args[0] === "run" && args.some((arg) => String(arg).includes("target=/source,readonly")));
    assert.ok(seedCalls.length >= projects.length);
    assert.ok(seedCalls.every((args) => args.some((arg) => String(arg).includes(`source=${root},target=/source,readonly`))));
  } finally {
    if (previousCommand === undefined) delete process.env.REPOSITORY_DOCKER_COMMAND; else process.env.REPOSITORY_DOCKER_COMMAND = previousCommand;
    if (previousLog === undefined) delete process.env.FAKE_DOCKER_LOG; else process.env.FAKE_DOCKER_LOG = previousLog;
  }
});
