import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(
  path.resolve(here, "../src/services/repositoryWideAnalysisService.js"),
  "utf8",
);

test("runtime diagnostic analysis id is wired through repository file workers", () => {
  assert.match(
    source,
    /async function runAnalysisWorkers\(\{[\s\S]*?diagnosticAnalysisId\s*=\s*null,[\s\S]*?files,[\s\S]*?\}\)/,
  );
  assert.match(
    source,
    /runAnalysisWorkers\(\{[\s\S]*?analysisId,[\s\S]*?diagnosticAnalysisId,[\s\S]*?files,[\s\S]*?\}\)/,
  );
});
