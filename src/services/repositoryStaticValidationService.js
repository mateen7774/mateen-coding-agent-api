import path from "node:path";
import { access, mkdir, readFile } from "node:fs/promises";
import { storagePaths } from "../config/storagePaths.js";
import { getRepositoryMetadata } from "./repositoryMetadataService.js";
import { discoverDotnetRepositoryStrategy } from "./dotnetRepositoryStrategyService.js";
import { dockerPackageIsolationEnabled } from "./repositoryDockerExecutionService.js";
import { executeRepositoryUniversalPlan, isUniversalInfrastructureFailure } from "./repositoryUniversalExecutionEngineService.js";
import { getDockerValidationToolchain } from "./repositoryDockerToolchainRegistryService.js";
import { nodeDockerScriptInvocation, resolveNodePackageManager } from "./repositoryNodePackageManagerService.js";
import { detectProjectRuntimeRequirement } from "./repositoryRuntimeVersionDetectionService.js";

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT = 20_000;
const DEFAULT_MAX_FILES = 200;

function safeInteger(value, fallback, min, max) {
  const numeric = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isInteger(numeric)) return fallback;
  return Math.min(max, Math.max(min, numeric));
}

function timeoutMs() {
  return safeInteger(process.env.REPOSITORY_STATIC_VALIDATION_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, 5_000, 300_000);
}

function maxOutputChars() {
  return safeInteger(process.env.REPOSITORY_STATIC_VALIDATION_MAX_OUTPUT_CHARS, DEFAULT_MAX_OUTPUT, 2_000, 100_000);
}

function maxFiles() {
  return safeInteger(process.env.REPOSITORY_STATIC_VALIDATION_MAX_FILES, DEFAULT_MAX_FILES, 10, 2_000);
}

function portable(value) {
  return String(value ?? "").replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "").trim();
}

function safeResolveInside(root, relativePath = ".") {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, ...portable(relativePath).split("/").filter(Boolean));
  if (resolved !== resolvedRoot && !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
    const error = new Error("Static-validation path escaped the repository workspace.");
    error.code = "REPOSITORY_STATIC_VALIDATION_PATH_UNSAFE";
    throw error;
  }
  return resolved;
}

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function languageOf(file) {
  return String(file?.language ?? "").toLowerCase();
}

function extensionOf(file) {
  return path.posix.extname(portable(file?.path)).toLowerCase();
}

function isSourceLike(file) {
  return ["source", "test", "configuration"].includes(file?.category);
}

function positionToLineColumn(text, position) {
  const safePosition = Math.max(0, Math.min(String(text).length, Number(position) || 0));
  const before = String(text).slice(0, safePosition);
  const lines = before.split(/\r?\n/);
  return { line: lines.length, column: (lines.at(-1)?.length ?? 0) + 1 };
}

async function validateJsonFile(repositoryRoot, file) {
  const filePath = portable(file.path);
  const text = (await readFile(safeResolveInside(repositoryRoot, filePath), "utf8")).replace(/^\uFEFF/, "");
  try {
    JSON.parse(text);
    return { filePath, passed: true, message: "JSON parsed successfully." };
  } catch (error) {
    const position = Number(String(error?.message ?? "").match(/position\s+(\d+)/i)?.[1] ?? 0);
    const location = positionToLineColumn(text, position);
    return { filePath, passed: false, ...location, errorType: "JSONSyntaxError", message: String(error?.message ?? "Invalid JSON syntax") };
  }
}

function cssStructuralError(text) {
  const source = String(text ?? "");
  const stack = [];
  let quote = null;
  let escaped = false;
  let inComment = false;
  let line = 1;
  let column = 0;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    const next = source[i + 1];
    if (char === "\n") { line += 1; column = 0; } else column += 1;
    if (inComment) {
      if (char === "*" && next === "/") { inComment = false; i += 1; column += 1; }
      continue;
    }
    if (quote) {
      if (escaped) { escaped = false; continue; }
      if (char === "\\") { escaped = true; continue; }
      if (char === quote) quote = null;
      continue;
    }
    if (char === "/" && next === "*") { inComment = true; i += 1; column += 1; continue; }
    if (char === '"' || char === "'") { quote = char; continue; }
    if ("{([".includes(char)) stack.push({ char, line, column });
    if ("})]".includes(char)) {
      const expected = { "}": "{", ")": "(", "]": "[" }[char];
      const opened = stack.pop();
      if (!opened || opened.char !== expected) return { line, column, message: `Unexpected '${char}'.` };
    }
  }
  if (inComment) return { line, column, message: "Unclosed CSS comment." };
  if (quote) return { line, column, message: "Unclosed CSS string." };
  if (stack.length) {
    const opened = stack.at(-1);
    return { line: opened.line, column: opened.column, message: `Unclosed '${opened.char}'.` };
  }
  return null;
}


