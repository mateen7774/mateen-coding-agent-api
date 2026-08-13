import { Router } from "express";
import { authenticateRequestMiddleware } from "../middlewares/authenticateRequestMiddleware.js";
import { getDissertationEvaluationResultsController } from "../controllers/dissertationEvaluationController.js";

import {
  downloadRepositoryEvaluationCsvController,
  getRepositoryEvaluationSummaryController,
  listRepositoryEvaluationExperimentsController,
} from "../controllers/repositoryEvaluationDatasetController.js";


import {
  downloadBenchmarkCsvController,
  getBenchmarkSummaryController,
  listBenchmarkEvaluationsController,
} from "../controllers/benchmarkDatasetController.js";

import {
  downloadEfficiencyComparisonCsvController,
  getEfficiencyComparisonSummaryController,
  listEfficiencyComparisonsController,
} from "../controllers/efficiencyEvaluationController.js";

const evaluationRouter = Router();

/*
 * Dissertation/research results are private workspace data.  The legacy
 * endpoints are preserved, but every evaluation read/export now requires the
 * same valid JWT session as the protected /app workspace.
 */
evaluationRouter.use(authenticateRequestMiddleware);

evaluationRouter.get(
  "/results",
  getDissertationEvaluationResultsController,
);

evaluationRouter.get(
  "/experiments",
  listRepositoryEvaluationExperimentsController,
);

evaluationRouter.get(
  "/summary",
  getRepositoryEvaluationSummaryController,
);

evaluationRouter.get(
  "/export.csv",
  downloadRepositoryEvaluationCsvController,
);


evaluationRouter.get(
  "/benchmarks",
  listBenchmarkEvaluationsController,
);

evaluationRouter.get(
  "/benchmarks/summary",
  getBenchmarkSummaryController,
);

evaluationRouter.get(
  "/benchmarks/export.csv",
  downloadBenchmarkCsvController,
);


evaluationRouter.get(
  "/efficiency",
  listEfficiencyComparisonsController,
);

evaluationRouter.get(
  "/efficiency/summary",
  getEfficiencyComparisonSummaryController,
);

evaluationRouter.get(
  "/efficiency/export.csv",
  downloadEfficiencyComparisonCsvController,
);

export default evaluationRouter;
