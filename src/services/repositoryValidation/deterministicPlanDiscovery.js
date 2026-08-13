import path from "node:path";
import { readFile } from "node:fs/promises";

import { storagePaths } from "../../config/storagePaths.js";
import { getRepositoryMetadata } from "../repositoryMetadataService.js";
import { discoverDotnetRepositoryStrategy } from "../dotnetRepositoryStrategyService.js";
import { discoverRepositoryStaticValidationPlan } from "../repositoryStaticValidationService.js";
import { dockerPackageIsolationEnabled } from "../repositoryDockerExecutionService.js";
import { getDockerValidationToolchain } from "../repositoryDockerToolchainRegistryService.js";
import { detectProjectRuntimeRequirement } from "../repositoryRuntimeVersionDetectionService.js";
import {
  manifestHasInstallableDependencies,
  resolveDirectRuntimeScript,
} from "../repositoryDeclaredRunnerService.js";
import { configuredMaxRunners } from "./validationPolicy.js";
import { exists, safeResolveInside } from "./validationStorage.js";
import { packageManagerStep } from "./processExecutor.js";
import { nodeDockerScriptInvocation, resolveNodePackageManager } from "../repositoryNodePackageManagerService.js";

function normalisePortablePath(value) {
  return String(value ?? "").replaceAll("\\", "/").replace(/^\.\//, "");
}

function markerDirectory(filePath) {
  const portable = normalisePortablePath(filePath);
  const directory = path.posix.dirname(portable);
  return directory === "." ? "." : directory;
}

function directoriesForMarkerNames(analysisFiles, markerNames) {
  const wanted = new Set([...markerNames].map((name) => String(name).toLowerCase()));
  return [...new Set(
    analysisFiles
      .filter((file) => wanted.has(path.posix.basename(normalisePortablePath(file?.path)).toLowerCase()))
      .map((file) => markerDirectory(file.path)),
  )];
}

function projectHasPath(analysisFiles, projectPath, predicate) {
  const prefix = projectPath === "." ? "" : `${normalisePortablePath(projectPath).replace(/\/$/, "")}/`;
  return analysisFiles.some((file) => {
    const portable = normalisePortablePath(file?.path);
    if (prefix && !portable.startsWith(prefix)) return false;
    const local = prefix ? portable.slice(prefix.length) : portable;
    return predicate(local, portable);
  });
}

function pythonProjectHasPytestEvidence(analysisFiles, projectPath) {
  return projectHasPath(analysisFiles, projectPath, (local) => {
    const lower = String(local ?? "").toLowerCase();
    const base = path.posix.basename(lower);
    return ["pytest.ini", "tox.ini", "conftest.py"].includes(base) ||
      lower.startsWith("tests/") || lower.includes("/tests/") ||
      /^test_.+\.py$/.test(base) || /.+_test\.py$/.test(base);
  });
}

function shellTestCandidatePath(localPath) {
  const lower = normalisePortablePath(localPath).toLowerCase();
  const base = path.posix.basename(lower);
  if (!/\.(?:sh|bash)$/.test(base)) return false;
  if (/^(?:test|tests|run[-_]?tests?|check|verify)(?:[-_.].*)?\.(?:sh|bash)$/.test(base)) return true;
  return /(?:^|\/)(?:test|tests|spec|scripts)\//.test(lower) && /(?:test|check|verify)/.test(base);
}

function shellTestContentEvidence(text) {
  const source = String(text ?? "");
  if (!source.trim()) return false;
  const shebang = /^#!\s*\/.*\b(?:ba|z|k)?sh\b/m.test(source) || /^#!\s*\/usr\/bin\/env\s+(?:bash|sh|zsh|ksh)\b/m.test(source);
  const executableEvidence = /(?:^|\n)\s*(?:set\s+-[a-zA-Z]*e|source\s+|\.\s+[^\s]+|if\s+.+;?\s*then|\[\[?|test\s+|exit\s+\d+|grep\s+|diff\s+|cmp\s+)/m.test(source);
  return shebang && executableEvidence;
}

async function discoverShellRepositoryOwnedTests({ repositoryRoot, analysisFiles, tasks, seen }) {
  for (const file of analysisFiles) {
    const portable = normalisePortablePath(file?.path);
    if (!portable || !shellTestCandidatePath(portable)) continue;
    const projectPath = markerDirectory(portable);
    const fileName = path.posix.basename(portable);
    const source = await readTextInside(repositoryRoot, projectPath, fileName);
    if (!shellTestContentEvidence(source)) continue;
    const baseSpec = getDockerValidationToolchain("shell");
    addUniqueTask(tasks, seen, projectTask({
      repositoryRoot,
      id: `shell-test:${portable}`,
      ecosystem: "shell",
      label: `Shell repository-owned test (${portable})`,
      projectPath,
      steps: [{ command: "bash", args: [fileName] }],
      dockerSpec: baseSpec ? { ...baseSpec, workspaceMode: "copy", packageIsolation: false } : null,
      dockerCommand: "bash",
      dockerArgs: [fileName],
      dependencyPreparationRequired: false,
      directRuntimeRunner: true,
    }));
  }
}

function rubyTestCandidatePath(localPath) {
  const lower = normalisePortablePath(localPath).toLowerCase();
  const base = path.posix.basename(lower);
  if (!base.endsWith(".rb")) return false;
  return /(?:^|\/)(?:test|tests|spec)\//.test(lower) ||
    /(?:^|_)(?:test|tests|spec|specs)(?:_|\.|$)/.test(base);
}

function rubyTestContentEvidence(text) {
  const source = String(text ?? "");
  if (!source.trim()) return false;
  return /(?:require\s+["'](?:minitest(?:\/autorun)?|test\/unit|rspec)|Minitest::Test|RSpec\.(?:describe|configure)|\bdef\s+test_[A-Za-z0-9_]+|\bassert(?:_|\s*\()|\brefute(?:_|\s*\()|\bexpect\s*\()/m.test(source);
}

function inferredDirectTestProjectPath(filePath) {
  const portable = normalisePortablePath(filePath);
  const parts = portable.split("/");
  const testIndex = parts.findIndex((part) => ["test", "tests", "spec"].includes(part.toLowerCase()));
  if (testIndex <= 0) return ".";
  return parts.slice(0, testIndex).join("/") || ".";
}

async function discoverDirectRubyRepositoryOwnedTests({ repositoryRoot, analysisFiles, tasks, seen }) {
  for (const file of analysisFiles) {
    const portable = normalisePortablePath(file?.path);
    if (!portable || !rubyTestCandidatePath(portable)) continue;

    const projectPath = inferredDirectTestProjectPath(portable);
    // A manifest-backed Ruby objective is stronger because it carries declared
    // dependencies. Direct invocation is the recovery/discovery path for a
    // repository-owned test suite that has no such conventional runner.
    if (tasks.some((task) => task?.ecosystem === "ruby" && (task?.projectPath ?? ".") === projectPath)) continue;

    const projectPrefix = projectPath === "." ? "" : `${projectPath}/`;
    const localFile = projectPrefix && portable.startsWith(projectPrefix)
      ? portable.slice(projectPrefix.length)
      : portable;
    const source = await readTextInside(
      repositoryRoot,
      projectPath,
      localFile,
    );
    if (!rubyTestContentEvidence(source)) continue;

    const baseSpec = getDockerValidationToolchain("ruby");
    addUniqueTask(tasks, seen, projectTask({
      repositoryRoot,
      id: `ruby-direct-test:${portable}`,
      ecosystem: "ruby",
      label: `Ruby repository-owned test (${portable})`,
      projectPath,
      steps: [{ command: "ruby", args: [localFile] }],
      dockerSpec: baseSpec
        ? { ...baseSpec, workspaceMode: "copy", packageIsolation: false, packageIsolationEcosystem: null }
        : null,
      dockerCommand: "ruby",
      dockerArgs: [localFile],
      dependencyPreparationRequired: false,
      directRuntimeRunner: true,
    }));
  }
}

function makefileDeclaresTarget(text, wantedTarget = "test") {
  const wanted = String(wantedTarget ?? "").trim();
  if (!wanted) return false;
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    if (!rawLine.trim() || /^\s*#/.test(rawLine) || /^\t/.test(rawLine)) continue;
    const line = rawLine.split("#", 1)[0];
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const rhs = line.slice(colon + 1).trimStart();
    if (rhs.startsWith("=")) continue;
    const targets = line.slice(0, colon).trim().split(/\s+/).filter(Boolean);
    if (targets.includes(wanted)) return true;
  }
  return false;
}

function makefileToolchainForProject(analysisFiles, projectPath) {
  const hasCpp = projectHasPath(analysisFiles, projectPath, (local) => /\.(?:cc|cpp|cxx|c\+\+|hpp|hh|hxx)$/i.test(local));
  if (hasCpp) return "cpp";
  const hasC = projectHasPath(analysisFiles, projectPath, (local) => /\.(?:c|h)$/i.test(local));
  return hasC ? "c" : null;
}

function makefileNameAtProject(analysisFiles, projectPath) {
  const wanted = new Set(["makefile", "gnumakefile"]);
  const match = analysisFiles.find((file) =>
    markerDirectory(file?.path) === projectPath &&
    wanted.has(path.posix.basename(normalisePortablePath(file?.path)).toLowerCase())
  );
  return match ? path.posix.basename(normalisePortablePath(match.path)) : null;
}

async function readJsonInside(repositoryRoot, projectPath, fileName) {
  try {
    const cwd = safeResolveInside(repositoryRoot, projectPath);
    const raw = await readFile(path.join(cwd, fileName), "utf8");
    return JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

async function readTextInside(repositoryRoot, projectPath, fileName) {
  try {
    const cwd = safeResolveInside(repositoryRoot, projectPath);
    return await readFile(path.join(cwd, fileName), "utf8");
  } catch {
    return "";
  }
}

function detectNodeManagerFromFiles(projectPath, analysisFiles, packageData, preferred = null) {
  return resolveNodePackageManager({ packageData, projectPath, filePaths: analysisFiles, preferred });
}


function addUniqueTask(tasks, seen, task) {
  if (!task?.id || seen.has(task.id)) return;
  seen.add(task.id);
  tasks.push(task);
}

function projectTask({
  repositoryRoot,
  id,
  ecosystem,
  label,
  projectPath = ".",
  steps,
  fallbackCommand = null,
  dockerSpec = null,
  dockerCommand = null,
  dockerArgs = null,
  runtimeRequirement = null,
  dependencyPreparationRequired = true,
  directRuntimeRunner = false,
}) {
  return {
    id,
    ecosystem,
    label,
    cwd: safeResolveInside(repositoryRoot, projectPath),
    repositoryRoot,
    projectPath,
    steps,
    fallbackCommand,
    dockerSpec,
    dockerCommand,
    dockerArgs,
    runtimeRequirement,
    dependencyPreparationRequired,
    directRuntimeRunner,
  };
}

async function nodeTask(repositoryRoot, project, analysisFiles) {
  const projectPath = project?.path ?? ".";
  const cwd = safeResolveInside(repositoryRoot, projectPath);
  const packageData = await readJsonInside(repositoryRoot, projectPath, "package.json");
  const declaredTestScript = packageData?.scripts?.test;
  if (!declaredTestScript) return null;

  const manager = detectNodeManagerFromFiles(projectPath, analysisFiles, packageData, project?.packageManager);
  const directSteps = resolveDirectRuntimeScript({ script: declaredTestScript, runtimeCommands: ["node"] });
  const hasInstallableDependencies = manifestHasInstallableDependencies({
    manifest: packageData,
    fields: ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"],
  });

  if (directSteps?.length === 1 && !hasInstallableDependencies) {
    const baseSpec = getDockerValidationToolchain("node");
    return projectTask({
      repositoryRoot,
      id: `node:${projectPath}`,
      ecosystem: "node",
      label: `Node repository-owned tests (${projectPath})`,
      projectPath,
      steps: directSteps,
      dockerSpec: baseSpec ? { ...baseSpec, workspaceMode: "copy", packageIsolation: false } : null,
      dockerCommand: directSteps[0].command,
      dockerArgs: directSteps[0].args,
      dependencyPreparationRequired: false,
      directRuntimeRunner: true,
    });
  }

  // Preserve the repository-owned test script exactly. Framework-specific
  // rewrites such as Jest/Vitest flags belong to the repository, not backend logic.
  const args = ["test"];
  const step = packageManagerStep(manager, args);
  const dockerSpec = getDockerValidationToolchain("node");
  const dockerInvocation = nodeDockerScriptInvocation(manager, "test");
  const dockerCommand = dockerInvocation.command;
  const dockerArgs = dockerInvocation.args;
  return projectTask({
    repositoryRoot,
    id: `node:${projectPath}`,
    ecosystem: "node",
    label: `Node tests (${projectPath})`,
    projectPath,
    steps: [step],
    dockerSpec,
    dockerCommand,
    dockerArgs,
    dependencyPreparationRequired: true,
  });
}

function simpleMarkerAdapter({ markers, ecosystem, idPrefix, label, command, args, dockerEcosystem = ecosystem, dockerArgs = args }) {
  return async ({ repositoryRoot, analysisFiles, tasks, seen }) => {
    for (const projectPath of directoriesForMarkerNames(analysisFiles, markers)) {
      addUniqueTask(tasks, seen, projectTask({
        repositoryRoot,
        id: `${idPrefix}:${projectPath}`,
        ecosystem,
        label: `${label} (${projectPath})`,
        projectPath,
        steps: [{ command, args }],
        dockerSpec: getDockerValidationToolchain(dockerEcosystem),
        dockerCommand: command,
        dockerArgs,
      }));
    }
  };
}

const SIMPLE_ADAPTERS = [
  simpleMarkerAdapter({ markers: ["go.mod"], ecosystem: "go", idPrefix: "go", label: "Go tests", command: "go", args: ["test", "-v", "./..."] }),
  simpleMarkerAdapter({ markers: ["cargo.toml"], ecosystem: "rust", idPrefix: "rust", label: "Cargo tests", command: "cargo", args: ["test", "--", "--nocapture"], dockerArgs: ["test", "--offline", "--", "--nocapture"] }),
  simpleMarkerAdapter({ markers: ["package.swift"], ecosystem: "swift", idPrefix: "swift", label: "Swift Package tests", command: "swift", args: ["test"], dockerArgs: ["test", "--disable-sandbox"] }),
  simpleMarkerAdapter({ markers: ["mix.exs"], ecosystem: "elixir", idPrefix: "elixir", label: "Elixir Mix tests", command: "mix", args: ["test"] }),
  simpleMarkerAdapter({ markers: ["build.sbt"], ecosystem: "scala", idPrefix: "scala-sbt", label: "Scala sbt tests", command: "sbt", args: ["test"], dockerArgs: ["-Dsbt.supershell=false", "offline", "test"] }),
  simpleMarkerAdapter({ markers: ["deno.json", "deno.jsonc"], ecosystem: "deno", idPrefix: "deno", label: "Deno tests", command: "deno", args: ["test", "--no-prompt"], dockerEcosystem: "deno" }),
  simpleMarkerAdapter({ markers: ["stack.yaml"], ecosystem: "haskell", idPrefix: "haskell-stack", label: "Haskell Stack tests", command: "stack", args: ["test"], dockerEcosystem: "haskell" }),
  simpleMarkerAdapter({ markers: ["cabal.project"], ecosystem: "haskell", idPrefix: "haskell-cabal", label: "Haskell Cabal tests", command: "cabal", args: ["test", "all"], dockerEcosystem: "haskell" }),
];

export async function discoverTasks({ metadata, repositoryRoot }) {
  const tasks = [];
  const seen = new Set();
  const detection = metadata?.projectDetection ?? {};
  const types = new Set([...(detection.detectedProjectTypes ?? []), ...(metadata?.scan?.detectedProjectTypes ?? [])]);
  const analysisFiles = metadata?.scan?.analysisFiles ?? [];

  const packageProjectsByPath = new Map(
    (detection.packageProjects ?? []).map((project) => [normalisePortablePath(project?.path ?? "."), project]),
  );
  const packageDirectories = directoriesForMarkerNames(analysisFiles, ["package.json"]);
  if (await exists(path.join(repositoryRoot, "package.json"))) packageDirectories.push(".");
  for (const projectPath of [...new Set(packageDirectories)]) {
    const task = await nodeTask(repositoryRoot, { ...(packageProjectsByPath.get(projectPath) ?? {}), path: projectPath }, analysisFiles);
    addUniqueTask(tasks, seen, task);
  }

  let pythonDirectories = directoriesForMarkerNames(analysisFiles, [
    "pyproject.toml", "pytest.ini", "tox.ini", "setup.cfg", "setup.py", "requirements.txt", "pipfile",
  ]);
  if (pythonDirectories.length === 0 && types.has("python")) pythonDirectories = ["."];
  for (const projectPath of pythonDirectories) {
    if (!pythonProjectHasPytestEvidence(analysisFiles, projectPath)) continue;
    const projectRoot = safeResolveInside(repositoryRoot, projectPath);
    const preparedPython = process.platform === "win32"
      ? path.join(projectRoot, ".ai-agent-venv", "Scripts", "python.exe")
      : path.join(projectRoot, ".ai-agent-venv", "bin", "python");
    const hasPreparedPython = await exists(preparedPython);
    const pythonCommand = hasPreparedPython ? preparedPython : (process.platform === "win32" ? "python" : "python3");
    addUniqueTask(tasks, seen, projectTask({
      repositoryRoot,
      id: `python:${projectPath}`,
      ecosystem: "python",
      label: `Python pytest (${projectPath})`,
      projectPath,
      steps: [{ command: pythonCommand, args: ["-m", "pytest", "-q"] }],
      fallbackCommand: hasPreparedPython ? null : (process.platform === "win32" ? "py" : "python"),
      dockerSpec: getDockerValidationToolchain("python"),
      dockerCommand: "python",
      dockerArgs: ["-m", "pytest", "-q"],
    }));
  }

  for (const projectPath of directoriesForMarkerNames(analysisFiles, ["pom.xml"])) {
    const wrapperName = process.platform === "win32" ? "mvnw.cmd" : "mvnw";
    const wrapperExists = await exists(path.join(safeResolveInside(repositoryRoot, projectPath), wrapperName));
    const command = wrapperExists ? (process.platform === "win32" ? "mvnw.cmd" : "./mvnw") : "mvn";
    addUniqueTask(tasks, seen, projectTask({
      repositoryRoot, id: `maven:${projectPath}`, ecosystem: "java-maven", label: `Maven tests (${projectPath})`, projectPath,
      steps: [{ command, args: ["test"] }], dockerSpec: getDockerValidationToolchain("java-maven"), dockerCommand: "mvn", dockerArgs: ["test", "-o"],
    }));
  }

  for (const projectPath of directoriesForMarkerNames(analysisFiles, ["build.gradle", "build.gradle.kts"])) {
    const wrapperName = process.platform === "win32" ? "gradlew.bat" : "gradlew";
    const wrapperExists = await exists(path.join(safeResolveInside(repositoryRoot, projectPath), wrapperName));
    const command = wrapperExists ? (process.platform === "win32" ? "gradlew.bat" : "./gradlew") : "gradle";
    addUniqueTask(tasks, seen, projectTask({
      repositoryRoot, id: `gradle:${projectPath}`, ecosystem: "java-gradle", label: `Gradle tests (${projectPath})`, projectPath,
      steps: [{ command, args: ["test", "--no-daemon", "--console=plain"] }],
      dockerSpec: getDockerValidationToolchain("java-gradle"),
      dockerCommand: wrapperExists ? "./gradlew" : "gradle",
      dockerArgs: ["test", "--no-daemon", "--console=plain", "--offline"],
    }));
  }

  const dotnetStrategy = await discoverDotnetRepositoryStrategy({ repositoryRoot, analysisFiles });
  for (const target of dotnetStrategy.testTargets) {
    const args = ["test", target.target, "--nologo", "--verbosity", "minimal", "--no-restore"];
    addUniqueTask(tasks, seen, projectTask({
      repositoryRoot, id: `dotnet:${target.path}`, ecosystem: "dotnet", label: `.NET tests (${target.path})`, projectPath: target.projectPath,
      steps: [{ command: "dotnet", args }], dockerSpec: getDockerValidationToolchain("dotnet"), dockerCommand: "dotnet", dockerArgs: args,
    }));
  }

  await discoverShellRepositoryOwnedTests({ repositoryRoot, analysisFiles, tasks, seen });

  for (const projectPath of directoriesForMarkerNames(analysisFiles, ["makefile", "gnumakefile"])) {
    const makefileName = makefileNameAtProject(analysisFiles, projectPath);
    if (!makefileName) continue;
    const makefileText = await readTextInside(repositoryRoot, projectPath, makefileName);
    if (!makefileDeclaresTarget(makefileText, "test")) continue;
    const toolchain = makefileToolchainForProject(analysisFiles, projectPath);
    if (!toolchain) continue;
    const baseSpec = getDockerValidationToolchain(toolchain);
    const dockerSpec = baseSpec ? { ...baseSpec, workspaceMode: "copy", packageIsolation: false } : null;
    addUniqueTask(tasks, seen, projectTask({
      repositoryRoot,
      id: `make-test:${projectPath}`,
      ecosystem: `${toolchain}-make`,
      label: `Makefile test target (${projectPath})`,
      projectPath,
      steps: [{ command: "make", args: ["test"] }],
      dockerSpec,
      dockerCommand: "make",
      dockerArgs: ["test"],
      dependencyPreparationRequired: false,
    }));
  }

  for (const projectPath of directoriesForMarkerNames(analysisFiles, ["cmakelists.txt"])) {
    const buildDirectory = ".ai-agent-test-build";
    const dockerSpec = getDockerValidationToolchain("cpp-cmake");
    const dockerScript = [
      `test -f ${buildDirectory}/CMakeCache.txt || { echo 'CMake dependency/bootstrap configure did not produce ${buildDirectory}/CMakeCache.txt.' >&2; exit 127; }`,
      `cmake --build ${buildDirectory} --parallel 2`,
      `ctest --test-dir ${buildDirectory} --output-on-failure`,
    ].join(" && ");
    addUniqueTask(tasks, seen, projectTask({
      repositoryRoot, id: `cmake:${projectPath}`, ecosystem: "cpp-cmake", label: `CMake / CTest (${projectPath})`, projectPath,
      steps: [
        { command: "cmake", args: ["-S", ".", "-B", buildDirectory, "-DCMAKE_BUILD_TYPE=Debug"] },
        { command: "cmake", args: ["--build", buildDirectory, "--parallel", "2"] },
        { command: "ctest", args: ["--test-dir", buildDirectory, "--output-on-failure"] },
      ],
      dockerSpec, dockerCommand: dockerSpec?.command ?? "sh", dockerArgs: ["-c", dockerScript],
    }));
  }

  for (const adapter of SIMPLE_ADAPTERS) await adapter({ repositoryRoot, analysisFiles, tasks, seen });

  for (const projectPath of directoriesForMarkerNames(analysisFiles, ["composer.json"])) {
    const composer = await readJsonInside(repositoryRoot, projectPath, "composer.json");
    const hasComposerTest = typeof composer?.scripts?.test === "string" || Array.isArray(composer?.scripts?.test);
    const hasPhpUnitDependency = Boolean(composer?.["require-dev"]?.["phpunit/phpunit"] || composer?.require?.["phpunit/phpunit"]);
    const hasPhpUnitConfig = projectHasPath(analysisFiles, projectPath, (local) => ["phpunit.xml", "phpunit.xml.dist"].includes(path.posix.basename(local).toLowerCase()));
    if (hasComposerTest) {
      const directSteps = resolveDirectRuntimeScript({ script: composer?.scripts?.test, runtimeCommands: ["php"] });
      const hasInstallableDependencies = manifestHasInstallableDependencies({
        manifest: composer,
        fields: ["require", "require-dev"],
        platformPackage: (name) => {
          const lower = String(name ?? "").toLowerCase();
          return lower === "php" || lower.startsWith("ext-") || lower.startsWith("lib-") || lower.startsWith("composer-");
        },
      });
      if (directSteps?.length === 1 && !hasInstallableDependencies) {
        const phpSpec = getDockerValidationToolchain("php");
        addUniqueTask(tasks, seen, projectTask({
          repositoryRoot, id: `php-direct:${projectPath}`, ecosystem: "php", label: `PHP repository-owned tests (${projectPath})`, projectPath,
          steps: directSteps, dockerSpec: phpSpec ? { ...phpSpec, workspaceMode: "copy", packageIsolation: false } : null,
          dockerCommand: directSteps[0].command, dockerArgs: directSteps[0].args, dependencyPreparationRequired: false, directRuntimeRunner: true,
        }));
      } else {
        addUniqueTask(tasks, seen, projectTask({
          repositoryRoot, id: `php-composer:${projectPath}`, ecosystem: "php", label: `PHP Composer tests (${projectPath})`, projectPath,
          steps: [{ command: "composer", args: ["test", "--", "--colors=never"] }], dockerSpec: getDockerValidationToolchain("php-composer"), dockerCommand: "composer", dockerArgs: ["test", "--", "--colors=never"],
        }));
      }
    } else if (hasPhpUnitDependency || hasPhpUnitConfig) {
      addUniqueTask(tasks, seen, projectTask({
        repositoryRoot, id: `phpunit:${projectPath}`, ecosystem: "php", label: `PHPUnit (${projectPath})`, projectPath,
        steps: [{ command: "phpunit", args: ["--colors=never"] }], dockerSpec: getDockerValidationToolchain("php-composer"),
        dockerCommand: "sh", dockerArgs: ["-c", "if [ -x vendor/bin/phpunit ]; then vendor/bin/phpunit --colors=never; else echo 'PHPUnit is not available in project dependencies.' >&2; exit 127; fi"],
      }));
    }
  }

  for (const projectPath of directoriesForMarkerNames(analysisFiles, ["gemfile"])) {
    const hasSpecs = projectHasPath(analysisFiles, projectPath, (local) => local.startsWith("spec/") || local.includes("/spec/"));
    const hasTests = projectHasPath(analysisFiles, projectPath, (local) => local.startsWith("test/") || local.includes("/test/"));
    if (hasSpecs) {
      addUniqueTask(tasks, seen, projectTask({ repositoryRoot, id: `ruby-rspec:${projectPath}`, ecosystem: "ruby", label: `Ruby RSpec (${projectPath})`, projectPath, steps: [{ command: "bundle", args: ["exec", "rspec", "--format", "progress"] }], dockerSpec: getDockerValidationToolchain("ruby"), dockerCommand: "bundle", dockerArgs: ["exec", "rspec", "--format", "progress"] }));
    } else if (hasTests) {
      addUniqueTask(tasks, seen, projectTask({ repositoryRoot, id: `ruby-rake:${projectPath}`, ecosystem: "ruby", label: `Ruby tests (${projectPath})`, projectPath, steps: [{ command: "bundle", args: ["exec", "rake", "test"] }], dockerSpec: getDockerValidationToolchain("ruby"), dockerCommand: "bundle", dockerArgs: ["exec", "rake", "test"] }));
    }
  }

  await discoverDirectRubyRepositoryOwnedTests({ repositoryRoot, analysisFiles, tasks, seen });

  for (const projectPath of directoriesForMarkerNames(analysisFiles, ["pubspec.yaml"])) {
    const pubspec = (await readTextInside(repositoryRoot, projectPath, "pubspec.yaml")).toLowerCase();
    const flutter = /\bsdk:\s*flutter\b/.test(pubspec) || /\bflutter:\s*$/m.test(pubspec);
    const runtimeRequirement = await detectProjectRuntimeRequirement({ ecosystem: flutter ? "flutter" : "dart", repositoryRoot, projectPath });
    const dockerSpec = flutter || runtimeRequirement?.compatible === false
      ? null
      : getDockerValidationToolchain("dart", { runtimeVersion: runtimeRequirement?.selectedVersion ?? null });
    addUniqueTask(tasks, seen, projectTask({
      repositoryRoot, id: `${flutter ? "flutter" : "dart"}:${projectPath}`, ecosystem: flutter ? "flutter" : "dart", label: `${flutter ? "Flutter" : "Dart"} tests (${projectPath})`, projectPath,
      steps: [{ command: flutter ? "flutter" : "dart", args: ["test"] }], dockerSpec, dockerCommand: flutter ? null : "sh",
      dockerArgs: flutter ? null : ["-c", "dart pub get --offline && dart test"], runtimeRequirement,
    }));
  }

  for (const task of tasks) {
    if (!task || task.ecosystem === "flutter") continue;
    const runtimeEcosystem = task.dockerSpec?.ecosystem ?? task.ecosystem;
    const requirement = task.runtimeRequirement ?? await detectProjectRuntimeRequirement({ ecosystem: runtimeEcosystem, repositoryRoot, projectPath: task.projectPath ?? "." });
    task.runtimeRequirement = requirement;
    if (requirement?.compatible === false) {
      task.dockerSpec = null;
      continue;
    }
    const dockerKey = requirement?.dockerEcosystem ?? runtimeEcosystem;
    const versionedSpec = getDockerValidationToolchain(dockerKey, {
      runtimeVersion: requirement?.selectedVersion ?? requirement?.toolchainVersion ?? null,
      runtimeRequirement: requirement,
    });
    if (versionedSpec) {
      task.dockerSpec = task.directRuntimeRunner
        ? { ...versionedSpec, workspaceMode: "copy", packageIsolation: false }
        : versionedSpec;
    }
  }

  return tasks.slice(0, configuredMaxRunners());
}

export function shellTestCandidatePathForTesting(value) {
  return shellTestCandidatePath(value);
}

export function shellTestContentEvidenceForTesting(value) {
  return shellTestContentEvidence(value);
}

export function rubyTestCandidatePathForTesting(value) {
  return rubyTestCandidatePath(value);
}

export function rubyTestContentEvidenceForTesting(value) {
  return rubyTestContentEvidence(value);
}

export async function discoverRepositoryTestPlan({ repositoryId }) {
  const metadata = await getRepositoryMetadata(repositoryId);
  const workspace = path.join(storagePaths.workspaces, repositoryId);
  const repositoryRoot = safeResolveInside(
    workspace,
    metadata?.scan?.projectRoot && metadata.scan.projectRoot !== "."
      ? metadata.scan.projectRoot
      : ".",
  );
  const tasks = await discoverTasks({ metadata, repositoryRoot });
  const staticValidation = tasks.length === 0
    ? await discoverRepositoryStaticValidationPlan({ repositoryId, metadata, repositoryRoot })
    : { detected: false, mode: "none", validatorCount: 0, validators: [], realTests: false };
  const mode = tasks.length > 0 ? "tests" : staticValidation.detected ? "static-validation" : "none";
  return {
    schemaVersion: "1.1",
    repositoryId,
    detected: tasks.length > 0 || staticValidation.detected,
    mode,
    realTestRunnerDetected: tasks.length > 0,
    staticValidationFallbackDetected: staticValidation.detected,
    runnerCount: tasks.length,
    runners: tasks.map((task) => ({
      id: task.id,
      ecosystem: task.ecosystem,
      label: task.label,
      projectPath: task.projectPath ?? ".",
      stepCount: task.steps?.length ?? 0,
      commands: (task.steps ?? []).map((step) => ({
        command: path.basename(String(step.command ?? "")),
        args: Array.isArray(step.args) ? step.args : [],
      })),
      dockerFallbackAvailable: Boolean(task.dockerSpec),
      dockerPackageIsolation: Boolean(task.dockerSpec?.packageIsolation && dockerPackageIsolationEnabled()),
      dockerImage: task.dockerSpec?.image ?? null,
      runtimeRequirement: task.runtimeRequirement ?? null,
    })),
    staticValidation,
  };
}