async function validateJavaScriptFamilyFile(repositoryRoot, file) {
  const filePath = portable(file.path);
  const content = (await readFile(safeResolveInside(repositoryRoot, filePath), "utf8")).replace(/^\uFEFF/, "");
  const extension = extensionOf(file);
  const language = languageOf(file);
  const plugins = [];

  // Babel parses ECMAScript independently of package.json module mode. This is
  // important for standalone .js files: `node --check file.js` may interpret
  // them using ambient package semantics and can therefore produce a false
  // PASS/FAIL for source that is actually ESM/JSX/TypeScript. The parser's
  // `unambiguous` mode derives script-vs-module syntax from the source itself.
  const typescriptLike = [".ts", ".tsx", ".mts", ".cts"].includes(extension) ||
    ["typescript", "typescript-react"].includes(language);
  const jsxLike = [".jsx", ".tsx"].includes(extension) ||
    ["javascript-react", "typescript-react"].includes(language);
  const flowLike = !typescriptLike && (/^\s*\/\/\s*@flow\b/m.test(content) || /^\s*\/\*\s*@flow\b/m.test(content));

  if (typescriptLike) plugins.push("typescript");
  if (jsxLike || (!typescriptLike && /<\s*[A-Za-z][^>]*>/.test(content))) plugins.push("jsx");
  if (flowLike) plugins.push("flow");

  let parse;
  try {
    ({ parse } = await import("@babel/parser"));
  } catch (error) {
    return {
      filePath,
      passed: false,
      unavailable: true,
      line: 1,
      column: 1,
      errorType: "JavaScriptParserUnavailable",
      message: String(error?.message ?? "@babel/parser is unavailable."),
      validator: "babel-parser",
    };
  }

  try {
    parse(content, {
      sourceType: "unambiguous",
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
      errorRecovery: false,
      plugins,
    });
    return {
      filePath,
      passed: true,
      message: "JavaScript-family syntax parsed successfully.",
      validator: "babel-parser",
      sourceMode: "unambiguous",
      parserPlugins: [...plugins],
    };
  } catch (error) {
    return {
      filePath,
      passed: false,
      line: error?.loc?.line ?? 1,
      column: (error?.loc?.column ?? 0) + 1,
      errorType: typescriptLike ? "TypeScriptSyntaxError" : "JavaScriptSyntaxError",
      message: String(error?.message ?? "Invalid JavaScript/TypeScript syntax."),
      validator: "babel-parser",
      sourceMode: "unambiguous",
      parserPlugins: [...plugins],
    };
  }
}

async function validateCssFile(repositoryRoot, file) {
  const filePath = portable(file.path);
  const text = await readFile(safeResolveInside(repositoryRoot, filePath), "utf8");
  const issue = cssStructuralError(text);
  return issue
    ? { filePath, passed: false, ...issue, errorType: "CSSSyntaxError" }
    : { filePath, passed: true, message: "CSS structural syntax passed." };
}

function resultLine(check) {
  if (check.passed) return `${check.filePath}: static validation passed`;
  return `${check.filePath}:${check.line ?? 1}:${check.column ?? 1} - error ${check.errorType ?? "StaticValidationError"}: ${check.message ?? "Static validation failed"}`;
}

