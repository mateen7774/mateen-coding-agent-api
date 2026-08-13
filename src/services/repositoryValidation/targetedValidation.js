import path from "node:path";
import { readFile, stat } from "node:fs/promises";

import { storagePaths } from "../../config/storagePaths.js";
import { getRepositoryMetadata } from "../repositoryMetadataService.js";
import {
  cleanupRepositoryRepairBaselineExecutionWorkspace,
  createRepositoryRepairBaselineExecutionWorkspace,
  findCanonicalRepositoryRepairBaselineSnapshot,
} from "../repositoryRepairBaselineSnapshotService.js";
import { discoverTasks } from "./deterministicPlanDiscovery.js";
import { executeTask, applyDynamicExecutionInterpretation } from "./taskExecution.js";
import { summariseTasks } from "./validationSnapshot.js";
import { safeResolveInside } from "./validationStorage.js";

const DEFAULT_MAX_RELATED_TESTS_PER_FILE = 4;
const MAX_TEST_CONTENT_CHARS = 80_000;

function portable(value) {
  return String(value ?? "").replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "").trim();
}

function projectLocal(filePath, projectPath = ".") {
  const file = portable(filePath);
  const project = portable(projectPath) || ".";
  if (project === ".") return file;
  const prefix = `${project.replace(/\/$/, "")}/`;
  return file.startsWith(prefix) ? file.slice(prefix.length) : null;
}

function testLike(file = {}) {
  const filePath = portable(file?.path ?? file?.filePath);
  const lower = filePath.toLowerCase();
  const category = String(file?.category ?? file?.fileCategory ?? "").toLowerCase();
  if (category === "test") return true;
  return /(?:^|\/)(?:test|tests|spec|specs|__tests__)(?:\/|$)/.test(lower) ||
    /(?:^|[._-])(?:test|tests|spec|specs)(?:[._-]|$)/.test(path.posix.basename(lower));
}

function stem(filePath) {
  return path.posix.basename(portable(filePath)).replace(/\.[^.]+$/, "").toLowerCase();
}

function compactStem(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/(?:^|[_-])(?:test|tests|spec|specs)(?:$|[_-])/g, "_")
    .replace(/[^a-z0-9]+/g, "")
    .trim();
}

function meaningfulTokens(filePath) {
  const withoutExtension = portable(filePath).replace(/\.[^.]+$/, "").toLowerCase();
  return [...new Set(withoutExtension
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3)
    .filter((token) => !["src", "lib", "app", "main", "index", "test", "tests", "spec", "specs"].includes(token)))];
}

async function readBounded(repositoryRoot, relativePath) {
  try {
    const absolute = safeResolveInside(repositoryRoot, portable(relativePath));
    const text = await readFile(absolute, "utf8");
    return text.slice(0, MAX_TEST_CONTENT_CHARS);
  } catch {
    return "";
  }
}

function relationScore({ targetPath, testPath, testContent = "" }) {
  const target = portable(targetPath);
  const test = portable(testPath);
  const targetBase = compactStem(stem(target));
  const testBase = compactStem(stem(test));
  let score = 0;

  if (targetBase && testBase) {
    if (targetBase === testBase) score += 14;
    else if (testBase.includes(targetBase) || targetBase.includes(testBase)) score += 9;
  }

  const targetDir = path.posix.dirname(target).toLowerCase();
  const testDir = path.posix.dirname(test).toLowerCase();
  const targetDirTokens = new Set(meaningfulTokens(targetDir));
  const testDirTokens = meaningfulTokens(testDir);
  score += Math.min(4, testDirTokens.filter((token) => targetDirTokens.has(token)).length * 2);

  const lowerContent = String(testContent ?? "").toLowerCase();
  const targetWithoutExt = target.replace(/\.[^.]+$/, "").toLowerCase();
  if (targetWithoutExt && lowerContent.includes(targetWithoutExt)) score += 14;
  if (targetBase && lowerContent.includes(targetBase)) score += 6;

  const targetTokens = meaningfulTokens(target);
  score += Math.min(6, targetTokens.filter((token) => lowerContent.includes(token)).length * 2);
  return score;
}

