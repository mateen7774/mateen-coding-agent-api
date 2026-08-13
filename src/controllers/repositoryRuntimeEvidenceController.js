import { getRepositoryRuntimeEvidence } from "../services/repositoryRuntimeEvidenceService.js";

export async function getRepositoryRuntimeEvidenceController(req, res, next) {
  try {
    const { repositoryId, analysisId } = req.params;
    const data = await getRepositoryRuntimeEvidence({ repositoryId, analysisId });
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
}
