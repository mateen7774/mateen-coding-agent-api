import {
  createReadStream,
} from "node:fs";

import {
  getRepairedRepositoryFileDownload,
  getRepairedRepositoryDownload,
} from "../services/repositoryRepairDownloadService.js";


/*
 * =========================================================
 * DOWNLOAD ONE REPAIRED FILE
 * =========================================================
 *
 * GET
 *
 * /api/repositories/:repositoryId
 * /analyses/:analysisId
 * /download/file
 *
 * Query:
 *
 * ?filePath=.scripts/google_translate/utils.py
 */

export async function downloadRepairedRepositoryFileController(
  req,
  res,
  next,
) {
  try {
    const {
      repositoryId,
      analysisId,
    } =
      req.params;


    const {
      filePath,
    } =
      req.query;


    /*
     * =====================================================
     * BASIC VALIDATION
     * =====================================================
     */

    if (
      typeof repositoryId !== "string" ||
      !repositoryId.trim()
    ) {
      return res
        .status(400)
        .json({
          success: false,

          error: {
            code:
              "REPOSITORY_ID_REQUIRED",

            message:
              "Repository ID is required.",

            details:
              null,
          },
        });
    }


    if (
      typeof analysisId !== "string" ||
      !analysisId.trim()
    ) {
      return res
        .status(400)
        .json({
          success: false,

          error: {
            code:
              "ANALYSIS_ID_REQUIRED",

            message:
              "Analysis ID is required.",

            details:
              null,
          },
        });
    }


    if (
      typeof filePath !== "string" ||
      !filePath.trim()
    ) {
      return res
        .status(400)
        .json({
          success: false,

          error: {
            code:
              "FILE_PATH_REQUIRED",

            message:
              "filePath query parameter is required.",

            details:
              null,
          },
        });
    }


    /*
     * =====================================================
     * GET VERIFIED REPAIRED FILE
     * =====================================================
     */

    const download =
      await getRepairedRepositoryFileDownload({
        repositoryId:
          repositoryId.trim(),

        analysisId:
          analysisId.trim(),

        filePath:
          filePath.trim(),
      });


    /*
     * =====================================================
     * DEBUG
     * =====================================================
     *
     * Temporary useful log.
     *
     * Agar future mein path issue aaye to
     * actual resolved path terminal mein dikhega.
     */

    console.log(
      "[Repaired File Download]",
      {
        repositoryId:
          download.repositoryId,

        analysisId:
          download.analysisId,

        filePath:
          download.filePath,

        absolutePath:
          download.absolutePath,

        sizeBytes:
          download.sizeBytes,
      },
    );


    /*
     * =====================================================
     * DOWNLOAD HEADERS
     * =====================================================
     */

    res.status(200);


    res.setHeader(
      "Content-Type",
      download.contentType ||
        "application/octet-stream",
    );


    res.setHeader(
      "Content-Length",
      String(
        download.sizeBytes,
      ),
    );


    /*
     * ASCII fallback filename.
     */
    const safeFallbackName =
      download.downloadName
        .replace(
          /[^A-Za-z0-9._-]/g,
          "_",
        );


    /*
     * filename=
     *
     * +
     *
     * filename*=UTF-8''
     *
     * dono browser compatibility ke liye.
     */
    res.setHeader(
      "Content-Disposition",

      `attachment; filename="${safeFallbackName}"; filename*=UTF-8''${encodeURIComponent(
        download.downloadName,
      )}`,
    );


    res.setHeader(
      "X-Content-Type-Options",
      "nosniff",
    );


    res.setHeader(
      "Cache-Control",
      "private, no-store, max-age=0",
    );


    res.setHeader(
      "Pragma",
      "no-cache",
    );


    res.setHeader(
      "Expires",
      "0",
    );


    /*
     * =====================================================
     * CREATE DIRECT FILE STREAM
     * =====================================================
     *
     * res.download() intentionally use nahi kar rahe.
     *
     * Windows + Express send module ke path handling
     * issue ko avoid karne ke liye Node stream use hoga.
     */

    const fileStream =
      createReadStream(
        download.absolutePath,
      );


    /*
     * =====================================================
     * STREAM ERROR
     * =====================================================
     */

    fileStream.on(
      "error",
      (error) => {
        console.error(
          "[Repaired File Stream Error]",
          {
            repositoryId:
              download.repositoryId,

            analysisId:
              download.analysisId,

            filePath:
              download.filePath,

            absolutePath:
              download.absolutePath,

            code:
              error?.code,

            message:
              error?.message,
          },
        );


        /*
         * Agar response abhi start nahi hui.
         */
        if (
          !res.headersSent
        ) {
          return next(
            error,
          );
        }


        /*
         * Response already stream ho rahi thi.
         *
         * Connection terminate karna safest hai.
         */
        res.destroy(
          error,
        );
      },
    );


    /*
     * =====================================================
     * PIPE FILE TO BROWSER
     * =====================================================
     */

    fileStream.pipe(
      res,
    );


    /*
     * Important:
     *
     * Yahan return res.json() nahi karna.
     *
     * Actual binary/file response ja rahi hai.
     */

    return;
  } catch (error) {
    next(
      error,
    );
  }
}


/*
 * =========================================================
 * DOWNLOAD REPAIRED REPOSITORY ZIP
 * =========================================================
 *
 * GET
 * /api/repositories/:repositoryId/analyses/:analysisId/download
 */
export async function downloadRepairedRepositoryController(
  req,
  res,
  next,
) {
  try {
    const {
      repositoryId,
      analysisId,
    } = req.params;

    if (
      typeof repositoryId !== "string" ||
      !repositoryId.trim() ||
      typeof analysisId !== "string" ||
      !analysisId.trim()
    ) {
      return res
        .status(400)
        .json({
          success: false,
          error: {
            code:
              "REPOSITORY_DOWNLOAD_IDENTIFIERS_REQUIRED",
            message:
              "Repository ID and analysis ID are required.",
            details:
              null,
          },
        });
    }

    const download =
      await getRepairedRepositoryDownload({
        repositoryId:
          repositoryId.trim(),
        analysisId:
          analysisId.trim(),
      });

    const safeFallbackName =
      download.downloadName.replace(
        /[^A-Za-z0-9._-]/g,
        "_",
      );

    res.status(200);
    res.setHeader(
      "Content-Type",
      "application/zip",
    );
    res.setHeader(
      "Content-Length",
      String(download.sizeBytes),
    );
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${safeFallbackName}"; filename*=UTF-8''${encodeURIComponent(
        download.downloadName,
      )}`,
    );
    res.setHeader(
      "X-Content-Type-Options",
      "nosniff",
    );
    res.setHeader(
      "Cache-Control",
      "private, no-store, max-age=0",
    );
    res.setHeader(
      "Pragma",
      "no-cache",
    );
    res.setHeader(
      "Expires",
      "0",
    );

    const fileStream =
      createReadStream(
        download.absolutePath,
      );

    fileStream.on(
      "error",
      (error) => {
        if (!res.headersSent) {
          next(error);
          return;
        }

        res.destroy(error);
      },
    );

    fileStream.pipe(res);
    return;
  } catch (error) {
    next(error);
  }
}
