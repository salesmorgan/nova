import { describe, it, expect } from "vitest";
import {
  MediaEngine,
  MediaCache,
  WorkerJobBackend,
  createRawImageEngine,
  RAW_IMAGE_WORKER_CODE,
} from "@nova/media";
import type { JobBackend, MediaJob, MediaOutput } from "@nova/media";
import { CancellationError, CancellationTokenSource } from "@nova/core";

class FakeBackend implements JobBackend {
  public readonly name = "fake";
  public calls = 0;
  public active = 0;
  public maxActive = 0;
  public closed = false;

  constructor(
    public maxConcurrency = 4,
    private readonly delayMs = 10
  ) {}

  run(job: MediaJob): Promise<MediaOutput> {
    this.calls++;
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    return new Promise<MediaOutput>((resolve) => {
      setTimeout(() => {
        this.active--;
        resolve({ bytes: new Uint8Array([job.kind.length, this.active]), format: "fake" });
      }, this.delayMs);
    });
  }

  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
}

function rgba(width: number, height: number, pick: (x: number, y: number) => [number, number, number, number]): Uint8Array {
  const bytes = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pick(x, y);
      const i = (y * width + x) * 4;
      bytes[i] = r;
      bytes[i + 1] = g;
      bytes[i + 2] = b;
      bytes[i + 3] = a;
    }
  }
  return bytes;
}

describe("MediaCache: keys", () => {
  it("is order-independent over params and sensitive to input", () => {
    const a = MediaCache.key("image.downscale", { w: 4, h: 4 }, new Uint8Array([1, 2, 3]));
    const b = MediaCache.key("image.downscale", { h: 4, w: 4 }, new Uint8Array([1, 2, 3]));
    const c = MediaCache.key("image.downscale", { w: 4, h: 4 }, new Uint8Array([1, 2, 4]));
    const d = MediaCache.key("image.other", { w: 4, h: 4 }, new Uint8Array([1, 2, 3]));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).not.toBe(d);
  });
});

describe("MediaEngine: caching", () => {
  it("serves an identical job from cache without re-running the backend", async () => {
    const backend = new FakeBackend();
    const engine = new MediaEngine({ backend });
    try {
      const job: MediaJob = { kind: "image.x", input: new Uint8Array([9, 9, 9]), params: { q: 80 } };
      const first = await engine.run(job);
      const second = await engine.run({ ...job, input: new Uint8Array([9, 9, 9]) });
      expect(backend.calls).toBe(1);
      expect(second).toEqual(first);
      expect(engine.stats.cacheHits).toBe(1);
      expect(engine.stats.cacheEntries).toBe(1);
    } finally {
      await engine.close();
    }
  });

  it("treats different params as distinct jobs", async () => {
    const backend = new FakeBackend();
    const engine = new MediaEngine({ backend });
    try {
      const input = new Uint8Array([1, 1]);
      await engine.run({ kind: "image.x", input, params: { q: 80 } });
      await engine.run({ kind: "image.x", input, params: { q: 60 } });
      expect(backend.calls).toBe(2);
    } finally {
      await engine.close();
    }
  });
});

