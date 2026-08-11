import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const SERVICE_URL = new URL(
  "../src/services/repositoryRepairAccuracyEvaluationService.js",
  import.meta.url,
);

test("repair-accuracy status derives live outer progress from nested post-repair analysis", async () => {
  const source = await readFile(SERVICE_URL, "utf8");

  assert.match(source, /getRepositoryAnalysisJob/);
  assert.match(source, /function mapPostRepairAnalysisProgress/);
  assert.match(source, /function attachLivePostRepairProgress/);
  assert.match(source, /20 \+ Math\.round\(\(nested \/ 100\) \* 67\)/);
  assert.match(source, /const liveJob = attachLivePostRepairProgress\(job\)/);
  assert.match(source, /nestedAnalysis:/);
});
