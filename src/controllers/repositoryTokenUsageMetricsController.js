import {
  getRepositoryTokenUsageMetrics,
} from "../services/repositoryTokenUsageMetricsService.js";

export async function getRepositoryTokenUsageMetricsController(
  req,
  res,
  next,
) {
  try {
    const { repositoryId, analysisId } = req.params;

    const metrics = await getRepositoryTokenUsageMetrics({
      repositoryId,
      analysisId,
    });

    return res.status(200).json({
      success: true,
      message: "Repository token/computational usage metrics retrieved successfully.",
      data: metrics,
    });
  } catch (error) {
    next(error);
  }
}