export async function discoverRelatedTestFiles({
  repositoryRoot,
  metadata,
  targetFiles,
  maxPerTarget = DEFAULT_MAX_RELATED_TESTS_PER_FILE,
}) {
  const files = Array.isArray(metadata?.scan?.analysisFiles) ? metadata.scan.analysisFiles : [];
  const testFiles = files.filter(testLike).map((file) => portable(file?.path ?? file?.filePath)).filter(Boolean);
  const contentByPath = new Map();
  const mapping = [];
  const selected = new Set();

  for (const targetFile of [...new Set((targetFiles ?? []).map(portable).filter(Boolean))]) {
    const scored = [];
    for (const testFile of testFiles) {
      if (!contentByPath.has(testFile)) {
        contentByPath.set(testFile, await readBounded(repositoryRoot, testFile));
      }
      const score = relationScore({
        targetPath: targetFile,
        testPath: testFile,
        testContent: contentByPath.get(testFile),
      });
      if (score >= 6) scored.push({ filePath: testFile, score });
    }
    scored.sort((a, b) => b.score - a.score || a.filePath.localeCompare(b.filePath));
    const related = scored.slice(0, Math.max(1, Number(maxPerTarget) || DEFAULT_MAX_RELATED_TESTS_PER_FILE));
    for (const item of related) selected.add(item.filePath);
    mapping.push({ targetFile, relatedTests: related });
  }

  return {
    targetFiles: [...new Set((targetFiles ?? []).map(portable).filter(Boolean))],
    relatedTestFiles: [...selected].sort(),
    mapping,
  };
}

function cloneTask(task, patch = {}) {
  return {
    ...task,
    ...patch,
    steps: patch.steps ?? (task.steps ?? []).map((step) => ({ ...step, args: [...(step.args ?? [])] })),
    dockerSpec: task.dockerSpec ? { ...task.dockerSpec } : null,
    targetedValidation: true,
  };
}

function localRelatedTests(task, relatedTestFiles) {
  return relatedTestFiles
    .map((file) => projectLocal(file, task.projectPath ?? "."))
    .filter(Boolean);
}

function localTargetFiles(task, targetFiles) {
  return targetFiles
    .map((file) => projectLocal(file, task.projectPath ?? "."))
    .filter(Boolean);
}

function classNames(files) {
  return [...new Set(files.map((file) => path.posix.basename(file).replace(/\.[^.]+$/, "")).filter(Boolean))];
}

function goPackages(files) {
  return [...new Set(files.map((file) => {
    const dir = path.posix.dirname(file);
    return dir === "." ? "." : `./${dir}`;
  }))];
}

