import { getRepositoryCapabilities } from "../services/repositoryCapabilityService.js";

export async function getRepositoryCapabilitiesController(req, res, next) {
  try {
    const result = await getRepositoryCapabilities({ repositoryId: req.params.repositoryId });
    res.status(200).json({
      success: true,
      message: "Repository capabilities detected dynamically.",
      data: result,
    });
  } catch (error) {
    next(error);
  }
}
