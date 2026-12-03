type RequestSample = {
  statusCode: number;
  durationMs: number;
  at: string;
};

const MAX_SAMPLES = 500;
const startedAt = Date.now();
let inFlight = 0;
let totalRequests = 0;
let failedRequests = 0;
let lastFailureAt: string | undefined;
const samples: RequestSample[] = [];
let deepworkWorkerHealthReader: (() => Record<string, unknown> | null) | null = null;

export function registerDeepWorkWorkerHealthReader(
  reader: (() => Record<string, unknown> | null) | null,
): void {
  deepworkWorkerHealthReader = reader;
}

export function beginRequest(): void {
  inFlight += 1;
}

export function recordRequest(statusCode: number, durationMs: number): void {
  inFlight = Math.max(0, inFlight - 1);
  totalRequests += 1;
  if (statusCode >= 500) {
    failedRequests += 1;
    lastFailureAt = new Date().toISOString();
  }
  samples.push({ statusCode, durationMs: Math.max(0, Math.round(durationMs)), at: new Date().toISOString() });
  if (samples.length > MAX_SAMPLES) samples.shift();
}

export function getRuntimeMetrics() {
  const durations = samples.map((sample) => sample.durationMs).sort((a, b) => a - b);
  const percentile = (ratio: number) => durations.length ? durations[Math.min(durations.length - 1, Math.ceil(durations.length * ratio) - 1)] : 0;
  let deepworkWorker: Record<string, unknown> | null = null;
  if (deepworkWorkerHealthReader) {
    try {
      deepworkWorker = deepworkWorkerHealthReader();
    } catch {
      deepworkWorker = null;
    }
  }
  return {
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    inFlight,
    requests: {
      total: totalRequests,
      failed: failedRequests,
      errorRate: totalRequests ? Number((failedRequests / totalRequests).toFixed(4)) : 0,
      sampleSize: durations.length,
      latencyMs: { p50: percentile(0.5), p95: percentile(0.95), max: durations.at(-1) ?? 0 },
    },
    process: {
      pid: process.pid,
      nodeVersion: process.version,
      heapUsedBytes: process.memoryUsage().heapUsed,
      rssBytes: process.memoryUsage().rss,
    },
    deepworkWorker,
    lastFailureAt: lastFailureAt ?? null,
  };
}