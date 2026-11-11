/**
 * @nova/metrics - the Nova metrics engine.
 *
 * Produces the flat, named `MetricEntry[]` snapshots the dev server serves at
 * `GET /__nova_api/metrics` (the F-66 observability surface). Every entry is
 * one `{ name, value, unit?, timestamp }` record so a consumer can forward
 * them to any TSDB/metrics backend without a special schema.
 */

// ---------------------------------------------------------------------------
// Metric types
// ---------------------------------------------------------------------------

/** Collected metric entry. */
export interface MetricEntry {
  /** Metric name. */
  name: string;
  /** Metric value. */
  value: number | string;
  /** Metric unit. */
  unit?: string;
  /** Timestamp of collection. */
  timestamp: number;
}

/** Collected metrics. */
export interface Metrics {
  /** Collected metric entries. */
  entries: MetricEntry[];
  /** Collection timestamp. */
  timestamp: number;
}

/** The live sources a server metrics snapshot is built from. */
export interface ServerMetricsSources {
  /** The kernel/web-engine version that serves the page. */
  version?: string;
  /** How long the server has been up, in milliseconds. */
  uptimeMs: number;
  /** HTTP requests served since startup. */
  requests: number;
  /** Studio API operations served since startup. */
  apiOps: number;
  /** Live-reload SSE refreshes since startup. */
  sseRefreshes: number;
  /** Server errors since startup. */
  errors: number;
  /** The first error's summary, when one happened. */
  lastError?: string;
  /** The project pipeline scheduler stats, when the server runs one. */
  pipeline?: {
    mode: string;
    running: number;
    queued: number;
    completed: number;
    failed: number;
    /** Duration of the last finished job in milliseconds. */
    lastMs: number;
    workerCrashes: number;
  };
  /** The project's asset index counts, when an index is cheaply available. */
  assets?: { count: number; unused: number };
  /** The current diagnostic totals. */
  diagnostics?: { count: number };
}

/** The metric entry names the server snapshot uses (canonical, stable). */
export const ServerMetricNames = {
  version: "server.version",
  uptime: "server.uptime",
  requests: "server.requests",
  apiOps: "server.api_ops",
  sseRefreshes: "server.sse_refreshes",
  errors: "server.errors",
  lastError: "server.last_error",
  pipelineMode: "pipeline.mode",
  pipelineRunning: "pipeline.running",
  pipelineQueued: "pipeline.queued",
  pipelineCompleted: "pipeline.completed",
  pipelineFailed: "pipeline.failed",
  pipelineLastMs: "pipeline.last_ms",
  pipelineWorkerCrashes: "pipeline.worker_crashes",
  assetsCount: "assets.count",
  assetsUnused: "assets.unused",
  diagnosticsCount: "diagnostics.count",
} as const;

// ---------------------------------------------------------------------------
// Collection
// ---------------------------------------------------------------------------

/** Collects the server metrics snapshot from the live sources. */
export function collectServerMetrics(sources: ServerMetricsSources): Metrics {
  const entries: MetricEntry[] = [];
  const timestamp = getTimestamp();

  const push = (name: string, value: number | string, unit?: string) => {
    entries.push(unit === undefined ? { name, value, timestamp } : { name, value, unit, timestamp });
  };

  if (sources.version !== undefined) push(ServerMetricNames.version, sources.version);
  push(ServerMetricNames.uptime, Math.max(0, Math.round(sources.uptimeMs)), "ms");
  push(ServerMetricNames.requests, sources.requests, "count");
  push(ServerMetricNames.apiOps, sources.apiOps, "count");
  push(ServerMetricNames.sseRefreshes, sources.sseRefreshes, "count");
  push(ServerMetricNames.errors, sources.errors, "count");
  if (sources.lastError !== undefined) push(ServerMetricNames.lastError, sources.lastError);

  if (sources.pipeline !== undefined) {
    push(ServerMetricNames.pipelineMode, sources.pipeline.mode);
    push(ServerMetricNames.pipelineRunning, sources.pipeline.running, "jobs");
    push(ServerMetricNames.pipelineQueued, sources.pipeline.queued, "jobs");
    push(ServerMetricNames.pipelineCompleted, sources.pipeline.completed, "jobs");
    push(ServerMetricNames.pipelineFailed, sources.pipeline.failed, "jobs");
    push(ServerMetricNames.pipelineLastMs, Math.max(0, Math.round(sources.pipeline.lastMs * 100) / 100), "ms");
    push(ServerMetricNames.pipelineWorkerCrashes, sources.pipeline.workerCrashes, "count");
  }

  if (sources.assets !== undefined) {
    push(ServerMetricNames.assetsCount, sources.assets.count, "count");
    push(ServerMetricNames.assetsUnused, sources.assets.unused, "count");
  }

  if (sources.diagnostics !== undefined) {
    push(ServerMetricNames.diagnosticsCount, sources.diagnostics.count, "count");
  }

  return { entries, timestamp };
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

/** Formats a metric entry for JSON output. */
export function formatMetric(entry: MetricEntry): string {
  if (entry.unit) {
    return `"${entry.name}": "${entry.value} ${entry.unit}"`;
  }
  return `"${entry.name}": ${JSON.stringify(entry.value)}`;
}

/** Formats all metrics for JSON output. */
export function formatMetrics(metrics: Metrics): string {
  const entries = metrics.entries.map(formatMetric);
  return `{${entries.join(", ")}}`;
}

/** Returns the current timestamp. */
export function getTimestamp(): number {
  return Date.now();
}
