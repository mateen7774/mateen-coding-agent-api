import {
  listEfficiencyComparisons,
  summariseEfficiencyComparisons,
  efficiencyComparisonsToCsv,
} from "../services/repositoryEfficiencyComparisonService.js";

export async function listEfficiencyComparisonsController(req, res, next) {
  try {
    const ownerUserId = req.auth?.user?.id ?? null;
    const comparisons = await listEfficiencyComparisons({ ownerUserId });
    return res.status(200).json({
      success: true,
      data: { comparisons },
    });
  } catch (error) {
    next(error);
  }
}

export async function getEfficiencyComparisonSummaryController(req, res, next) {
  try {
    const ownerUserId = req.auth?.user?.id ?? null;
    const comparisons = await listEfficiencyComparisons({ ownerUserId });
    return res.status(200).json({
      success: true,
      data: { summary: summariseEfficiencyComparisons(comparisons) },
    });
  } catch (error) {
    next(error);
  }
}

export async function downloadEfficiencyComparisonCsvController(req, res, next) {
  try {
    const ownerUserId = req.auth?.user?.id ?? null;
    const comparisons = await listEfficiencyComparisons({ ownerUserId });
    const csv = efficiencyComparisonsToCsv(comparisons);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="ai-coding-agent-efficiency-comparisons.csv"');
    return res.status(200).send(csv);
  } catch (error) {
    next(error);
  }
}
