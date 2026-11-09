import { Router, type IRouter } from "express";
import { HealthCheckResponse } from "@workspace/api-zod";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { getRuntimeMetrics } from "../lib/runtime-metrics";

const router: IRouter = Router();

router.get("/healthz", async (_req, res) => {
  let database: "ok" | "unavailable" = "ok";
  try {
    await db.execute(sql`select 1`);
  } catch {
    database = "unavailable";
  }
  const status = database === "ok" ? "ok" : "degraded";
  const data = HealthCheckResponse.parse({ status, database, metrics: getRuntimeMetrics() });
  res.status(database === "ok" ? 200 : 503).json(data);
});

export default router;
