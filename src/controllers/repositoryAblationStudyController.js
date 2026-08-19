import {
  getRepositoryAblationStudyStatus,
  startRepositoryAblationStudy,
} from "../services/repositoryAblationStudyService.js";

export async function startRepositoryAblationStudyController(req, res, next) {
  try {
    const { repositoryId, analysisId } = req.params;
    const repetitions = req.body?.repetitions ?? 3;
    const job = await startRepositoryAblationStudy({ repositoryId, analysisId, repetitions });
    return res.status(202).json({
      success: true,
      message: "Controlled ablation study started.",
      data: job,
    });
  } catch (error) {
    next(error);
  }
}

export async function getRepositoryAblationStudyStatusController(req, res, next) {
  try {
    const { studyId } = req.params;
    const job = await getRepositoryAblationStudyStatus({ studyId });
    return res.status(200).json({
      success: true,
      message: "Ablation study status retrieved successfully.",
      data: job,
    });
  } catch (error) {
    next(error);
  }
}
