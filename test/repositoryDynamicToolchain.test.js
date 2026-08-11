import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import {
  createDynamicDockerToolchainSpec,
  normaliseDynamicDockerImage,
  normaliseDynamicSystemPackages,
  repositoryImageIsEvidenceBacked,
} from "../src/services/repositoryDynamicToolchainService.js";

test("universal toolchain builds only a generated Dockerfile and no repository source context", async () => {
  const repositoryRoot = await mkdtemp(path.join(tmpdir(), "dynamic-toolchain-repo-"));
  const plan = {
    dockerProfile: "universal",
    systemPackages: ["python3", "python3-pip", "make"],
    runtimeVersion: "",
  };

  const dynamic = await createDynamicDockerToolchainSpec({ plan, repositoryRoot, projectRoot: repositoryRoot });
  try {
    assert.ok(dynamic.spec);
    assert.match(dynamic.spec.image, /^efficient-ai-universal:/);
    const dockerfile = await readFile(dynamic.spec.managedBuild.dockerfile, "utf8");
    assert.match(dockerfile, /^FROM ubuntu:24\.04/m);
    assert.match(dockerfile, /python3 python3-pip make/);
    assert.equal(dynamic.spec.managedBuild.context, path.dirname(dynamic.spec.managedBuild.dockerfile));
    assert.notEqual(path.resolve(dynamic.spec.managedBuild.context), path.resolve(repositoryRoot));
  } finally {
    await dynamic.cleanup();
  }
});

test("repository image must be exact evidence and dynamic tokens reject shell syntax", async () => {
  const repositoryRoot = await mkdtemp(path.join(tmpdir(), "dynamic-image-repo-"));
  await writeFile(path.join(repositoryRoot, "Dockerfile"), "FROM ghcr.io/example/project-test:2.1\n", "utf8");

  assert.equal(normaliseDynamicDockerImage("ghcr.io/example/project-test:2.1"), "ghcr.io/example/project-test:2.1");
  assert.equal(normaliseDynamicDockerImage("ubuntu:24.04;rm"), null);
  assert.deepEqual(normaliseDynamicSystemPackages(["cmake", "ninja-build"]), ["cmake", "ninja-build"]);
  assert.equal(normaliseDynamicSystemPackages(["cmake;bad"]), null);

  assert.equal(await repositoryImageIsEvidenceBacked({
    repositoryRoot,
    projectRoot: repositoryRoot,
    image: "ghcr.io/example/project-test:2.1",
    evidencePath: "Dockerfile",
  }), true);
  assert.equal(await repositoryImageIsEvidenceBacked({
    repositoryRoot,
    projectRoot: repositoryRoot,
    image: "ghcr.io/example/project-test:9.9",
    evidencePath: "Dockerfile",
  }), false);
});
