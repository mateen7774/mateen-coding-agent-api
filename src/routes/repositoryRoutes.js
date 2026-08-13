import { Router } from "express";

import { authenticateRequestMiddleware } from "../middlewares/authenticateRequestMiddleware.js";
import { repositoryOwnershipMiddleware } from "../middlewares/repositoryOwnershipMiddleware.js";
import {
  getRepositoryHistoryController,
  getRepositoryHistorySummaryController,
} from "../controllers/repositoryHistoryController.js";

import {
  analyseRepositoryWithGeminiController,
} from "../controllers/repositoryAnalysisController.js";

import { uploadRepositoryController } from "../controllers/repositoryUploadController.js";

import { previewRepositoryFileContextController } from "../controllers/repositoryFileContextController.js";

import { repositoryUploadMiddleware } from "../middlewares/repositoryUploadMiddleware.js";

import {
  repositoryActivityMiddleware,
} from "../middlewares/repositoryActivityMiddleware.js";

import { analyseDetailedRepositoryFileController } from "../controllers/geminiDetailedFileController.js";

import {
  analyseRepositoryFileSecurityController,
} from "../controllers/geminiSecurityFileController.js";

import {
  analyseCombinedRepositoryFileController,
} from "../controllers/combinedFileAnalysisController.js";

import {
  startRepositoryWideAnalysisController,
  getRepositoryWideAnalysisStatusController,
} from "../controllers/repositoryWideAnalysisController.js";


import {
  acceptSpecificRepositoryIssueController,
  acceptAllSafeRepositoryIssuesController,
} from "../controllers/repositoryIssueAcceptanceController.js";




import {
  applyGeminiIssueRepairController,
  repairRepositoryFileWithGeminiController,
  retryFailedRepositoryFileWithGeminiController,
  startRepositoryRepairAllWithGeminiController,
  getRepositoryRepairAllWithGeminiStatusController,
  runTargetedFileValidationController,
  repairRepositoryFileAgainWithGeminiController,
} from "../controllers/repositoryGeminiRepairController.js";


import {
  downloadRepairedRepositoryFileController,
  downloadRepairedRepositoryController,
} from "../controllers/repositoryRepairDownloadController.js";


import {
  getRepositoryAnalysisFileDetailController,
} from "../controllers/repositoryAnalysisDetailController.js";

import {
  getRepositoryExecutionTimeMetricsController,
} from "../controllers/repositoryExecutionMetricsController.js";

import {
  getRepositoryTokenUsageMetricsController,
} from "../controllers/repositoryTokenUsageMetricsController.js";

import {
  startRepositoryRepairAccuracyEvaluationController,
  getRepositoryRepairAccuracyEvaluationController,
  getRepositoryRepairAutomationStateController,
  ensureRepositoryRepairAccuracyEvaluationController,
} from "../controllers/repositoryRepairAccuracyMetricsController.js";

import {
  saveRepositoryIssueReviewDecisionController,
  getRepositoryIssueReviewDecisionsController,
} from "../controllers/repositoryIssueDecisionController.js";

import {
  getRepositoryTestsController,
  runRepositoryTestsController,
} from "../controllers/repositoryTestVerificationController.js";

import {
  getRepositoryDependencyPreparationController,
  prepareRepositoryDependenciesController,
} from "../controllers/repositoryDependencyPreparationController.js";

import {
  getRepositoryCapabilitiesController,
} from "../controllers/repositoryCapabilityController.js";

import {
  getRepositoryRuntimeEvidenceController,
} from "../controllers/repositoryRuntimeEvidenceController.js";

import {
  buildBenchmarkGroundTruthDraftController,
  evaluateBenchmarkController,
  getBenchmarkGroundTruthController,
  importEmbeddedBenchmarkGroundTruthController,
  saveBenchmarkGroundTruthController,
} from "../controllers/repositoryBenchmarkEvaluationController.js";

import {
  startRepositoryEfficiencyComparisonController,
  getRepositoryEfficiencyComparisonStatusController,
} from "../controllers/repositoryEfficiencyComparisonController.js";


const repositoryRouter = Router();

/*
 * The /app workspace is authenticated, therefore repository APIs are also
 * account-scoped. Authentication runs before multer so an unauthenticated
 * request never writes a ZIP to disk.
 */
repositoryRouter.use(authenticateRequestMiddleware);

/*
 * Durable repository history lives in MongoDB. These routes are declared
 * before /:repositoryId so the literal "history" segment is never treated
 * as a repository identifier.
 */
