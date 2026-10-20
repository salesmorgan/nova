import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MediaEngine, ProcessJobBackend, createFfmpegEngine, createFfmpegPlanner } from "@nova/media";
import type { MediaJob, ProcessPlanContext, ProcessPlanner } from "@nova/media";
import { CancellationError, CancellationTokenSource } from "@nova/core";

const node = process.execPath;

const echoPlanner: ProcessPlanner = (_job, ctx) => ({
  command: node,
  args: [
    "-e",
    `const fs = require("fs"); fs.writeFileSync(process.env.NOVA_OUT, fs.readFileSync(process.env.NOVA_IN));`,
  ],
  outputPath: ctx.outputPath,
  format: "copy",
  env: { NOVA_IN: ctx.inputPath, NOVA_OUT: ctx.outputPath },
});

const exitPlanner: ProcessPlanner = () => ({
  command: node,
  args: ["-e", "process.exit(3)"],
  format: "bin",
});

const sleepPlanner: ProcessPlanner = () => ({
  command: node,
  args: ["-e", "setTimeout(() => {}, 100000)"],
  format: "bin",
});

const envPlanner: ProcessPlanner = (_job, ctx) => ({
  command: node,
  args: ["-e", `require("fs").writeFileSync(process.env.NOVA_OUT, process.env.NOVA_PAYLOAD);`],
  outputPath: ctx.outputPath,
  format: "txt",
  env: { NOVA_OUT: ctx.outputPath, NOVA_PAYLOAD: "a & b ; c | d $(rm)" },
});

function backendWith(planner: ProcessPlanner, timeoutMs = 0): ProcessJobBackend {
  return new ProcessJobBackend({ planner, maxProcesses: 1, timeoutMs });
}

describe("ProcessJobBackend: mechanics (portable, no FFmpeg)", () => {
  it("runs a process with an arg-array and reads its output file", async () => {
    const engine = new MediaEngine({ backend: backendWith(echoPlanner) });
    try {
      const input = new Uint8Array([1, 2, 3, 4, 5]);
      const out = await engine.run({ kind: "copy", input });
      expect(out.format).toBe("copy");
      expect(Array.from(out.bytes)).toEqual([1, 2, 3, 4, 5]);
    } finally {
      await engine.close();
    }
  });

  it("passes arguments verbatim (no shell interpretation)", async () => {
    const engine = new MediaEngine({ backend: backendWith(envPlanner) });
    try {
      const out = await engine.run({ kind: "txt", input: new Uint8Array([0]) });
      expect(new TextDecoder().decode(out.bytes)).toBe("a & b ; c | d $(rm)");
    } finally {
      await engine.close();
    }
  });

  it("rejects with the exit code when the process fails", async () => {
    const engine = new MediaEngine({ backend: backendWith(exitPlanner) });
    try {
      await expect(engine.run({ kind: "k", input: new Uint8Array([0]) })).rejects.toThrow(/code 3/);
      expect(engine.stats.failed).toBe(1);
    } finally {
      await engine.close();
    }
  });

  it("times out a hung process", async () => {
    const engine = new MediaEngine({ backend: backendWith(sleepPlanner, 100) });
    try {
      await expect(engine.run({ kind: "k", input: new Uint8Array([0]) })).rejects.toThrow(/timed out/);
    } finally {
      await engine.close();
    }
  });

  it("kills the process on cancellation", async () => {
    const engine = new MediaEngine({ backend: backendWith(sleepPlanner) });
    try {
      const source = new CancellationTokenSource();
      const running = engine.run({ kind: "k", input: new Uint8Array([0]), token: source.token });
      setTimeout(() => source.cancel(), 30);
      await expect(running).rejects.toBeInstanceOf(CancellationError);
    } finally {
      await engine.close();
    }
  });

  it("kills in-flight processes when the backend is closed", async () => {
    const backend = backendWith(sleepPlanner);
    const engine = new MediaEngine({ backend });
    const running = engine.run({ kind: "k", input: new Uint8Array([0]) });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await engine.close();
    await expect(running).rejects.toThrow(/code null|signal/i);
  });

  it("rejects an unsupported kind from the planner", async () => {
    const engine = createFfmpegEngine();
    try {
      await expect(engine.run({ kind: "video.mux", input: new Uint8Array([0]) })).rejects.toThrow(
        /Unsupported media kind/
      );
    } finally {
      await engine.close();
    }
  });
});

