import test from "node:test";
import assert from "node:assert/strict";

import {
  validateGeneratedRepairSyntax,
} from "../src/services/repositoryGeneratedRepairValidationService.js";

test("CSS id selectors are not mistaken for hash comments", async () => {
  const content = `body {
  top: 15%;
  left: 40%;
  margin: 0 auto;
}

#equal_sign {
  width: 100%;
  border-radius: 15px;
}`;

  const result = await validateGeneratedRepairSyntax({
    filePath: "assets/calc_style.css",
    content,
  });

  assert.equal(result.valid, true);
  assert.equal(result.validator, "balanced-delimiters");
  assert.equal(result.validatorProfile, "css");
});

test("structural failures return language-aware line and column reasons", async () => {
  const content = `#equal_sign {
  width: 100%;
}}`;

  await assert.rejects(
    () =>
      validateGeneratedRepairSyntax({
        filePath: "assets/broken.css",
        content,
      }),
    (error) => {
      assert.equal(error.code, "GEMINI_REPAIR_STRUCTURE_INVALID");
      assert.match(error.message, /Generated css repair has an unexpected closing '\}'/);
      assert.equal(error.details?.language, "css");
      assert.equal(error.details?.validatorProfile, "css");
      assert.equal(error.details?.failureType, "unexpected-closing-delimiter");
      assert.equal(error.details?.line, 3);
      assert.equal(error.details?.column, 2);
      return true;
    },
  );
});

test("CSS hash colors and selectors remain valid under structural fallback", async () => {
  const content = `#calculator {
  color: #fff;
  background: #101010;
}

button:hover {
  border-color: #0af;
}`;

  const result = await validateGeneratedRepairSyntax({
    filePath: "styles/calculator.css",
    content,
  });

  assert.equal(result.valid, true);
  assert.equal(result.validatorProfile, "css");
});