repositoryRouter.get("/history", getRepositoryHistoryController);
repositoryRouter.get("/history/summary", getRepositoryHistorySummaryController);

/*
 * Repository ZIP upload
 */
repositoryRouter.post(
  "/upload",
  repositoryUploadMiddleware,
  uploadRepositoryController,
);


/*
 * Refresh the 3-hour storage TTL for every repository-scoped request.
 * Upload has no :repositoryId parameter, so it remains above this middleware.
 */
repositoryRouter.use(
  "/:repositoryId",
  repositoryOwnershipMiddleware,
  repositoryActivityMiddleware,
);

/*
 * Single-file context preview
 */
repositoryRouter.get(
  "/:repositoryId/context/file",
  previewRepositoryFileContextController,
);

/*
 * Dynamic repository capability profile.
 * Detects project roots, languages, test runners and optional benchmark labels
 * without requiring the user to choose a stack.
 */
repositoryRouter.get(
  "/:repositoryId/capabilities",
  getRepositoryCapabilitiesController,
);

/*
 * Gemini engineering analysis
 */
repositoryRouter.post(
  "/:repositoryId/analyse/gemini",
  analyseRepositoryWithGeminiController,
);



repositoryRouter.post(
  "/:repositoryId/analyse/file",
  analyseDetailedRepositoryFileController,
);


repositoryRouter.post(
  "/:repositoryId/analyse/file/security",
  analyseRepositoryFileSecurityController,
);


repositoryRouter.post(
  "/:repositoryId/analyse/file/combined",
  analyseCombinedRepositoryFileController,
);


repositoryRouter.post(
  "/:repositoryId/analyse",
  startRepositoryWideAnalysisController,
);

/*
 * Additive compatibility alias.
 * Existing /:repositoryId/analyse remains unchanged.
 */
repositoryRouter.post(
  "/:repositoryId/start-analysis",
  startRepositoryWideAnalysisController,
);

repositoryRouter.get(
  "/:repositoryId/analyse/status/:analysisId",
  getRepositoryWideAnalysisStatusController,
);

/*
 * Research-only controlled efficiency comparison.
 * Normal analysis/repair flow is unchanged.
 */
repositoryRouter.post(
  "/:repositoryId/analyses/:analysisId/efficiency/compare",
  startRepositoryEfficiencyComparisonController,
);

repositoryRouter.get(
  "/:repositoryId/analyses/:analysisId/efficiency/status/:comparisonId",
  getRepositoryEfficiencyComparisonStatusController,
);


/*
 * Additive Accept / Reject review API.
 * These routes only store review decisions; they do not replace or remove
 * any of the existing accept/repair routes below.
 */
repositoryRouter.post(
  "/:repositoryId/analyses/:analysisId/issues/:issueId/decision",
  saveRepositoryIssueReviewDecisionController,
);

repositoryRouter.get(
  "/:repositoryId/analyses/:analysisId/decisions",
  getRepositoryIssueReviewDecisionsController,
);

repositoryRouter.post(
  "/:repositoryId/analyses/:analysisId/issues/:issueId/accept",
  acceptSpecificRepositoryIssueController,
);


repositoryRouter.post(
  "/:repositoryId/analyses/:analysisId/accept-all-safe",
  acceptAllSafeRepositoryIssuesController,
);


repositoryRouter.post(
  "/:repositoryId/analyses/:analysisId/issues/:issueId/repair",
  applyGeminiIssueRepairController,
);


repositoryRouter.get(
  "/:repositoryId/analyses/:analysisId/download/file",
  downloadRepairedRepositoryFileController,
);

/*
 * =========================================================
 * SAFE REPAIR — FIX THIS FILE
 * =========================================================
 *
 * POST
 *
 * /api/repositories/:repositoryId
 * /analyses/:analysisId
 * /repair/file
 *
 * Body:
 *
 * {
 *   "filePath": "src/components/UserSearch.js"
 * }
 */

repositoryRouter.post(
  "/:repositoryId/analyses/:analysisId/repair/file",
  repairRepositoryFileWithGeminiController,
);


/*
 * Repair every backend-verified safe issue in the repository.
 */


/*
 * Retry one file that has a persisted failed Repair-All attempt.
 */
repositoryRouter.post(
  "/:repositoryId/analyses/:analysisId/repair/retry-file",
  retryFailedRepositoryFileWithGeminiController,
);

