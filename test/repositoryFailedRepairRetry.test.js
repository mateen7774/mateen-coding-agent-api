import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";

import {
  getLatestRepositoryGeminiRepairFailure,
} from "../src/services/repositoryGeminiRepairJobService.js";

test("failed repair retry lookup returns the newest persisted failure for the requested file", async () => {
  const repositoryId = `repo_${randomUUID().replace(/-/g, "")}`;
  const analysisId = `analysis_${randomUUID().replace(/-/g, "")}`;
  const root = path.resolve(
    process.cwd(),
    "storage",
    "analysis",
    "repair-jobs",
    repositoryId,
    analysisId,
  );

  await mkdir(root, { recursive: true });

  try {
    await writeFile(
      path.join(root, "older.json"),
      JSON.stringify({
        repositoryId,
        analysisId,
        repairJobId: "older",
        status: "completed",
        updatedAt: "2026-08-09T10:00:00.000Z",
        result: {
          failures: [
            {
              filePath: "src\\calc.js",
              code: "OLD_FAILURE",
              message: "Older failure",
            },
          ],
        },
      }),
      "utf8",
    );

    await writeFile(
      path.join(root, "newer.json"),
      JSON.stringify({
        repositoryId,
        analysisId,
        repairJobId: "newer",
        status: "completed",
        updatedAt: "2026-08-09T11:00:00.000Z",
        result: {
          failedRepairs: [
            {
              filePath: "src/calc.js",
              code: "NEW_FAILURE",
              message: "Newest failure",
              reasonCategory: "syntax-validation",
            },
          ],
        },
      }),
      "utf8",
    );

    const failure = await getLatestRepositoryGeminiRepairFailure({
      repositoryId,
      analysisId,
      filePath: "./src/calc.js",
    });

    assert.equal(failure?.code, "NEW_FAILURE");
    assert.equal(failure?.repairJobId, "newer");
    assert.equal(failure?.filePath, "src/calc.js");

    const missing = await getLatestRepositoryGeminiRepairFailure({
      repositoryId,
      analysisId,
      filePath: "src/not-failed.js",
    });

    assert.equal(missing, null);
  } finally {
    await rm(
      path.resolve(
        process.cwd(),
        "storage",
        "analysis",
        "repair-jobs",
        repositoryId,
      ),
      { recursive: true, force: true },
    );
  }
});