describe("createFfmpegPlanner: argument construction (portable)", () => {
  const ctx: ProcessPlanContext = {
    workDir: os.tmpdir(),
    inputPath: path.join(os.tmpdir(), "in.mp4"),
    outputPath: path.join(os.tmpdir(), "out.mp4"),
  };
  const job = (params: Record<string, unknown>): MediaJob => ({
    kind: "video.transcode",
    input: new Uint8Array(0),
    params,
  });

  it("stream-copies with -c copy and no encoder", () => {
    const plan = createFfmpegPlanner()(job({ preset: "mp4", copy: true, start: 1, duration: 2 }), ctx);
    const cIndex = plan.args.indexOf("-c");
    expect(cIndex).toBeGreaterThan(-1);
    expect(plan.args[cIndex + 1]).toBe("copy");
    expect(plan.args).not.toContain("libx264");
    expect(plan.args).not.toContain("-crf");
    const iIndex = plan.args.indexOf("-i");
    expect(plan.args.slice(0, iIndex)).toContain("-ss");
    expect(plan.args.slice(iIndex)).toContain("-t");
  });

  it("rejects copy combined with crop", () => {
    expect(() =>
      createFfmpegPlanner()(job({ copy: true, crop: { x: 0, y: 0, w: 10, h: 10 } }), ctx)
    ).toThrow(/copy/);
  });

  it("still emits a filter graph when copying is not requested", () => {
    const plan = createFfmpegPlanner()(job({ preset: "mp4", crop: { x: 0, y: 0, w: 10, h: 10 } }), ctx);
    expect(plan.args).toContain("-vf");
    expect(plan.args).toContain("libx264");
  });
});

function hasFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const ffmpegAvailable = hasFfmpeg();
const describeFfmpeg = ffmpegAvailable ? describe : describe.skip;

describeFfmpeg("ProcessJobBackend: FFmpeg (video poster / transcode)", () => {
  let dir = "";
  let sourceVideo: Uint8Array;

  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "nova-media-test-"));
    const src = path.join(dir, "src.mp4");
    execFileSync("ffmpeg", [
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", "testsrc=size=64x48:rate=10", "-t", "1",
      "-pix_fmt", "yuv420p", src,
    ]);
    sourceVideo = new Uint8Array(readFileSync(src));
  });

  afterAll(() => {
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  });

  it("extracts a poster frame as JPEG", async () => {
    const engine = createFfmpegEngine({ timeoutMs: 20000 });
    try {
      const out = await engine.run({ kind: "video.poster", input: sourceVideo, params: { at: 0.2 } });
      expect(out.format).toBe("jpg");
      expect(out.bytes.byteLength).toBeGreaterThan(0);
      expect(out.bytes[0]).toBe(0xff);
      expect(out.bytes[1]).toBe(0xd8);
    } finally {
      await engine.close();
    }
  });

  it("transcodes to MP4 with faststart", async () => {
    const engine = createFfmpegEngine({ timeoutMs: 30000 });
    try {
      const out = await engine.run({
        kind: "video.transcode",
        input: sourceVideo,
        params: { preset: "mp4", crf: 30 },
      });
      expect(out.format).toBe("mp4");
      expect(out.bytes.byteLength).toBeGreaterThan(0);
      const marker = Buffer.from(out.bytes.subarray(4, 8)).toString("ascii");
      expect(marker).toBe("ftyp");
    } finally {
      await engine.close();
    }
  });

  it("trims, crops, and scales in a single transcode", async () => {
    const engine = createFfmpegEngine({ timeoutMs: 30000 });
    try {
      const out = await engine.run({
        kind: "video.transcode",
        input: sourceVideo,
        params: { preset: "mp4", crf: 32, start: 0.2, duration: 0.4, crop: { x: 2, y: 2, w: 32, h: 24 }, width: 48 },
      });
      expect(out.format).toBe("mp4");
      expect(out.bytes.byteLength).toBeGreaterThan(0);
      expect(Buffer.from(out.bytes.subarray(4, 8)).toString("ascii")).toBe("ftyp");
    } finally {
      await engine.close();
    }
  });

  it("repackage-trims with -c copy (no re-encode)", async () => {
    const engine = createFfmpegEngine({ timeoutMs: 20000 });
    try {
      const out = await engine.run({
        kind: "video.transcode",
        input: sourceVideo,
        params: { preset: "mp4", copy: true, start: 0, duration: 0.5 },
      });
      expect(out.format).toBe("mp4");
      expect(out.bytes.byteLength).toBeGreaterThan(0);
      expect(Buffer.from(out.bytes.subarray(4, 8)).toString("ascii")).toBe("ftyp");
    } finally {
      await engine.close();
    }
  });

  it("caches an identical transcode", async () => {
    const engine = createFfmpegEngine({ timeoutMs: 30000 });
    try {
      const job = { kind: "video.transcode", input: sourceVideo, params: { preset: "mp4", crf: 30 } };
      const first = await engine.run(job);
      const second = await engine.run({ ...job, input: new Uint8Array(sourceVideo) });
      expect(second.bytes.byteLength).toBe(first.bytes.byteLength);
      expect(engine.stats.cacheHits).toBe(1);
    } finally {
      await engine.close();
    }
  });
});
