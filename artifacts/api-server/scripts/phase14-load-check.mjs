const baseUrl = (process.env.PHASE14_API_URL ?? process.env.COSMIC_SMOKE_URL ?? "http://127.0.0.1:80").replace(/\/$/, "");
const concurrency = Number(process.env.PHASE14_LOAD_CONCURRENCY ?? 20);
const requestsPerWorker = Number(process.env.PHASE14_LOAD_REQUESTS ?? 10);

async function timedHealth() {
  const started = performance.now();
  const response = await fetch(`${baseUrl}/api/healthz`);
  const body = await response.json();
  return { status: response.status, durationMs: performance.now() - started, database: body.database, ready: body.status === "ok" };
}

async function main() {
  const started = performance.now();
  const results = [];
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, async () => {
    for (let index = 0; index < Math.max(1, requestsPerWorker); index += 1) results.push(await timedHealth());
  }));
  const durations = results.map((item) => item.durationMs).sort((a, b) => a - b);
  const percentile = (ratio) => durations[Math.min(durations.length - 1, Math.ceil(durations.length * ratio) - 1)];
  if (results.some((item) => item.status !== 200 || item.database !== "ok" || !item.ready)) {
    throw new Error(`Local load check observed unhealthy responses: ${JSON.stringify(results.filter((item) => item.status !== 200 || item.database !== "ok" || !item.ready).slice(0, 5))}`);
  }
  console.log(JSON.stringify({
    target: baseUrl,
    requests: results.length,
    concurrency,
    elapsedMs: Math.round(performance.now() - started),
    latencyMs: { p50: Math.round(percentile(0.5)), p95: Math.round(percentile(0.95)), max: Math.round(durations.at(-1)) },
    database: "ok",
  }));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});