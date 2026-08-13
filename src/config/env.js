const allowedEnvironments = new Set([
  "development",
  "test",
  "production",
]);

const nodeEnv = process.env.NODE_ENV ?? "development";

if (!allowedEnvironments.has(nodeEnv)) {
  throw new Error(
    `Invalid NODE_ENV: "${nodeEnv}". ` +
      "Allowed values are development, test, and production.",
  );
}

const port = Number.parseInt(process.env.PORT ?? "5000", 10);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error(
    `Invalid PORT: "${process.env.PORT}". ` +
      "PORT must be a number between 1 and 65535.",
  );
}

const clientUrl = process.env.CLIENT_URL?.trim();

if (!clientUrl) {
  throw new Error(
    "CLIENT_URL environment variable is required.",
  );
}

export const env = Object.freeze({
  nodeEnv,
  port,
  clientUrl,
  isDevelopment: nodeEnv === "development",
  isTest: nodeEnv === "test",
  isProduction: nodeEnv === "production",
});