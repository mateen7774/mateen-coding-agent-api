import { assertRepositoryOwnedByUser } from "../services/repositoryMetadataService.js";

export async function repositoryOwnershipMiddleware(req, res, next) {
  void res;

  try {
    const repositoryId = req.params?.repositoryId;
    const ownerUserId = req.auth?.user?.id;

    if (repositoryId && ownerUserId) {
      await assertRepositoryOwnedByUser(repositoryId, ownerUserId);
    }

    next();
  } catch (error) {
    next(error);
  }
}
