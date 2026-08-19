import {
  getRepositoryDependencyPreparation,
  prepareRepositoryDependencies,
} from "../services/repositoryDependencyPreparationService.js";

export async function getRepositoryDependencyPreparationController(req, res, next) {
  try {
    const { repositoryId, analysisId } = req.params;
    const result = await getRepositoryDependencyPreparation({ repositoryId, analysisId });
    res.status(200).json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
}

export async function prepareRepositoryDependenciesController(req, res, next) {
  try {
    const { repositoryId, analysisId } = req.params;
    const force = req.body?.force === true;
    const result = await prepareRepositoryDependencies({ repositoryId, analysisId, force, reason: "manual" });
    res.status(200).json({
      success: true,
      message: result.status === "ready"
        ? "Repository dependencies are ready."
        : result.status === "not-required"
          ? "No dependency preparation was required for this repository."
          : "Dependency preparation completed with warnings.",
      data: result,
    });
  } catch (error) {
    next(error);
  }
}
