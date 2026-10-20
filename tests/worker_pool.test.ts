import { describe, it, expect } from "vitest";
import { WorkerPool, WorkerTimeoutError, CancellationError, CancellationTokenSource } from "@nova/core";

const WORKER_CODE = `
const { parentPort } = require("node:worker_threads");
parentPort.on("message", (msg) => {
  const { __novaJobId, request } = msg;
  if (request.crash) {
    throw new Error("worker boom");
  }
  if (request.fail) {
    parentPort.postMessage({ __novaType: "result", __novaJobId, ok: false, error: "nope" });
    return;
  }
  const send = () =>
    parentPort.postMessage({
      __novaType: "result",
      __novaJobId,
      ok: true,
      result: { doubled: request.n * 2 },
    });
  if (request.progress) {
    parentPort.postMessage({ __novaType: "progress", __novaJobId, progress: 0.5, message: "half" });
  }
  if (request.delayMs) {
    setTimeout(send, request.delayMs);
  } else {
    send();
  }
});
`;

function pool(options: Partial<ConstructorParameters<typeof WorkerPool>[0]> = {}): WorkerPool {
  return new WorkerPool({ workerCode: WORKER_CODE, ...options });
}

describe("WorkerPool: options", () => {
  it("requires exactly one worker source", () => {
    expect(() => new WorkerPool({})).toThrow(/requires either/);
    expect(() => new WorkerPool({ workerScript: "a.js", workerCode: "b" })).toThrow(/not both/);
  });

  it("rejects invalid dimensions", () => {
    expect(() => pool({ size: 0 })).toThrow(/size/);
    expect(() => pool({ maxQueue: -1 })).toThrow(/maxQueue/);
    expect(() => pool({ taskTimeoutMs: -5 })).toThrow(/taskTimeoutMs/);
  });
});

describe("WorkerPool: execution", () => {
  it("runs jobs and returns results, tracking stats", async () => {
    const p = pool();
    try {
      const a = await p.run<{ doubled: number }>({ n: 21 });
      const b = await p.run<{ doubled: number }>({ n: 2 });
      expect(a).toEqual({ doubled: 42 });
      expect(b).toEqual({ doubled: 4 });
      expect(p.stats.completed).toBe(2);
      expect(p.stats.failed).toBe(0);
      expect(p.stats.running).toBe(0);
    } finally {
      await p.destroy();
    }
  });

  it("forwards progress messages to the caller", async () => {
    const p = pool();
    try {
      const updates: number[] = [];
      const result = await p.run<{ doubled: number }>({ n: 3, progress: true }, {
        onProgress: (u) => updates.push(u.progress),
      });
      expect(result.doubled).toBe(6);
      expect(updates).toEqual([0.5]);
    } finally {
      await p.destroy();
    }
  });

  it("bounds concurrency to `size` and holds the rest in the queue", async () => {
    const p = pool({ size: 2 });
    try {
      const jobs = [
        p.run({ n: 1, delayMs: 40 }),
        p.run({ n: 2, delayMs: 40 }),
        p.run({ n: 3, delayMs: 40 }),
      ];
      expect(p.stats.running).toBe(2);
      expect(p.stats.queued).toBe(1);
      await Promise.all(jobs);
      expect(p.stats.completed).toBe(3);
      expect(p.stats.workers).toBe(2);
    } finally {
      await p.destroy();
    }
  });

  it("rejects when the queue capacity is exceeded", async () => {
    const p = pool({ size: 1, maxQueue: 1 });
    try {
      const running = p.run({ n: 1, delayMs: 40 });
      const queued = p.run({ n: 2, delayMs: 40 });
      await expect(p.run({ n: 3, delayMs: 40 })).rejects.toThrow(/queue capacity/);
      await Promise.all([running, queued]);
    } finally {
      await p.destroy();
    }
  });
});

