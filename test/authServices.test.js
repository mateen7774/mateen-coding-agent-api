import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";

import { hashPassword, verifyPassword } from "../src/services/authPasswordService.js";
import { createAuthToken, verifyAuthToken, parseDurationSeconds } from "../src/services/authTokenService.js";
import { createAuthUser, authenticateAuthUser, getAuthUserById } from "../src/services/authUserService.js";

const TOKEN_OPTIONS = {
  secret: "test-secret-that-is-definitely-at-least-32-characters-long",
  expiresIn: "1h",
  issuer: "test-issuer",
  audience: "test-audience",
};

test("password hashing uses a salt and verifies correct passwords", async () => {
  const first = await hashPassword("CorrectHorse123!");
  const second = await hashPassword("CorrectHorse123!");
  assert.notEqual(first, second);
  assert.equal(await verifyPassword("CorrectHorse123!", first), true);
  assert.equal(await verifyPassword("wrong-password", first), false);
});

test("auth token can be created and verified", () => {
  const user = { id: "user-1", name: "Test User", email: "test@example.com" };
  const result = createAuthToken(user, TOKEN_OPTIONS);
  const payload = verifyAuthToken(result.token, TOKEN_OPTIONS);
  assert.equal(payload.sub, user.id);
  assert.equal(payload.email, user.email);
  assert.equal(result.expiresInSeconds, 3600);
  assert.equal(parseDurationSeconds("7d"), 604800);
});

test("file-backed auth store registers, authenticates and rejects duplicate email", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "coding-agent-auth-"));
  const filePath = path.join(directory, "users.json");
  try {
    const created = await createAuthUser({
      name: "Mateen Test",
      email: "Mateen@Example.com",
      password: "StrongPass123!",
    }, { filePath });

    assert.equal(created.email, "mateen@example.com");
    assert.equal("passwordHash" in created, false);

    const loggedIn = await authenticateAuthUser({
      email: "mateen@example.com",
      password: "StrongPass123!",
    }, { filePath });
    assert.equal(loggedIn.id, created.id);

    const byId = await getAuthUserById(created.id, { filePath });
    assert.equal(byId.email, created.email);

    await assert.rejects(
      createAuthUser({
        name: "Duplicate",
        email: "MATEEN@example.com",
        password: "StrongPass456!",
      }, { filePath }),
      (error) => error?.code === "AUTH_EMAIL_EXISTS" && error?.statusCode === 409,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