async function executeInternalTask(task, repositoryRoot) {
  const started = Date.now();
  const checks = [];
  for (const file of task.files) {
    try {
      if (task.validator === "json") checks.push(await validateJsonFile(repositoryRoot, file));
      else if (task.validator === "css") checks.push(await validateCssFile(repositoryRoot, file));
      else if (task.validator === "javascript-family") checks.push(await validateJavaScriptFamilyFile(repositoryRoot, file));
    } catch (error) {
      checks.push({ filePath: portable(file.path), passed: false, line: 1, column: 1, errorType: "StaticValidationError", message: String(error?.message ?? "Validation failed") });
    }
  }
  const unavailable = checks.filter((check) => check?.unavailable).length;
  const failed = checks.filter((check) => !check.passed && !check?.unavailable).length;
  const passed = checks.filter((check) => check.passed).length;
  return {
    id: task.id,
    ecosystem: task.ecosystem,
    label: task.label,
    projectPath: task.projectPath ?? ".",
    evidenceType: "static-validation",
    validationType: task.validationType,
    successful: failed === 0 && unavailable === 0,
    toolchainUnavailable: unavailable > 0,
    failureKind: unavailable ? "validator-environment-unavailable" : (failed ? "static-validation-failed" : null),
    durationMs: Date.now() - started,
    validationCounts: { total: checks.length - unavailable, passed, failed, unavailable },
    checks,
    commands: [],
    stdout: checks.map(resultLine).join("\n").slice(0, maxOutputChars()),
    stderr: checks.filter((check) => !check.passed).map(resultLine).join("\n").slice(0, maxOutputChars()),
  };
}

function dockerValidationUnavailable(execution) {
  return Boolean(
    !execution ||
    execution.dockerUnavailable ||
    execution.imageUnavailable ||
    execution.toolchainUnavailable ||
    execution?.error?.code === "DOCKER_VALIDATION_DISABLED" ||
    execution?.error?.code === "DOCKER_UNAVAILABLE" ||
    execution?.error?.code === "DOCKER_IMAGE_UNAVAILABLE"
  );
}

function staticTaskMayUseManagedDefault(task) {
  return Boolean(
    task?.kind === "command" &&
    task?.validationType === "syntax" &&
    task?.runtimeRequirement?.resolutionMode === "default" &&
    task?.dockerSpec?.image
  );
}

export function staticTaskMayUseManagedDefaultForTesting(task) {
  return staticTaskMayUseManagedDefault(task);
}

function unavailableCommandResult(task, reason = "No isolated validator environment is available for this task.") {
  return {
    id: task.id,
    ecosystem: task.ecosystem,
    label: task.label,
    projectPath: task.projectPath ?? ".",
    evidenceType: "static-validation",
    validationType: task.validationType,
    successful: false,
    toolchainUnavailable: true,
    failureKind: "validator-environment-unavailable",
    durationMs: 0,
    validationCounts: { total: 0, passed: 0, failed: 0, unavailable: 1 },
    checks: [],
    executionEnvironment: "docker-adaptive",
    dockerFallbackAttempted: false,
    dockerImage: task.dockerSpec?.image ?? null,
    commands: [],
    objectiveHint: {
      validationType: task.validationType ?? null,
      command: path.basename(task.dockerCommand ?? task.command ?? ""),
      args: Array.isArray(task.dockerArgs ?? task.args) ? [...(task.dockerArgs ?? task.args)] : [],
      projectPath: task.projectPath ?? ".",
      ecosystem: task.ecosystem ?? null,
    },
    stdout: "",
    stderr: reason,
    runtimeRequirement: task.runtimeRequirement ?? null,
    hostExecutionAttempted: false,
  };
}

function staticTaskUsesStandardBootstrap(task) {
  // A pure syntax objective validates source grammar only. Installing project
  // dependencies before `ruby -c`, `php -l`, shell syntax, etc. can turn a
  // valid syntax check into an unrelated package-manager/Gemfile failure.
  // Compile/build objectives still retain dependency bootstrap when their
  // selected profile requires it. This is objective-based, not language-based.
  return Boolean(
    task?.dockerSpec?.packageIsolation &&
    String(task?.validationType ?? "").toLowerCase() !== "syntax"
  );
}

export function staticTaskUsesStandardBootstrapForTesting(task) {
  return staticTaskUsesStandardBootstrap(task);
}