function targetedTaskVariants(task, targetFiles, relatedTestFiles) {
  const related = localRelatedTests(task, relatedTestFiles);
  const localTargets = localTargetFiles(task, targetFiles);
  if (related.length === 0 && localTargets.length === 0) return [];

  const ecosystem = String(task.ecosystem ?? "").toLowerCase();
  const idBase = `targeted:${task.id}`;
  const label = `Targeted ${task.label}`;

  if (ecosystem === "python") {
    if (related.length === 0) return [];
    const steps = (task.steps ?? []).map((step) => ({ ...step, args: [...(step.args ?? []), ...related] }));
    return [cloneTask(task, { id: idBase, label, steps, dockerArgs: [...(task.dockerArgs ?? []), ...related] })];
  }

  if (ecosystem === "elixir") {
    if (related.length === 0) return [];
    return [cloneTask(task, {
      id: idBase, label,
      steps: [{ command: "mix", args: ["test", ...related] }],
      dockerCommand: "mix", dockerArgs: ["test", ...related],
    })];
  }

  if (ecosystem === "deno") {
    if (related.length === 0) return [];
    return [cloneTask(task, {
      id: idBase, label,
      steps: [{ command: "deno", args: ["test", "--no-prompt", ...related] }],
      dockerCommand: "deno", dockerArgs: ["test", "--no-prompt", ...related],
    })];
  }

  if (["dart", "flutter"].includes(ecosystem)) {
    if (related.length === 0) return [];
    const command = ecosystem === "flutter" ? "flutter" : "dart";
    return [cloneTask(task, {
      id: idBase, label,
      steps: [{ command, args: ["test", ...related] }],
      dockerCommand: ecosystem === "flutter" ? null : "dart",
      dockerArgs: ecosystem === "flutter" ? null : ["test", ...related],
    })];
  }

  if (ecosystem === "node") {
    if (related.length === 0) return [];
    const first = task.steps?.[0] ?? null;
    if (!first) return [];
    const command = String(first.command ?? "");
    const existingArgs = [...(first.args ?? [])];
    const isNodeTest = path.basename(command).toLowerCase().startsWith("node") && existingArgs.includes("--test");
    if (task.directRuntimeRunner && !isNodeTest) {
      const referenced = existingArgs.map(portable).some((arg) => related.includes(arg));
      return referenced ? [cloneTask(task, { id: idBase, label })] : [];
    }
    const separator = isNodeTest ? [] : ["--"];
    const args = [...existingArgs, ...separator, ...related];
    return [cloneTask(task, {
      id: idBase, label,
      steps: [{ ...first, args }],
      dockerArgs: [...(task.dockerArgs ?? existingArgs), ...separator, ...related],
    })];
  }

  if (ecosystem === "java-maven") {
    const names = classNames(related);
    if (names.length === 0) return [];
    const filter = `-Dtest=${names.join(",")}`;
    const steps = (task.steps ?? []).map((step) => ({ ...step, args: [filter, ...(step.args ?? [])] }));
    return [cloneTask(task, { id: idBase, label, steps, dockerArgs: [filter, ...(task.dockerArgs ?? [])] })];
  }

  if (ecosystem === "java-gradle") {
    const names = classNames(related);
    if (names.length === 0) return [];
    const filters = names.flatMap((name) => ["--tests", `*${name}`]);
    const steps = (task.steps ?? []).map((step) => ({ ...step, args: [...(step.args ?? []), ...filters] }));
    return [cloneTask(task, { id: idBase, label, steps, dockerArgs: [...(task.dockerArgs ?? []), ...filters] })];
  }

  if (ecosystem === "dotnet") {
    const names = classNames(related);
    if (names.length === 0) return [];
    const expression = names.map((name) => `FullyQualifiedName~${name}`).join("|");
    const filter = ["--filter", expression];
    const steps = (task.steps ?? []).map((step) => ({ ...step, args: [...(step.args ?? []), ...filter] }));
    return [cloneTask(task, { id: idBase, label, steps, dockerArgs: [...(task.dockerArgs ?? []), ...filter] })];
  }

  if (ecosystem === "go") {
    const packages = goPackages(localTargets.length > 0 ? localTargets : related);
    if (packages.length === 0) return [];
    return [cloneTask(task, {
      id: idBase, label,
      steps: [{ command: "go", args: ["test", "-v", ...packages] }],
      dockerCommand: "go", dockerArgs: ["test", "-v", ...packages],
    })];
  }

  if (ecosystem === "rust") {
    const integration = related.filter((file) => /^tests\/[^/]+\.rs$/i.test(file));
    if (integration.length > 0) {
      return integration.map((file) => {
        const target = path.posix.basename(file, ".rs");
        return cloneTask(task, {
          id: `${idBase}:${target}`,
          label: `${label} (${file})`,
          steps: [{ command: "cargo", args: ["test", "--test", target, "--", "--nocapture"] }],
          dockerCommand: "cargo", dockerArgs: ["test", "--offline", "--test", target, "--", "--nocapture"],
        });
      });
    }
    const names = classNames(related);
    if (names.length === 0) return [];
    const filter = compactStem(names[0]);
    if (!filter) return [];
    return [cloneTask(task, {
      id: idBase, label,
      steps: [{ command: "cargo", args: ["test", filter, "--", "--nocapture"] }],
      dockerCommand: "cargo", dockerArgs: ["test", "--offline", filter, "--", "--nocapture"],
    })];
  }

  if (ecosystem === "ruby") {
    if (related.length === 0) return [];
    const first = task.steps?.[0] ?? null;
    if (!first) return [];
    const args = [...(first.args ?? [])];
    if (args.includes("rspec")) {
      return [cloneTask(task, {
        id: idBase, label,
        steps: [{ ...first, args: [...args, ...related] }],
        dockerArgs: [...(task.dockerArgs ?? args), ...related],
      })];
    }
    if (task.directRuntimeRunner) {
      const referenced = args.map(portable).find((arg) => related.includes(arg));
      return referenced ? [cloneTask(task, { id: idBase, label })] : [];
    }
    // Minitest/Test::Unit can be executed file-by-file through Bundler without
    // broadening to the repository's full rake test task.
    if (args.includes("rake") && args.includes("test")) {
      return related.map((file) => cloneTask(task, {
        id: `${idBase}:${compactStem(file)}`,
        label: `${label} (${file})`,
        steps: [{ command: "bundle", args: ["exec", "ruby", file] }],
        dockerCommand: "bundle", dockerArgs: ["exec", "ruby", file],
      }));
    }
    return [];
  }

  if (ecosystem === "php") {
    if (related.length === 0) return [];
    const first = task.steps?.[0] ?? null;
    if (!first) return [];
    const args = [...(first.args ?? [])];
    if (task.id?.startsWith("phpunit:")) {
      return [cloneTask(task, {
        id: idBase, label,
        steps: [{ ...first, args: [...args, ...related] }],
        dockerArgs: [...(task.dockerArgs ?? []), ...related],
      })];
    }
    if (task.id?.startsWith("php-composer:")) {
      return [cloneTask(task, {
        id: idBase, label,
        steps: [{ ...first, args: [...args, ...related] }],
        dockerArgs: [...(task.dockerArgs ?? []), ...related],
      })];
    }
    const referenced = args.map(portable).some((arg) => related.includes(arg));
    return referenced ? [cloneTask(task, { id: idBase, label })] : [];
  }

  if (ecosystem === "swift") {
    const names = classNames(related);
    if (names.length === 0) return [];
    const filter = names.map((name) => name.replace(/Tests?$/i, "")).filter(Boolean).join("|");
    return [cloneTask(task, {
      id: idBase, label,
      steps: [{ command: "swift", args: ["test", "--filter", filter] }],
      dockerCommand: "swift", dockerArgs: ["test", "--disable-sandbox", "--filter", filter],
    })];
  }

  if (ecosystem === "scala-sbt") {
    const names = classNames(related);
    if (names.length === 0) return [];
    const selectors = names.map((name) => `*${name}`).join(" ");
    return [cloneTask(task, {
      id: idBase, label,
      steps: [{ command: "sbt", args: [`testOnly ${selectors}`] }],
      dockerCommand: "sbt", dockerArgs: ["-Dsbt.supershell=false", "offline", `testOnly ${selectors}`],
    })];
  }

  if (ecosystem === "cpp-cmake") {
    const names = classNames(related);
    if (names.length === 0) return [];
    const regex = names.map((name) => name.replace(/[^A-Za-z0-9_.-]+/g, ".*")).join("|");
    const buildDirectory = ".ai-agent-test-build";
    return [cloneTask(task, {
      id: idBase, label,
      steps: [
        ...(task.steps ?? []).slice(0, 2),
        { command: "ctest", args: ["--test-dir", buildDirectory, "--output-on-failure", "-R", regex] },
      ],
      dockerArgs: ["-c", `test -f ${buildDirectory}/CMakeCache.txt && cmake --build ${buildDirectory} --parallel 2 && ctest --test-dir ${buildDirectory} --output-on-failure -R '${regex.replaceAll("'", "")}'`],
    })];
  }

  if (ecosystem === "shell") {
    const args = task.steps?.[0]?.args ?? [];
    const referenced = args.map(portable).some((arg) => related.includes(arg));
    return referenced ? [cloneTask(task, { id: idBase, label })] : [];
  }

  return [];
}

