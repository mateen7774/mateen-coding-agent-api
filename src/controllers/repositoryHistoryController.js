import {
  getRepositoryHistorySummaryForUser,
  listRepositoryHistoryForUser,
} from "../services/repositoryMetadataService.js";
import { isMongoPersistenceEnabled } from "../services/mongoPersistenceService.js";

export async function getRepositoryHistoryController(req, res, next) {
  try {
    const userId = req.auth.user.id;
    const limit = Number(req.query?.limit) || 100;
    const [repositories, summary] = await Promise.all([
      listRepositoryHistoryForUser(userId, { limit }),
      getRepositoryHistorySummaryForUser(userId),
    ]);

    res.status(200).json({
      success: true,
      message: "Repository history retrieved from MongoDB.",
      data: {
        source: isMongoPersistenceEnabled() ? "mongodb" : "file-fallback",
        summary,
        repositories,
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function getRepositoryHistorySummaryController(req, res, next) {
  try {
    const summary = await getRepositoryHistorySummaryForUser(req.auth.user.id);
    res.status(200).json({
      success: true,
      data: {
        source: isMongoPersistenceEnabled() ? "mongodb" : "file-fallback",
        ...summary,
      },
    });
  } catch (error) {
    next(error);
  }
}
