import path from "node:path";
import { readFile, readdir } from "node:fs/promises";

function portable(value) {
  return String(value ?? "").replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "").trim();
}

function safeResolveInside(root, relativePath = ".") {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, ...portable(relativePath).split("/").filter(Boolean));
  if (resolved !== resolvedRoot && !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
    const error = new Error("Runtime-version path escaped the repository workspace.");
    error.code = "REPOSITORY_RUNTIME_VERSION_PATH_UNSAFE";
    throw error;
  }
  return resolved;
}

async function readText(repositoryRoot, projectPath, fileName) {
  try {
    return await readFile(path.join(safeResolveInside(repositoryRoot, projectPath), fileName), "utf8");
  } catch {
    return "";
  }
}

async function readNearestAncestorText(repositoryRoot, projectPath, fileName) {
  const safeProjectPath = portable(projectPath || ".");
  const segments = safeProjectPath === "." ? [] : safeProjectPath.split("/").filter(Boolean);
  for (let depth = segments.length; depth >= 0; depth -= 1) {
    const ancestor = depth === 0 ? "." : segments.slice(0, depth).join("/");
    const content = await readText(repositoryRoot, ancestor, fileName);
    if (content) {
      return {
        content,
        projectPath: ancestor,
        source: sourcePath(ancestor, fileName),
      };
    }
  }
  return { content: "", projectPath: null, source: null };
}

async function firstProjectFile(repositoryRoot, projectPath, predicate) {
  try {
    const entries = await readdir(safeResolveInside(repositoryRoot, projectPath), { withFileTypes: true });
    const match = entries.find((entry) => entry.isFile() && predicate(entry.name));
    return match?.name ?? null;
  } catch {
    return null;
  }
}

function parseVersion(value) {
  const match = String(value ?? "").trim().match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!match) return null;
  return [Number(match[1] ?? 0), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

function compareVersion(a, b) {
  for (let index = 0; index < 3; index += 1) {
    if (a[index] > b[index]) return 1;
    if (a[index] < b[index]) return -1;
  }
  return 0;
}

function upperBoundForCaret(base) {
  if (base[0] > 0) return [base[0] + 1, 0, 0];
  if (base[1] > 0) return [0, base[1] + 1, 0];
  return [0, 0, base[2] + 1];
}

function upperBoundForTilde(base) {
  return [base[0], base[1] + 1, 0];
}

function comparatorSatisfied(candidate, operator, target) {
  const comparison = compareVersion(candidate, target);
  if (operator === ">=") return comparison >= 0;
  if (operator === ">") return comparison > 0;
  if (operator === "<=") return comparison <= 0;
  if (operator === "<") return comparison < 0;
  if (operator === "=" || operator === "==") return comparison === 0;
  return comparison === 0;
}

/** Lightweight family-level constraint evaluator used only to select a Docker
 * runtime. The package/build tool remains authoritative for dependency
 * resolution. */
export function versionSatisfiesConstraint(version, rawConstraint) {
  const candidate = parseVersion(version);
  if (!candidate) return false;
  const constraint = String(rawConstraint ?? "").trim();
  if (!constraint || /^(?:any|\*)$/i.test(constraint)) return true;

  const alternatives = constraint.split(/\s*\|\|\s*/).filter(Boolean);
  return alternatives.some((alternative) => {
    const cleaned = alternative
      .replace(/,/g, " ")
      .replace(/\s+-\s+/g, " ")
      .replace(/\bx\b|\bX\b/g, "0")
      .trim();
    const matches = [...cleaned.matchAll(/(>=|<=|>|<|==|=|\^|~)?\s*(\d+(?:\.\d+){0,2})/g)];
    if (matches.length === 0) return true;

    return matches.every((match) => {
      const operator = match[1] || "=";
      const target = parseVersion(match[2]);
      if (!target) return true;
      if (operator === "^") {
        return compareVersion(candidate, target) >= 0 && compareVersion(candidate, upperBoundForCaret(target)) < 0;
      }
      if (operator === "~") {
        return compareVersion(candidate, target) >= 0 && compareVersion(candidate, upperBoundForTilde(target)) < 0;
      }
      return comparatorSatisfied(candidate, operator, target);
    });
  });
}

function versionText(parts, precision = 2) {
  if (!Array.isArray(parts)) return null;
  return parts.slice(0, precision).join(".");
}

function selectFromCandidates(constraint, candidates) {
  const raw = String(constraint ?? "").trim();
  if (!raw) return null;
  return candidates.find((candidate) => versionSatisfiesConstraint(candidate, raw)) ?? null;
}

function firstVersionToken(raw) {
  return String(raw ?? "").match(/\d+(?:\.\d+){0,2}/)?.[0] ?? null;
}

function exactOrLowerBound(raw, { precision = 2 } = {}) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const exact = text.match(/^(?:=|==)?\s*(\d+(?:\.\d+){0,2})\s*$/);
  const lower = text.match(/(?:^|\s)(?:>=|>|\^|~)\s*(\d+(?:\.\d+){0,2})/);
  const token = exact?.[1] ?? lower?.[1] ?? firstVersionToken(text);
  const parsed = parseVersion(token);
  return parsed ? versionText(parsed, precision) : null;
}

