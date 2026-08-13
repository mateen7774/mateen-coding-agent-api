import path from "node:path";
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";

import { storagePaths } from "../config/storagePaths.js";
import { getRepositoryMetadata } from "./repositoryMetadataService.js";

const SNAPSHOT_DIRNAME = "repair-snapshots";
const IGNORED_DIRECTORY_NAMES = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  ".ai-agent-venv",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".gradle",
  ".next",
  ".nuxt",
  ".dart_tool",
  ".pub-cache",
  ".swiftpm",
  ".build",
  "coverage",
  "dist",
  "target",
  "bin",
  "obj",
  "build",
]);

function createSnapshotError(message, code, details = null) {
  const error = new Error(message);
  error.code = code;
  error.details = details;
  return error;
}

function validateIdentifier(value, name) {
  const text = String(value ?? "").trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(text)) {
    throw createSnapshotError(`${name} is invalid.`, "REPAIR_BASELINE_SNAPSHOT_IDENTIFIER_INVALID");
  }
  return text;
}

async function assertDirectory(directoryPath, code) {
  try {
    const info = await stat(directoryPath);
    if (!info.isDirectory()) throw new Error("not-directory");
  } catch {
    throw createSnapshotError(
      "Repository workspace is unavailable for the pre-repair snapshot.",
      code,
      { directoryPath },
    );
  }
}

function shouldCopy(sourceRoot, sourcePath) {
  const relative = path.relative(sourceRoot, sourcePath);
  if (!relative || relative === ".") return true;
  const segments = relative.split(path.sep).filter(Boolean);
  return !segments.some((segment) => IGNORED_DIRECTORY_NAMES.has(segment));
}

function snapshotBase({ repositoryId, analysisId, repairJobId }) {
  return path.join(
    storagePaths.analysis,
    repositoryId,
    SNAPSHOT_DIRNAME,
    analysisId,
    repairJobId,
  );
}

/**
 * Capture the original repository state before Gemini is allowed to write.
 * Heavy/generated dependency folders are intentionally excluded so this
 * synchronous consent-boundary operation stays fast. The immutable source
 * copy is never used as the writable test workspace; baseline execution gets
 * its own background copy.
 */
export async function createRepositoryRepairBaselineSnapshot({
  repositoryId,
  analysisId,
  repairJobId,
}) {
  const safeRepositoryId = validateIdentifier(repositoryId, "Repository ID");
  const safeAnalysisId = validateIdentifier(analysisId, "Analysis ID");
  const safeRepairJobId = validateIdentifier(repairJobId, "Repair job ID");

  const metadata = await getRepositoryMetadata(safeRepositoryId);
  const sourceWorkspace = path.join(storagePaths.workspaces, safeRepositoryId);
  await assertDirectory(sourceWorkspace, "REPAIR_BASELINE_SNAPSHOT_SOURCE_NOT_FOUND");

  // One analysis has one canonical BEFORE state. Repeated Repair-All actions
  // must never replace it with an already-repaired workspace.
  const canonical = await findCanonicalRepositoryRepairBaselineSnapshot({
    repositoryId: safeRepositoryId,
    analysisId: safeAnalysisId,
  });
  if (canonical) {
    try {
      await assertDirectory(
        canonical.immutableWorkspace,
        "REPAIR_BASELINE_SNAPSHOT_IMMUTABLE_SOURCE_NOT_FOUND",
      );
      return { ...canonical, metadata, reused: true };
    } catch {
      // A stale/incomplete canonical entry is ignored; a new immutable source
      // snapshot is captured below before this repair can write.
    }
  }

  const basePath = snapshotBase({
    repositoryId: safeRepositoryId,
    analysisId: safeAnalysisId,
    repairJobId: safeRepairJobId,
  });
  const immutableWorkspace = path.join(basePath, "original");

  await rm(basePath, { recursive: true, force: true });
  await mkdir(basePath, { recursive: true });

  const started = Date.now();
  await cp(sourceWorkspace, immutableWorkspace, {
    recursive: true,
    force: true,
    errorOnExist: false,
    dereference: false,
    filter: (sourcePath) => shouldCopy(sourceWorkspace, sourcePath),
  });

  const projectRoot = metadata?.scan?.projectRoot && metadata.scan.projectRoot !== "."
    ? metadata.scan.projectRoot
    : ".";
  const immutableRepositoryRoot = path.resolve(immutableWorkspace, projectRoot);
  await assertDirectory(
    immutableRepositoryRoot,
    "REPAIR_BASELINE_SNAPSHOT_PROJECT_ROOT_NOT_FOUND",
  );

  const snapshot = {
    schemaVersion: "1.0",
    repositoryId: safeRepositoryId,
    analysisId: safeAnalysisId,
    repairJobId: safeRepairJobId,
    createdAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    sourceWorkspace,
    immutableWorkspace,
    immutableRepositoryRoot,
    projectRoot,
    ignoredGeneratedDirectories: [...IGNORED_DIRECTORY_NAMES],
  };

  await writeFile(
    path.join(basePath, "snapshot.json"),
    `${JSON.stringify(snapshot, null, 2)}\n`,
    "utf8",
  );

  return { ...snapshot, metadata };
}

