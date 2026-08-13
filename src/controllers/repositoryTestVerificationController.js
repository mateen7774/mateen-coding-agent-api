import {
  getRepositoryTestVerification,
  runRepositoryTests,
} from "../services/repositoryTestVerificationService.js";
import {
  createFastValidationExecutionContext,
  withValidationExecutionContext,
} from "../services/repositoryValidation/validationExecutionContext.js";

export async function runRepositoryTestsController(req, res, next) {
  try {
    const { repositoryId, analysisId } = req.params;
    const stage = req.body?.stage;
    const result = await withValidationExecutionContext(
      createFastValidationExecutionContext({ stage: String(stage ?? "") }),
      () => runRepositoryTests({ repositoryId, analysisId, stage, allowObjectiveRefinement: false }),
    );
    res.status(200).json({
      success: true,
      message:
        stage === "baseline"
          ? "Baseline repository tests completed."
          : "Post-repair repository tests completed.",
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function getRepositoryTestsController(req, res, next) {
  try {
    const { repositoryId, analysisId } = req.params;
    const result = await getRepositoryTestVerification({ repositoryId, analysisId });
    res.status(200).json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
}
