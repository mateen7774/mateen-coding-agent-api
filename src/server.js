import express from "express";
import cors from "cors";
import helmet from "helmet";

import { ensureStorageDirectories } from "./config/storagePaths.js";
import repositoryRouter from "./routes/repositoryRoutes.js";
import evaluationRouter from "./routes/evaluationRoutes.js";
import authRouter from "./routes/authRoutes.js";

import {
  startRepositoryStorageCleanup,
} from "./services/repositoryStorageCleanupService.js";
import {
  ensureMongoIndexes,
  isMongoPersistenceEnabled,
} from "./services/mongoPersistenceService.js";
import {
  migrateLegacyFilePersistenceToMongo,
} from "./services/legacyPersistenceMigrationService.js";


import aiRouter from "./routes/aiRoutes.js";



const app = express();

const PORT = Number(process.env.PORT) || 5000;

const CLIENT_ORIGINS = String(
  process.env.CLIENT_ORIGINS ??
  process.env.CLIENT_ORIGIN ??
  process.env.CLIENT_URL ??
  "http://localhost:5173",
)
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

app.disable("x-powered-by");

app.use(helmet());

app.use(
  cors({
    origin(origin, callback) {
      /*
       * Non-browser tools (Postman/curl) may not send Origin.
       */
      if (
        !origin ||
        CLIENT_ORIGINS.includes(origin)
      ) {
        callback(null, true);
        return;
      }

      const error =
        new Error(
          "This origin is not allowed by CORS.",
        );

      error.statusCode = 403;
      error.code =
        "CORS_ORIGIN_NOT_ALLOWED";

      callback(error);
    },
    credentials: true,
  }),
);

app.use(
  express.json({
    limit: "1mb",
  }),
);

app.use(
  express.urlencoded({
    extended: true,
    limit: "1mb",
  }),
);

/*
 * Health route
 */
app.get("/api/health", (req, res) => {
  res.status(200).json({
    success: true,
    message: "AI Coding Agent API is running.",
    persistence: {
      mode: isMongoPersistenceEnabled() ? "mongodb" : "file-fallback",
      databaseName: isMongoPersistenceEnabled()
        ? String(process.env.MONGODB_DB_NAME ?? "efficient_ai_coding_agent")
        : null,
    },
  });
});

/*
 * Additive compatibility health alias for older/newer frontend builds.
 * /api/health remains the canonical existing route.
 */
app.get("/health", (req, res) => {
  res.status(200).json({
    success: true,
    message: "AI Coding Agent API is running.",
    persistence: {
      mode: isMongoPersistenceEnabled() ? "mongodb" : "file-fallback",
      databaseName: isMongoPersistenceEnabled()
        ? String(process.env.MONGODB_DB_NAME ?? "efficient_ai_coding_agent")
        : null,
    },
  });
});

/*
 * Authentication routes. The /app workspace and repository APIs use the
 * same bearer session so repository history can be scoped to an account.
 */
app.use(
  "/api/auth",
  authRouter,
);

/*
 * Repository routes
 *
 * repositoryRoutes.js ke "/upload" ke saath combine hokar:
 * POST /api/repositories/upload
 */
app.use(
  "/api/repositories",
  repositoryRouter,
);

app.use(
  "/api/ai",
  aiRouter,
);

/*
 * Persistent MSc evaluation dataset APIs.
 * With MONGODB_URI configured, completed experiment/benchmark records live
 * in MongoDB and temporary repository cleanup never removes them.
 */
app.use(
  "/api/evaluation",
  evaluationRouter,
);

/*
 * Ye middleware routes ke baad hona chahiye.
 */
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: {
      code: "ROUTE_NOT_FOUND",
      message: `Route not found: ${req.method} ${req.originalUrl}`,
    },
  });
});

/*
 * Error handler hamesha sabse end mein.
 */
app.use((error, req, res, next) => {
  void req;
  void next;

  console.error("API error:", error);

  const statusCode = Number.isInteger(error.statusCode)
    ? error.statusCode
    : 500;

  res.status(statusCode).json({
    success: false,
    error: {
      code:
        error.code || "INTERNAL_SERVER_ERROR",
      message:
        error.message ||
        "An unexpected server error occurred.",
      details: error.details || null,
    },
  });
});

async function startServer() {
  await ensureStorageDirectories();

  let mongoStatus = { enabled: false };
  let migrationStatus = null;

  if (isMongoPersistenceEnabled()) {
    mongoStatus = await ensureMongoIndexes();
    migrationStatus = await migrateLegacyFilePersistenceToMongo();
  }

  startRepositoryStorageCleanup();

  app.listen(PORT, () => {
    console.log("========================================");
    console.log("Efficient AI Coding Agent API");
    console.log(`API: http://localhost:${PORT}`);
    console.log(
      `Health: GET http://localhost:${PORT}/api/health`,
    );
    console.log(
      `Upload: POST http://localhost:${PORT}/api/repositories/upload`,
    );
    console.log(
      `Persistence: ${mongoStatus.enabled ? `MongoDB (${mongoStatus.databaseName})` : "file fallback (MONGODB_URI not set)"}`,
    );
    if (migrationStatus?.enabled) {
      console.log(
        `Legacy persistence migration: ${JSON.stringify(migrationStatus.imported)}`,
      );
    }
    console.log("========================================");
  });
}

startServer().catch((error) => {
  console.error("Server startup failed:", error);
  process.exit(1);
});