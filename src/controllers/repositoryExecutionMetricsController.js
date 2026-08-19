import {
  getRepositoryExecutionTimeMetrics,
} from "../services/repositoryExecutionTimeMetricsService.js";

export async function getRepositoryExecutionTimeMetricsController(
  req,
  res,
  next,
) {
  try {
    const { repositoryId, analysisId } = req.params;

    const metrics = await getRepositoryExecutionTimeMetrics({
      repositoryId,
      analysisId,
    });

    return res.status(200).json({
      success: true,
      message: "Repository execution-time metrics retrieved successfully.",
      data: metrics,
    });
  } catch (error) {
    next(error);
  }
}
