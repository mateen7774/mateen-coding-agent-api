import {
  listRepositoryEvaluationExperiments,
  summariseEvaluationExperiments,
} from "../services/repositoryEvaluationDatasetService.js";
import {
  listBenchmarkEvaluations,
  summariseBenchmarkEvaluations,
} from "../services/repositoryBenchmarkEvaluationService.js";
import { isMongoPersistenceEnabled } from "../services/mongoPersistenceService.js";
import {
  listEfficiencyComparisons,
  summariseEfficiencyComparisons,
} from "../services/repositoryEfficiencyComparisonService.js";
import {
  listAblationStudies,
  summariseAblationStudies,
} from "../services/repositoryAblationStudyService.js";

/**
 * Single authenticated read model for the Dissertation Evaluation screen.
 *
 * The experiment/benchmark records are persisted by the backend. With
 * MONGODB_URI configured they are read from MongoDB; the legacy JSON store is
 * retained only as a backwards-compatible fallback for tests/local recovery.
 * The frontend never reconstructs dissertation metrics from browser state.
 */
export async function getDissertationEvaluationResultsController(req, res, next) {
  try {
    const ownerUserId = req.auth?.user?.id ?? null;
    const repositoryId = String(req.query?.repositoryId ?? "").trim() || null;
    const analysisId = String(req.query?.analysisId ?? "").trim() || null;

    const [experiments, benchmarks, efficiencyComparisons, ablationStudies] = await Promise.all([
      listRepositoryEvaluationExperiments({ ownerUserId }),
      listBenchmarkEvaluations({ ownerUserId }),
      listEfficiencyComparisons({ ownerUserId, repositoryId, analysisId }),
      listAblationStudies({ ownerUserId, repositoryId, analysisId }),
    ]);

    return res.status(200).json({
      success: true,
      message: "Persisted dissertation evaluation results retrieved successfully.",
      data: {
        source: "backend-persisted",
        persistenceMode: isMongoPersistenceEnabled() ? "mongodb" : "file-fallback",
        generatedAt: new Date().toISOString(),
        requestedBy: {
          userId: req.auth?.user?.id ?? null,
          email: req.auth?.user?.email ?? null,
        },
        scope: {
          repositoryId,
          analysisId,
          efficiencyComparisonScope:
            repositoryId || analysisId ? "current-analysis" : "all-user-comparisons",
          ablationScope:
            repositoryId || analysisId ? "current-analysis" : "all-user-ablation-studies",
        },
        evaluation: {
          experimentCount: experiments.length,
          summary: summariseEvaluationExperiments(experiments),
          experiments,
        },
        benchmark: {
          evaluationCount: benchmarks.length,
          summary: summariseBenchmarkEvaluations(benchmarks),
          evaluations: benchmarks,
        },
        efficiency: {
          comparisonCount: efficiencyComparisons.length,
          summary: summariseEfficiencyComparisons(efficiencyComparisons),
          comparisons: efficiencyComparisons,
        },
        ablation: {
          studyCount: ablationStudies.length,
          summary: summariseAblationStudies(ablationStudies),
          studies: ablationStudies,
        },
      },
    });
  } catch (error) {
    next(error);
  }
}
