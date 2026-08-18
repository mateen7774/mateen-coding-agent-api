import {
  touchRepositoryActivity,
} from "../services/repositoryMetadataService.js";

/*
 * Refresh repository TTL on every repository-scoped API request.
 *
 * This middleware is intentionally best-effort:
 * - missing repository metadata is handled by the actual route
 * - cleanup bookkeeping must never hide the real API response
 */
export async function repositoryActivityMiddleware(
  req,
  res,
  next,
) {
  void res;

  try {
    const repositoryId =
      req.params?.repositoryId;

    if (repositoryId) {
      await touchRepositoryActivity(
        repositoryId,
      ).catch(() => false);
    }
  } finally {
    next();
  }
}