describe("MediaEngine: governor", () => {
  it("never exceeds maxConcurrentJobs", async () => {
    const backend = new FakeBackend(8, 20);
    const engine = new MediaEngine({ backend, maxConcurrentJobs: 1 });
    try {
      await Promise.all([0, 1, 2].map((i) => engine.run({ kind: "k", input: new Uint8Array([i]), params: { i } })));
      expect(backend.maxActive).toBe(1);
      expect(engine.stats.completed).toBe(3);
    } finally {
      await engine.close();
    }
  });

  it("admits a lone oversized job instead of deadlocking", async () => {
    const backend = new FakeBackend();
    const engine = new MediaEngine({ backend, maxConcurrentJobs: 2, maxInFlightBytes: 10 });
    try {
      const out = await engine.run({ kind: "k", input: new Uint8Array(100) });
      expect(out.format).toBe("fake");
    } finally {
      await engine.close();
    }
  });

  it("runs queued oversized jobs serially without deadlocking", async () => {
    const backend = new FakeBackend();
    const engine = new MediaEngine({ backend, maxConcurrentJobs: 1, maxInFlightBytes: 10 });
    try {
      const outputs = await Promise.all([
        engine.run({ kind: "k", input: new Uint8Array(100), params: { i: 0 } }),
        engine.run({ kind: "k", input: new Uint8Array(100), params: { i: 1 } }),
      ]);
      expect(outputs).toHaveLength(2);
      expect(backend.maxActive).toBe(1);
      expect(engine.stats.completed).toBe(2);
    } finally {
      await engine.close();
    }
  });
});

describe("MediaEngine: lifecycle & cancellation", () => {
  it("rejects runs after close and closes the backend", async () => {
    const backend = new FakeBackend();
    const engine = new MediaEngine({ backend });
    await engine.close();
    expect(backend.closed).toBe(true);
    await expect(engine.run({ kind: "k", input: new Uint8Array([1]) })).rejects.toThrow(/closed/);
  });

  it("rejects an already-cancelled job without using the backend", async () => {
    const backend = new FakeBackend();
    const engine = new MediaEngine({ backend });
    try {
      const source = new CancellationTokenSource();
      source.cancel();
      await expect(engine.run({ kind: "k", input: new Uint8Array([1]), token: source.token })).rejects.toBeInstanceOf(
        CancellationError
      );
      expect(backend.calls).toBe(0);
    } finally {
      await engine.close();
    }
  });

  it("cancels a job while it waits for a governor slot", async () => {
    const backend = new FakeBackend(1, 40);
    const engine = new MediaEngine({ backend, maxConcurrentJobs: 1 });
    try {
      const running = engine.run({ kind: "k", input: new Uint8Array([1]) });
      const source = new CancellationTokenSource();
      const waiting = engine.run({ kind: "k", input: new Uint8Array([2]), token: source.token });
      expect(engine.stats.queued).toBe(1);
      source.cancel();
      await expect(waiting).rejects.toBeInstanceOf(CancellationError);
      await running;
    } finally {
      await engine.close();
    }
  });
});

describe("MediaEngine: worker backend (codec-free raw RGBA)", () => {
  it("downscales RGBA by a box factor and forwards progress", async () => {
    const engine = createRawImageEngine();
    try {
      const input = rgba(4, 4, (x, y) => {
        if (x < 2 && y < 2) return [255, 0, 0, 255];
        if (x >= 2 && y < 2) return [0, 255, 0, 255];
        if (x < 2 && y >= 2) return [0, 0, 255, 255];
        return [255, 255, 255, 255];
      });
      const progress: number[] = [];
      const out = await engine.run({
        kind: "image.downscale",
        input,
        params: { width: 4, height: 4, factor: 2 },
        onProgress: (u) => progress.push(u.progress),
      });
      expect(out.format).toBe("rgba");
      expect(out.width).toBe(2);
      expect(out.height).toBe(2);
      expect(Array.from(out.bytes)).toEqual([
        255, 0, 0, 255,
        0, 255, 0, 255,
        0, 0, 255, 255,
        255, 255, 255, 255,
      ]);
      expect(progress).toEqual([0.5]);
    } finally {
      await engine.close();
    }
  });

  it("propagates an unsupported-kind failure from the worker", async () => {
    const backend = new WorkerJobBackend({ workerCode: RAW_IMAGE_WORKER_CODE });
    const engine = new MediaEngine({ backend });
    try {
      await expect(engine.run({ kind: "video.mux", input: new Uint8Array([0]) })).rejects.toThrow(
        /Unsupported media kind/
      );
      expect(engine.stats.failed).toBe(1);
    } finally {
      await engine.close();
    }
  });
});
