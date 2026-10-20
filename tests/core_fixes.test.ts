import { describe, it, expect, vi } from "vitest";
import { BoundedLRUCache, CoalescingTaskQueue, MemoryGovernor } from "@nova/core";

const MIB = 1024 * 1024;

describe("core fixes: BoundedLRUCache with an `undefined` key", () => {
  it("evicts correctly when the oldest key is `undefined` (no infinite loop)", () => {
    const cache = new BoundedLRUCache<string | undefined, number>(2, 1000);
    cache.set(undefined, 1);
    cache.set("a", 2);
    // The third insert must evict the oldest entry instead of spinning forever.
    cache.set("b", 3);
    expect(cache.size).toBe(2);
    expect(cache.get(undefined)).toBeUndefined();
    expect(cache.get("a")).toBe(2);
    expect(cache.get("b")).toBe(3);
  });
});

describe("core fixes: CoalescingTaskQueue notifies superseded callers", () => {
  it("fires onEvicted when a pending task is superseded by a newer revision", async () => {
    const evicted: Array<[string, number]> = [];
    const ran: number[] = [];
    const queue = new CoalescingTaskQueue({
      onEvicted: (key, revision) => evicted.push([key, revision]),
    });
    queue.submit("a", 1, async () => {
      ran.push(1);
    });
    queue.submit("a", 2, async () => {
      ran.push(2);
    });
    await queue.drain();
    expect(ran).toEqual([2]);
    expect(evicted).toEqual([["a", 1]]);
  });
});

describe("core fixes: MemoryGovernor de-escalates critical -> reduced", () => {
  it("relaxes to reduced before returning to normal", () => {
    let rss = 10 * MIB;
    const governor = new MemoryGovernor({
      reducedRssBytes: 80 * MIB,
      criticalRssBytes: 100 * MIB,
      recoveryRatio: 0.85,
      readMemory: () => ({ rss, freeSystem: 8 * 1024 * MIB }),
    });

    rss = 85 * MIB;
    expect(governor.sampleMemory()).toBe("reduced");
    rss = 120 * MIB;
    expect(governor.sampleMemory()).toBe("critical");

    // Between the thresholds: the mode must relax to "reduced", not stay critical.
    rss = 85 * MIB;
    expect(governor.sampleMemory()).toBe("reduced");

    // Below the recovery watermark: back to normal.
    rss = 60 * MIB;
    expect(governor.sampleMemory()).toBe("normal");
  });

  it("keeps reduced mode while memory is above the recovery watermark", () => {
    let rss = 10 * MIB;
    const governor = new MemoryGovernor({
      reducedRssBytes: 80 * MIB,
      criticalRssBytes: 100 * MIB,
      recoveryRatio: 0.85,
      readMemory: () => ({ rss, freeSystem: 8 * 1024 * MIB }),
    });
    rss = 120 * MIB;
    expect(governor.sampleMemory()).toBe("critical");
    // 85 MB is below the critical threshold: the critical signal has cleared,
    // so the mode relaxes to "reduced" (not straight to "normal").
    rss = 85 * MIB;
    expect(governor.sampleMemory()).toBe("reduced");
    // Below the reduced threshold but above the 80*0.85 = 68 MB watermark:
    // still "reduced" (hysteresis).
    rss = 70 * MIB;
    expect(governor.sampleMemory()).toBe("reduced");
    // Below the watermark: normal.
    rss = 60 * MIB;
    expect(governor.sampleMemory()).toBe("normal");
  });
});
