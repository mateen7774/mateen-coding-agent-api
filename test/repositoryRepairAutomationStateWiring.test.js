import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

function read(relativePath) {
  return fs.readFileSync(path.resolve(here, relativePath), "utf8");
}

test("repair automation recovery state is exposed through the repository API", () => {
  const service = read("../src/services/repositoryRepairAccuracyEvaluationService.js");
  const controller = read("../src/controllers/repositoryRepairAccuracyMetricsController.js");
  const routes = read("../src/routes/repositoryRoutes.js");

  assert.match(service, /export async function getRepositoryRepairAutomationState/);
  assert.match(service, /needsVerification/);
  assert.match(service, /latestRepairAt/);
  assert.match(service, /verificationInProgress/);
  assert.match(controller, /getRepositoryRepairAutomationStateController/);
  assert.match(routes, /metrics\/repair-accuracy\/automation-state/);
});
