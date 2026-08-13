import { randomUUID } from "node:crypto";

import {
  deleteActiveRepositoryAnalysisJobSnapshot,
  loadActiveRepositoryAnalysisJobSnapshot,
  saveActiveRepositoryAnalysisJobSnapshot,
} from "./repositoryAnalysisActiveJobPersistenceService.js";

/*
 * =========================================================
 * REPOSITORY ANALYSIS JOB STORE
 * =========================================================
 *
 * Temporary in-memory store.
 *
 * Development / MSc prototype ke liye enough hai.
 *
 * Later production mein:
 * Redis / MongoDB use kiya ja sakta hai.
 */

const analysisJobs =
  new Map();


/*
 * Additive fallback: if the Node process restarts, recover the last active
 * job snapshot from disk. The existing Map remains the primary store.
 */
function getMutableRepositoryAnalysisJob(analysisId) {
  const liveJob =
    analysisJobs.get(analysisId);

  if (liveJob) {
    return liveJob;
  }

  const recovered =
    loadActiveRepositoryAnalysisJobSnapshot(analysisId);

  if (!recovered) {
    return null;
  }

  const recoveredJob = {
    ...recovered,
    _recoveredFromDisk: true,
  };

  analysisJobs.set(
    analysisId,
    recoveredJob,
  );

  return recoveredJob;
}


/*
 * =========================================================
 * JOB EXPIRY
 * =========================================================
 *
 * Completed/failed jobs forever memory mein
 * nahi rehne chahiye.
 */
const JOB_TTL_MS =
  60 * 60 * 1000; // 1 hour


function saveActiveSnapshotBestEffort(job) {
  try {
    saveActiveRepositoryAnalysisJobSnapshot(
      job,
    );
  } catch (error) {
    console.warn(
      "[Analysis Job Snapshot Warning]",
      error?.message ?? error,
    );
  }
}

function deleteActiveSnapshotBestEffort(analysisId) {
  try {
    deleteActiveRepositoryAnalysisJobSnapshot(
      analysisId,
    );
  } catch {
    // Optional recovery storage must never break the existing live flow.
  }
}


/*
 * =========================================================
 * CREATE ANALYSIS JOB
 * =========================================================
 */
export function createRepositoryAnalysisJob({
  repositoryId,
}) {
  const analysisId =
    randomUUID();

  const now =
    new Date().toISOString();

  const job = {
    analysisId,

    repositoryId,

    status:
      "queued",

    stage:
      "queued",

    progress:
      0,

    message:
      "Repository analysis queued.",

    /*
     * File progress
     */
    totalFiles:
      0,

    processedFiles:
      0,

    currentFile:
      null,

    /*
     * Results
     */
    result:
      null,

    /*
     * Error
     */
    error:
      null,

    createdAt:
      now,

    updatedAt:
      now,

    completedAt:
      null,
  };


  analysisJobs.set(
    analysisId,
    job,
  );

  saveActiveSnapshotBestEffort(
    job,
  );


  return {
    ...job,
  };
}


/*
 * =========================================================
 * GET JOB
 * =========================================================
 */
export function getRepositoryAnalysisJob(
  analysisId,
) {
  const job =
    getMutableRepositoryAnalysisJob(
      analysisId,
    );

  if (!job) {
    return null;
  }

  return {
    ...job,
  };
}


/*
 * =========================================================
 * UPDATE JOB
 * =========================================================
 */
export function updateRepositoryAnalysisJob(
  analysisId,
  updates,
) {
  const existingJob =
    getMutableRepositoryAnalysisJob(
      analysisId,
    );

  if (!existingJob) {
    return null;
  }


  const updatedJob = {
    ...existingJob,
    ...updates,

    updatedAt:
      new Date().toISOString(),
  };


  analysisJobs.set(
    analysisId,
    updatedJob,
  );

  saveActiveSnapshotBestEffort(
    updatedJob,
  );


  return {
    ...updatedJob,
  };
}


/*
 * =========================================================
 * UPDATE PROGRESS
 * =========================================================
 *
 * Is function ko repository-wide service
 * har important stage par call karegi.
 */