async function executeCommandTask(task, { runtimePolicy = "existing" } = {}) {
  // Command-based static validation is intentionally host-independent. The
  // backend never attempts a local compiler/interpreter/WSL executable here.
  // Repository-specific commands are executed only inside the isolated Docker
  // environment selected by capability discovery/runtime resolution. Unknown
  // repositories can still be handled by the AI adaptive planner before this
  // deterministic Docker fallback is reached.
  if (!task.dockerSpec?.image) {
    return unavailableCommandResult(task);
  }

  // AI-first objective fallback may use a managed default only for a pure
  // syntax validator when no repository runtime is declared. Compile/build
  // validators remain evidence-gated because dependency/toolchain semantics can
  // change across runtime versions. This policy is generic by validation type,
  // not by language/framework.
  if (runtimePolicy === "evidence-or-syntax-compatible" &&
      task?.runtimeRequirement?.resolutionMode === "default" &&
      !staticTaskMayUseManagedDefault(task)) {
    return unavailableCommandResult(
      task,
      "The repository does not declare a compatible runtime for this compile/build validator. A managed default is allowed only for isolated syntax validation; stronger objectives require repository or adaptive compatibility evidence.",
    );
  }

  const command = task.dockerCommand ?? task.dockerSpec.command ?? task.command;
  const args = task.dockerArgs ?? task.args ?? [];
  const execution = await executeRepositoryUniversalPlan({
    repositoryRoot: task.repositoryRoot ?? task.cwd,
    cwd: task.cwd,
    spec: task.dockerSpec,
    useStandardBootstrap: staticTaskUsesStandardBootstrap(task),
    steps: [{
      phase: "static",
      purpose: task.label ?? "static-validation",
      command,
      args,
      network: false,
    }],
  });

  const unavailable = isUniversalInfrastructureFailure(execution) || dockerValidationUnavailable(execution);
  const passed = !unavailable && execution.exitCode === 0 && !execution.timedOut && !execution.error;
  let stderr = String(execution.stderr ?? "");
  const stdout = String(execution.stdout ?? "");

  if (!passed && !unavailable && task.filePath) {
    const line = Number(`${stderr}\n${stdout}`.match(/:(\d+)(?::\d+)?(?:\r?\n|$)/)?.[1] ?? 1);
    const diagnostic = `${task.filePath}:${Number.isFinite(line) ? line : 1}:1 - error StaticValidationError: ${task.label} failed`;
    if (!stderr.includes(diagnostic) && !stdout.includes(diagnostic)) stderr = `${stderr}\n${diagnostic}`.trim();
  }
  if (!passed && !unavailable && !`${stdout}\n${stderr}`.trim()) {
    const detail = execution.error?.message
      ? `: ${execution.error.message}`
      : execution.exitCode != null
        ? ` (exit code ${execution.exitCode})`
        : "";
    stderr = `error: ${task.label} failed${detail}`;
  }

  return {
    id: task.id,
    ecosystem: task.ecosystem,
    label: task.label,
    projectPath: task.projectPath ?? ".",
    evidenceType: "static-validation",
    validationType: task.validationType,
    successful: passed,
    toolchainUnavailable: unavailable,
    failureKind: unavailable ? "validator-environment-unavailable" : (passed ? null : "static-validation-failed"),
    durationMs: Number(execution.durationMs ?? 0),
    validationCounts: {
      total: unavailable ? 0 : 1,
      passed: passed ? 1 : 0,
      failed: !unavailable && !passed ? 1 : 0,
      unavailable: unavailable ? 1 : 0,
    },
    checks: [],
    executionEnvironment: "docker-adaptive",
    dockerFallbackAttempted: true,
    dockerImage: execution.dockerImage ?? task.dockerSpec?.image ?? null,
    commands: execution.commands?.length
      ? execution.commands
      : [{
          command,
          args,
          exitCode: execution.exitCode,
          timedOut: execution.timedOut,
          durationMs: execution.durationMs,
          error: execution.error,
          environment: "docker-unified",
          image: execution.dockerImage ?? task.dockerSpec?.image ?? null,
        }],
    stdout: stdout.slice(0, maxOutputChars()),
    stderr: stderr.slice(0, maxOutputChars()),
    runtimeRequirement: runtimePolicy === "evidence-or-syntax-compatible" && staticTaskMayUseManagedDefault(task)
      ? {
          ...(task.runtimeRequirement ?? {}),
          resolutionMode: "static-toolchain-compatible",
          selectionReason: "No repository runtime version was declared. The managed validation profile is used only for this isolated syntax check; no dependency preparation, build or test execution is inferred from it.",
        }
      : task.runtimeRequirement ?? null,
    hostExecutionAttempted: false,
  };
}

function relativeFiles(analysisFiles, predicate) {
  return analysisFiles.filter((file) => isSourceLike(file) && predicate(file)).slice(0, maxFiles());
}

function chunk(values, size) {
  const result = [];
  for (let i = 0; i < values.length; i += size) result.push(values.slice(i, i + size));
  return result;
}


