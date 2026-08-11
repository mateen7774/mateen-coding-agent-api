import test from "node:test";
import assert from "node:assert/strict";

import {
  maskHighConfidenceSecretsForRepair,
  restoreMaskedSecretsFromRepair,
} from "../src/services/repositoryRepairSecretMaskingService.js";

test("masks quoted hardcoded credentials and restores them exactly", () => {
  const source = [
    'const password = "super-secret-password";',
    'const token = process.env.ACCESS_TOKEN;',
  ].join("\n");

  const masked = maskHighConfidenceSecretsForRepair(source);

  assert.equal(masked.secrets.length, 1);
  assert.match(masked.maskedSource, /__AI_REPAIR_SECRET_0001__/);
  assert.match(masked.maskedSource, /process\.env\.ACCESS_TOKEN/);

  const restored = restoreMaskedSecretsFromRepair({
    repairedCode: masked.maskedSource,
    secrets: masked.secrets,
  });

  assert.equal(restored, source);
});

test("rejects a Gemini repair that drops a protected placeholder", () => {
  const source = 'const api_key = "abcdefghijklmnopqrstuvwxyz123456";';
  const masked = maskHighConfidenceSecretsForRepair(source);

  assert.throws(
    () =>
      restoreMaskedSecretsFromRepair({
        repairedCode: "const api_key = 'removed';",
        secrets: masked.secrets,
      }),
    (error) => error?.code === "GEMINI_REPAIR_SECRET_PLACEHOLDER_MISMATCH",
  );
});
