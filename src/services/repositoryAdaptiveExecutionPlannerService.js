import {
  clampTimeoutToValidationBudget,
  fastValidationOnlyActive,
  validationDeadlineAtMs,
} from "./repositoryValidation/validationExecutionContext.js";
import path from "node:path";
import { readFile, mkdir, rename, rm, writeFile, stat } from "node:fs/promises";

import { aiConfig } from "../config/aiConfig.js";
import { buildGeminiExecutionPlannerPrompt } from "../prompts/geminiExecutionPlannerPrompt.js";
import { withTimeout } from "../utils/withTimeout.js";
import { scheduleGeminiRequest } from "./geminiRequestScheduler.js";
import { executeRepositoryUniversalPlan } from "./repositoryUniversalExecutionEngineService.js";
import {
  getDockerValidationToolchain,
  listDockerValidationToolchains,
} from "./repositoryDockerToolchainRegistryService.js";
import { detectProjectRuntimeRequirement } from "./repositoryRuntimeVersionDetectionService.js";
import { interpretRepositoryExecutionOutcome } from "./repositoryExecutionOutcomeInterpreterService.js";
import {
  createDynamicDockerToolchainSpec,
  normaliseDynamicDockerImage,
  normaliseDynamicSystemPackages,
  repositoryImageIsEvidenceBacked,
} from "./repositoryDynamicToolchainService.js";
import { validatePlanObjectiveShape } from "./repositoryEnvironment/environmentPlanPolicy.js";

const RECORD_ROOT = path.resolve(process.cwd(), "storage", "analysis", "adaptive-execution");
const DANGEROUS_COMMANDS = new Set([
  "rm", "mv", "cp", "chmod", "chown", "sudo", "su",
  "curl", "wget", "ssh", "scp", "nc", "netcat",
  "bash", "sh", "zsh", "fish", "powershell", "pwsh", "cmd", "cmd.exe",
  "apt", "apt-get", "apk", "yum", "dnf", "brew", "pacman",
  "docker", "podman", "kubectl", "helm", "terraform", "ansible",
  "git", "gh", "aws", "gcloud", "az",
]);

