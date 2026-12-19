import { pino } from "pino";
import { config } from "./config.js";

// JSON logs, one line per event, ready for CloudWatch / Loki / ELK.
export const logger = pino({
  level: config.logLevel,
  base: { app: "api-drift-detective", pid: process.pid },
  redact: ["req.headers.authorization", 'req.headers["x-api-key"]', "*.apiKey", "*.secretKey"],
  timestamp: pino.stdTimeFunctions.isoTime
});
