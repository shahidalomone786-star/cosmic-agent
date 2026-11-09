import pino from "pino";

if (!process.env.SESSION_SECRET) {
  process.env.SESSION_SECRET = "cosmic-agent-default-session-secret";
}
if (process.env.GEMINI_API_KEY && !process.env.GEMINI_API_KEY_1) {
  process.env.GEMINI_API_KEY_1 = process.env.GEMINI_API_KEY;
}

const isProduction = process.env.NODE_ENV === "production";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  redact: [
    "req.headers.authorization",
    "req.headers.cookie",
    "res.headers['set-cookie']",
  ],
  ...(isProduction
    ? {}
    : {
        transport: {
          target: "pino-pretty",
          options: { colorize: true },
        },
      }),
});