repositoryRouter.post(
  "/:repositoryId/analyses/:analysisId/repair/targeted-test",
  runTargetedFileValidationController,
);

repositoryRouter.post(
  "/:repositoryId/analyses/:analysisId/repair/again",
  repairRepositoryFileAgainWithGeminiController,
);

repositoryRouter.post(
  "/:repositoryId/analyses/:analysisId/repair/all",
  startRepositoryRepairAllWithGeminiController,
);

repositoryRouter.get(
  "/:repositoryId/analyses/:analysisId/repair/all/status/:repairJobId",
  getRepositoryRepairAllWithGeminiStatusController,
);

/*
 * Download the whole repaired repository as a ZIP.
 */
repositoryRouter.get(
  "/:repositoryId/analyses/:analysisId/download",
  downloadRepairedRepositoryController,
);

/*
 * Separate file-details API for a dedicated frontend page.
 */
repositoryRouter.get(
  "/:repositoryId/analyses/:analysisId/files/detail",
  getRepositoryAnalysisFileDetailController,
);

/*
 * Dissertation/evaluation execution-time metrics.
 */
repositoryRouter.get(
  "/:repositoryId/analyses/:analysisId/metrics/execution-time",
  getRepositoryExecutionTimeMetricsController,
);

/*
 * Dissertation/evaluation token + computational usage metrics.
 */
repositoryRouter.get(
  "/:repositoryId/analyses/:analysisId/metrics/token-usage",
  getRepositoryTokenUsageMetricsController,
);


/*
 * Additive objective test verification for trusted benchmark repositories.
 * POST body: { stage: "baseline" | "post-repair" }
 */
repositoryRouter.post(
  "/:repositoryId/analyses/:analysisId/metrics/tests/run",
  runRepositoryTestsController,
);

repositoryRouter.get(
  "/:repositoryId/analyses/:analysisId/metrics/tests",
  getRepositoryTestsController,
);

/*
 * Additive compiler/runtime diagnostic evidence.
 * Combines uploaded *.log/stderr/stdout files with captured test/build output.
 */
repositoryRouter.get(
  "/:repositoryId/analyses/:analysisId/runtime-evidence",
  getRepositoryRuntimeEvidenceController,
);

/*
 * Additive automatic dependency preparation.
 * Baseline/post-repair test execution also prepares dependencies automatically
 * when REPOSITORY_DEPENDENCY_AUTO_PREPARE=true.
 */
repositoryRouter.post(
  "/:repositoryId/analyses/:analysisId/dependencies/prepare",
  prepareRepositoryDependenciesController,
);

repositoryRouter.get(
  "/:repositoryId/analyses/:analysisId/dependencies",
  getRepositoryDependencyPreparationController,
);

/*
 * Additive ground-truth benchmark evaluation.
 */
repositoryRouter.post(
  "/:repositoryId/analyses/:analysisId/benchmark/ground-truth",
  saveBenchmarkGroundTruthController,
);

repositoryRouter.get(
  "/:repositoryId/analyses/:analysisId/benchmark/ground-truth",
  getBenchmarkGroundTruthController,
);

repositoryRouter.post(
  "/:repositoryId/analyses/:analysisId/benchmark/ground-truth/import-embedded",
  importEmbeddedBenchmarkGroundTruthController,
);


repositoryRouter.post(
  "/:repositoryId/analyses/:analysisId/benchmark/ground-truth/draft-from-analysis",
  buildBenchmarkGroundTruthDraftController,
);

repositoryRouter.post(
  "/:repositoryId/analyses/:analysisId/benchmark/evaluate",
  evaluateBenchmarkController,
);


/*
 * Dissertation/evaluation repair-accuracy metrics.
 * Starts a fresh post-repair re-analysis and compares it with the original.
 */

repositoryRouter.get(
  "/:repositoryId/analyses/:analysisId/metrics/repair-accuracy/automation-state",
  getRepositoryRepairAutomationStateController,
);


repositoryRouter.post(
  "/:repositoryId/analyses/:analysisId/metrics/repair-accuracy/automation/ensure",
  ensureRepositoryRepairAccuracyEvaluationController,
);

repositoryRouter.post(
  "/:repositoryId/analyses/:analysisId/metrics/repair-accuracy/evaluate",
  startRepositoryRepairAccuracyEvaluationController,
);

repositoryRouter.get(
  "/:repositoryId/analyses/:analysisId/metrics/repair-accuracy/status/:evaluationId",
  getRepositoryRepairAccuracyEvaluationController,
);


export default repositoryRouter;