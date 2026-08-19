import {
  buildBenchmarkGroundTruthDraft,
  evaluateBenchmark,
  getBenchmarkGroundTruth,
  importEmbeddedBenchmarkGroundTruth,
  saveBenchmarkGroundTruth,
} from "../services/repositoryBenchmarkEvaluationService.js";

export async function saveBenchmarkGroundTruthController(req, res, next) {
  try {
    const { repositoryId, analysisId } = req.params;
    const data = await saveBenchmarkGroundTruth({ repositoryId, analysisId, payload: req.body });
    res.status(200).json({ success: true, message: "Benchmark ground truth saved.", data });
  } catch (error) {
    next(error);
  }
}

export async function getBenchmarkGroundTruthController(req, res, next) {
  try {
    const { repositoryId, analysisId } = req.params;
    const data = await getBenchmarkGroundTruth({ repositoryId, analysisId });
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
}


export async function importEmbeddedBenchmarkGroundTruthController(req, res, next) {
  try {
    const { repositoryId, analysisId } = req.params;
    const data = await importEmbeddedBenchmarkGroundTruth({ repositoryId, analysisId });
    res.status(200).json({
      success: true,
      message: `Embedded benchmark ground truth loaded (${data.knownIssues.length} known issues).`,
      data,
    });
  } catch (error) {
    next(error);
  }
}


export async function buildBenchmarkGroundTruthDraftController(req, res, next) {
  try {
    const { repositoryId, analysisId } = req.params;
    const data = await buildBenchmarkGroundTruthDraft({ repositoryId, analysisId });
    res.status(200).json({
      success: true,
      message: `Created a review draft from ${data.knownIssues.length} AI finding(s). Independently review it before research use.`,
      data,
    });
  } catch (error) {
    next(error);
  }
}

export async function evaluateBenchmarkController(req, res, next) {
  try {
    const { repositoryId, analysisId } = req.params;
    const data = await evaluateBenchmark({ repositoryId, analysisId });
    res.status(200).json({
      success: true,
      message: data.evaluationMode === "objective-only"
        ? "Objective repository evaluation completed. Precision/Recall/F1 are unavailable without independent ground truth."
        : "Ground-truth benchmark evaluation completed.",
      data,
    });
  } catch (error) {
    next(error);
  }
}