async function readJsonFile(filePath) {
  try {
    return JSON.parse((await readFile(filePath, "utf8")).replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

function commandTask({ repositoryRoot = null, id, ecosystem, label, validationType, cwd, projectPath = ".", command, args, filePath = null, dockerSpec = null, dockerCommand = null, dockerArgs = null }) {
  return { id, ecosystem, label, validationType, kind: "command", cwd, repositoryRoot: repositoryRoot ?? cwd, projectPath, command, args, filePath, dockerSpec, dockerCommand, dockerArgs };
}

async function discoverStaticTasks({ metadata, repositoryRoot }) {
  const analysisFiles = metadata?.scan?.analysisFiles ?? [];
  const tasks = [];

  // Generic Node-family build fallback. The orchestrator reaches static/build
  // discovery only when no executable repository test plan was found. Any
  // framework with package.json (React/Vue/Angular/Express/TypeScript/etc.)
  // can therefore supply its own build script without a framework-specific
  // backend branch.
  const packageFiles = analysisFiles.filter((file) => path.posix.basename(portable(file.path)).toLowerCase() === "package.json");
  for (const packageFile of packageFiles.slice(0, 24)) {
    const projectPath = path.posix.dirname(portable(packageFile.path)) === "." ? "." : path.posix.dirname(portable(packageFile.path));
    const cwd = safeResolveInside(repositoryRoot, projectPath);
    const packageData = await readJsonFile(path.join(cwd, "package.json"));
    if (typeof packageData?.scripts?.build !== "string" || !packageData.scripts.build.trim()) continue;
    const manager = resolveNodePackageManager({ packageData, projectPath, filePaths: analysisFiles });
    const invocation = nodeDockerScriptInvocation(manager, "build");
    const dockerSpec = getDockerValidationToolchain("node");
    tasks.push(commandTask({ repositoryRoot,
      id: `build:node:${projectPath}`,
      ecosystem: "node",
      label: `Node repository-owned build (${projectPath})`,
      validationType: "build",
      cwd,
      projectPath,
      command: manager,
      args: ["run", "build"],
      dockerSpec,
      dockerCommand: invocation.command,
      dockerArgs: invocation.args,
    }));
  }

  // JavaScript-family intrinsic syntax validation is parser-first and does not
  // depend on a package.json, Node runtime declaration, Docker image, framework
  // name, or repository-specific ZIP. This avoids module-mode false positives
  // for standalone files and also gives JSX/TS/TSX a real syntax check even
  // when no tsconfig/package metadata exists. Repository-owned build/typecheck
  // tasks are still discovered separately and provide stronger evidence when
  // available.
  const javascriptFamilyFiles = relativeFiles(analysisFiles, (file) =>
    [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"].includes(extensionOf(file)) ||
    ["javascript", "javascript-react", "typescript", "typescript-react"].includes(languageOf(file))
  );
  for (const file of javascriptFamilyFiles.slice(0, 100)) {
    const filePath = portable(file.path);
    const extension = extensionOf(file);
    const typescriptLike = [".ts", ".tsx", ".mts", ".cts"].includes(extension) ||
      ["typescript", "typescript-react"].includes(languageOf(file));
    tasks.push({
      id: `static:${typescriptLike ? "typescript-syntax" : "javascript"}:${filePath}`,
      ecosystem: typescriptLike ? "typescript" : "javascript",
      label: `${typescriptLike ? "TypeScript" : "JavaScript"} syntax (${filePath})`,
      projectPath: ".",
      kind: "internal",
      validator: "javascript-family",
      validationType: "syntax",
      files: [file],
    });
  }

  const tsConfigFiles = analysisFiles.filter((file) => ["tsconfig.json", "tsconfig.app.json"].includes(path.posix.basename(portable(file.path)).toLowerCase()));
  for (const configFile of tsConfigFiles.slice(0, 12)) {
    const projectPath = path.posix.dirname(portable(configFile.path)) === "." ? "." : path.posix.dirname(portable(configFile.path));
    const cwd = safeResolveInside(repositoryRoot, projectPath);
    tasks.push(commandTask({ repositoryRoot,
      id: `static:typescript:${projectPath}`,
      ecosystem: "typescript",
      label: `TypeScript type/syntax check (${projectPath})`,
      validationType: "compile",
      cwd,
      projectPath,
      command: "./node_modules/.bin/tsc",
      args: ["--project", path.posix.basename(portable(configFile.path)), "--noEmit", "--pretty", "false"],
      dockerSpec: getDockerValidationToolchain("node"),
      dockerCommand: "./node_modules/.bin/tsc",
      dockerArgs: ["--project", path.posix.basename(portable(configFile.path)), "--noEmit", "--pretty", "false"],
    }));
  }

  const jsonFiles = relativeFiles(analysisFiles, (file) => extensionOf(file) === ".json");
  if (jsonFiles.length) tasks.push({ id: "static:json", ecosystem: "json", label: "JSON syntax", projectPath: ".", kind: "internal", validator: "json", validationType: "syntax", files: jsonFiles });

  const cssFiles = relativeFiles(analysisFiles, (file) => extensionOf(file) === ".css" || languageOf(file) === "css");
  if (cssFiles.length) tasks.push({ id: "static:css", ecosystem: "css", label: "CSS structural syntax", projectPath: ".", kind: "internal", validator: "css", validationType: "syntax", files: cssFiles });

  const pythonFiles = relativeFiles(analysisFiles, (file) => extensionOf(file) === ".py" || languageOf(file) === "python");
  for (const [index, group] of chunk(pythonFiles, 40).entries()) {
    const script = "import ast,pathlib,sys\nok=True\nfor f in sys.argv[1:]:\n try:\n  ast.parse(pathlib.Path(f).read_text(encoding='utf-8-sig'), filename=f)\n except SyntaxError as e:\n  ok=False; print(f'{f}:{e.lineno or 1}:{e.offset or 1} - error SyntaxError: {e.msg}', file=sys.stderr)\n except Exception as e:\n  ok=False; print(f'{f}:1:1 - error StaticValidationError: {e}', file=sys.stderr)\nsys.exit(0 if ok else 1)";
    const args = ["-c", script, ...group.map((file) => portable(file.path))];
    tasks.push(commandTask({ repositoryRoot, id: `static:python:${index}`, ecosystem: "python", label: `Python syntax (${index + 1})`, validationType: "syntax", cwd: repositoryRoot, command: "python", args, dockerSpec: getDockerValidationToolchain("python") }));
  }

  const dotnetStrategy = await discoverDotnetRepositoryStrategy({ repositoryRoot, analysisFiles });
  if (dotnetStrategy.detected && dotnetStrategy.testTargets.length === 0) {
    const targets = dotnetStrategy.restoreTargets.length ? dotnetStrategy.restoreTargets : [];
    for (const target of targets.slice(0, 8)) {
      const cwd = safeResolveInside(repositoryRoot, target.projectPath);
      tasks.push(commandTask({ repositoryRoot,
        id: `static:dotnet:${target.path}`,
        ecosystem: "dotnet",
        label: `.NET build (${target.path})`,
        validationType: "build",
        cwd,
        projectPath: target.projectPath,
        command: "dotnet",
        args: ["build", target.target, "--no-restore", "--nologo", "--verbosity", "minimal"],
        dockerSpec: getDockerValidationToolchain("dotnet"),
        dockerArgs: ["build", target.target, "--nologo", "--verbosity", "minimal", "--property:RestoreIgnoreFailedSources=true"],
      }));
    }
  }

  const javaFiles = relativeFiles(analysisFiles, (file) => extensionOf(file) === ".java" || languageOf(file) === "java");
  const hasJavaBuild = analysisFiles.some((file) => ["pom.xml", "build.gradle", "build.gradle.kts"].includes(path.posix.basename(portable(file.path)).toLowerCase()));
  if (javaFiles.length && !hasJavaBuild) {
    const buildRoot = path.join(repositoryRoot, ".ai-agent-static-build", "java");
    await mkdir(buildRoot, { recursive: true });
    for (const [index, group] of chunk(javaFiles, 80).entries()) {
      tasks.push(commandTask({ repositoryRoot,
        id: `static:java:${index}`,
        ecosystem: "java",
        label: `Java compile check (${index + 1})`,
        validationType: "compile",
        cwd: repositoryRoot,
        command: "javac",
        args: ["-proc:none", "-Xlint:none", "-d", buildRoot, ...group.map((file) => portable(file.path))],
        dockerSpec: getDockerValidationToolchain("java"),
        dockerArgs: ["-proc:none", "-Xlint:none", "-d", "/tmp/ai-agent-java-build", ...group.map((file) => portable(file.path))],
      }));
    }
  }

  const cFiles = relativeFiles(analysisFiles, (file) => [".c"].includes(extensionOf(file)));
  for (const file of cFiles.slice(0, 40)) {
    tasks.push(commandTask({ repositoryRoot, id: `static:c:${portable(file.path)}`, ecosystem: "c", label: `C syntax (${portable(file.path)})`, validationType: "syntax", cwd: repositoryRoot, command: "gcc", args: ["-fsyntax-only", portable(file.path)], dockerSpec: getDockerValidationToolchain("c") }));
  }

  const cppFiles = relativeFiles(analysisFiles, (file) => [".cc", ".cpp", ".cxx"].includes(extensionOf(file)));
  for (const file of cppFiles.slice(0, 40)) {
    tasks.push(commandTask({ repositoryRoot, id: `static:cpp:${portable(file.path)}`, ecosystem: "cpp", label: `C++ syntax (${portable(file.path)})`, validationType: "syntax", cwd: repositoryRoot, command: "g++", args: ["-fsyntax-only", portable(file.path)], dockerSpec: getDockerValidationToolchain("cpp") }));
  }

  const phpFiles = relativeFiles(analysisFiles, (file) => extensionOf(file) === ".php" || languageOf(file) === "php");
  for (const file of phpFiles.slice(0, 60)) tasks.push(commandTask({ repositoryRoot, id: `static:php:${portable(file.path)}`, ecosystem: "php", label: `PHP syntax (${portable(file.path)})`, validationType: "syntax", cwd: repositoryRoot, command: "php", args: ["-l", portable(file.path)], dockerSpec: getDockerValidationToolchain("php") }));

  const rubyFiles = relativeFiles(analysisFiles, (file) => extensionOf(file) === ".rb" || languageOf(file) === "ruby");
  for (const file of rubyFiles.slice(0, 60)) tasks.push(commandTask({ repositoryRoot, id: `static:ruby:${portable(file.path)}`, ecosystem: "ruby", label: `Ruby syntax (${portable(file.path)})`, validationType: "syntax", cwd: repositoryRoot, command: "ruby", args: ["-c", portable(file.path)], dockerSpec: getDockerValidationToolchain("ruby") }));

  const shellFiles = relativeFiles(analysisFiles, (file) => extensionOf(file) === ".sh" || ["shell", "bash"].includes(languageOf(file)));
  for (const file of shellFiles.slice(0, 60)) tasks.push(commandTask({ repositoryRoot, id: `static:shell:${portable(file.path)}`, ecosystem: "shell", label: `Shell syntax (${portable(file.path)})`, validationType: "syntax", cwd: repositoryRoot, command: "bash", args: ["-n", portable(file.path)], dockerSpec: getDockerValidationToolchain("shell") }));

  for (const task of tasks) {
    if (task.kind !== "command" || !task.dockerSpec) continue;
    const runtimeEcosystem = task.dockerSpec?.ecosystem ?? task.ecosystem;
    const requirement = await detectProjectRuntimeRequirement({
      ecosystem: runtimeEcosystem,
      repositoryRoot,
      projectPath: task.projectPath ?? ".",
    });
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
      // Keep Node/TypeScript on the universal package-isolated workspace.
      // The previous legacy node_modules sub-volume mounted beneath a read-only
      // /workspace bind and could fail before tsc started. The registry profile
      // already provides a writable ephemeral /workspace volume seeded from a
      // read-only /source mount, so preserve it unchanged here.
      task.dockerSpec = versionedSpec;
    }
  }

  return tasks.slice(0, 160);
}

export async function discoverRepositoryStaticValidationPlan({ repositoryId, metadata = null, repositoryRoot = null }) {
  const resolvedMetadata = metadata ?? await getRepositoryMetadata(repositoryId);
  const workspace = path.join(storagePaths.workspaces, repositoryId);
  const resolvedRoot = repositoryRoot ?? safeResolveInside(workspace, resolvedMetadata?.scan?.projectRoot && resolvedMetadata.scan.projectRoot !== "." ? resolvedMetadata.scan.projectRoot : ".");
  const tasks = await discoverStaticTasks({ metadata: resolvedMetadata, repositoryRoot: resolvedRoot });
  return {
    repositoryId,
    detected: tasks.length > 0,
    mode: tasks.length > 0 ? "static-validation" : "none",
    validatorCount: tasks.length,
    validators: tasks.map((task) => ({
      id: task.id,
      ecosystem: task.ecosystem,
      label: task.label,
      validationType: task.validationType,
      projectPath: task.projectPath ?? ".",
      fileCount: task.files?.length ?? null,
      command: task.kind === "command" ? path.basename(task.command) : null,
      dockerFallbackAvailable: Boolean(task.dockerSpec),
      dockerImage: task.dockerSpec?.image ?? null,
      integratedDependencyPreparation: staticTaskUsesStandardBootstrap(task),
      runtimeRequirement: task.runtimeRequirement ?? null,
      executionStrategy: task.kind === "internal"
        ? "host-independent-internal"
        : task.dockerSpec
          ? (staticTaskUsesStandardBootstrap(task) && dockerPackageIsolationEnabled()
              ? "docker-package-isolated"
              : task.runtimeRequirement?.selectedVersion ? "version-pinned-docker" : "docker-isolated")
          : "validator-environment-unavailable",
      hostExecutionAllowed: false,
    })),
    supportedKinds: ["syntax", "compile", "build"],
    trustedRepositoriesOnly: true,
    realTests: false,
  };
}


function staticValidationConcurrency() {
  const value = Number.parseInt(String(process.env.REPOSITORY_STATIC_VALIDATION_CONCURRENCY ?? "4"), 10);
  return Math.max(1, Math.min(8, Number.isInteger(value) ? value : 4));
}

function canRunStaticTaskInParallel(task) {
  // Only syntax/structural validators are parallelised. Build/compile tasks can
  // share generated output directories and therefore remain sequential. This
  // is capability-based rather than language-specific.
  return String(task?.validationType ?? "").toLowerCase() === "syntax";
}

async function executeStaticTask(task, repositoryRoot, runtimePolicy) {
  return task.kind === "internal"
    ? executeInternalTask(task, repositoryRoot)
    : executeCommandTask(task, { runtimePolicy });
}

async function executeIndependentStaticTasks(tasks, repositoryRoot, runtimePolicy) {
  const results = new Array(tasks.length);
  let nextIndex = 0;
  const workerCount = Math.min(staticValidationConcurrency(), Math.max(1, tasks.length));
  async function worker() {
    while (true) {
      const index = nextIndex++;
      if (index >= tasks.length) return;
      results[index] = await executeStaticTask(tasks[index], repositoryRoot, runtimePolicy);
    }
  }
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

export async function executeRepositoryStaticValidation({ repositoryId, metadata = null, repositoryRoot = null, runtimePolicy = "existing" }) {
  const resolvedMetadata = metadata ?? await getRepositoryMetadata(repositoryId);
  const workspace = path.join(storagePaths.workspaces, repositoryId);
  const resolvedRoot = repositoryRoot ?? safeResolveInside(workspace, resolvedMetadata?.scan?.projectRoot && resolvedMetadata.scan.projectRoot !== "." ? resolvedMetadata.scan.projectRoot : ".");
  if (!(await exists(resolvedRoot))) {
    const error = new Error("Repository workspace is unavailable for static validation.");
    error.code = "REPOSITORY_STATIC_VALIDATION_WORKSPACE_NOT_FOUND";
    throw error;
  }
  const tasks = await discoverStaticTasks({ metadata: resolvedMetadata, repositoryRoot: resolvedRoot });
  const results = new Array(tasks.length);

  const parallelEntries = tasks
    .map((task, index) => ({ task, index }))
    .filter(({ task }) => canRunStaticTaskInParallel(task));
  const serialEntries = tasks
    .map((task, index) => ({ task, index }))
    .filter(({ task }) => !canRunStaticTaskInParallel(task));

  const parallelResults = await executeIndependentStaticTasks(
    parallelEntries.map(({ task }) => task),
    resolvedRoot,
    runtimePolicy,
  );
  parallelEntries.forEach(({ index }, offset) => { results[index] = parallelResults[offset]; });

  for (const { task, index } of serialEntries) {
    results[index] = await executeStaticTask(task, resolvedRoot, runtimePolicy);
  }

  return {
    plan: {
      detected: tasks.length > 0,
      validatorCount: tasks.length,
      parallelSyntaxValidatorCount: parallelEntries.length,
      serialValidatorCount: serialEntries.length,
      concurrency: staticValidationConcurrency(),
    },
    tasks: results,
  };
}