export function updateRepositoryAnalysisProgress(
  analysisId,
  {
    progress,
    stage,
    message,
    totalFiles,
    processedFiles,
    currentFile,
  },
) {
  const job =
    getMutableRepositoryAnalysisJob(
      analysisId,
    );

  if (!job) {
    return null;
  }


  /*
   * Progress always:
   *
   * 0 <= progress <= 100
   */
  const safeProgress =
    Math.max(
      0,
      Math.min(
        100,
        Math.round(
          Number(progress) ||
          0,
        ),
      ),
    );


  const updatedJob = {
    ...job,

    status:
      "processing",

    progress:
      safeProgress,

    stage:
      stage ??
      job.stage,

    message:
      message ??
      job.message,

    totalFiles:
      Number.isInteger(
        totalFiles,
      )
        ? totalFiles
        : job.totalFiles,

    processedFiles:
      Number.isInteger(
        processedFiles,
      )
        ? processedFiles
        : job.processedFiles,

    currentFile:
      currentFile !==
      undefined
        ? currentFile
        : job.currentFile,

    updatedAt:
      new Date().toISOString(),
  };


  analysisJobs.set(
    analysisId,
    updatedJob,
  );

  saveActiveSnapshotBestEffort(
    updatedJob,
  );


  return {
    ...updatedJob,
  };
}


/*
 * =========================================================
 * COMPLETE JOB
 * =========================================================
 */
export function completeRepositoryAnalysisJob(
  analysisId,
  result,
) {
  const job =
    getMutableRepositoryAnalysisJob(
      analysisId,
    );

  if (!job) {
    return null;
  }


  const completedAt =
    new Date().toISOString();


  const updatedJob = {
    ...job,

    status:
      "completed",

    stage:
      "completed",

    progress:
      100,

    message:
      "Repository analysis completed successfully.",

    processedFiles:
      job.totalFiles,

    currentFile:
      null,

    result,

    error:
      null,

    updatedAt:
      completedAt,

    completedAt,
  };


  analysisJobs.set(
    analysisId,
    updatedJob,
  );

  /* Completed result already has its existing durable persistence file. */
  deleteActiveSnapshotBestEffort(
    analysisId,
  );


  return {
    ...updatedJob,
  };
}


/*
 * =========================================================
 * FAIL JOB
 * =========================================================
 */
export function failRepositoryAnalysisJob(
  analysisId,
  error,
) {
  const job =
    getMutableRepositoryAnalysisJob(
      analysisId,
    );

  if (!job) {
    return null;
  }


  const completedAt =
    new Date().toISOString();


  const updatedJob = {
    ...job,

    status:
      "failed",

    stage:
      "failed",

    message:
      error?.message ??
      "Repository analysis failed.",

    currentFile:
      null,

    error: {
      code:
        error?.code ??
        "REPOSITORY_ANALYSIS_FAILED",

      message:
        error?.message ??
        "Repository analysis failed.",
    },

    updatedAt:
      completedAt,

    completedAt,
  };


  analysisJobs.set(
    analysisId,
    updatedJob,
  );

  saveActiveSnapshotBestEffort(
    updatedJob,
  );


  return {
    ...updatedJob,
  };
}


/*
 * =========================================================
 * DELETE JOB
 * =========================================================
 */
export function deleteRepositoryAnalysisJob(
  analysisId,
) {
  deleteActiveSnapshotBestEffort(
    analysisId,
  );

  return analysisJobs.delete(
    analysisId,
  );
}


/*
 * =========================================================
 * CLEAN OLD JOBS
 * =========================================================
 */
function cleanupExpiredJobs() {
  const now =
    Date.now();


  for (
    const [
      analysisId,
      job,
    ]
    of analysisJobs.entries()
  ) {
    const referenceDate =
      job.completedAt ??
      job.updatedAt ??
      job.createdAt;


    const referenceTime =
      new Date(
        referenceDate,
      ).getTime();


    if (
      Number.isNaN(
        referenceTime,
      )
    ) {
      continue;
    }


    if (
      now -
        referenceTime >
      JOB_TTL_MS
    ) {
      analysisJobs.delete(
        analysisId,
      );

      deleteActiveSnapshotBestEffort(
        analysisId,
      );
    }
  }
}


/*
 * Har 10 minute expired jobs cleanup.
 *
 * unref() ki wajah se ye timer
 * Node server ko shutdown se nahi rokega.
 */
const cleanupTimer =
  setInterval(
    cleanupExpiredJobs,
    10 * 60 * 1000,
  );


cleanupTimer.unref?.();