function sourcePath(projectPath, fileName) {
  return portable(path.posix.join(projectPath === "." ? "" : projectPath, fileName));
}

function result({ ecosystem, source = null, declaredConstraint = null, family = null, selectedVersion = null, dockerEcosystem = null, compatible = true, selectionReason, languageVersion = null, toolchainVersion = null, resolutionMode = "detected" }) {
  return {
    ecosystem,
    source,
    declaredConstraint,
    family: family ?? ecosystem,
    selectedVersion,
    languageVersion,
    toolchainVersion: toolchainVersion ?? selectedVersion,
    dockerEcosystem: dockerEcosystem ?? ecosystem,
    compatible,
    resolutionMode,
    selectionReason,
  };
}

function extractYamlEnvironmentSdk(text) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  let environmentIndent = null;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;
    if (environmentIndent === null) {
      if (/^environment\s*:\s*(?:#.*)?$/i.test(trimmed)) environmentIndent = indent;
      continue;
    }
    if (indent <= environmentIndent && !trimmed.startsWith("#")) break;
    const sdk = trimmed.match(/^sdk\s*:\s*(.+?)\s*(?:#.*)?$/i);
    if (sdk) return String(sdk[1] ?? "").trim().replace(/^['"]|['"]$/g, "").trim();
  }
  return null;
}

function extractNodeEngine(packageJsonText) {
  try {
    const parsed = JSON.parse(String(packageJsonText ?? "").replace(/^\uFEFF/, ""));
    const value = parsed?.engines?.node;
    return typeof value === "string" && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

function extractPythonConstraint(pyprojectText) {
  const text = String(pyprojectText ?? "");
  const pep621 = text.match(/(?:^|\n)\s*requires-python\s*=\s*['"]([^'"]+)['"]/i)?.[1];
  const poetry = text.match(/(?:^|\n)\s*python\s*=\s*['"]([^'"]+)['"]/i)?.[1];
  return pep621 ?? poetry ?? null;
}

function extractJavaMajor(text) {
  const source = String(text ?? "");
  const patterns = [
    /<maven\.compiler\.release>\s*([^<]+)\s*<\/maven\.compiler\.release>/i,
    /<maven\.compiler\.target>\s*([^<]+)\s*<\/maven\.compiler\.target>/i,
    /<maven\.compiler\.source>\s*([^<]+)\s*<\/maven\.compiler\.source>/i,
    /<java\.version>\s*([^<]+)\s*<\/java\.version>/i,
    /JavaLanguageVersion\.of\(\s*(\d+)\s*\)/i,
    /JavaVersion\.VERSION_(\d+)(?:_(\d+))?/i,
    /(?:sourceCompatibility|targetCompatibility)\s*=\s*['"]?(\d+(?:\.\d+)?)['"]?/i,
    /jvmToolchain\(\s*(\d+)\s*\)/i,
  ];
  for (const pattern of patterns) {
    const match = source.match(pattern);
    if (!match) continue;
    const raw = match[2] ? `${match[1]}.${match[2]}` : match[1];
    const parsed = parseVersion(raw);
    if (!parsed) continue;
    return parsed[0] === 1 && parsed[1] ? String(parsed[1]) : String(parsed[0]);
  }
  return null;
}

function extractKotlinVersion(text) {
  const source = String(text ?? "");
  return source.match(/(?:kotlin\(["'][^"']+["']\)|org\.jetbrains\.kotlin\.[\w.-]+)[\s\S]{0,80}?version\s*["']([^"']+)["']/i)?.[1]
    ?? source.match(/kotlin_version\s*=\s*["']([^"']+)["']/i)?.[1]
    ?? null;
}

function extractGoVersion(goModText) {
  return String(goModText ?? "").match(/(?:^|\n)\s*go\s+(\d+(?:\.\d+){1,2})\s*(?:\n|$)/i)?.[1] ?? null;
}

function extractDotnetTarget(csprojText) {
  const match = String(csprojText ?? "").match(/<TargetFramework(?:s)?>([^<]+)<\/TargetFramework(?:s)?>/i);
  if (!match) return null;
  return String(match[1] ?? "").split(";").map((value) => value.trim()).find(Boolean) || null;
}

function dotnetVersionFromTarget(target) {
  const text = String(target ?? "").toLowerCase();
  const modern = text.match(/^net(\d+)\.(\d+)/);
  if (modern) return `${modern[1]}.${modern[2]}`;
  const core = text.match(/^netcoreapp(\d+)\.(\d+)/);
  if (core) return `${core[1]}.${core[2]}`;
  return null;
}

function extractRustVersion(toolchainText, cargoText) {
  const toolchain = String(toolchainText ?? "").trim();
  if (toolchain) {
    const toml = toolchain.match(/channel\s*=\s*['"]([^'"]+)['"]/i)?.[1];
    const plain = toolchain.split(/\s+/)[0];
    return toml ?? plain ?? null;
  }
  return String(cargoText ?? "").match(/(?:^|\n)\s*rust-version\s*=\s*['"]([^'"]+)['"]/i)?.[1] ?? null;
}

function extractComposerPhp(composerText) {
  try {
    const parsed = JSON.parse(String(composerText ?? "").replace(/^\uFEFF/, ""));
    const value = parsed?.require?.php;
    return typeof value === "string" ? value.trim() : null;
  } catch {
    return null;
  }
}

function extractRubyVersion(gemfileText) {
  return String(gemfileText ?? "").match(/(?:^|\n)\s*ruby\s+['"]([^'"]+)['"]/i)?.[1] ?? null;
}

function extractSwiftToolsVersion(text) {
  return String(text ?? "").match(/swift-tools-version\s*:\s*(\d+(?:\.\d+){0,2})/i)?.[1] ?? null;
}

function extractElixirConstraint(mixText) {
  return String(mixText ?? "").match(/elixir\s*:\s*['"]([^'"]+)['"]/i)?.[1] ?? null;
}

function extractScalaVersion(sbtText) {
  return String(sbtText ?? "").match(/scalaVersion\s*:?=\s*['"]([^'"]+)['"]/i)?.[1] ?? null;
}

function extractCStandard(cmakeText, isCpp) {
  const text = String(cmakeText ?? "");
  const direct = text.match(new RegExp(`CMAKE_${isCpp ? "CXX" : "C"}_STANDARD\\s+(\\d+)`, "i"))?.[1];
  if (direct) return `${isCpp ? "c++" : "c"}${direct}`;
  const flag = text.match(new RegExp(`-std=(?:gnu\\+\\+|c\\+\\+|gnu|c)(\\d+)`, "i"))?.[1];
  return flag ? `${isCpp ? "c++" : "c"}${flag}` : null;
}

function extractToolVersions(text, name) {
  const match = String(text ?? "").match(new RegExp(`(?:^|\\n)\\s*${name}\\s+([^\\s#]+)`, "i"));
  return match?.[1] ?? null;
}

const DART_LEGACY_CANDIDATES = Object.freeze(["2.19.6", "2.17.7"]);
const NODE_CANDIDATES = Object.freeze(["22.0.0", "20.0.0", "18.0.0", "16.0.0", "14.0.0", "12.0.0"]);
const PYTHON_CANDIDATES = Object.freeze(["3.13.0", "3.12.0", "3.11.0", "3.10.0", "3.9.0", "3.8.0", "3.7.0"]);
const PHP_CANDIDATES = Object.freeze(["8.4.0", "8.3.0", "8.2.0", "8.1.0", "8.0.0", "7.4.0", "7.3.0", "7.2.0"]);
const RUBY_CANDIDATES = Object.freeze(["3.4.0", "3.3.0", "3.2.0", "3.1.0", "3.0.0", "2.7.0"]);
const ELIXIR_CANDIDATES = Object.freeze(["1.18.0", "1.17.0", "1.16.0", "1.15.0", "1.14.0", "1.13.0"]);

function dartProfileFromConstraint(constraint) {
  const raw = String(constraint ?? "").trim();
  if (!raw) return { family: "dart-3", selectedVersion: null, dockerEcosystem: "dart", compatible: true, selectionReason: "No Dart SDK constraint was declared; use the current stable Docker profile." };
  const explicitlyBelowThree = /<\s*3(?:\.0(?:\.0)?)?\b/.test(raw) || (/(?:^|\s|['"])(?:\^|~)?2(?:\.|\b)/.test(raw) && !/>=\s*3/.test(raw));
  if (!explicitlyBelowThree) return { family: "dart-3", selectedVersion: null, dockerEcosystem: "dart", compatible: true, selectionReason: `Dart SDK constraint '${raw}' supports the managed current Dart 3 profile.` };
  const selectedVersion = DART_LEGACY_CANDIDATES.find((version) => versionSatisfiesConstraint(version, raw)) ?? null;
  return selectedVersion
    ? { family: "dart-2", selectedVersion, dockerEcosystem: "dart", compatible: true, selectionReason: `Dart SDK constraint '${raw}' is compatible with managed Dart ${selectedVersion}.` }
    : { family: "dart-2", selectedVersion: null, dockerEcosystem: null, compatible: false, selectionReason: `Dart SDK constraint '${raw}' requires a legacy Dart 2 runtime outside the managed compatibility set (${DART_LEGACY_CANDIDATES.join(", ")}).` };
}

function normaliseEcosystem(raw) {
  const key = String(raw ?? "").trim().toLowerCase();
  if (["javascript", "typescript", "react", "angular", "vue", "nextjs", "nuxt", "nodejs"].includes(key)) return "node";
  if (["java-maven", "java-gradle", "kotlin", "groovy"].includes(key)) return key;
  if (["csharp", "fsharp", "visual-basic"].includes(key)) return "dotnet";
  if (["dart-flutter", "flutter"].includes(key)) return key;
  return key;
}

export async function detectProjectRuntimeRequirement({ ecosystem, repositoryRoot, projectPath = ".", projectFile = null }) {
  const originalKey = String(ecosystem ?? "").trim().toLowerCase();
  const key = normaliseEcosystem(originalKey);
  const toolVersions = await readText(repositoryRoot, projectPath, ".tool-versions");

  if (key === "dart" || key === "dart-flutter" || key === "flutter") {
    const pubspec = await readText(repositoryRoot, projectPath, "pubspec.yaml");
    const toolDart = extractToolVersions(toolVersions, "dart");
    const constraint = toolDart || extractYamlEnvironmentSdk(pubspec);
    const profile = dartProfileFromConstraint(constraint);
    if (toolDart && /^3(?:\.|$)/.test(toolDart)) {
      profile.selectedVersion = exactOrLowerBound(toolDart, { precision: 2 });
      profile.selectionReason = `Dart ${toolDart} is pinned by .tool-versions; Docker will use Dart ${profile.selectedVersion}.`;
    }
    return result({ ecosystem: originalKey || key, source: constraint ? sourcePath(projectPath, toolDart ? ".tool-versions" : "pubspec.yaml") : null, declaredConstraint: constraint, ...profile, languageVersion: constraint, resolutionMode: constraint ? "manifest" : "default" });
  }

  if (key === "node") {
    const nvm = (await readText(repositoryRoot, projectPath, ".nvmrc")).trim() || (await readText(repositoryRoot, projectPath, ".node-version")).trim() || extractToolVersions(toolVersions, "nodejs") || extractToolVersions(toolVersions, "node");
    const packageText = await readText(repositoryRoot, projectPath, "package.json");
    const constraint = nvm || extractNodeEngine(packageText);
    const selected = nvm ? exactOrLowerBound(nvm, { precision: 1 }) : (selectFromCandidates(constraint, NODE_CANDIDATES) ? exactOrLowerBound(selectFromCandidates(constraint, NODE_CANDIDATES), { precision: 1 }) : exactOrLowerBound(constraint, { precision: 1 }));
    const source = nvm ? (await readText(repositoryRoot, projectPath, ".nvmrc")).trim() ? ".nvmrc" : (await readText(repositoryRoot, projectPath, ".node-version")).trim() ? ".node-version" : ".tool-versions" : constraint ? "package.json" : null;
    return result({ ecosystem: originalKey || key, source: source ? sourcePath(projectPath, source) : null, declaredConstraint: constraint, family: "node", selectedVersion: selected, dockerEcosystem: "node", compatible: true, selectionReason: constraint ? `Node runtime requirement '${constraint}' detected; Docker will use Node ${selected ?? "default"}.` : "No Node runtime constraint declared; use the default supported Node profile.", languageVersion: constraint, resolutionMode: constraint ? "manifest" : "default" });
  }

  if (key === "python") {
    const explicit = (await readText(repositoryRoot, projectPath, ".python-version")).trim() || extractToolVersions(toolVersions, "python") || (await readText(repositoryRoot, projectPath, "runtime.txt")).trim().replace(/^python-/, "");
    const pyproject = await readText(repositoryRoot, projectPath, "pyproject.toml");
    const constraint = explicit || extractPythonConstraint(pyproject);
    const candidate = explicit || selectFromCandidates(constraint, PYTHON_CANDIDATES) || exactOrLowerBound(constraint, { precision: 2 });
    const selected = exactOrLowerBound(candidate, { precision: 2 });
    const source = explicit ? ((await readText(repositoryRoot, projectPath, ".python-version")).trim() ? ".python-version" : toolVersions ? ".tool-versions" : "runtime.txt") : constraint ? "pyproject.toml" : null;
    return result({ ecosystem: key, source: source ? sourcePath(projectPath, source) : null, declaredConstraint: constraint, family: "python", selectedVersion: selected, dockerEcosystem: "python", compatible: true, selectionReason: constraint ? `Python runtime requirement '${constraint}' detected; Docker will use Python ${selected ?? "default"}.` : "No Python runtime constraint declared; use the default supported Python profile.", languageVersion: constraint, resolutionMode: constraint ? "manifest" : "default" });
  }

  if (["java", "java-maven", "java-gradle", "kotlin", "groovy"].includes(key)) {
    const marker = key === "java-maven" ? "pom.xml" : ((await readText(repositoryRoot, projectPath, "build.gradle.kts")) ? "build.gradle.kts" : "build.gradle");
    const buildText = await readText(repositoryRoot, projectPath, marker);
    const toolJava = extractToolVersions(toolVersions, "java");
    const toolJavaToken = firstVersionToken(toolJava);
    const toolJavaParsed = parseVersion(toolJavaToken);
    const toolJavaMajor = toolJavaParsed ? String(toolJavaParsed[0] === 1 && toolJavaParsed[1] ? toolJavaParsed[1] : toolJavaParsed[0]) : null;
    const detectedJavaMajor = toolJavaMajor || extractJavaMajor(buildText);
    const selectedJavaMajor = detectedJavaMajor || "21";
    const kotlinVersion = extractKotlinVersion(buildText);
    const dockerEcosystem = key === "java-maven" ? "java-maven" : key === "java-gradle" || key === "kotlin" || key === "groovy" ? "java-gradle" : "java";
    const versionSource = detectedJavaMajor
      ? sourcePath(projectPath, toolJavaMajor ? ".tool-versions" : marker)
      : null;
    const versionDeclared = Boolean(detectedJavaMajor);
    return result({
      ecosystem: originalKey || key,
      source: versionSource,
      declaredConstraint: detectedJavaMajor,
      family: key === "kotlin" || kotlinVersion ? "kotlin-jvm" : "java",
      selectedVersion: selectedJavaMajor,
      dockerEcosystem,
      compatible: true,
      selectionReason: versionDeclared
        ? `JVM runtime requirement Java ${detectedJavaMajor} detected; Docker fallback will use JDK ${selectedJavaMajor}${kotlinVersion ? `; Kotlin ${kotlinVersion} remains project-managed by Gradle/Maven` : ""}.`
        : `No Java runtime version was declared; the supported default JDK ${selectedJavaMajor} profile is selected${kotlinVersion ? ` while Kotlin ${kotlinVersion} remains project-managed by Gradle/Maven` : ""}.`,
      languageVersion: kotlinVersion ?? detectedJavaMajor,
      toolchainVersion: selectedJavaMajor,
      resolutionMode: versionDeclared ? "manifest" : "default",
    });
  }

  if (key === "dotnet") {
    // global.json applies to nested projects as well. Resolve the nearest
    // ancestor declaration before considering a project's TargetFramework.
    const globalJsonEvidence = await readNearestAncestorText(repositoryRoot, projectPath, "global.json");
    let sdkVersion = null;
    try { sdkVersion = JSON.parse(globalJsonEvidence.content)?.sdk?.version ?? null; } catch { /* noop */ }
    const csprojName = projectFile || await firstProjectFile(repositoryRoot, projectPath, (name) => /\.(?:cs|fs|vb)proj$/i.test(name));
    const target = csprojName ? extractDotnetTarget(await readText(repositoryRoot, projectPath, csprojName)) : null;
    const selected = sdkVersion ? versionText(parseVersion(sdkVersion), 2) : dotnetVersionFromTarget(target);
    return result({ ecosystem: key, source: sdkVersion ? globalJsonEvidence.source : target && csprojName ? sourcePath(projectPath, csprojName) : null, declaredConstraint: sdkVersion ?? target, family: "dotnet", selectedVersion: selected, dockerEcosystem: "dotnet", compatible: true, selectionReason: sdkVersion ? `.NET ancestor global.json pins SDK ${sdkVersion}; Docker SDK family ${selected} takes precedence over the nested target framework.` : target ? `.NET target framework '${target}' maps to SDK family ${selected}.` : "No .NET SDK version/target detected; use the default supported .NET SDK profile.", languageVersion: target, toolchainVersion: selected, resolutionMode: sdkVersion || target ? "manifest" : "default" });
  }

  if (key === "go") {
    const version = extractToolVersions(toolVersions, "golang") || extractToolVersions(toolVersions, "go") || extractGoVersion(await readText(repositoryRoot, projectPath, "go.mod"));
    const selected = exactOrLowerBound(version, { precision: 2 });
    return result({ ecosystem: key, source: version ? sourcePath(projectPath, toolVersions ? ".tool-versions" : "go.mod") : null, declaredConstraint: version, family: "go", selectedVersion: selected, dockerEcosystem: "go", compatible: true, selectionReason: version ? `Go ${version} detected; Docker will use Go ${selected}.` : "No Go version declaration detected; use the default Go profile.", languageVersion: version, resolutionMode: version ? "manifest" : "default" });
  }

  if (key === "rust") {
    const toolchainToml = await readText(repositoryRoot, projectPath, "rust-toolchain.toml");
    const toolchainPlain = await readText(repositoryRoot, projectPath, "rust-toolchain");
    const cargo = await readText(repositoryRoot, projectPath, "Cargo.toml");
    const declared = extractToolVersions(toolVersions, "rust") || extractRustVersion(toolchainToml || toolchainPlain, cargo);
    const numeric = /^\d/.test(String(declared ?? "")) ? exactOrLowerBound(declared, { precision: 2 }) : null;
    return result({ ecosystem: key, source: declared ? sourcePath(projectPath, toolchainToml ? "rust-toolchain.toml" : toolchainPlain ? "rust-toolchain" : toolVersions ? ".tool-versions" : "Cargo.toml") : null, declaredConstraint: declared, family: "rust", selectedVersion: numeric, dockerEcosystem: "rust", compatible: true, selectionReason: declared ? `Rust toolchain '${declared}' detected${numeric ? `; Docker will use Rust ${numeric}` : "; named channel remains project-selected"}.` : "No Rust toolchain version detected; use the default Rust profile.", languageVersion: declared, resolutionMode: declared ? "manifest" : "default" });
  }

  if (key === "php" || key === "php-composer") {
    const explicit = extractToolVersions(toolVersions, "php");
    const constraint = explicit || extractComposerPhp(await readText(repositoryRoot, projectPath, "composer.json"));
    const candidate = explicit || selectFromCandidates(constraint, PHP_CANDIDATES) || exactOrLowerBound(constraint, { precision: 2 });
    const selected = exactOrLowerBound(candidate, { precision: 2 });
    return result({ ecosystem: originalKey || key, source: constraint ? sourcePath(projectPath, explicit ? ".tool-versions" : "composer.json") : null, declaredConstraint: constraint, family: "php", selectedVersion: selected, dockerEcosystem: key, compatible: true, selectionReason: constraint ? `PHP runtime requirement '${constraint}' detected; Docker will use PHP ${selected ?? "default"}.` : "No PHP runtime constraint declared; use the default PHP profile.", languageVersion: constraint, resolutionMode: constraint ? "manifest" : "default" });
  }

  if (key === "ruby") {
    const explicit = (await readText(repositoryRoot, projectPath, ".ruby-version")).trim() || extractToolVersions(toolVersions, "ruby");
    const gemfile = await readText(repositoryRoot, projectPath, "Gemfile");
    const constraint = explicit || extractRubyVersion(gemfile);
    const candidate = explicit || selectFromCandidates(constraint, RUBY_CANDIDATES) || exactOrLowerBound(constraint, { precision: 2 });
    const selected = exactOrLowerBound(candidate, { precision: 2 });
    return result({ ecosystem: key, source: constraint ? sourcePath(projectPath, explicit ? ((await readText(repositoryRoot, projectPath, ".ruby-version")).trim() ? ".ruby-version" : ".tool-versions") : "Gemfile") : null, declaredConstraint: constraint, family: "ruby", selectedVersion: selected, dockerEcosystem: "ruby", compatible: true, selectionReason: constraint ? `Ruby runtime '${constraint}' detected; Docker will use Ruby ${selected ?? "default"}.` : "No Ruby runtime version detected; use the default Ruby profile.", languageVersion: constraint, resolutionMode: constraint ? "manifest" : "default" });
  }

  if (key === "swift") {
    const explicit = extractToolVersions(toolVersions, "swift");
    const tools = extractSwiftToolsVersion(await readText(repositoryRoot, projectPath, "Package.swift"));
    const declared = explicit || tools;
    const selected = exactOrLowerBound(declared, { precision: 2 });
    return result({ ecosystem: key, source: declared ? sourcePath(projectPath, explicit ? ".tool-versions" : "Package.swift") : null, declaredConstraint: declared, family: "swift", selectedVersion: selected, dockerEcosystem: "swift", compatible: true, selectionReason: declared ? `Swift tools/runtime ${declared} detected; Docker will use Swift ${selected}.` : "No Swift tools version detected; use the default Swift profile.", languageVersion: declared, resolutionMode: declared ? "manifest" : "default" });
  }

  if (key === "elixir") {
    const explicit = extractToolVersions(toolVersions, "elixir");
    const constraint = explicit || extractElixirConstraint(await readText(repositoryRoot, projectPath, "mix.exs"));
    const candidate = explicit || selectFromCandidates(constraint, ELIXIR_CANDIDATES) || exactOrLowerBound(constraint, { precision: 2 });
    const selected = exactOrLowerBound(candidate, { precision: 2 });
    return result({ ecosystem: key, source: constraint ? sourcePath(projectPath, explicit ? ".tool-versions" : "mix.exs") : null, declaredConstraint: constraint, family: "elixir", selectedVersion: selected, dockerEcosystem: "elixir", compatible: true, selectionReason: constraint ? `Elixir runtime requirement '${constraint}' detected; Docker will use Elixir ${selected ?? "default"}.` : "No Elixir version detected; use the default Elixir profile.", languageVersion: constraint, resolutionMode: constraint ? "manifest" : "default" });
  }

  if (key === "scala") {
    const explicit = extractToolVersions(toolVersions, "scala");
    const scalaVersion = explicit || extractScalaVersion(await readText(repositoryRoot, projectPath, "build.sbt"));
    return result({ ecosystem: key, source: scalaVersion ? sourcePath(projectPath, explicit ? ".tool-versions" : "build.sbt") : null, declaredConstraint: scalaVersion, family: "scala", selectedVersion: scalaVersion, dockerEcosystem: "scala", compatible: true, selectionReason: scalaVersion ? `Scala ${scalaVersion} detected. sbt will resolve that exact project Scala version inside the managed sbt/JDK container.` : "No Scala version declaration detected; sbt will use the project's own build definition.", languageVersion: scalaVersion, toolchainVersion: "sbt/jdk21", resolutionMode: scalaVersion ? "project-managed" : "default" });
  }

  if (key === "c" || key === "cpp" || key === "cpp-cmake") {
    const cmake = await readText(repositoryRoot, projectPath, "CMakeLists.txt");
    const isCpp = key !== "c";
    const standard = extractCStandard(cmake, isCpp);
    return result({ ecosystem: key, source: standard ? sourcePath(projectPath, "CMakeLists.txt") : null, declaredConstraint: standard, family: isCpp ? "cpp" : "c", selectedVersion: null, dockerEcosystem: key, compatible: true, selectionReason: standard ? `${standard.toUpperCase()} language standard detected; the managed GCC toolchain is selected because it supports this standard.` : "No explicit C/C++ language standard detected; use the managed GCC profile.", languageVersion: standard, toolchainVersion: "gcc-14", resolutionMode: standard ? "language-standard" : "default" });
  }

  return result({ ecosystem: originalKey || key, source: null, declaredConstraint: null, family: key || "unknown", selectedVersion: null, dockerEcosystem: key || null, compatible: true, selectionReason: "No version-specific runtime rule is required for this project.", resolutionMode: "default" });
}

export const runtimeVersionSupport = Object.freeze({
  versionAwareFamilies: [
    "node", "python", "java", "kotlin", "c", "cpp", "dotnet", "go", "rust",
    "php", "ruby", "dart", "swift", "elixir", "scala",
  ],
  dartLegacyManagedVersions: [...DART_LEGACY_CANDIDATES],
  nodeCandidates: [...NODE_CANDIDATES],
  pythonCandidates: [...PYTHON_CANDIDATES],
  phpCandidates: [...PHP_CANDIDATES],
  rubyCandidates: [...RUBY_CANDIDATES],
  elixirCandidates: [...ELIXIR_CANDIDATES],
});
