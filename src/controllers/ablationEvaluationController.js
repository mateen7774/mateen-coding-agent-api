import {
  ablationStudiesToCsv,
  listAblationStudies,
  summariseAblationStudies,
} from "../services/repositoryAblationStudyService.js";

export async function listAblationStudiesController(req, res, next) {
  try {
    const ownerUserId = req.auth?.user?.id ?? null;
    const studies = await listAblationStudies({ ownerUserId });
    return res.status(200).json({ success: true, data: { studies } });
  } catch (error) {
    next(error);
  }
}

export async function getAblationStudySummaryController(req, res, next) {
  try {
    const ownerUserId = req.auth?.user?.id ?? null;
    const studies = await listAblationStudies({ ownerUserId });
    return res.status(200).json({
      success: true,
      data: { summary: summariseAblationStudies(studies) },
    });
  } catch (error) {
    next(error);
  }
}

export async function downloadAblationStudiesCsvController(req, res, next) {
  try {
    const ownerUserId = req.auth?.user?.id ?? null;
    const studies = await listAblationStudies({ ownerUserId });
    const csv = ablationStudiesToCsv(studies);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="ai-coding-agent-ablation-studies.csv"');
    return res.status(200).send(csv);
  } catch (error) {
    next(error);
  }
}
