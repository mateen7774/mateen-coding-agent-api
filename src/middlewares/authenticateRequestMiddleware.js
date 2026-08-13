import { AppError } from "../utils/AppError.js";
import { verifyAuthToken } from "../services/authTokenService.js";
import { getAuthUserById } from "../services/authUserService.js";

export async function authenticateRequestMiddleware(req, res, next) {
  try {
    const authorization = String(req.get("authorization") || "").trim();
    const match = authorization.match(/^Bearer\s+(.+)$/i);
    if (!match) {
      throw new AppError(
        "Authentication token is required.",
        401,
        null,
        "AUTH_TOKEN_REQUIRED",
      );
    }

    const payload = verifyAuthToken(match[1]);
    const user = await getAuthUserById(payload.sub);
    if (!user) {
      throw new AppError(
        "The account for this token no longer exists.",
        401,
        null,
        "AUTH_USER_NOT_FOUND",
      );
    }

    req.auth = { token: match[1], payload, user };
    next();
  } catch (error) {
    next(error);
  }
}
