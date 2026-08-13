import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";

/*
 * Cross-platform persistence helper for small status/metadata files.
 *
 * Why this exists:
 * - Windows can transiently reject replace/rename with EPERM/EACCES/EBUSY
 *   when antivirus, indexing, polling or another writer briefly holds a file.
 * - Progress callbacks can arrive concurrently and race while replacing the
 *   same JSON status file.
 *
 * The helper therefore serialises writes per destination, retries transient
 * filesystem contention, and only falls back to a direct in-place write after
 * atomic replacement retries have been exhausted. The fallback is safe for
 * these status files because writes are still serialised within this process.
 */

const writeQueues = new Map();

const RETRYABLE_CODES = new Set([
  "EACCES",
  "EBUSY",
  "EEXIST",
  "ENOTEMPTY",
  "EPERM",
]);

const RETRY_DELAYS_MS = [0, 10, 25, 50, 100, 200, 400];

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function isRetryableFilesystemError(error) {
  return RETRYABLE_CODES.has(error?.code);
}

async function replaceWithRetries({ temporaryPath, filePath, content }) {
  let lastError = null;

  for (const delayMs of RETRY_DELAYS_MS) {
    if (delayMs > 0) {
      await sleep(delayMs);
    }

    try {
      await rename(temporaryPath, filePath);
      return;
    } catch (error) {
      lastError = error;

      if (!isRetryableFilesystemError(error)) {
        throw error;
      }
    }

    /*
     * Windows cannot always rename over an existing destination. Remove the
     * old snapshot and retry the atomic move. If the old file is temporarily
     * locked, the next loop iteration waits and tries again.
     */
    try {
      await rm(filePath, { force: true });
    } catch (error) {
      lastError = error;
      if (!isRetryableFilesystemError(error)) {
        throw error;
      }
      continue;
    }

    try {
      await rename(temporaryPath, filePath);
      return;
    } catch (error) {
      lastError = error;
      if (!isRetryableFilesystemError(error)) {
        throw error;
      }
    }
  }

  /*
   * Last-resort Windows-safe fallback. Avoid failing the whole repair merely
   * because atomic rename is temporarily unavailable. The per-file queue still
   * prevents two backend writes from interleaving in this process.
   */
  for (const delayMs of RETRY_DELAYS_MS.slice(1)) {
    try {
      await writeFile(filePath, content, "utf8");
      await rm(temporaryPath, { force: true }).catch(() => {});
      return;
    } catch (error) {
      lastError = error;
      if (!isRetryableFilesystemError(error)) {
        throw error;
      }
      await sleep(delayMs);
    }
  }

  throw lastError ?? new Error(`Unable to persist file: ${filePath}`);
}

async function performWrite({ filePath, content }) {
  await mkdir(path.dirname(filePath), { recursive: true });

  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, content, "utf8");

  try {
    await replaceWithRetries({ temporaryPath, filePath, content });
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function writeTextFileSafely(filePath, content) {
  const destination = path.resolve(filePath);
  const snapshot = String(content ?? "");

  const previous = writeQueues.get(destination) ?? Promise.resolve();
  const current = previous
    .catch(() => {})
    .then(() => performWrite({
      filePath: destination,
      content: snapshot,
    }));

  writeQueues.set(destination, current);

  try {
    await current;
  } finally {
    if (writeQueues.get(destination) === current) {
      writeQueues.delete(destination);
    }
  }
}

export async function writeJsonFileSafely(filePath, value) {
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  await writeTextFileSafely(filePath, payload);
}

export function getPendingPersistenceWriteCountForTesting() {
  return writeQueues.size;
}

export async function readJsonFileSafely(filePath, { attempts = 6 } = {}) {
  const destination = path.resolve(filePath);
  let lastError = null;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const content = await readFile(destination, "utf8");
      return JSON.parse(content);
    } catch (error) {
      lastError = error;

      const retryableRead =
        error instanceof SyntaxError ||
        isRetryableFilesystemError(error);

      if (!retryableRead || attempt >= attempts - 1) {
        throw error;
      }

      const delayMs = RETRY_DELAYS_MS[
        Math.min(attempt + 1, RETRY_DELAYS_MS.length - 1)
      ];
      await sleep(delayMs);
    }
  }

  throw lastError ?? new Error(`Unable to read JSON file: ${destination}`);
}
