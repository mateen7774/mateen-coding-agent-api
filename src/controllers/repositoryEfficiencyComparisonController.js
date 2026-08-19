import {
  startRepositoryEfficiencyComparison,
  getRepositoryEfficiencyComparisonStatus,
} from "../services/repositoryEfficiencyComparisonService.js";

export async function startRepositoryEfficiencyComparisonController(req, res, next) {
  try {
    const { repositoryId, analysisId } = req.params;
    const job = await startRepositoryEfficiencyComparison({ repositoryId, analysisId });
    return res.status(202).json({
      success: true,
      message: "Controlled baseline vs efficient comparison started.",
      data: job,
    });
  } catch (error) {
    next(error);
  }
}

export async function getRepositoryEfficiencyComparisonStatusController(req, res, next) {
  try {
    const { comparisonId } = req.params;
    const job = await getRepositoryEfficiencyComparisonStatus({ comparisonId });
    return res.status(200).json({
      success: true,
      message: "Efficiency comparison status retrieved successfully.",
      data: job,
    });
  } catch (error) {
    next(error);
  }
}
