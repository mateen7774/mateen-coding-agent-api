import test from "node:test";
import assert from "node:assert/strict";

import {
  getAutomaticRepairEligibility,
} from "../src/services/repositoryRepairEligibilityService.js";

function makeIssue(overrides = {}) {
  return {
    filePath: "src/example.js",
    repairConflict: false,
    repairOriginalCode: "const value = oldValue;",
    replacementCode: "const value = newValue;",
    ...overrides,
  };
}

test("safe programming issue is eligible", () => {
  assert.deepEqual(
    getAutomaticRepairEligibility(
      makeIssue(),
    ),
    {
      safe: true,
      reason: null,
    },
  );
});

test("missing exact repair anchor is rejected", () => {
  assert.equal(
    getAutomaticRepairEligibility(
      makeIssue({
        repairOriginalCode: "",
      }),
    ).reason,
    "repair-original-code-missing",
  );
});

test("non-programming files are rejected", () => {
  assert.equal(
    getAutomaticRepairEligibility(
      makeIssue({
        filePath: "README.md",
      }),
    ).reason,
    "not-programming-source-file",
  );
});

test("redacted repair anchors are rejected", () => {
  assert.equal(
    getAutomaticRepairEligibility(
      makeIssue({
        repairOriginalCode:
          'const token = "[REDACTED]";',
      }),
    ).reason,
    "repair-source-redacted",
  );
});

test("repair conflicts are rejected", () => {
  assert.equal(
    getAutomaticRepairEligibility(
      makeIssue({
        repairConflict: true,
      }),
    ).reason,
    "repair-conflict",
  );
});
