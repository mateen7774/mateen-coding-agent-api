import {
  getRepositoryAnalysisFileDetail,
} from "../services/repositoryAnalysisDetailService.js";

export async function getRepositoryAnalysisFileDetailController(
  req,
  res,
  next,
) {
  try {
    const {
      repositoryId,
      analysisId,
    } = req.params;

    const {
      filePath,
    } = req.query;

    const result =
      await getRepositoryAnalysisFileDetail({
        repositoryId,
        analysisId,
        filePath,
      });

    return res
      .status(200)
      .json({
        success: true,
        data: result,
      });
  } catch (error) {
    next(error);
  }
}