/**
 * Produce a disposable writable copy for baseline dependency/test execution.
 * This happens in the background after repair has already started, while the
 * immutable pre-repair source snapshot remains untouched.
 */
export async function createRepositoryRepairBaselineExecutionWorkspace(snapshot) {
  const immutableWorkspace = path.resolve(String(snapshot?.immutableWorkspace ?? ""));
  await assertDirectory(
    immutableWorkspace,
    "REPAIR_BASELINE_SNAPSHOT_IMMUTABLE_SOURCE_NOT_FOUND",
  );

  const executionWorkspace = path.join(path.dirname(immutableWorkspace), "baseline-workspace");
  await rm(executionWorkspace, { recursive: true, force: true });
  await cp(immutableWorkspace, executionWorkspace, {
    recursive: true,
    force: true,
    errorOnExist: false,
    dereference: false,
  });

  const projectRoot = snapshot?.projectRoot && snapshot.projectRoot !== "."
    ? snapshot.projectRoot
    : ".";
  const repositoryRoot = path.resolve(executionWorkspace, projectRoot);
  await assertDirectory(
    repositoryRoot,
    "REPAIR_BASELINE_EXECUTION_PROJECT_ROOT_NOT_FOUND",
  );

  return {
    executionWorkspace,
    repositoryRoot,
  };
}

export async function cleanupRepositoryRepairBaselineExecutionWorkspace(snapshot) {
  const immutableWorkspace = path.resolve(String(snapshot?.immutableWorkspace ?? ""));
  if (!immutableWorkspace) return false;
  const executionWorkspace = path.join(path.dirname(immutableWorkspace), "baseline-workspace");
  await rm(executionWorkspace, { recursive: true, force: true });
  return true;
}

export async function readRepositoryRepairBaselineSnapshot({
  repositoryId,
  analysisId,
  repairJobId,
}) {
  const filePath = path.join(
    snapshotBase({
      repositoryId: validateIdentifier(repositoryId, "Repository ID"),
      analysisId: validateIdentifier(analysisId, "Analysis ID"),
      repairJobId: validateIdentifier(repairJobId, "Repair job ID"),
    }),
    "snapshot.json",
  );
  return JSON.parse(await readFile(filePath, "utf8"));
}


/**
 * Locate the canonical immutable pre-repair snapshot for an analysis. This is
 * intentionally repository/language agnostic: the earliest valid snapshot is retained as
 * the original consent-boundary state for that analysis. It lets AUTO Validation recover a baseline
 * after a slow background run or a process restart without ever rebuilding
 * the BEFORE state from repaired source code.
 */
export async function findCanonicalRepositoryRepairBaselineSnapshot({
  repositoryId,
  analysisId,
}) {
  const safeRepositoryId = validateIdentifier(repositoryId, "Repository ID");
  const safeAnalysisId = validateIdentifier(analysisId, "Analysis ID");
  const analysisSnapshotRoot = path.join(
    storagePaths.analysis,
    safeRepositoryId,
    SNAPSHOT_DIRNAME,
    safeAnalysisId,
  );

  let entries = [];
  try {
    entries = await readdir(analysisSnapshotRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }

  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const snapshot = JSON.parse(
        await readFile(path.join(analysisSnapshotRoot, entry.name, "snapshot.json"), "utf8"),
      );
      if (snapshot?.repositoryId !== safeRepositoryId || snapshot?.analysisId !== safeAnalysisId) continue;
      const createdAtMs = Date.parse(snapshot?.createdAt ?? "") || 0;
      candidates.push({ snapshot, createdAtMs });
    } catch {
      // Ignore incomplete/corrupt snapshot folders and continue to the next
      // persisted candidate. The immutable source is never guessed.
    }
  }

  candidates.sort((a, b) => a.createdAtMs - b.createdAtMs);
  const canonical = candidates[0]?.snapshot ?? null;
  if (!canonical) return null;

  return {
    ...canonical,
    metadata: await getRepositoryMetadata(safeRepositoryId),
  };
}
