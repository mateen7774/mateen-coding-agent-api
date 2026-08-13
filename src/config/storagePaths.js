import path from "node:path";
import { mkdir } from "node:fs/promises";

const projectRoot = process.cwd();
const storageRoot = path.join(projectRoot, "storage");

export const storagePaths = Object.freeze({
  root: storageRoot,

  uploads: path.join(
    storageRoot,
    "uploads",
  ),

  workspaces: path.join(
    storageRoot,
    "workspaces",
  ),

  metadata: path.join(
    storageRoot,
    "metadata",
  ),

  analysis: path.join(
    storageRoot,
    "analysis",
  ),

  outputs: path.join(
    storageRoot,
    "outputs",
  ),

  // Persistent account storage is intentionally separate from repository
  // workspaces, so the 3-hour repository cleanup never deletes users.
  auth: path.join(
    storageRoot,
    "auth",
  ),
});

export async function ensureStorageDirectories() {
  await Promise.all(
    Object.values(storagePaths).map(
      (directoryPath) =>
        mkdir(directoryPath, {
          recursive: true,
        }),
    ),
  );
}