describe("WorkerPool: failure handling", () => {
  it("propagates an application-level failure result", async () => {
    const p = pool();
    try {
      await expect(p.run({ fail: true })).rejects.toThrow("nope");
      expect(p.stats.failed).toBe(1);
    } finally {
      await p.destroy();
    }
  });

  it("rejects the job and recycles the worker when it crashes", async () => {
    const errors: Error[] = [];
    const crashing = new WorkerPool({ workerCode: WORKER_CODE, onWorkerError: (e) => errors.push(e) });
    try {
      await expect(crashing.run({ crash: true })).rejects.toThrow();
      expect(errors.length).toBeGreaterThanOrEqual(1);
      // Capacity is restored for the next job.
      const ok = await crashing.run<{ doubled: number }>({ n: 5 });
      expect(ok.doubled).toBe(10);
    } finally {
      await crashing.destroy();
    }
  });

  it("times out a slow job and recycles the worker", async () => {
    const p = pool();
    try {
      await expect(p.run({ n: 1, delayMs: 3000 }, { timeoutMs: 100 })).rejects.toBeInstanceOf(
        WorkerTimeoutError
      );
      expect(p.stats.timedOut).toBe(1);
      const ok = await p.run<{ doubled: number }>({ n: 6 });
      expect(ok.doubled).toBe(12);
    } finally {
      await p.destroy();
    }
  });
});

describe("WorkerPool: cancellation", () => {
  it("cancels a queued job without disturbing the running one", async () => {
    const p = pool({ size: 1 });
    try {
      const first = p.run<{ doubled: number }>({ n: 7, delayMs: 30 });
      const source = new CancellationTokenSource();
      const second = p.run({ n: 8, delayMs: 30 }, { token: source.token });
      source.cancel();
      await expect(second).rejects.toBeInstanceOf(CancellationError);
      expect((await first).doubled).toBe(14);
      expect(p.stats.cancelled).toBe(1);
    } finally {
      await p.destroy();
    }
  });

  it("kills an in-flight worker on cancellation and serves the next job", async () => {
    const p = pool({ size: 1 });
    try {
      const source = new CancellationTokenSource();
      const running = p.run({ n: 9, delayMs: 500 }, { token: source.token });
      expect(p.stats.running).toBe(1);
      source.cancel();
      await expect(running).rejects.toBeInstanceOf(CancellationError);
      expect(p.stats.cancelled).toBe(1);
      const ok = await p.run<{ doubled: number }>({ n: 10 });
      expect(ok.doubled).toBe(20);
    } finally {
      await p.destroy();
    }
  });

  it("rejects immediately when the token is already cancelled", async () => {
    const p = pool();
    try {
      const source = new CancellationTokenSource();
      source.cancel();
      await expect(p.run({ n: 1 }, { token: source.token })).rejects.toBeInstanceOf(CancellationError);
      expect(p.stats.workers).toBe(0);
    } finally {
      await p.destroy();
    }
  });
});

describe("WorkerPool: lifecycle", () => {
  it("whenIdle resolves once all jobs finish", async () => {
    const p = pool({ size: 2 });
    try {
      void p.run({ n: 1, delayMs: 20 });
      void p.run({ n: 2, delayMs: 20 });
      await p.whenIdle();
      expect(p.stats.queued).toBe(0);
      expect(p.stats.running).toBe(0);
    } finally {
      await p.destroy();
    }
  });

  it("destroy rejects outstanding jobs and terminates workers", async () => {
    const p = pool({ size: 1 });
    const settled = p.run({ n: 1, delayMs: 500 }).then(
      () => null,
      (error: Error) => error
    );
    await p.destroy();
    const outcome = await settled;
    expect(outcome).toBeInstanceOf(Error);
    expect(outcome?.message).toMatch(/destroyed/);
    expect(p.stats.workers).toBe(0);
    await expect(p.run({ n: 1 })).rejects.toThrow(/destroyed/);
  });
});