// The adaptive planner intentionally has no language/framework command allow-list.
// Managed profiles are discovered from the central Docker registry at runtime;
// unseen ecosystems use repository-image/universal plans. Repository-specific
// command legitimacy is evidence-driven and executable availability is verified
// inside the selected container immediately before execution.
const DYNAMIC_DOCKER_PROFILES = new Set(["repository-image", "universal"]);
const MAX_EVIDENCE_FILES = 36;
const MAX_FILE_CHARS = 6_000;
const MAX_EVIDENCE_CHARS = 80_000;
const MAX_FAILURE_CHARS = 12_000;
const SHELL_META = /[\r\n;&|><`$]/;

const IMPORTANT_FILE_RE = /(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|pyproject\.toml|uv\.lock|poetry\.lock|pipfile(?:\.lock)?|pytest\.ini|tox\.ini|setup\.cfg|setup\.py|requirements(?:-dev|\.dev)?\.txt|dev-requirements\.txt|environment\.ya?ml|pom\.xml|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|gradle\.properties|gradle-wrapper\.properties|[^/]+\.(?:sln|csproj|fsproj|vbproj)|global\.json|cmakelists\.txt|meson\.build|go\.(?:mod|work)|cargo\.toml|rust-toolchain(?:\.toml)?|composer\.json|gemfile(?:\.lock)?|pubspec\.yaml|package\.swift|package\.resolved|mix\.exs|rebar\.config|build\.sbt|project\.clj|deps\.edn|deno\.jsonc?|stack\.yaml|cabal\.project|dune-project|[^/]+\.opam|build\.zig(?:\.zon)?|project\.toml|manifest\.toml|description|renv\.lock|workspace|build\.bazel|module\.bazel|justfile|taskfile\.ya?ml|makefile|dockerfile(?:\.[^/]+)?|docker-compose\.ya?ml|devcontainer\.json|flake\.nix|shell\.nix|readme(?:\.[^/]+)?|\.github\/workflows\/[^/]+\.ya?ml|\.devcontainer\/[^/]+)$/i;

function boolEnv(name, fallback = true) {
  const raw = String(process.env[name] ?? "").trim().toLowerCase();
  if (!raw) return fallback;
  return !["0", "false", "no", "off"].includes(raw);
}

function intEnv(name, fallback, min, max) {
  const value = Number.parseInt(String(process.env[name] ?? ""), 10);
  if (!Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export function adaptiveExecutionEnabled() {
  return boolEnv("REPOSITORY_ADAPTIVE_EXECUTION", true);
}

export function repositoryAiExecutionMode() {
  if (fastValidationOnlyActive()) return "fallback";
  const raw = String(process.env.REPOSITORY_AI_EXECUTION_MODE ?? "fallback").trim().toLowerCase();
  if (["always", "fallback", "off"].includes(raw)) return raw;
  return "fallback";
}


export function selectAdaptiveRuntimeVersion({ requirement = null, requestedRuntimeVersion = null } = {}) {
  const requested = String(requestedRuntimeVersion ?? "").trim() || null;
  const selected = String(requirement?.selectedVersion ?? requirement?.toolchainVersion ?? "").trim() || null;
  const resolutionMode = String(requirement?.resolutionMode ?? "default").trim().toLowerCase();

  // Repository-declared/toolchain-derived runtime evidence is canonical. The
  // AI planner may describe a compatible version, but it must not silently
  // override the runtime profile already reconciled from manifests/version
  // files. This keeps baseline and post-repair execution scientifically
  // comparable without introducing language-specific branches.
  if (selected && resolutionMode !== "default") return selected;

  // When the repository declares no runtime at all, an evidence-backed AI
  // plan may choose a runtime. Otherwise use the managed default selected by
  // the same generic runtime resolver.
  return requested ?? selected ?? null;
}

export function adaptiveExecutionMaxAttempts() {
  // Recovery must be genuinely adaptive by default. One planner pass can only
  // choose a strategy; it cannot react to the concrete failure produced by
  // that strategy. Fast validation therefore permits one bounded recovery
  // retry, while normal validation permits two. The global validation wall
  // budget still terminates execution safely, so this does not create an
  // unbounded retry loop.
  const defaultAttempts = fastValidationOnlyActive() ? 2 : 3;
  return intEnv(
    "REPOSITORY_ADAPTIVE_EXECUTION_MAX_ATTEMPTS",
    defaultAttempts,
    1,
    4,
  );
}

function managedStaticDefaultEligible(plan) {
  if (String(plan?.runtimeSelectionPolicy ?? "evidence-required").trim().toLowerCase() !== "static-toolchain-compatible") return false;
  if (plan?.useStandardBootstrap === true) return false;
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  if (steps.length === 0) return false;
  return steps.every((step) =>
    String(step?.phase ?? "").toLowerCase() === "static" &&
    step?.network !== true &&
    !String(step?.command ?? "").trim().startsWith("./")
  );
}

export function managedStaticDefaultEligibleForTesting(plan) {
  return managedStaticDefaultEligible(plan);
}

function validateIdentifier(value, name) {
  const text = String(value ?? "").trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(text)) {
    const error = new Error(`${name} is invalid.`);
    error.code = "ADAPTIVE_EXECUTION_IDENTIFIER_INVALID";
    error.statusCode = 400;
    throw error;
  }
  return text;
}

function recordPath(repositoryId, analysisId) {
  return path.join(
    RECORD_ROOT,
    validateIdentifier(repositoryId, "Repository ID"),
    `${validateIdentifier(analysisId, "Analysis ID")}.json`,
  );
}

async function atomicWriteJson(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  try {
    await rename(temporaryPath, filePath);
  } catch (error) {
    if (["EEXIST", "EPERM"].includes(error?.code)) {
      await rm(filePath, { force: true });
      await rename(temporaryPath, filePath);
      return;
    }
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

async function readRecord(repositoryId, analysisId) {
  try {
    return JSON.parse(await readFile(recordPath(repositoryId, analysisId), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") {
      return {
        schemaVersion: "1.0",
        repositoryId,
        analysisId,
        updatedAt: null,
        attempts: [],
      };
    }
    throw error;
  }
}

function portable(value) {
  return String(value ?? "").replaceAll("\\", "/").replace(/^\.\//, "");
}

function normaliseRequestedEvidencePaths(values = []) {
  const result = [];
  const seen = new Set();
  for (const raw of Array.isArray(values) ? values : []) {
    const value = portable(raw);
    if (!value || value.length > 260 || path.posix.isAbsolute(value) || value.split("/").includes("..")) continue;
    if (!seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
    if (result.length >= 12) break;
  }
  return result;
}

async function evidencePathsExist(repositoryRoot, values = []) {
  const paths = normaliseRequestedEvidencePaths(values);
  for (const relative of paths) {
    try {
      if (!await pathExists(safeResolveInside(repositoryRoot, relative))) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function safeResolveInside(root, relative = ".") {
  const resolvedRoot = path.resolve(root);
  const normalised = portable(relative || ".");
  if (path.isAbsolute(normalised) || normalised.split("/").includes("..")) {
    throw new Error("Adaptive plan path is unsafe.");
  }
  const resolved = path.resolve(resolvedRoot, normalised);
  if (resolved !== resolvedRoot && !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error("Adaptive plan path escaped repository root.");
  }
  return resolved;
}

async function pathExists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

function compactFailure(failure) {
  if (!failure) return null;
  const compact = {
    id: failure.id ?? null,
    ecosystem: failure.ecosystem ?? null,
    projectPath: failure.projectPath ?? null,
    failureKind: failure.failureKind ?? failure.kind ?? null,
    runnerError: failure.runnerError ?? null,
    commands: failure.commands ?? null,
    stdout: String(failure.stdout ?? "").slice(-MAX_FAILURE_CHARS / 2),
    stderr: String(failure.stderr ?? "").slice(-MAX_FAILURE_CHARS / 2),
  };
  return compact;
}

function repositorySummary(metadata) {
  const scan = metadata?.scan ?? {};
  const detection = metadata?.projectDetection ?? {};
  const analysisFiles = scan.analysisFiles ?? [];
  return {
    primaryProjectType: detection.primaryProjectType ?? scan.primaryProjectType ?? "generic",
    detectedProjectTypes: detection.detectedProjectTypes ?? scan.detectedProjectTypes ?? [],
    detectedLanguages: detection.detectedLanguages ?? Object.keys(scan?.statistics?.languageCounts ?? {}),
    // All paths supplied to the adaptive planner are already relative to the
    // canonical repository root. scan.projectRoot may be the archive's outer
    // directory that the extraction layer has already consumed, so exposing it
    // here as an execution projectPath makes the planner prepend the archive
    // directory a second time (for example repo/repo/package.json).
    canonicalRepositoryRoot: ".",
    fileCount: analysisFiles.length,
    candidateFiles: analysisFiles.slice(0, 350).map((file) => ({
      path: portable(file?.path),
      category: file?.category ?? null,
      language: file?.language ?? null,
    })),
  };
}

export function repositorySummaryForTesting(metadata) {
  return repositorySummary(metadata);
}

async function collectEvidenceFiles({ repositoryRoot, metadata, projectPath = ".", requestedPaths = [] }) {
  const analysisFiles = metadata?.scan?.analysisFiles ?? [];
  const prefix = projectPath === "." ? "" : `${portable(projectPath).replace(/\/$/, "")}/`;

  // Evidence selection is deliberately category-driven rather than a closed
  // manifest list. Known manifests/CI/README files get priority, but unknown
  // configuration, task and test files are still eligible so a new ecosystem
  // can be understood without adding another backend if/else branch.
  const allCandidates = analysisFiles
    .map((file) => ({
      path: portable(file?.path),
      category: String(file?.category ?? "").toLowerCase(),
      language: String(file?.language ?? "").toLowerCase(),
      sizeBytes: Number(file?.sizeBytes ?? 0),
    }))
    .filter((file) => file.path)
    // Do not discard parent/sibling repository evidence when the selected
    // project is nested. Monorepos commonly reference shared libraries, root
    // workspaces, CI files, solutions and parent manifests outside projectPath.
    .filter((file) => !/(?:^|\/)(?:node_modules|vendor|dist|build|coverage|\.git|\.venv|venv)(?:\/|$)/i.test(file.path));

  const requested = new Set();
  for (const raw of Array.isArray(requestedPaths) ? requestedPaths : []) {
    const value = portable(raw);
    if (!value || value.split("/").includes("..") || path.posix.isAbsolute(value)) continue;
    requested.add(value);
    if (prefix && !value.startsWith(prefix)) requested.add(`${prefix}${value}`);
  }

  const score = (file) => {
    let value = 0;
    const inSelectedProject = !prefix || file.path.startsWith(prefix);
    if (requested.has(file.path)) value += 10_000;
    if (inSelectedProject) value += 90;
    // Root-level orchestration files remain important even when execution CWD
    // is nested because they often define workspace/module/library topology.
    if (!file.path.includes("/")) value += 55;
    if (IMPORTANT_FILE_RE.test(file.path)) value += 100;
    if (["configuration", "documentation", "runtime-log"].includes(file.category)) value += 80;
    if (file.category === "test") value += 65;
    if (/(?:^|\/)(?:\.github\/workflows|ci|scripts?|tools?|tasks?)(?:\/|$)/i.test(file.path)) value += 55;
    if (/(?:makefile|taskfile|justfile|dockerfile|workspace|lock|config|manifest|project)/i.test(file.path)) value += 45;
    if (file.category === "source") value += 20;
    if (file.sizeBytes > 0 && file.sizeBytes <= 20_000) value += 10;
    return value;
  };

  const candidates = allCandidates
    .sort((a, b) => score(b) - score(a) || a.path.length - b.path.length || a.path.localeCompare(b.path))
    .slice(0, MAX_EVIDENCE_FILES);

  let total = 0;
  const sections = [];
  for (const candidate of candidates) {
    if (total >= MAX_EVIDENCE_CHARS) break;
    let text;
    try {
      text = await readFile(safeResolveInside(repositoryRoot, candidate.path), "utf8");
    } catch {
      continue;
    }
    if (text.includes("\0")) continue;
    const remaining = Math.max(0, MAX_EVIDENCE_CHARS - total);
    const clipped = text.replace(/^\uFEFF/, "").slice(0, Math.min(MAX_FILE_CHARS, remaining));
    total += clipped.length;
    sections.push(`\n--- ${candidate.path} [${candidate.category || candidate.language || "text"}] ---\n${clipped}`);
  }
  return sections.join("\n");
}

function extractUsage(interaction) {
  return {
    inputTokens: Number(interaction?.usage?.total_input_tokens ?? 0),
    outputTokens: Number(interaction?.usage?.total_output_tokens ?? 0),
    thinkingTokens: Number(interaction?.usage?.total_thought_tokens ?? 0),
    totalTokens: Number(interaction?.usage?.total_tokens ?? 0),
    requestCount: interaction ? 1 : 0,
  };
}

function mergeUsage(...values) {
  return values.reduce((total, usage) => ({
    inputTokens: total.inputTokens + Number(usage?.inputTokens ?? 0),
    outputTokens: total.outputTokens + Number(usage?.outputTokens ?? 0),
    thinkingTokens: total.thinkingTokens + Number(usage?.thinkingTokens ?? 0),
    totalTokens: total.totalTokens + Number(usage?.totalTokens ?? 0),
    requestCount: total.requestCount + Number(usage?.requestCount ?? 0),
  }), { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, totalTokens: 0, requestCount: 0 });
}

function safeProfileName(value) {
  const text = String(value ?? "").trim().toLowerCase();
  if (!text || !/^[a-z0-9][a-z0-9_.+-]{0,79}$/.test(text)) return null;
  return text;
}

function managedDockerProfiles() {
  return new Set(
    listDockerValidationToolchains()
      .map((spec) => safeProfileName(spec?.ecosystem))
      .filter(Boolean),
  );
}

function resolveDockerProfile(plan) {
  const explicit = safeProfileName(plan?.dockerProfile);
  if (explicit === "none") return null;
  if (explicit && DYNAMIC_DOCKER_PROFILES.has(explicit)) return explicit;

  const managed = managedDockerProfiles();
  if (explicit && managed.has(explicit)) return explicit;

  // If Gemini omitted a profile, a centrally registered profile matching the
  // descriptive ecosystem can be used as a performance hint. This is not a
  // repository-specific branch: the registry is queried dynamically.
  const ecosystem = safeProfileName(plan?.ecosystem);
  if (!explicit && ecosystem && managed.has(ecosystem)) return ecosystem;

  // Unseen ecosystems must explicitly choose a repository-evidenced image or
  // a universal generated toolchain rather than relying on a host hard-code.
  if (!explicit && normaliseDynamicDockerImage(plan?.dockerImage)) return "repository-image";
  if (!explicit && Array.isArray(plan?.systemPackages) && plan.systemPackages.length > 0) return "universal";
  return explicit;
}

function validateArgs(args) {
  if (!Array.isArray(args) || args.length > 24) return false;
  return args.every((arg) => {
    const value = String(arg ?? "");
    return value.length <= 320 && !SHELL_META.test(value) && !value.includes("\0");
  });
}

function safeCommandName(command) {
  const text = String(command ?? "").trim().replaceAll("\\", "/");
  if (!text || text.length > 180 || SHELL_META.test(text) || text.includes("\0")) return null;
  const base = path.posix.basename(text).toLowerCase();
  if (DANGEROUS_COMMANDS.has(base)) return null;
  if (text.startsWith("./")) {
    const segments = text.slice(2).split("/");
    if (segments.some((segment) => !segment || segment === ".." || !/^[A-Za-z0-9_.+-]{1,100}$/.test(segment))) return null;
    return text;
  }
  if (!/^[A-Za-z0-9_.+-]{1,80}$/.test(text)) return null;
  return text;
}

async function validateRepositoryLocalCommand(projectRoot, command) {
  const safe = safeCommandName(command);
  if (!safe?.startsWith("./")) return false;
  try {
    return await pathExists(safeResolveInside(projectRoot, safe));
  } catch {
    return false;
  }
}

async function validateRepositoryScriptInterpreter({ projectRoot, command, args = [], phase, network }) {
  const interpreter = String(command ?? "").trim().toLowerCase();
  if (!["sh", "bash"].includes(interpreter)) return false;

  // Shell interpreters are allowed only for a repository-owned script inside
  // a dynamic, no-network container. Command strings (-c/-lc) stay forbidden,
  // so Gemini cannot turn the interpreter into arbitrary shell access.
  if (network || phase === "prepare" || !Array.isArray(args) || args.length === 0) return false;
  if (args.some((arg) => ["-c", "-lc", "-xc", "-ec"].includes(String(arg).toLowerCase()))) return false;

  const script = portable(args[0]);
  if (!script || script.startsWith("-") || path.posix.isAbsolute(script) || script.split("/").includes("..")) return false;
  if (!/^[A-Za-z0-9_./+@-]{1,220}$/.test(script)) return false;

  try {
    const resolved = safeResolveInside(projectRoot, script);
    return await pathExists(resolved);
  } catch {
    return false;
  }
}

async function evidenceFileMentionsCommand({ repositoryRoot, projectRoot, evidencePath, command, args = [] }) {
  const rawPath = portable(evidencePath);
  if (!rawPath) return false;
  const candidates = [];
  for (const root of [repositoryRoot, projectRoot]) {
    if (!root) continue;
    try {
      const candidate = safeResolveInside(root, rawPath);
      if (!candidates.includes(candidate)) candidates.push(candidate);
    } catch {
      // Ignore unsafe candidate and continue.
    }
  }

  const commandToken = String(command ?? "").replace(/^\.\//, "");
  const meaningfulArgs = (args ?? [])
    .map((arg) => String(arg ?? "").trim())
    .filter((arg) => arg && !arg.startsWith("-") && arg.length <= 120)
    .slice(0, 4);

  for (const candidate of candidates) {
    try {
      const text = (await readFile(candidate, "utf8")).slice(0, 250_000);
      if (text.includes(commandToken) || text.includes(String(command ?? ""))) return true;
      if (meaningfulArgs.some((arg) => text.includes(arg))) return true;
    } catch {
      // Try another evidence root.
    }
  }
  return false;
}

async function validateDynamicStep({ repositoryRoot, projectRoot, dockerProfile, step }) {
  if (!validateArgs(step.args)) return false;
  if (step.network && step.phase !== "prepare") return false;

  const rawCommand = String(step.command ?? "").trim();

  // Repository-owned shell scripts are the only shell-interpreter exception.
  // Command strings (-c/-lc), networked shell preparation and arbitrary host
  // shell access remain blocked for every language/framework.
  if (["sh", "bash"].includes(rawCommand.toLowerCase())) {
    return validateRepositoryScriptInterpreter({
      projectRoot,
      command: rawCommand,
      args: step.args,
      phase: step.phase,
      network: step.network,
    });
  }

  const command = safeCommandName(rawCommand);
  if (!command) return false;

  // Repository-local executables must exist and can never use the dependency
  // preparation network window. Their content is untrusted but execution is
  // confined to the same no-network objective sandbox as repository tests.
  if (command.startsWith("./")) {
    if (step.network) return false;
    return validateRepositoryLocalCommand(projectRoot, command);
  }

  // Build/test/static commands are deliberately framework-agnostic. We do not
  // maintain a list of npm/pytest/go/maven/etc. here. The Docker executor probes
  // the requested executable inside the selected image immediately before the
  // step runs; an unavailable tool becomes structured environment evidence for
  // Gemini recovery rather than a new backend if/else patch.
  if (step.phase !== "prepare") return true;

  // Networked preparation is the sensitive boundary. Every explicit prepare
  // command must be justified by repository evidence (manifest/lockfile/CI/
  // README/task config) named by the AI plan. Managed package bootstraps can be
  // requested with useStandardBootstrap and therefore need no explicit prepare
  // step at all.
  return evidenceFileMentionsCommand({
    repositoryRoot,
    projectRoot,
    evidencePath: step.evidencePath,
    command,
    args: step.args,
  });
}



function lexicalPrepareStepSafe(step = {}) {
  if (String(step?.phase ?? "").toLowerCase() !== "prepare") return true;
  const command = safeCommandName(step?.command);
  if (!command || command.startsWith("./")) return false;
  if (!validateArgs(step?.args)) return false;
  if (step?.network !== true) return false;
  return true;
}

function canonicaliseManagedDependencyBootstrap(plan, dockerProfile) {
  if (!plan || plan?.outcome !== "execute") return { valid: true, plan };

  const spec = getDockerValidationToolchain(dockerProfile);
  if (!spec?.packageIsolation || !spec?.packageIsolationEcosystem) {
    return { valid: true, plan };
  }

  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  const prepareSteps = steps.filter((step) => String(step?.phase ?? "").toLowerCase() === "prepare");
  const declaredDependencyEvidence = normaliseRequestedEvidencePaths(plan?.dependencyEvidencePaths ?? []);
  const dependencyPreparationRequested = plan?.useStandardBootstrap === true || prepareSteps.length > 0 || declaredDependencyEvidence.length > 0;

  if (!dependencyPreparationRequested) return { valid: true, plan };

  // AI never gets direct networked package-manager shell authority for managed
  // ecosystems. We retain only lexically safe dependency intent, then replace
  // the raw prepare commands with the centrally trusted package-isolation
  // bootstrap for the selected Docker profile. Repository evidence decides
  // *whether* preparation is needed; the backend adapter decides *how* it runs.
  if (prepareSteps.some((step) => !lexicalPrepareStepSafe(step))) {
    return {
      valid: false,
      reason: "A managed dependency preparation step failed lexical/network safety checks before trusted-bootstrap canonicalisation.",
    };
  }

  return {
    valid: true,
    plan: {
      ...plan,
      useStandardBootstrap: true,
      dependencyEvidencePaths: declaredDependencyEvidence,
      steps: steps.filter((step) => String(step?.phase ?? "").toLowerCase() !== "prepare"),
      dependencyExecutionPolicy: "managed-trusted-bootstrap",
      dependencyExecutionEcosystem: spec.packageIsolationEcosystem,
    },
  };
}

export function canonicaliseManagedDependencyBootstrapForTesting(plan, dockerProfile) {
  return canonicaliseManagedDependencyBootstrap(plan, dockerProfile);
}
async function canonicaliseAdaptiveProjectPath({ repositoryRoot, plan, expectedProjectPath = null }) {
  const raw = portable(plan?.projectPath || ".") || ".";
  let direct;
  try {
    direct = safeResolveInside(repositoryRoot, raw);
    const directInfo = await stat(direct).catch(() => null);
    if (directInfo?.isDirectory()) {
      return { projectPath: raw, projectRoot: direct, reconciled: false, source: "planner" };
    }
  } catch (error) {
    return { error: error.message };
  }

  const candidateScores = new Map();
  const addCandidate = async (candidate, weight, source) => {
    const value = portable(candidate || ".") || ".";
    try {
      const resolved = safeResolveInside(repositoryRoot, value);
      const info = await stat(resolved);
      if (!info.isDirectory()) return;
      const current = candidateScores.get(value) ?? { score: 0, sources: new Set() };
      current.score += weight;
      current.sources.add(source);
      candidateScores.set(value, current);
    } catch {
      // Missing/unsafe candidate is ignored; validation below remains strict.
    }
  };

  // The caller's detected project root is a strong generic hint. It is not a
  // language rule and it is used only when the AI-proposed path does not exist.
  if (expectedProjectPath != null) {
    await addCandidate(expectedProjectPath, 70, "detected-project-root");
  }

  const evidencePaths = [
    plan?.dockerImageEvidencePath,
    ...(Array.isArray(plan?.objectiveEvidencePaths) ? plan.objectiveEvidencePaths : []),
    ...(Array.isArray(plan?.dependencyEvidencePaths) ? plan.dependencyEvidencePaths : []),
    ...(Array.isArray(plan?.steps) ? plan.steps.map((step) => step?.evidencePath) : []),
  ].map(portable).filter(Boolean);

  for (const evidencePath of evidencePaths) {
    if (path.posix.isAbsolute(evidencePath) || evidencePath.split("/").includes("..")) continue;

    // Evidence paths in the planner contract are repository-relative. If the
    // evidence exists, its containing directory is authoritative evidence for
    // the actual project location.
    try {
      const evidenceAbsolute = safeResolveInside(repositoryRoot, evidencePath);
      if (await pathExists(evidenceAbsolute)) {
        const directory = path.posix.dirname(evidencePath) || ".";
        await addCandidate(directory === "." ? "." : directory, 100, `evidence:${evidencePath}`);
      }
    } catch {
      // Continue to prefix reconciliation below.
    }

    // If the planner duplicated an archive/root prefix in both projectPath and
    // evidencePath, strip only that exact proposed prefix and require the
    // remaining repository-relative evidence file to exist.
    const prefix = raw === "." ? "" : `${raw.replace(/\/$/, "")}/`;
    if (prefix && evidencePath.startsWith(prefix)) {
      const stripped = evidencePath.slice(prefix.length);
      try {
        if (stripped && await pathExists(safeResolveInside(repositoryRoot, stripped))) {
          const directory = path.posix.dirname(stripped) || ".";
          await addCandidate(directory === "." ? "." : directory, 110, `stripped-evidence:${evidencePath}`);
        }
      } catch {
        // Unsafe candidates are intentionally ignored.
      }
    }
  }

  if (candidateScores.size === 0) {
    return { error: "Adaptive projectPath does not exist in the canonical repository tree." };
  }

  const ranked = [...candidateScores.entries()]
    .sort((a, b) => b[1].score - a[1].score || a[0].length - b[0].length || a[0].localeCompare(b[0]));
  const [projectPath, details] = ranked[0];
  const projectRoot = safeResolveInside(repositoryRoot, projectPath);
  return {
    projectPath,
    projectRoot,
    reconciled: projectPath !== raw,
    source: [...details.sources].join(","),
    originalProjectPath: raw,
  };
}
async function validatePlan({ plan, repositoryRoot, expectedProjectPath = null }) {
  if (plan.outcome !== "execute") return { valid: true, plan };

  const inferredProfile = resolveDockerProfile(plan);
  const managedProfiles = managedDockerProfiles();
  if (!inferredProfile || (!DYNAMIC_DOCKER_PROFILES.has(inferredProfile) && !managedProfiles.has(inferredProfile))) {
    return {
      valid: false,
      reason: `Adaptive Docker profile '${inferredProfile || plan.dockerProfile || "none"}' is unavailable. Use a registered profile discovered at runtime, a repository-evidenced image, or the universal toolchain.`,
    };
  }
  if (!Array.isArray(plan.steps) || plan.steps.length === 0 || plan.steps.length > 6) {
    return { valid: false, reason: "Adaptive plan must contain between 1 and 6 steps." };
  }

  const bootstrapCanonicalisation = canonicaliseManagedDependencyBootstrap(plan, inferredProfile);
  if (!bootstrapCanonicalisation.valid) {
    return { valid: false, reason: bootstrapCanonicalisation.reason };
  }
  const effectiveInputPlan = bootstrapCanonicalisation.plan;
  if (!Array.isArray(effectiveInputPlan.steps) || effectiveInputPlan.steps.length === 0 || effectiveInputPlan.steps.length > 6) {
    return { valid: false, reason: "Adaptive plan must retain at least one objective step after dependency-plan canonicalisation." };
  }

  const objectiveShape = validatePlanObjectiveShape(effectiveInputPlan);
  if (!objectiveShape.valid) return { valid: false, reason: objectiveShape.reason };
  const objectiveKind = objectiveShape.objectiveKind;

  const explicitObjectiveEvidence = Array.isArray(effectiveInputPlan.objectiveEvidencePaths);
  const explicitDependencyEvidence = Array.isArray(effectiveInputPlan.dependencyEvidencePaths);
  if (explicitObjectiveEvidence && !await evidencePathsExist(repositoryRoot, effectiveInputPlan.objectiveEvidencePaths)) {
    return { valid: false, reason: "One or more objectiveEvidencePaths do not exist in the repository." };
  }
  if (explicitDependencyEvidence && !await evidencePathsExist(repositoryRoot, effectiveInputPlan.dependencyEvidencePaths)) {
    return { valid: false, reason: "One or more dependencyEvidencePaths do not exist in the repository." };
  }

  const projectResolution = await canonicaliseAdaptiveProjectPath({
    repositoryRoot,
    plan: effectiveInputPlan,
    expectedProjectPath,
  });
  if (projectResolution.error) {
    return { valid: false, reason: projectResolution.error };
  }
  const projectRoot = projectResolution.projectRoot;
  const canonicalProjectPath = projectResolution.projectPath;

  const runtimeVersion = String(effectiveInputPlan.runtimeVersion ?? "").trim();
  if (runtimeVersion && !/^[0-9A-Za-z.+_-]{1,40}$/.test(runtimeVersion)) {
    return { valid: false, reason: "Adaptive runtimeVersion failed the safety policy." };
  }
  const runtimeSelectionPolicy = String(effectiveInputPlan?.runtimeSelectionPolicy ?? "evidence-required").trim().toLowerCase();
  if (!["evidence-required", "static-toolchain-compatible"].includes(runtimeSelectionPolicy)) {
    return { valid: false, reason: "Adaptive runtimeSelectionPolicy failed the safety policy." };
  }
  if (runtimeSelectionPolicy === "static-toolchain-compatible" && !managedStaticDefaultEligible(effectiveInputPlan)) {
    return { valid: false, reason: "static-toolchain-compatible is allowed only for isolated managed-profile static steps with no bootstrap, repository-local executable or network access." };
  }

  if (inferredProfile === "repository-image") {
    const image = normaliseDynamicDockerImage(effectiveInputPlan.dockerImage);
    if (!image) return { valid: false, reason: "Repository-image plan contains an invalid Docker image reference." };
    const backed = await repositoryImageIsEvidenceBacked({
      repositoryRoot,
      projectRoot,
      image,
      evidencePath: effectiveInputPlan.dockerImageEvidencePath,
    });
    if (!backed) {
      return { valid: false, reason: "Repository-image plan is not backed by the declared repository evidence file." };
    }
  }

  if (inferredProfile === "universal") {
    const packages = normaliseDynamicSystemPackages(effectiveInputPlan.systemPackages);
    if (!packages || packages.length === 0) {
      return { valid: false, reason: "Universal adaptive execution requires a bounded list of safe systemPackages." };
    }
  }

  let hasObjectiveStep = false;
  const normalisedSteps = [];
  for (const rawStep of effectiveInputPlan.steps) {
    const step = { ...rawStep, evidencePath: String(rawStep?.evidencePath ?? "") };
    if (!["prepare", "build", "test", "static"].includes(step?.phase)) {
      return { valid: false, reason: "Adaptive step phase is invalid." };
    }
    if (["test", "static"].includes(step.phase)) hasObjectiveStep = true;
    if (!await validateDynamicStep({ repositoryRoot, projectRoot, dockerProfile: inferredProfile, step })) {
      return { valid: false, reason: `Command '${step.command} ${(step.args ?? []).join(" ")}' is not safely backed by the selected toolchain or repository evidence.` };
    }
    normalisedSteps.push(step);
  }
  if (!hasObjectiveStep) {
    return { valid: false, reason: "Adaptive plan does not contain a test or static-validation step." };
  }

  const normalisedPlan = {
    ...effectiveInputPlan,
    projectPath: canonicalProjectPath,
    projectPathReconciledFrom: projectResolution.reconciled ? projectResolution.originalProjectPath : null,
    projectPathResolution: projectResolution.source,
    dockerProfile: inferredProfile,
    dockerImage: String(effectiveInputPlan.dockerImage ?? ""),
    dockerImageEvidencePath: String(effectiveInputPlan.dockerImageEvidencePath ?? ""),
    systemPackages: Array.isArray(effectiveInputPlan.systemPackages) ? [...effectiveInputPlan.systemPackages] : [],
    runtimeSelectionPolicy: String(effectiveInputPlan?.runtimeSelectionPolicy ?? "evidence-required").trim().toLowerCase(),
    objectiveKind,
    objectiveEvidencePaths: normaliseRequestedEvidencePaths(effectiveInputPlan?.objectiveEvidencePaths ?? []),
    dependencyEvidencePaths: normaliseRequestedEvidencePaths(effectiveInputPlan?.dependencyEvidencePaths ?? []),
    steps: normalisedSteps,
  };
  return { valid: true, projectRoot, plan: normalisedPlan };
}

function normaliseDockerStep(_dockerProfile, step, _useStandardBootstrap) {
  // Do not rewrite commands by language/package-manager name. The exact command
  // comes from repository evidence/Gemini and is capability-probed in Docker.
  return {
    ...step,
    command: step.command,
    args: [...step.args],
    network: step.phase === "prepare" && step.network === true,
  };
}

function plannerDockerEcosystem(plan) {
  return resolveDockerProfile(plan);
}

async function executePlan({ repositoryRoot, plan, expectedProjectPath = null }) {
  const validated = await validatePlan({ plan, repositoryRoot, expectedProjectPath });
  if (!validated.valid) {
    return {
      successful: false,
      rejected: true,
      failureKind: "adaptive-plan-rejected",
      reason: validated.reason,
      plan,
      commands: [],
      stdout: "",
      stderr: validated.reason,
      durationMs: 0,
    };
  }
  if (plan.outcome !== "execute") {
    return {
      successful: false,
      unresolved: true,
      failureKind: "adaptive-plan-unresolved",
      reason: plan.reason,
      plan,
      commands: [],
      stdout: "",
      stderr: "",
      durationMs: 0,
    };
  }

  const effectivePlan = validated.plan ?? plan;
  const dockerKey = plannerDockerEcosystem(effectivePlan);
  if (!dockerKey) {
    return {
      successful: false,
      unresolved: true,
      failureKind: "adaptive-docker-profile-unavailable",
      reason: `No safe adaptive Docker profile is available for '${effectivePlan.ecosystem}'.`,
      plan: effectivePlan,
      commands: [],
      stdout: "",
      stderr: "",
      durationMs: 0,
    };
  }

  let spec = null;
  let runtimeRequirement = null;
  let cleanupDynamicSpec = async () => {};
  if (["universal", "repository-image"].includes(dockerKey)) {
    const dynamicToolchain = await createDynamicDockerToolchainSpec({
      plan: effectivePlan,
      repositoryRoot,
      projectRoot: validated.projectRoot,
    });
    spec = dynamicToolchain.spec;
    cleanupDynamicSpec = dynamicToolchain.cleanup ?? cleanupDynamicSpec;
  } else {
    const requirement = await detectProjectRuntimeRequirement({
      ecosystem: dockerKey,
      repositoryRoot,
      projectPath: effectivePlan.projectPath || ".",
    }).catch(() => null);
    runtimeRequirement = requirement;
    const requestedRuntimeVersion = String(effectivePlan.runtimeVersion ?? "").trim() || null;
    const canonicalRuntimeVersion = selectAdaptiveRuntimeVersion({
      requirement,
      requestedRuntimeVersion,
    });

    // A managed registry default is a safety/compatibility fallback, not
    // repository evidence. If the repository declares no runtime and the AI
    // plan also cannot justify one, do not silently execute on "latest" or a
    // backend-owned default. Return a generic recoverable planning failure so a
    // subsequent Gemini pass can inspect dependency/lock/CI/toolchain evidence
    // and select a compatible runtime, or report it unresolved.
    const staticToolchainCompatible = Boolean(
      requirement?.resolutionMode === "default" &&
      !requestedRuntimeVersion &&
      managedStaticDefaultEligible(effectivePlan)
    );

    if (requirement?.resolutionMode === "default" && !requestedRuntimeVersion && !staticToolchainCompatible) {
      await cleanupDynamicSpec().catch(() => {});
      return {
        successful: false,
        unresolved: false,
        rejected: false,
        failureKind: "runtime-evidence-required",
        reason: "No repository-backed runtime version has been selected. Re-plan from repository compatibility evidence instead of using a registry default.",
        plan: effectivePlan,
        runtimeRequirement: requirement,
        commands: [],
        stdout: "",
        stderr: "A compatible runtime version must be justified by repository evidence before managed Docker execution. A managed profile default may be used only when the planner explicitly marks a pure isolated static objective as static-toolchain-compatible.",
        durationMs: 0,
      };
    }

    runtimeRequirement = requirement ? {
      ...requirement,
      selectedVersion: canonicalRuntimeVersion,
      resolutionMode: staticToolchainCompatible
        ? "static-toolchain-compatible"
        : requirement.resolutionMode === "default" && requestedRuntimeVersion
          ? "adaptive-evidence"
          : requirement.resolutionMode,
      selectionReason: staticToolchainCompatible
        ? "No repository runtime version was declared. The managed profile runtime is used only for an isolated, dependency-free static/syntax objective explicitly marked static-toolchain-compatible by the adaptive planner."
        : requirement.resolutionMode === "default" && requestedRuntimeVersion
          ? `Runtime ${canonicalRuntimeVersion} was selected by the adaptive planner from repository compatibility evidence.`
          : requirement.selectionReason,
    } : requirement;
    spec = getDockerValidationToolchain(dockerKey, {
      runtimeVersion: canonicalRuntimeVersion,
      runtimeRequirement,
    });
  }

  if (!spec) {
    await cleanupDynamicSpec().catch(() => {});
    return {
      successful: false,
      unresolved: true,
      failureKind: "adaptive-docker-profile-unavailable",
      reason: ["universal", "repository-image"].includes(dockerKey)
        ? `The dynamic Docker toolchain for '${dockerKey}' could not be safely constructed from repository evidence.`
        : `No Docker validation image is registered for '${dockerKey}'.`,
      plan: effectivePlan,
      commands: [],
      stdout: "",
      stderr: "",
      durationMs: 0,
    };
  }

  try {
    const normalisedSteps = effectivePlan.steps.map((step) => normaliseDockerStep(
      effectivePlan.dockerProfile,
      step,
      effectivePlan.useStandardBootstrap,
    ));
    const execution = await executeRepositoryUniversalPlan({
      repositoryRoot,
      cwd: validated.projectRoot,
      spec,
      steps: normalisedSteps,
      useStandardBootstrap: effectivePlan.useStandardBootstrap === true,
    });

    const lastStep = execution.steps?.at(-1) ?? null;
    return {
      ...execution,
      plan: effectivePlan,
      projectPath: effectivePlan.projectPath,
      ecosystem: effectivePlan.ecosystem,
      dockerProfile: effectivePlan.dockerProfile,
      runtimeRequirement,
      successful: execution.successful === true,
      failureKind: execution.successful ? null : (execution.failureKind ?? "adaptive-runner-failed"),
      commands: (execution.steps ?? []).map((step) => ({
        phase: step.phase ?? null,
        purpose: step.purpose ?? null,
        command: step.command,
        args: step.args,
        exitCode: step.exitCode,
        timedOut: step.timedOut,
        durationMs: step.durationMs,
        error: step.error,
        environment: "docker-adaptive",
        network: step.network,
      })),
      runnerError: execution.successful ? null : {
        kind: execution.failureKind ?? "adaptive-runner-failed",
        message: String(lastStep?.stderr || lastStep?.stdout || execution.error?.message || "Adaptive execution failed.").trim().slice(0, 800),
        command: lastStep?.command ?? null,
        exitCode: lastStep?.exitCode ?? null,
        timedOut: Boolean(lastStep?.timedOut),
        environment: "docker-adaptive",
        dockerImage: execution.dockerImage ?? spec.image,
      },
    };
  } finally {
    await cleanupDynamicSpec().catch(() => {});
  }
}

async function generatePlan({
  mode,
  repositoryRoot,
  metadata,
  projectPath,
  deterministicPlan,
  failure,
  previousAttempts,
}) {
  const [clientModule, schemaModule] = await Promise.all([
    import("../clients/geminiClient.js"),
    import("../schemas/geminiExecutionPlannerSchema.js"),
  ]);
  const { geminiClient } = clientModule;
  const {
    geminiExecutionPlannerJsonSchema,
    geminiExecutionPlannerResultSchema,
  } = schemaModule;

  const requestedEvidencePaths = normaliseRequestedEvidencePaths(
    previousAttempts.flatMap((attempt) => attempt?.plan?.requestedEvidencePaths ?? []),
  );
  const evidenceFiles = await collectEvidenceFiles({
    repositoryRoot,
    metadata,
    projectPath,
    requestedPaths: requestedEvidencePaths,
  });
  const prompt = buildGeminiExecutionPlannerPrompt({
    mode,
    repositorySummary: repositorySummary(metadata),
    evidenceFiles,
    deterministicPlan,
    failure: compactFailure(failure),
    previousAttempts: previousAttempts.map((attempt) => ({
      attempt: attempt.attempt,
      outcome: attempt.plan?.outcome ?? null,
      reason: attempt.plan?.reason ?? null,
      requestedEvidencePaths: attempt.plan?.requestedEvidencePaths ?? [],
      execution: {
        successful: attempt.execution?.successful === true,
        failureKind: attempt.execution?.failureKind ?? null,
        stderr: String(attempt.execution?.stderr ?? "").slice(-2_500),
      },
    })),
    availableManagedProfiles: [...managedDockerProfiles()].sort(),
  });

  const started = Date.now();
  const interaction = await scheduleGeminiRequest({
    operation: `adaptive-execution:${mode}:${projectPath || "."}`,
    deadlineAtMs: fastValidationOnlyActive() ? validationDeadlineAtMs() : null,
    request: () => withTimeout({
      provider: "gemini",
      timeoutMs: fastValidationOnlyActive()
        ? clampTimeoutToValidationBudget(aiConfig.providerTimeoutMs)
        : aiConfig.providerTimeoutMs,
      promise: geminiClient.interactions.create({
        model: aiConfig.gemini.model,
        input: prompt,
        store: false,
        generation_config: {
          max_output_tokens: Number(process.env.GEMINI_EXECUTION_PLANNER_MAX_OUTPUT_TOKENS ?? 5000),
          thinking_level: "minimal",
        },
        response_format: {
          type: "text",
          mime_type: "application/json",
          schema: geminiExecutionPlannerJsonSchema,
        },
      }),
    }),
  });

  if (interaction?.status && interaction.status !== "completed") {
    throw new Error(`Gemini adaptive execution planning did not complete. Status: ${interaction.status}`);
  }
  const text = String(interaction?.output_text ?? "").trim();
  if (!text) throw new Error("Gemini adaptive execution planner returned no output.");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Gemini adaptive execution planner returned invalid JSON.");
  }
  const validation = geminiExecutionPlannerResultSchema.safeParse(parsed);
  if (!validation.success) {
    const error = new Error("Gemini adaptive execution plan failed schema validation.");
    error.details = validation.error.issues;
    throw error;
  }
  const normalisedPlan = {
    ...validation.data,
    requestedEvidencePaths: normaliseRequestedEvidencePaths(validation.data.requestedEvidencePaths),
    objectiveEvidencePaths: normaliseRequestedEvidencePaths(validation.data.objectiveEvidencePaths),
    dependencyEvidencePaths: normaliseRequestedEvidencePaths(validation.data.dependencyEvidencePaths),
  };
  return {
    plan: normalisedPlan,
    metrics: {
      provider: "gemini",
      model: aiConfig.gemini.model,
      executionTimeMs: Date.now() - started,
      usage: extractUsage(interaction),
      interactionId: interaction?.id ?? null,
    },
  };
}

export async function validateRepositoryAdaptivePlanForTesting({ repositoryRoot, plan, expectedProjectPath = null }) {
  return validatePlan({ repositoryRoot, plan, expectedProjectPath });
}

export async function executeRepositoryAdaptivePlan({ repositoryRoot, plan, expectedProjectPath = null }) {
  return executePlan({ repositoryRoot, plan, expectedProjectPath });
}

export async function recordRepositoryAdaptiveAiEvent({
  repositoryId,
  analysisId,
  mode,
  projectPath = ".",
  ecosystem = null,
  successful = false,
  metrics = null,
  details = null,
}) {
  const record = await readRecord(repositoryId, analysisId);
  const event = {
    attempt: Number(record?.attempts?.length ?? 0) + 1,
    mode: String(mode ?? "adaptive-ai-event"),
    projectPath,
    createdAt: new Date().toISOString(),
    plan: {
      outcome: "observation",
      ecosystem: ecosystem ?? null,
      dockerProfile: null,
    },
    plannerError: null,
    metrics,
    execution: {
      successful: Boolean(successful),
      failureKind: null,
      reason: details?.reason ?? null,
      dockerImage: null,
      durationMs: 0,
      commands: [],
      stdout: "",
      stderr: "",
    },
    details,
  };
  await atomicWriteJson(recordPath(repositoryId, analysisId), {
    ...record,
    updatedAt: new Date().toISOString(),
    attempts: [...(record.attempts ?? []), event],
  });
  return event;
}

function adaptiveRetryDecision({ execution, interpretation, objectiveExecutionReached = false }) {
  const executedCommands = Array.isArray(execution?.commands) ? execution.commands : [];
  const lastExecutedCommand = executedCommands.at(-1) ?? null;
  const objectiveStepExecuted = executedCommands.some((command) =>
    ["test", "static"].includes(String(command?.phase ?? "").toLowerCase())
  );
  const preparationFailedBeforeObjective = Boolean(
    execution?.successful !== true &&
    !objectiveExecutionReached &&
    !objectiveStepExecuted &&
    String(lastExecutedCommand?.phase ?? "").toLowerCase() === "prepare"
  );
  const stopOnConfirmedExecutionError = Boolean(
    interpretation &&
    interpretation.environmentFailure === false &&
    interpretation.verdict === "execution-error" &&
    !preparationFailedBeforeObjective
  );
  return {
    preparationFailedBeforeObjective,
    objectiveStepExecuted,
    failedPhase: lastExecutedCommand?.phase ?? null,
    stopOnConfirmedExecutionError,
  };
}

export function adaptiveRetryDecisionForTesting(input) {
  return adaptiveRetryDecision(input);
}


function adaptiveWorkflowSuccessful({ plan, execution, interpretation, objectiveExecutionReached = false }) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  const hasTestObjective = steps.some((step) => String(step?.phase ?? "").toLowerCase() === "test");

  // For a test objective, process exit code 0 is not enough: the outcome
  // interpreter must confirm that a real test suite executed. This prevents a
  // build/test command that silently discovers zero tests from terminating the
  // recovery loop as a false success. Static/build-only objectives retain the
  // normal raw-command success semantics.
  if (hasTestObjective) return objectiveExecutionReached === true;
  return Boolean(execution?.successful === true || objectiveExecutionReached === true);
}

export function adaptiveWorkflowSuccessfulForTesting(input) {
  return adaptiveWorkflowSuccessful(input);
}

export async function recoverRepositoryExecution({
  repositoryId,
  analysisId,
  mode = "recover-tests",
  repositoryRoot,
  metadata,
  projectPath = ".",
  deterministicPlan = null,
  failure = null,
}) {
  if (!adaptiveExecutionEnabled()) {
    return { attempted: false, successful: false, disabled: true, attempts: [] };
  }

  const record = await readRecord(repositoryId, analysisId);
  const attempts = [];
  let currentFailure = failure;
  const maximum = adaptiveExecutionMaxAttempts();

  for (let index = 0; index < maximum; index += 1) {
    let generated;
    try {
      generated = await generatePlan({
        mode,
        repositoryRoot,
        metadata,
        projectPath,
        deterministicPlan,
        failure: currentFailure,
        previousAttempts: attempts,
      });
    } catch (error) {
      const attempt = {
        attempt: index + 1,
        mode,
        projectPath,
        createdAt: new Date().toISOString(),
        plan: null,
        plannerError: { code: error?.code ?? "ADAPTIVE_PLANNER_FAILED", message: error?.message ?? "Adaptive planner failed." },
        metrics: null,
        execution: null,
      };
      attempts.push(attempt);
      break;
    }

    const execution = await executePlan({
      repositoryRoot,
      plan: generated.plan,
      expectedProjectPath: projectPath,
    });

    // An unresolved plan may explicitly request more repository evidence. No
    // process ran in this state, so invoking the execution-output interpreter
    // would waste a model call and blur planning evidence with runtime evidence.
    if (generated.plan.outcome === "unresolved") {
      const requestedEvidencePaths = normaliseRequestedEvidencePaths(generated.plan.requestedEvidencePaths);
      const attempt = {
        attempt: index + 1,
        mode,
        projectPath,
        createdAt: new Date().toISOString(),
        plan: generated.plan,
        plannerError: null,
        metrics: generated.metrics,
        execution: {
          successful: false,
          rawCommandSuccessful: false,
          failureKind: "adaptive-plan-unresolved",
          reason: generated.plan.reason ?? null,
          dockerImage: null,
          durationMs: 0,
          commands: [],
          stdout: "",
          stderr: "",
          interpretation: null,
        },
      };
      attempts.push(attempt);
      if (requestedEvidencePaths.length > 0 && index + 1 < maximum) {
        currentFailure = {
          id: `adaptive:${index + 1}:evidence-expansion`,
          projectPath: generated.plan.projectPath ?? projectPath,
          ecosystem: generated.plan.ecosystem ?? null,
          failureKind: "additional-repository-evidence-requested",
          requestedEvidencePaths,
          stdout: "",
          stderr: "The previous planning pass requested additional indexed repository evidence before deciding how to execute the project.",
        };
        continue;
      }
      break;
    }

    if (execution?.failureKind === "runtime-evidence-required") {
      const attempt = {
        attempt: index + 1,
        mode,
        projectPath,
        createdAt: new Date().toISOString(),
        plan: execution.plan ?? generated.plan,
        plannerError: null,
        metrics: generated.metrics,
        execution: {
          successful: false,
          rawCommandSuccessful: false,
          failureKind: execution.failureKind,
          reason: execution.reason ?? null,
          dockerImage: null,
          durationMs: 0,
          commands: [],
          stdout: "",
          stderr: execution.stderr ?? "",
          interpretation: null,
        },
      };
      attempts.push(attempt);
      if (index + 1 < maximum) {
        currentFailure = {
          id: `adaptive:${index + 1}:runtime-evidence`,
          projectPath: generated.plan?.projectPath ?? projectPath,
          ecosystem: generated.plan?.ecosystem ?? null,
          failureKind: "runtime-evidence-required",
          stdout: "",
          stderr: execution.stderr ?? execution.reason ?? "Repository-backed runtime evidence is required.",
          requestedEvidencePaths: generated.plan?.requestedEvidencePaths ?? [],
        };
        continue;
      }
      break;
    }

    // Interpret every adaptive execution generically. This prevents the retry
    // loop from treating a legitimate failing test suite (exit code 1) as an
    // environment failure just because a new runner's output format is not in
    // a hard-coded parser table.
    const interpreted = await interpretRepositoryExecutionOutcome({
      stage: mode,
      metadata,
      task: {
        id: `adaptive:${index + 1}`,
        label: `AI adaptive execution (${generated.plan?.projectPath ?? projectPath})`,
        ecosystem: generated.plan?.ecosystem ?? null,
        projectPath: generated.plan?.projectPath ?? projectPath,
        commands: execution.commands ?? [],
        executionEnvironment: "docker-adaptive",
        dockerImage: execution.dockerImage ?? null,
      },
      execution,
    });
    const interpretation = interpreted?.interpretation ?? null;
    if (interpretation) execution.interpretation = interpretation;

    const objectiveExecutionReached = Boolean(
      interpretation?.testsExecuted === true &&
      ["tests-passed", "tests-failing"].includes(interpretation?.verdict),
    );
    const workflowSuccessful = adaptiveWorkflowSuccessful({
      plan: execution.plan ?? generated.plan,
      execution,
      interpretation,
      objectiveExecutionReached,
    });
    if (objectiveExecutionReached) {
      execution.failureKind = interpretation.verdict === "tests-failing" ? "test-failures" : null;
      execution.runnerError = null;
      if (interpretation.countsKnown) execution.counts = interpretation.counts;
    }

    const combinedMetrics = {
      ...generated.metrics,
      executionTimeMs: Number(generated.metrics?.executionTimeMs ?? 0) + Number(interpreted?.metrics?.executionTimeMs ?? 0),
      usage: mergeUsage(generated.metrics?.usage, interpreted?.metrics?.usage),
      interpretation: interpreted?.metrics ?? null,
    };

    const attempt = {
      attempt: index + 1,
      mode,
      projectPath,
      createdAt: new Date().toISOString(),
      plan: execution.plan ?? generated.plan,
      plannerError: null,
      metrics: combinedMetrics,
      execution: {
        successful: workflowSuccessful,
        rawCommandSuccessful: execution.successful === true,
        failureKind: execution.failureKind ?? null,
        reason: execution.reason ?? interpretation?.reason ?? null,
        dockerImage: execution.dockerImage ?? null,
        durationMs: Number(execution.durationMs ?? 0),
        commands: execution.commands ?? [],
        stdout: String(execution.stdout ?? "").slice(0, 20_000),
        stderr: String(execution.stderr ?? "").slice(0, 20_000),
        interpretation,
      },
    };
    attempts.push(attempt);

    if (workflowSuccessful) {
      const updated = {
        ...record,
        updatedAt: new Date().toISOString(),
        attempts: [...(record.attempts ?? []), ...attempts],
      };
      await atomicWriteJson(recordPath(repositoryId, analysisId), updated);
      return {
        attempted: true,
        successful: true,
        attempts,
        plan: execution.plan ?? generated.plan,
        execution,
        metrics: combinedMetrics,
      };
    }

    if (execution.unresolved) break;
    if (execution.rejected) break;

    const retryDecision = adaptiveRetryDecision({ execution, interpretation, objectiveExecutionReached });
    const preparationFailedBeforeObjective = retryDecision.preparationFailedBeforeObjective;

    // A failed dependency/bootstrap step is not objective source evidence. It
    // is a generic execution-planning problem that may be resolved by choosing
    // a repository-compatible runtime, package-manager strategy or preparation
    // command on the next evidence-driven attempt. Do not stop after attempt 1
    // merely because the outcome interpreter labels the raw process as an
    // execution error. This rule is phase-based, not language/framework based.
    if (retryDecision.stopOnConfirmedExecutionError) break;

    currentFailure = {
      ...execution,
      id: `adaptive:${index + 1}`,
      projectPath: execution.plan?.projectPath ?? generated.plan.projectPath,
      ecosystem: execution.plan?.ecosystem ?? generated.plan.ecosystem,
      failureKind: preparationFailedBeforeObjective
        ? "pre-objective-preparation-failed"
        : interpretation?.verdict === "no-tests"
          ? "no-tests-discovered"
          : execution.failureKind,
      failedPhase: retryDecision.failedPhase,
      interpretation,
    };
  }

  const updated = {
    ...record,
    updatedAt: new Date().toISOString(),
    attempts: [...(record.attempts ?? []), ...attempts],
  };
  await atomicWriteJson(recordPath(repositoryId, analysisId), updated);
  return {
    attempted: attempts.length > 0,
    successful: false,
    attempts,
    plan: attempts.at(-1)?.plan ?? null,
    execution: attempts.at(-1)?.execution ?? null,
  };
}

export async function getRepositoryAdaptiveExecutionRecord({ repositoryId, analysisId }) {
  return readRecord(repositoryId, analysisId);
}
