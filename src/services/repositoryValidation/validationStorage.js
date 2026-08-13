import path from "node:path";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";

import { createTestError, validateIdentifier } from "./validationPolicy.js";

const TEST_ROOT = path.resolve(process.cwd(), "storage", "analysis", "test-verification");

export function recordPath(repositoryId, analysisId) {
  const safeRepositoryId = validateIdentifier(repositoryId, "Repository ID");
  const safeAnalysisId = validateIdentifier(analysisId, "Analysis ID");
  return path.join(TEST_ROOT, safeRepositoryId, `${safeAnalysisId}.json`);
}

export async function atomicWriteJson(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  try {
    await rename(temporaryPath, filePath);
  } catch (error) {
    if (error?.code === "EEXIST" || error?.code === "EPERM") {
      await rm(filePath, { force: true });
      await rename(temporaryPath, filePath);
      return;
    }
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

export async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function safeResolveInside(root, relative = ".") {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, relative);
  if (resolved !== resolvedRoot && !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw createTestError(
      "Test working directory escaped the repository workspace.",
      400,
      "REPOSITORY_TEST_PATH_UNSAFE",
    );
  }
  return resolved;
}

export async function readValidationRecord(repositoryId, analysisId) {
  try {
    return JSON.parse(await readFile(recordPath(repositoryId, analysisId), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}
