import { describe, it, expect } from "vitest";
import {
  collectServerMetrics,
  ServerMetricNames,
  formatMetric,
  formatMetrics,
  type ServerMetricsSources,
} from "@nova/metrics";

describe("collectServerMetrics", () => {
  it("produces the canonical entry names for the full sources", () => {
    const sources: ServerMetricsSources = {
      version: "1.2.3",
      uptimeMs: 12345,
      requests: 10,
      apiOps: 4,
      sseRefreshes: 2,
      errors: 1,
      lastError: "boom",
      pipeline: {
        mode: "child",
        running: 1,
        queued: 2,
        completed: 7,
        failed: 1,
        lastMs: 12.678,
        workerCrashes: 0,
      },
      assets: { count: 3, unused: 1 },
      diagnostics: { count: 5 },
    };
    const snapshot = collectServerMetrics(sources);
    const byName = new Map(snapshot.entries.map((e) => [e.name, e]));

    expect(snapshot.timestamp).toBeCloseTo(Date.now(), -3);
    expect(snapshot.entries.every((e) => e.timestamp === snapshot.timestamp)).toBe(true);
    expect(snapshot.entries).toHaveLength(17);

    expect(byName.get(ServerMetricNames.version)?.value).toBe("1.2.3");
    expect(byName.get(ServerMetricNames.uptime)?.value).toBe(12345);
    expect(byName.get(ServerMetricNames.uptime)?.unit).toBe("ms");
    expect(byName.get(ServerMetricNames.requests)?.value).toBe(10);
    expect(byName.get(ServerMetricNames.requests)?.unit).toBe("count");
    expect(byName.get(ServerMetricNames.apiOps)?.value).toBe(4);
    expect(byName.get(ServerMetricNames.sseRefreshes)?.value).toBe(2);
    expect(byName.get(ServerMetricNames.errors)?.value).toBe(1);
    expect(byName.get(ServerMetricNames.lastError)?.value).toBe("boom");

    expect(byName.get(ServerMetricNames.pipelineMode)?.value).toBe("child");
    expect(byName.get(ServerMetricNames.pipelineRunning)?.value).toBe(1);
    expect(byName.get(ServerMetricNames.pipelineQueued)?.value).toBe(2);
    expect(byName.get(ServerMetricNames.pipelineCompleted)?.value).toBe(7);
    expect(byName.get(ServerMetricNames.pipelineFailed)?.value).toBe(1);
    expect(byName.get(ServerMetricNames.pipelineLastMs)?.value).toBe(12.68);
    expect(byName.get(ServerMetricNames.pipelineWorkerCrashes)?.value).toBe(0);

    expect(byName.get(ServerMetricNames.assetsCount)?.value).toBe(3);
    expect(byName.get(ServerMetricNames.assetsUnused)?.value).toBe(1);
    expect(byName.get(ServerMetricNames.diagnosticsCount)?.value).toBe(5);
  });

  it("omits the optional sections when the sources are minimal", () => {
    const snapshot = collectServerMetrics({ uptimeMs: 500, requests: 0, apiOps: 0, sseRefreshes: 0, errors: 0 });
    const names = snapshot.entries.map((e) => e.name);
    expect(names).toEqual([
      ServerMetricNames.uptime,
      ServerMetricNames.requests,
      ServerMetricNames.apiOps,
      ServerMetricNames.sseRefreshes,
      ServerMetricNames.errors,
    ]);
  });

  it("rounds negative uptimes to zero", () => {
    const snapshot = collectServerMetrics({ uptimeMs: -10, requests: 0, apiOps: 0, sseRefreshes: 0, errors: 0 });
    expect(snapshot.entries[0].value).toBe(0);
  });

  it("keeps two decimals of ms precision on the pipeline duration", () => {
    const snapshot = collectServerMetrics({
      uptimeMs: 0,
      requests: 0,
      apiOps: 0,
      sseRefreshes: 0,
      errors: 0,
      pipeline: { mode: "inline", running: 0, queued: 0, completed: 1, failed: 0, lastMs: 1.006, workerCrashes: 0 },
    });
    const byName = new Map(snapshot.entries.map((e) => [e.name, e]));
    expect(byName.get(ServerMetricNames.pipelineLastMs)?.value).toBe(1.01);
  });
});

describe("formatMetric / formatMetrics", () => {
  it("formats plain values as JSON", () => {
    expect(formatMetric({ name: "a", value: 1, timestamp: 0 })).toBe('"a": 1');
    expect(formatMetric({ name: "b", value: "hi", timestamp: 0 })).toBe('"b": "hi"');
  });

  it("formats values with the unit attached", () => {
    expect(formatMetric({ name: "u", value: 5, unit: "ms", timestamp: 0 })).toBe('"u": "5 ms"');
  });

  it("joins all entries into one JSON-ish object", () => {
    const snapshot = collectServerMetrics({ uptimeMs: 10, requests: 1, apiOps: 2, sseRefreshes: 3, errors: 0 });
    const formatted = formatMetrics(snapshot);
    expect(formatted.startsWith("{")).toBe(true);
    expect(formatted.endsWith("}")).toBe(true);
    expect(formatted).toContain('"server.uptime": "10 ms"');
    expect(formatted).toContain('"server.requests": "1 count"');
  });
});
