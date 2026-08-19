import { env } from "../config/env.js";

export function getHealthStatus(req, res) {
  res.status(200).json({
    success: true,
    message: "AI Coding Agent API is running.",
    data: {
      status: "healthy",
      environment: env.nodeEnv,
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    },
  });
}