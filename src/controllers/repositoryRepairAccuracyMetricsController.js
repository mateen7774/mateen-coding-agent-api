import {
  startRepositoryRepairAccuracyEvaluation,
  getRepositoryRepairAccuracyEvaluation,
  getRepositoryRepairAutomationState,
  ensureRepositoryRepairAccuracyEvaluation,
} from "../services/repositoryRepairAccuracyEvaluationService.js";

export async function startRepositoryRepairAccuracyEvaluationController(
  req,
  res,
  next,
) {
  try {
    const { repositoryId, analysisId } = req.params;

    const job = await startRepositoryRepairAccuracyEvaluation({
      repositoryId,
      analysisId,
    });

    return res.status(202).json({
      success: true,
      message:
        "Repair accuracy evaluation started. The repaired repository is being re-analysed for a before/after comparison.",
      data: job,
    });
  } catch (error) {
    next(error);
  }
}

export async function getRepositoryRepairAccuracyEvaluationController(
  req,
  res,
  next,
) {
  try {
    const { repositoryId, analysisId, evaluationId } = req.params;

    const job = await getRepositoryRepairAccuracyEvaluation({
      repositoryId,
      analysisId,
      evaluationId,
    });

    return res.status(200).json({
      success: job.status !== "failed",
      message: job.message,
      data: job,
    });
  } catch (error) {
    next(error);
  }
}


export async function getRepositoryRepairAutomationStateController(
  req,
  res,
  next,
) {
  try {
    const { repositoryId, analysisId } = req.params;
    const state = await getRepositoryRepairAutomationState({
      repositoryId,
      analysisId,
    });

    return res.status(200).json({
      success: true,
      message: state.needsVerification
        ? "A completed repair is waiting for automatic before/after verification."
        : state.verificationInProgress
          ? "Automatic before/after verification is already running."
          : state.hasAppliedRepairs
            ? "Repair verification is up to date."
            : "No applied repair is waiting for verification.",
      data: state,
    });
  } catch (error) {
    next(error);
  }
}


export async function ensureRepositoryRepairAccuracyEvaluationController(
  req,
  res,
  next,
) {
  try {
    const { repositoryId, analysisId } = req.params;
    const data = await ensureRepositoryRepairAccuracyEvaluation({ repositoryId, analysisId });

    return res.status(data.action === "started" ? 202 : 200).json({
      success: true,
      message: data.action === "started"
        ? "Automatic Before vs After Repair verification started."
        : data.action === "resume"
          ? "Automatic Before vs After Repair verification resumed."
          : data.action === "already-complete"
            ? "Automatic Before vs After Repair verification is already complete."
            : "No applied repair is waiting for automatic verification.",
      data,
    });
  } catch (error) {
    next(error);
  }
}
