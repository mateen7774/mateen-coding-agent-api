import {
  evaluationExperimentsToCsv,
  listRepositoryEvaluationExperiments,
  summariseEvaluationExperiments,
} from "../services/repositoryEvaluationDatasetService.js";

export async function listRepositoryEvaluationExperimentsController(
  req,
  res,
  next,
) {
  try {
    const records = await listRepositoryEvaluationExperiments({
      ownerUserId: req.auth?.user?.id ?? null,
    });

    return res.status(200).json({
      success: true,
      message: "Evaluation experiment records retrieved successfully.",
      data: {
        experimentCount: records.length,
        experiments: records,
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function getRepositoryEvaluationSummaryController(
  req,
  res,
  next,
) {
  try {
    const records = await listRepositoryEvaluationExperiments({
      ownerUserId: req.auth?.user?.id ?? null,
    });
    const summary = summariseEvaluationExperiments(records);

    return res.status(200).json({
      success: true,
      message: "Evaluation summary retrieved successfully.",
      data: summary,
    });
  } catch (error) {
    next(error);
  }
}

export async function downloadRepositoryEvaluationCsvController(
  req,
  res,
  next,
) {
  try {
    const records = await listRepositoryEvaluationExperiments({
      ownerUserId: req.auth?.user?.id ?? null,
    });
    const csv = evaluationExperimentsToCsv(records);

    const fileName = `ai-coding-agent-evaluation-${new Date()
      .toISOString()
      .slice(0, 10)}.csv`;

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${fileName}"`,
    );
    res.setHeader("Cache-Control", "no-store");

    return res.status(200).send(csv);
  } catch (error) {
    next(error);
  }
}
