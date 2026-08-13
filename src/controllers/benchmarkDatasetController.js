import {
  benchmarkEvaluationsToCsv,
  listBenchmarkEvaluations,
  summariseBenchmarkEvaluations,
} from "../services/repositoryBenchmarkEvaluationService.js";

export async function listBenchmarkEvaluationsController(req, res, next) {
  try {
    const data = await listBenchmarkEvaluations({ ownerUserId: req.auth?.user?.id ?? null });
    res.status(200).json({ success: true, data });
  } catch (error) { next(error); }
}

export async function getBenchmarkSummaryController(req, res, next) {
  try {
    const records = await listBenchmarkEvaluations({ ownerUserId: req.auth?.user?.id ?? null });
    res.status(200).json({ success: true, data: summariseBenchmarkEvaluations(records) });
  } catch (error) { next(error); }
}

export async function downloadBenchmarkCsvController(req, res, next) {
  try {
    const records = await listBenchmarkEvaluations({ ownerUserId: req.auth?.user?.id ?? null });
    const csv = benchmarkEvaluationsToCsv(records);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="ai-coding-agent-ground-truth-benchmarks.csv"');
    res.status(200).send(csv);
  } catch (error) { next(error); }
}