export function buildTargetedTasksForTesting({ task, targetFiles, relatedTestFiles }) {
  return targetedTaskVariants(task, targetFiles, relatedTestFiles);
}

export async function buildRepositoryTargetedTestPlan({ repositoryRoot, metadata, targetFiles, relatedTestFilesOverride = null }) {
  const relation = relatedTestFilesOverride
    ? {
        targetFiles: [...new Set((targetFiles ?? []).map(portable).filter(Boolean))],
        relatedTestFiles: [...new Set(relatedTestFilesOverride.map(portable).filter(Boolean))],
        mapping: [],
      }
    : await discoverRelatedTestFiles({ repositoryRoot, metadata, targetFiles });

  const fullTasks = await discoverTasks({ metadata, repositoryRoot });
  const tasks = fullTasks.flatMap((task) =>
    targetedTaskVariants(task, relation.targetFiles, relation.relatedTestFiles),
  );

  return {
    schemaVersion: "1.0",
    scope: "targeted",
    targetFiles: relation.targetFiles,
    relatedTestFiles: relation.relatedTestFiles,
    mapping: relation.mapping,
    runnerCount: tasks.length,
    tasks,
    fullRepositoryFallbackUsed: false,
  };
}

export async function runRepositoryTargetedValidation({
  repositoryId,
  analysisId,
  stage,
  repositoryRoot,
  metadata,
  targetFiles,
  relatedTestFilesOverride = null,
}) {
  const root = path.resolve(repositoryRoot);
  const info = await stat(root).catch(() => null);
  if (!info?.isDirectory()) throw new Error("Targeted validation workspace is unavailable.");

  const plan = await buildRepositoryTargetedTestPlan({
    repositoryRoot: root,
    metadata,
    targetFiles,
    relatedTestFilesOverride,
  });

  const startedAt = new Date().toISOString();
  const executed = [];
  for (const task of plan.tasks) {
    let result = await executeTask(task);
    result = await applyDynamicExecutionInterpretation({
      repositoryId,
      analysisId,
      stage: `targeted-${stage}`,
      metadata,
      result,
    });
    executed.push(result);
  }
  const completedAt = new Date().toISOString();

  const summary = summariseTasks(executed);
  return {
    schemaVersion: "1.0",
    scope: "targeted",
    stage,
    evidenceType: executed.length > 0 ? "tests" : "targeted-unavailable",
    startedAt,
    completedAt,
    targetFiles: plan.targetFiles,
    relatedTestFiles: plan.relatedTestFiles,
    mapping: plan.mapping,
    fullRepositoryFallbackUsed: false,
    summary: {
      ...summary,
      evidenceType: executed.length > 0 ? "tests" : "targeted-unavailable",
      targetedRunnerCount: executed.length,
      targetFileCount: plan.targetFiles.length,
      relatedTestFileCount: plan.relatedTestFiles.length,
    },
    tasks: executed,
  };
}

