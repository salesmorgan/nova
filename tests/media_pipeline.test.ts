import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MediaEngine } from "@nova/media";
import type { JobBackend, MediaJob, MediaOutput } from "@nova/media";
import { extractFrameToAsset } from "@nova/web-engine";

class StubBackend implements JobBackend {
  readonly name = "stub";
  readonly maxConcurrency = 2;
  calls = 0;
  async run(job: MediaJob): Promise<MediaOutput> {
    this.calls++;
    const format = typeof job.params?.format === "string" ? job.params.format : "jpg";
    return { bytes: new Uint8Array([0xff, 0xd8, job.kind.length, format.length]), format };
  }
  async close(): Promise<void> {}
}

let root = "";
let backend: StubBackend;
let engine: MediaEngine;

function write(rel: string, contents: string | Uint8Array): string {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, contents);
  return abs;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nova-media-pipeline-"));
  backend = new StubBackend();
  engine = new MediaEngine({ backend });
});

afterEach(async () => {
  await engine.close();
  if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
});

describe("extractFrameToAsset (stubbed engine)", () => {
  it("stores the frame under assets/media and returns a descriptor", async () => {
    write("assets/video/hero.mp4", "video-bytes");
    const result = await extractFrameToAsset({
      projectDir: root,
      sourcePath: "assets/video/hero.mp4",
      timeSec: 2.5,
      engine,
    });

    expect(result.path).toBe("assets/media/hero-frame-2_5s.jpg");
    expect(result.created).toBe(true);
    expect(result.format).toBe("jpg");
    expect(result.bytes).toBe(4);
    expect(fs.existsSync(result.absolutePath)).toBe(true);
    expect(fs.readFileSync(result.absolutePath)).toEqual(Buffer.from([0xff, 0xd8, "video.poster".length, "jpg".length]));
  });

  it("honours the requested format in the file name", async () => {
    write("assets/video/hero.mp4", "video-bytes");
    const result = await extractFrameToAsset({
      projectDir: root,
      sourcePath: "assets/video/hero.mp4",
      timeSec: 0,
      format: "png",
      engine,
    });
    expect(result.path).toBe("assets/media/hero-frame-0s.png");
    expect(result.format).toBe("png");
  });

  it("reuses an identical frame (cache hit, no duplicate file)", async () => {
    write("assets/video/hero.mp4", "video-bytes");
    const first = await extractFrameToAsset({
      projectDir: root,
      sourcePath: "assets/video/hero.mp4",
      timeSec: 1,
      engine,
    });
    const second = await extractFrameToAsset({
      projectDir: root,
      sourcePath: "assets/video/hero.mp4",
      timeSec: 1,
      engine,
    });
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.cached).toBe(true);
    expect(second.path).toBe(first.path);
    expect(backend.calls).toBe(1);
    expect(fs.readdirSync(path.join(root, "assets", "media"))).toHaveLength(1);
  });

  it("rejects a missing source", async () => {
    await expect(
      extractFrameToAsset({ projectDir: root, sourcePath: "assets/video/nope.mp4", timeSec: 0, engine })
    ).rejects.toThrow(/Source media not found/);
  });

  it("rejects a source path escaping the project", async () => {
    write("outside.mp4", "x");
    await expect(
      extractFrameToAsset({ projectDir: root, sourcePath: "../outside.mp4", timeSec: 0, engine })
    ).rejects.toThrow(/escapes project root/);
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

const describeFfmpeg = hasFfmpeg() ? describe : describe.skip;

describeFfmpeg("extractFrameToAsset (real FFmpeg)", () => {
  it("writes a JPEG frame into the project assets", async () => {
    const src = path.join(root, "assets", "video", "clip.mp4");
    fs.mkdirSync(path.dirname(src), { recursive: true });
    execFileSync("ffmpeg", [
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", "testsrc=size=64x48:rate=10", "-t", "1",
      "-pix_fmt", "yuv420p", src,
    ]);

    const result = await extractFrameToAsset({
      projectDir: root,
      sourcePath: "assets/video/clip.mp4",
      timeSec: 0.3,
    });

    expect(result.path).toBe("assets/media/clip-frame-0_3s.jpg");
    expect(result.bytes).toBeGreaterThan(0);
    const bytes = fs.readFileSync(result.absolutePath);
    expect(bytes[0]).toBe(0xff);
    expect(bytes[1]).toBe(0xd8);
  });
});
