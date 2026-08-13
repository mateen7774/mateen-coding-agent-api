function normaliseRepositoryPath(filePath) {
  return String(filePath ?? "").replaceAll("\\", "/").replace(/^\/+/, "");
}

function portableDirectory(filePath) {
  const portable = normaliseRepositoryPath(filePath);
  const index = portable.lastIndexOf("/");
  return index === -1 ? "." : portable.slice(0, index) || ".";
}

function pathDepth(value) {
  return value === "." ? 0 : value.split("/").filter(Boolean).length;
}

function createConfigurationDirectories(metadata) {
  const directories = new Set();
  for (const file of metadata?.scan?.analysisFiles ?? []) {
    if (String(file?.category ?? "").toLowerCase() !== "configuration") continue;
    directories.add(portableDirectory(file.path));
  }
  return [...directories].sort((a, b) => pathDepth(b) - pathDepth(a));
}

function getAnalysisLocalityKey(file, configurationDirectories) {
  const directory = portableDirectory(file.path);
  for (const candidate of configurationDirectories) {
    if (candidate === ".") continue;
    if (directory === candidate || directory.startsWith(`${candidate}/`)) return candidate;
  }
  const firstSegment = normaliseRepositoryPath(file.path).split("/").filter(Boolean)[0];
  return firstSegment ?? ".";
}

/*
 * Build API-efficiency units without dropping a single eligible file.
 * Locality is derived from repository structure/configuration metadata rather
 * than language/framework names, so this planner is ecosystem-agnostic.
 */
export function createRepositoryAnalysisUnits({
  files,
  metadata,
  batchingEnabled = true,
  maxFilesPerBatch = 8,
  maxBatchCharacters = 64_000,
  maxBatchFileBytes = 30_000,
}) {
  const safeFiles = Array.isArray(files) ? files : [];
  if (!batchingEnabled) {
    return safeFiles.map((file, index) => ({
      type: "single",
      files: [file],
      firstIndex: index,
    }));
  }

  const configurationDirectories = createConfigurationDirectories(metadata);
  const fileIndexes = new Map(safeFiles.map((file, index) => [file.path, index]));
  const buckets = new Map();
  const units = [];

  for (const file of safeFiles) {
    const sizeBytes = Number(file?.sizeBytes ?? 0);
    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > maxBatchFileBytes) {
      units.push({
        type: "single",
        files: [file],
        firstIndex: fileIndexes.get(file.path) ?? 0,
      });
      continue;
    }
    const key = getAnalysisLocalityKey(file, configurationDirectories);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(file);
  }

  for (const bucketFiles of buckets.values()) {
    let current = [];
    let characters = 0;
    const flush = () => {
      if (current.length === 0) return;
      units.push({
        type: current.length >= 2 ? "batch" : "single",
        files: current,
        firstIndex: Math.min(...current.map((file) => fileIndexes.get(file.path) ?? 0)),
      });
      current = [];
      characters = 0;
    };

    for (const file of bucketFiles) {
      const estimatedCharacters = Math.max(1, Number(file?.sizeBytes ?? 1));
      if (
        current.length >= maxFilesPerBatch ||
        (current.length > 0 && characters + estimatedCharacters > maxBatchCharacters)
      ) {
        flush();
      }
      current.push(file);
      characters += estimatedCharacters;
    }
    flush();
  }

  return units.sort((a, b) => a.firstIndex - b.firstIndex);
}

export const repositoryAnalysisBatchPlanningInternals = Object.freeze({
  normaliseRepositoryPath,
  portableDirectory,
  createConfigurationDirectories,
  getAnalysisLocalityKey,
});