export async function runRepositoryTargetedValidationPair({ repositoryId, analysisId, targetFiles }) {
  const currentMetadata = await getRepositoryMetadata(repositoryId);
  const currentRoot = safeResolveInside(
    path.join(storagePaths.workspaces, repositoryId),
    currentMetadata?.scan?.projectRoot && currentMetadata.scan.projectRoot !== "."
      ? currentMetadata.scan.projectRoot
      : ".",
  );

  const baselineSnapshot = await findCanonicalRepositoryRepairBaselineSnapshot({ repositoryId, analysisId });
  let baseline = null;
  let relation = null;

  if (baselineSnapshot) {
    const baselineExecution = await createRepositoryRepairBaselineExecutionWorkspace(baselineSnapshot);
    try {
      const baselineMetadata = baselineSnapshot.metadata ?? currentMetadata;
      baseline = await runRepositoryTargetedValidation({
        repositoryId,
        analysisId,
        stage: "baseline",
        repositoryRoot: baselineExecution.repositoryRoot,
        metadata: baselineMetadata,
        targetFiles,
      });
      relation = baseline.relatedTestFiles;
    } finally {
      await cleanupRepositoryRepairBaselineExecutionWorkspace(baselineSnapshot).catch(() => false);
    }
  }

  const postRepair = await runRepositoryTargetedValidation({
    repositoryId,
    analysisId,
    stage: "post-repair",
    repositoryRoot: currentRoot,
    metadata: currentMetadata,
    targetFiles,
    relatedTestFilesOverride: relation,
  });

  return {
    schemaVersion: "1.0",
    scope: "targeted",
    targetFiles: [...new Set((targetFiles ?? []).map(portable).filter(Boolean))],
    relatedTestFiles: postRepair.relatedTestFiles,
    baseline,
    postRepair,
    fullRepositoryValidationAutomatic: false,
  };
}
