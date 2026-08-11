import test from "node:test";
import assert from "node:assert/strict";
import { getDissertationEvaluationResultsController } from "../src/controllers/dissertationEvaluationController.js";

test("unified dissertation results are read from backend-persisted datasets", async () => {
  let statusCode = null;
  let payload = null;
  let forwardedError = null;
  const req = { auth: { user: { id: "test-user", email: "test@example.com" } } };
  const res = {
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return this; },
  };

  await getDissertationEvaluationResultsController(req, res, (error) => {
    forwardedError = error;
  });

  assert.equal(forwardedError, null);
  assert.equal(statusCode, 200);
  assert.equal(payload?.success, true);
  assert.equal(payload?.data?.source, "backend-persisted");
  assert.ok(Array.isArray(payload?.data?.evaluation?.experiments));
  assert.ok(Array.isArray(payload?.data?.benchmark?.evaluations));
  assert.equal(payload?.data?.requestedBy?.userId, "test-user");
});
