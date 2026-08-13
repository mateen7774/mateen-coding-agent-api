import path from "node:path";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import { storagePaths } from "../config/storagePaths.js";
import { getRepositoryMetadata } from "./repositoryMetadataService.js";
import { getRepositoryTestVerification } from "./repositoryTestVerificationService.js";

const MAX_LOG_FILES = 12;
const MAX_LOG_CHARACTERS = 40_000;
const MAX_EVIDENCE_ITEMS = 100;
const MAX_EXCERPT_CHARACTERS = 1_200;

function portable(value) {
  return String(value ?? "")
    .replaceAll("\\", "/")
    .replace(/^file:\/\//i, "")
    .replace(/^\/+/, "")
    .replace(/^\.\//, "")
    .trim();
}

function redactLikelySecrets(value) {
  return String(value ?? "")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED_API_KEY]")
    .replace(/\bsk-ant-[0-9A-Za-z_-]{20,}\b/g, "[REDACTED_API_KEY]")
    .replace(/((?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]");
}

function excerptAround(lines, lineIndex, radius = 2) {
  const start = Math.max(0, lineIndex - radius);
  const end = Math.min(lines.length, lineIndex + radius + 1);
  return redactLikelySecrets(lines.slice(start, end).join("\n")).slice(0, MAX_EXCERPT_CHARACTERS);
}

function normaliseMessage(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 500);
}

function evidenceId(item) {
  const stable = [
    item.source,
    item.stage,
    item.errorType,
    item.filePath,
    item.line,
    item.column,
    item.message,
  ].join("|");
  return createHash("sha1").update(stable).digest("hex").slice(0, 20);
}

function diagnosticEventId({ source = null, stage = null, sourceLabel = null, errorType = null, message = null }) {
  const stable = [source, stage, sourceLabel, errorType, normaliseMessage(message)].join("|");
  return createHash("sha1").update(stable).digest("hex").slice(0, 20);
}

function knownFileIndex(metadata) {
  const files = (metadata?.scan?.analysisFiles ?? []).map((file) => portable(file.path));
  const exact = new Map(files.map((file) => [file.toLowerCase(), file]));
  const byBase = new Map();
  for (const file of files) {
    const base = path.posix.basename(file).toLowerCase();
    const existing = byBase.get(base) ?? [];
    existing.push(file);
    byBase.set(base, existing);
  }
  return { files, exact, byBase };
}

function resolveEvidenceFile(rawPath, metadata) {
  if (!rawPath) return null;
  const candidate = portable(rawPath).replace(/^([A-Za-z]:)\//, "");
  const index = knownFileIndex(metadata);
  const lower = candidate.toLowerCase();

  if (index.exact.has(lower)) return index.exact.get(lower);

  // Absolute stack paths often end with the repository-relative path.
  const suffixMatches = index.files.filter((file) =>
    lower === file.toLowerCase() || lower.endsWith(`/${file.toLowerCase()}`),
  );
  if (suffixMatches.length === 1) return suffixMatches[0];

  const base = path.posix.basename(candidate).toLowerCase();
  const baseMatches = index.byBase.get(base) ?? [];
  if (baseMatches.length === 1) return baseMatches[0];

  return null;
}

function inferErrorType(line, previousLine = "") {
  const text = `${previousLine}\n${line}`;
  const patterns = [
    [/\b(TypeError|ReferenceError|RangeError|SyntaxError|URIError|EvalError|ModuleNotFoundError|ImportError)\b/i, (m) => m[1]],
    [/\bno module named\s+['"`]?[^'"`\s]+/i, () => "TestDependencyError"],
    [/\b([A-Za-z_][A-Za-z0-9_]*(?:Error|Exception))\b/, (m) => m[1]],
    [/\b(?:TS|CS|MSB|NETSDK)\d{4,5}\b/i, (m) => m[0].toUpperCase()],
    [/\berror\s*:\s*/i, () => "CompilerError"],
    [/\bFAIL(?:ED)?\b/i, () => "TestFailure"],
  ];
  for (const [regex, select] of patterns) {
    const match = text.match(regex);
    if (match) return select(match);
  }
  return "RuntimeError";
}

function parseTextEvidence({ text, metadata, source, stage = null, ecosystem = null, sourceLabel = null }) {
  const raw = String(text ?? "");
  if (!raw.trim()) return [];
  const lines = raw.split(/\r?\n/);
  const items = [];

  const push = ({ rawPath = null, line = null, column = null, message = "", errorType = null, index = 0 }) => {
    const filePath = resolveEvidenceFile(rawPath, metadata);
    const safeLine = Number.isInteger(Number(line)) && Number(line) > 0 ? Number(line) : null;
    const safeColumn = Number.isInteger(Number(column)) && Number(column) > 0 ? Number(column) : null;
    const cleanMessage = normaliseMessage(message || lines[index] || "Runtime/compiler diagnostic");
    const item = {
      source,
      sourceLabel: sourceLabel ?? source,
      stage,
      ecosystem,
      errorType: errorType || inferErrorType(lines[index] || "", lines[index - 1] || ""),
      message: cleanMessage,
      filePath,
      line: safeLine,
      column: safeColumn,
      matchedRepositoryFile: Boolean(filePath),
      excerpt: excerptAround(lines, index),
    };
    item.id = evidenceId(item);
    items.push(item);
  };

  let eslintCurrentFile = null;
  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i];
    const previous = lines[i - 1] ?? "";

    // ESLint stylish output prints the file path on one line followed by one
    // or more `line:column  error|warning  message  rule` lines. Remember the
    // nearest repository-mapped header so style failures become actionable
    // source evidence instead of an unmapped aggregate test failure.
    const eslintHeader = lineText.match(/^\s*(.+?\.(?:[cm]?[jt]sx?|mjs|cjs|vue|svelte))\s*$/i);
    if (eslintHeader) {
      const mapped = resolveEvidenceFile(eslintHeader[1], metadata);
      if (mapped) eslintCurrentFile = mapped;
    }

    const eslintDiagnostic = lineText.match(/^\s*(\d+):(\d+)\s+(error|warning)\s+(.+?)(?:\s{2,}([@A-Za-z0-9_./-]+))?\s*$/i);
    if (eslintDiagnostic && eslintCurrentFile) {
      const rule = String(eslintDiagnostic[5] ?? "").trim();
      push({
        rawPath: eslintCurrentFile,
        line: eslintDiagnostic[1],
        column: eslintDiagnostic[2],
        message: `${eslintDiagnostic[3].toUpperCase()}: ${eslintDiagnostic[4]}${rule ? ` [${rule}]` : ""}`,
        errorType: "LintError",
        index: i,
      });
      continue;
    }

    // Python traceback: File "inventory.py", line 27, in ...
    let match = lineText.match(/^\s*File\s+["']([^"']+)["'],\s+line\s+(\d+)(?:,\s+in\s+(.+))?/i);
    if (match) {
      const trailing = lines.slice(i + 1, Math.min(lines.length, i + 4)).find((value) => /(?:Error|Exception|Traceback|AssertionError|KeyError|ValueError|TypeError|RuntimeError)/.test(value)) ?? lineText;
      push({ rawPath: match[1], line: match[2], message: trailing, errorType: inferErrorType(trailing, previous), index: i });
      continue;
    }

    // Java/JVM stack: at com.x.OrderService.method(OrderService.java:63)
    match = lineText.match(/^\s*at\s+[^\s(]+\(([^():]+\.(?:java|kt|scala|groovy)):(\d+)\)/i);
    if (match) {
      const header = lines.slice(Math.max(0, i - 5), i).reverse().find((value) => /(?:Exception|Error)(?::|$)/.test(value)) ?? lineText;
      push({ rawPath: match[1], line: match[2], message: header, errorType: inferErrorType(header, previous), index: i });
      continue;
    }

    // .NET stack trace: at Namespace.Type.Method() in C:\repo\File.cs:line 42
    match = lineText.match(/^\s*at\s+.+?\s+in\s+(.+?\.cs):line\s+(\d+)\s*$/i);
    if (match) {
      const header = lines.slice(Math.max(0, i - 6), i).reverse().find((value) => /(?:Exception|Error)(?::|$)/i.test(value)) ?? lineText;
      push({ rawPath: match[1], line: match[2], message: header, errorType: inferErrorType(header, previous), index: i });
      continue;
    }

    // TypeScript compiler: src/app.ts(12,34): error TS2322: message
    // This is the native `tsc --pretty false` format. Previous parsing only
    // understood colon-separated locations, so real tsc failures were not
    // mapped to repository files.
    match = lineText.match(/^\s*(.+?\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs))\((\d+),(\d+)\)\s*:\s*error\s+(TS\d+)\s*:\s*(.*)\s*$/i);
    if (match) {
      push({
        rawPath: match[1],
        line: match[2],
        column: match[3],
        message: `${String(match[4]).toUpperCase()}: ${match[5]}`.trim(),
        errorType: String(match[4]).toUpperCase(),
        index: i,
      });
      continue;
    }

    // MSBuild/C# compiler: C:\repo\File.cs(12,34): error CS1002: ; expected [Project.csproj]
    match = lineText.match(/^\s*(.+?\.(?:cs|fs|vb))\((\d+)(?:,(\d+))?\)\s*:\s*error\s+([A-Z]+\d+)\s*:\s*(.*?)(?:\s+\[[^\]]+\])?\s*$/i);
    if (match) {
      push({
        rawPath: match[1],
        line: match[2],
        column: match[3],
        message: `${match[4]}: ${match[5]}`.trim(),
        errorType: String(match[4]).toUpperCase(),
        index: i,
      });
      continue;
    }

    // JS/TS/Node stack: at fn (C:\repo\src\x.js:42:10) or at /repo/src/x.ts:42:10
    match = lineText.match(/(?:\(|\s)([A-Za-z]:[\\/][^():\n]+|\/?[^()\s]+\.(?:[cm]?[jt]sx?|mjs|cjs)):(\d+):(\d+)\)?\s*$/i);
    if (match) {
      const header = lines.slice(Math.max(0, i - 5), i).reverse().find((value) => /(?:Error|Exception|FAIL|TypeError|ReferenceError|SyntaxError)/i.test(value)) ?? lineText;
      push({ rawPath: match[1], line: match[2], column: match[3], message: header, errorType: inferErrorType(header, previous), index: i });
      continue;
    }

    // TypeScript / javac / gcc / generic compiler: path:line:column - error TSxxxx: ...
    match = lineText.match(/^\s*(.+?\.(?:ts|tsx|js|jsx|java|kt|py|c|cc|cpp|cxx|h|hpp|cs|go|rs|php|rb|swift)):(\d+)(?::(\d+))?\s*(?:[-:]\s*)?(.*\berror\b.*)$/i);
    if (match) {
      push({ rawPath: match[1], line: match[2], column: match[3], message: match[4], errorType: inferErrorType(match[4], previous), index: i });
      continue;
    }

    // Jest/Vitest failure location often: at Object.<anonymous> (tests/x.test.js:10:5) handled above.
    // Java compiler format can be: [ERROR] /path/File.java:[12,34] message
    match = lineText.match(/\[ERROR\]\s+(.+?\.java):\[(\d+),(\d+)\]\s*(.*)$/i);
    if (match) {
      push({ rawPath: match[1], line: match[2], column: match[3], message: match[4] || lineText, errorType: "CompilerError", index: i });
      continue;
    }
  }

  // Keep important standalone diagnostics even when a file location is absent.
  // They remain supporting evidence and are never treated as a repository-file match.
  let supportingCount = 0;
  for (let i = 0; i < lines.length && supportingCount < 20; i += 1) {
    const textLine = lines[i];
    if (!/(?:\b(?:TypeError|ReferenceError|SyntaxError|AssertionError|RuntimeError|KeyError|ValueError|NullPointerException|ModuleNotFoundError|ImportError|Exception)\b|\bno module named\b|\berror\s+(?:TS|CS|MSB|NETSDK)\d+\b|\berror\s*[:\[]|\bFAIL(?:ED)?\b)/i.test(textLine)) {
      continue;
    }
    const alreadyRepresented = items.some((item) => item.excerpt?.includes(textLine.trim()) || item.message === normaliseMessage(textLine));
    if (alreadyRepresented) continue;
    push({
      message: textLine,
      errorType: inferErrorType(textLine, lines[i - 1] ?? ""),
      index: i,
    });
    supportingCount += 1;
  }

  // Keep unique items; prefer repository-matched evidence.
  const unique = new Map();
  for (const item of items) {
    if (!unique.has(item.id)) unique.set(item.id, item);
  }
  return [...unique.values()]
    .sort((a, b) => Number(b.matchedRepositoryFile) - Number(a.matchedRepositoryFile))
    .slice(0, MAX_EVIDENCE_ITEMS);
}

export function parseRuntimeEvidenceText({ text, metadata, source = "manual", stage = null, ecosystem = null, sourceLabel = null }) {
  return parseTextEvidence({ text, metadata, source, stage, ecosystem, sourceLabel });
}

async function readRepositoryLogEvidence({ repositoryId, metadata }) {
  const projectRoot = metadata?.scan?.projectRoot ?? ".";
  const root = path.join(storagePaths.workspaces, repositoryId, projectRoot === "." ? "" : projectRoot);
  const logFiles = (metadata?.scan?.analysisFiles ?? [])
    .filter((file) => file?.category === "runtime-log")
    .slice(0, MAX_LOG_FILES);
  const evidence = [];

  for (const file of logFiles) {
    try {
      const absolute = path.resolve(root, ...portable(file.path).split("/"));
      const relative = path.relative(path.resolve(root), absolute);
      if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
      const content = (await readFile(absolute, "utf8")).slice(0, MAX_LOG_CHARACTERS);
      evidence.push(...parseTextEvidence({
        text: content,
        metadata,
        source: "repository-log",
        stage: "uploaded",
        ecosystem: file.language ?? null,
        sourceLabel: file.path,
      }));
    } catch {
      // A bad log file must not break repository analysis.
    }
  }

  return { logFileCount: logFiles.length, evidence };
}

function canonicalEnvironmentErrorType(interpretation = null, task = null) {
  const kind = String(
    interpretation?.canonicalFailureKind ??
    task?.canonicalFailureKind ??
    task?.runnerError?.canonicalFailureKind ??
    "",
  ).trim().toUpperCase();
  const mapping = {
    TOOLCHAIN_VERSION_MISMATCH: "ToolchainVersionMismatch",
    TOOLCHAIN_ERROR: "ToolchainError",
    DEPENDENCY_SETUP_ERROR: "DependencySetupError",
    VALIDATION_TIMEOUT: "ValidationTimeout",
    WRAPPER_PERMISSION_ERROR: "ExecutionPermissionError",
    EXECUTION_PERMISSION_ERROR: "ExecutionPermissionError",
    ENVIRONMENT_ERROR: "EnvironmentError",
  };
  return mapping[kind] ?? "EnvironmentError";
}

function dynamicInterpretationEvidence(task, metadata, stage) {
  const interpretation = task?.executionInterpretation;
  if (!interpretation?.available || !Array.isArray(interpretation?.evidenceMappings)) return [];
  // Environment/toolchain failures describe execution capability, not a source
  // defect. Gemini may mention a manifest/config file that informed the
  // diagnosis, but mapping that to line 1 as "code" falsely implies the file
  // is the repair target. Keep environment failures as supporting evidence.
  if (interpretation.environmentFailure === true) return [];
  const items = [];
  for (const mapping of interpretation.evidenceMappings) {
    const filePath = resolveEvidenceFile(mapping?.filePath, metadata);
    if (!filePath) continue;
    const line = Number.isInteger(Number(mapping?.line)) && Number(mapping.line) > 0 ? Number(mapping.line) : null;
    const message = normaliseMessage(mapping?.message || interpretation.reason || "AI-interpreted execution evidence");
    const errorType = interpretation.verdict === "tests-failing"
      ? "TestFailure"
      : interpretation.verdict === "tests-passed"
        ? "TestSuccess"
        : interpretation.environmentFailure
          ? canonicalEnvironmentErrorType(interpretation, task)
          : "RuntimeEvidence";
    const eventId = diagnosticEventId({
      source: "test-runner",
      stage,
      sourceLabel: task?.label ?? task?.id ?? "test-runner",
      errorType,
      message: interpretation.reason || message,
    });
    const item = {
      source: "test-runner",
      sourceLabel: `${task?.label ?? task?.id ?? "test-runner"} · dynamic AI mapping`,
      stage,
      ecosystem: task?.ecosystem ?? null,
      errorType,
      canonicalFailureKind: interpretation?.canonicalFailureKind ?? task?.canonicalFailureKind ?? null,
      eventId,
      message,
      filePath,
      line,
      column: null,
      matchedRepositoryFile: true,
      excerpt: redactLikelySecrets(message).slice(0, MAX_EXCERPT_CHARACTERS),
      mappingRole: mapping?.role ?? "unknown",
      mappingConfidence: mapping?.confidence ?? interpretation?.confidence ?? "low",
      mappingMethod: "gemini-execution-interpreter",
    };
    item.id = evidenceId(item);
    items.push(item);
  }
  return items;
}

function dynamicInterpretationSummaryEvidence(task, stage) {
  const interpretation = task?.executionInterpretation;
  if (!interpretation?.available) return [];

  const counts = interpretation?.countsKnown ? interpretation?.counts : null;
  const countSummary = counts
    ? `${Number(counts.passed ?? 0)} passed, ${Number(counts.failed ?? 0)} failed, ${Number(counts.skipped ?? 0)} skipped, ${Number(counts.total ?? 0)} total.`
    : "Exact test counts were not established by the execution evidence.";
  const errorType = interpretation.verdict === "tests-passed"
    ? "TestSuccess"
    : interpretation.verdict === "tests-failing"
      ? "TestFailure"
      : interpretation.environmentFailure
        ? canonicalEnvironmentErrorType(interpretation, task)
        : "RuntimeEvidence";
  const message = normaliseMessage(interpretation.reason || countSummary || "AI-interpreted execution evidence");
  const excerpt = redactLikelySecrets(`${message}${counts ? `\n${countSummary}` : ""}`).slice(0, MAX_EXCERPT_CHARACTERS);
  const item = {
    source: "test-runner",
    sourceLabel: `${task?.label ?? task?.id ?? "test-runner"} · dynamic AI outcome`,
    stage,
    ecosystem: task?.ecosystem ?? null,
    errorType,
    canonicalFailureKind: interpretation?.canonicalFailureKind ?? task?.canonicalFailureKind ?? null,
    eventId: diagnosticEventId({
      source: "test-runner",
      stage,
      sourceLabel: task?.label ?? task?.id ?? "test-runner",
      errorType,
      message: interpretation.reason || message,
    }),
    message,
    filePath: null,
    line: null,
    column: null,
    matchedRepositoryFile: false,
    excerpt,
    mappingRole: "outcome",
    mappingConfidence: interpretation?.confidence ?? "low",
    mappingMethod: "gemini-execution-interpreter",
  };
  item.id = evidenceId(item);
  return [item];
}

function testEvidence(snapshot, metadata, stage) {
  if (!snapshot?.tasks) return [];
  const items = [];
  for (const task of snapshot.tasks) {
    const text = [task.stdout, task.stderr].filter(Boolean).join("\n");
    const isStaticValidation = task?.evidenceType === "static-validation";
    const interpretation = task?.executionInterpretation;

    if (isStaticValidation) {
      const environmentUnavailable = Boolean(
        task?.toolchainUnavailable === true ||
        ["validator-environment-unavailable", "toolchain-unavailable", "environment-error"].includes(task?.failureKind) ||
        task?.executionInterpretation?.environmentFailure === true,
      );
      if (environmentUnavailable) {
        const message = normaliseMessage(
          task?.executionInterpretation?.reason ||
          task?.stderr ||
          task?.stdout ||
          "The isolated validator environment was unavailable, so no source-code syntax/build verdict was produced.",
        );
        const item = {
          source: "static-validation",
          sourceLabel: task.label ?? task.id ?? "static-validation",
          stage,
          ecosystem: task.ecosystem ?? null,
          errorType: canonicalEnvironmentErrorType(task?.executionInterpretation, task),
          canonicalFailureKind: task?.executionInterpretation?.canonicalFailureKind ?? task?.canonicalFailureKind ?? null,
          message,
          filePath: null,
          line: null,
          column: null,
          matchedRepositoryFile: false,
          excerpt: redactLikelySecrets(message).slice(0, MAX_EXCERPT_CHARACTERS),
          mappingRole: "environment",
          mappingConfidence: task?.executionInterpretation?.confidence ?? "high",
          mappingMethod: "structured-static-validation-state",
        };
        item.id = evidenceId(item);
        items.push(item);
        continue;
      }

      // Compiler/runtime output is parsed only after the structured execution
      // state confirms that the validator actually ran. This prevents Docker,
      // WSL or missing-tool messages from being mislabelled as CompilerError.
      items.push(...parseTextEvidence({
        text,
        metadata,
        source: "static-validation",
        stage,
        ecosystem: task.ecosystem ?? null,
        sourceLabel: task.label ?? task.id ?? "static-validation",
      }));
      continue;
    }

    if (interpretation?.available) {
      // The dynamic interpreter remains authoritative for the overall outcome,
      // but deterministic source locations in raw compiler/linter output are
      // still valuable repair evidence. Parse only repository-mapped
      // diagnostics here; do not turn generic summary strings such as
      // "0 failed" into a second failure event.
      const deterministicMapped = parseTextEvidence({
        text,
        metadata,
        source: "test-runner",
        stage,
        ecosystem: task.ecosystem ?? null,
        sourceLabel: task.label ?? task.id ?? "test-runner",
      }).filter((item) => item.matchedRepositoryFile);
      items.push(...deterministicMapped.map((item) => ({
        ...item,
        mappingRole: "source",
        mappingConfidence: "high",
        mappingMethod: "deterministic-output-parser",
        repairCandidate: true,
      })));

      // One execution outcome is one diagnostic event. If Gemini mapped that
      // event to a repository location, keep the outcome explanation as
      // supporting context on the mapped event instead of adding a second
      // standalone TestFailure card. This prevents double-counting while
      // preserving the full explanation for repair/research evidence.
      const mapped = dynamicInterpretationEvidence(task, metadata, stage);
      if (mapped.length > 0) {
        const outcomeSummary = normaliseMessage(interpretation.reason || "");
        items.push(...mapped.map((item, index) => ({
          ...item,
          outcomeSummary: index === 0 && outcomeSummary && outcomeSummary !== item.message
            ? outcomeSummary
            : null,
          repairCandidate: item.mappingRole === "source",
          observedFailureSite: item.mappingRole === "test",
        })));
      } else {
        items.push(...dynamicInterpretationSummaryEvidence(task, stage));
      }
      continue;
    }

    // Compatibility-only fallback for historical records created before the
    // dynamic execution interpreter existed. New dynamic runs do not use this
    // parser as their authoritative classification path.
    items.push(...parseTextEvidence({
      text,
      metadata,
      source: "test-runner",
      stage,
      ecosystem: task.ecosystem ?? null,
      sourceLabel: task.label ?? task.id ?? "test-runner",
    }));
  }
  return items;
}

function summarise(evidence, { logFileCount = 0 } = {}) {
  const byStage = {};
  const byType = {};
  const events = new Map();
  let matchedFileCount = 0;

  for (const item of evidence) {
    const eventKey = item.eventId ?? item.id;
    const existing = events.get(eventKey) ?? {
      stage: item.stage ?? "unknown",
      type: item.errorType ?? "RuntimeError",
      matched: false,
    };
    if (item.matchedRepositoryFile) {
      matchedFileCount += 1;
      existing.matched = true;
    }
    events.set(eventKey, existing);
  }

  for (const event of events.values()) {
    byStage[event.stage] = (byStage[event.stage] ?? 0) + 1;
    byType[event.type] = (byType[event.type] ?? 0) + 1;
  }

  const unmatchedEventCount = [...events.values()].filter((event) => !event.matched).length;
  return {
    evidenceCount: events.size,
    correlationCount: evidence.length,
    matchedFileCount,
    unmatchedFileCount: unmatchedEventCount,
    repositoryLogFileCount: logFileCount,
    byStage,
    byType,
  };
}

export async function getRepositoryRuntimeEvidence({ repositoryId, analysisId = null, metadata = null }) {
  const resolvedMetadata = metadata ?? await getRepositoryMetadata(repositoryId);
  const logResult = await readRepositoryLogEvidence({ repositoryId, metadata: resolvedMetadata });
  let tests = null;
  if (analysisId) {
    try {
      tests = await getRepositoryTestVerification({ repositoryId, analysisId });
    } catch {
      tests = null;
    }
  }

  const evidence = [
    ...logResult.evidence,
    ...testEvidence(tests?.baseline, resolvedMetadata, "baseline"),
    ...testEvidence(tests?.postRepair, resolvedMetadata, "post-repair"),
  ];

  const unique = new Map();
  for (const item of evidence) {
    const key = [item.source, item.stage, item.filePath, item.line, item.column, item.errorType, item.message].join("|");
    if (!unique.has(key)) unique.set(key, item);
  }
  const items = [...unique.values()].slice(0, MAX_EVIDENCE_ITEMS);

  return {
    schemaVersion: "1.0",
    repositoryId,
    analysisId,
    generatedAt: new Date().toISOString(),
    summary: summarise(items, { logFileCount: logResult.logFileCount }),
    items,
  };
}

export function selectRuntimeEvidenceForFile(runtimeEvidence, filePath, { limit = 12 } = {}) {
  const target = portable(filePath).toLowerCase();
  const items = Array.isArray(runtimeEvidence?.items) ? runtimeEvidence.items : [];
  const exact = items.filter((item) => portable(item.filePath).toLowerCase() === target);
  const general = items
    .filter((item) => !item.filePath && ["test-runner", "static-validation"].includes(item.source))
    .slice(0, 3);
  return [...exact, ...general].slice(0, limit);
}
