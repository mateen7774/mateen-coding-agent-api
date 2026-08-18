import path from "node:path";
import { randomUUID } from "node:crypto";
import multer from "multer";

import { storagePaths } from "../config/storagePaths.js";
import { AppError } from "../utils/AppError.js";

const MAX_REPOSITORY_SIZE_BYTES = 50 * 1024 * 1024;

const allowedMimeTypes = new Set([
  "application/zip",
  "application/x-zip-compressed",
  "application/octet-stream",
]);

const storage = multer.diskStorage({
  destination(req, file, callback) {
    callback(null, storagePaths.uploads);
  },

  filename(req, file, callback) {
    const repositoryId = randomUUID();

    req.repositoryId = repositoryId;

    callback(null, `${repositoryId}.zip`);
  },
});

function repositoryFileFilter(req, file, callback) {
  const extension = path.extname(file.originalname).toLowerCase();

  if (extension !== ".zip") {
    callback(
      new AppError(
        "Only ZIP repositories are allowed.",
        400,
        "INVALID_REPOSITORY_EXTENSION",
      ),
    );

    return;
  }

  if (!allowedMimeTypes.has(file.mimetype)) {
    callback(
      new AppError(
        `Unsupported ZIP MIME type: ${file.mimetype}`,
        400,
        "INVALID_REPOSITORY_MIME_TYPE",
      ),
    );

    return;
  }

  callback(null, true);
}

const uploadRepository = multer({
  storage,
  fileFilter: repositoryFileFilter,
  limits: {
    fileSize: MAX_REPOSITORY_SIZE_BYTES,
    files: 1,
  },
}).single("repository");

export function repositoryUploadMiddleware(req, res, next) {
  uploadRepository(req, res, (error) => {
    if (!error) {
      next();
      return;
    }

    if (error instanceof multer.MulterError) {
      if (error.code === "LIMIT_FILE_SIZE") {
        next(
          new AppError(
            "Repository ZIP must not exceed 50 MB.",
            413,
            "REPOSITORY_TOO_LARGE",
          ),
        );

        return;
      }

      if (error.code === "LIMIT_FILE_COUNT") {
        next(
          new AppError(
            "Only one repository can be uploaded.",
            400,
            "MULTIPLE_REPOSITORIES_NOT_ALLOWED",
          ),
        );

        return;
      }

      next(
        new AppError(
          error.message,
          400,
          error.code,
        ),
      );

      return;
    }

    next(error);
  });
}