import test from "node:test";
import assert from "node:assert/strict";

import {
  validateGeneratedRepairSyntax,
} from "../src/services/repositoryGeneratedRepairValidationService.js";

test("shell repair validation is host-independent and defers objective syntax proof", async () => {
  const result = await validateGeneratedRepairSyntax({
    filePath: ".github/scripts/update.sh",
    content: "#!/usr/bin/env bash\nset -e\necho ready\n",
  });

  assert.equal(result.valid, true);
  assert.equal(result.validationMode, "host-independent-prewrite-safety");
  assert.equal(result.objectiveValidationDeferred, true);
  assert.notEqual(result.validator, "bash-n");
  assert.equal(result.runtime ?? null, null);
});

test("python repair validation does not require host Python", async () => {
  const result = await validateGeneratedRepairSyntax({
    filePath: "src/example.py",
    content: "def total(values):\n    return sum(values)\n",
  });

  assert.equal(result.valid, true);
  assert.equal(result.validationMode, "host-independent-prewrite-safety");
  assert.equal(result.objectiveValidationDeferred, true);
  assert.notEqual(result.validator, "python-ast");
  assert.equal(result.runtime ?? null, null);
});

test("generic structural safety still rejects malformed generated source without host tools", async () => {
  await assert.rejects(
    () => validateGeneratedRepairSyntax({
      filePath: "src/App.java",
      content: "public class App { public void run() { } }}",
    }),
    (error) => {
      assert.equal(error.code, "GEMINI_REPAIR_STRUCTURE_INVALID");
      assert.equal(error.details?.validator, "balanced-delimiters");
      return true;
    },
  );
});
