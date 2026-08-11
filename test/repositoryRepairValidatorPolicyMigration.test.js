import test from "node:test";
import assert from "node:assert/strict";

import {
  buildPreviousRepairFailureFeedback,
} from "../src/services/repositoryRepairValidationPolicyService.js";

test("legacy host-dependent syntax failures become stale validation evidence on retry", () => {
  const feedback = buildPreviousRepairFailureFeedback({
    code: "GEMINI_REPAIR_SYNTAX_INVALID",
    message: "legacy validation process failed",
    reasonCategory: "syntax-validation",
    validator: "legacy-validator",
    details: { parserMessage: "validator process unavailable" },
  });

  assert.equal(feedback.code, "PREVIOUS_VALIDATOR_RESULT_STALE");
  assert.equal(feedback.reasonCategory, "validator-policy-migration");
  assert.equal(feedback.validator, null);
  assert.equal(feedback.details?.stalePreviousValidation, true);
});

test("current host-independent syntax evidence remains actionable on retry", () => {
  const feedback = buildPreviousRepairFailureFeedback({
    code: "GEMINI_REPAIR_SYNTAX_INVALID",
    message: "parser rejected generated source",
    reasonCategory: "syntax-validation",
    validator: "in-process-parser",
    details: {
      validationMode: "host-independent-prewrite-safety",
      parserMessage: "unexpected token",
    },
  });

  assert.equal(feedback.code, "GEMINI_REPAIR_SYNTAX_INVALID");
  assert.equal(feedback.reasonCategory, "syntax-validation");
  assert.equal(feedback.validator, "in-process-parser");
});
