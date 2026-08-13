import { ZodError } from "zod";
import { AppError } from "../utils/AppError.js";
import { registerAuthSchema, loginAuthSchema } from "../schemas/authSchemas.js";
import { createAuthUser, authenticateAuthUser } from "../services/authUserService.js";
import { createAuthToken, assertAuthTokenConfigured } from "../services/authTokenService.js";

function parseOrThrow(schema, payload) {
  try {
    return schema.parse(payload ?? {});
  } catch (error) {
    if (error instanceof ZodError) {
      throw new AppError(
        "Please correct the highlighted account details.",
        400,
        error.issues.map((issue) => ({
          field: issue.path.join("."),
          message: issue.message,
        })),
        "AUTH_VALIDATION_FAILED",
      );
    }
    throw error;
  }
}

function buildSession(user) {
  const tokenResult = createAuthToken(user);
  return {
    user,
    token: tokenResult.token,
    tokenType: "Bearer",
    expiresInSeconds: tokenResult.expiresInSeconds,
    expiresAt: tokenResult.expiresAt,
  };
}

export async function registerAuthController(req, res) {
  const input = parseOrThrow(registerAuthSchema, req.body);
  assertAuthTokenConfigured();
  const user = await createAuthUser(input);

  res.status(201).json({
    success: true,
    message: "Account created successfully.",
    data: buildSession(user),
  });
}

export async function loginAuthController(req, res) {
  const input = parseOrThrow(loginAuthSchema, req.body);
  assertAuthTokenConfigured();
  const user = await authenticateAuthUser(input);

  res.status(200).json({
    success: true,
    message: "Login successful.",
    data: buildSession(user),
  });
}

export async function getCurrentAuthUserController(req, res) {
  res.status(200).json({
    success: true,
    data: { user: req.auth.user },
  });
}

export async function logoutAuthController(req, res) {
  void req;
  res.status(200).json({
    success: true,
    message: "Logged out successfully. Remove the bearer token on the client.",
  });
}
