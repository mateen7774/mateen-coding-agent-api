import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);

async function text(relativePath) {
  return readFile(new URL(relativePath, root), "utf8");
}

test("automatic technical evidence orchestration has an idempotent ensure route", async () => {
  const [service, controller, routes] = await Promise.all([
    text("src/services/repositoryRepairAccuracyEvaluationService.js"),
    text("src/controllers/repositoryRepairAccuracyMetricsController.js"),
    text("src/routes/repositoryRoutes.js"),
  ]);

  assert.match(service, /ensureRepositoryRepairAccuracyEvaluation/);
  assert.match(service, /action: "started"/);
  assert.match(service, /action: "resume"/);
  assert.match(service, /action: "already-complete"/);
  assert.match(controller, /ensureRepositoryRepairAccuracyEvaluationController/);
  assert.match(routes, /metrics\/repair-accuracy\/automation\/ensure/);
});
