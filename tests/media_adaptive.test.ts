import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import {
  createFfmpegPlanner,
  probeMedia,
  renditionBitrateKbps,
  renditionsForWidth,
  DEFAULT_VIDEO_RENDITIONS,
} from "@nova/media";
import { mediaStreamProject, mediaSpriteProject } from "@nova/cli";
import { importAssetSet } from "@nova/assets";

const CLI = path.resolve("packages/cli/dist/bin.js");
const cliAvailable = fs.existsSync(CLI);

function hasFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const hasMedia = hasFfmpeg();
const describeMedia = hasMedia ? describe : describe.skip;

let dir = "";

/**
 * The project with a real video. It needs FFmpeg, so it is only created for
 * the tests that actually run a media job.
 */
function tmpProjectWithVideo(): string {
  const root = tmpProject();
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=640x360:rate=15:duration=4",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=4",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      path.join(root, "assets", "hero.mp4"),
    ],
    { stdio: "ignore" }
  );
  return root;
}

function tmpProject(): string {
  const root = path.join(
    process.cwd(),
    `tmp-adaptive-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "nova.project.json"),
    JSON.stringify({ name: "Adaptive", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(root, "src", "index.nv"),
    'component App { render { view { text(content: "hi") } } }'
  );
  return root;
}

afterEach(() => {
  if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("MED-02: the adaptive stream planner", () => {
  const planner = createFfmpegPlanner();

  beforeEach(() => {
    dir = tmpProject();
  });

  function plan(params: Record<string, unknown>) {
    return planner(
      { kind: "video.adaptive", input: new Uint8Array(), params },
      { workDir: dir, inputPath: path.join(dir, "in.mp4"), outputPath: path.join(dir, "out.bin") }
    );
  }

  it("packages HLS with a master playlist and fMP4 segments", () => {
    const result = plan({
      format: "hls",
      renditions: [{ width: 1280 }, { width: 640 }],
      hasAudio: true,
    });
    const args = result.args.join(" ");
    expect(args).toContain("-f hls");
    expect(args).toContain("-hls_playlist_type vod");
    expect(args).toContain("-hls_segment_type fmp4");
    expect(args).toContain("-master_pl_name master.m3u8");
    expect(args).toContain("index%v.m3u8");
  });

  it("packages DASH with a manifest", () => {
    const result = plan({
      format: "dash",
      renditions: [{ width: 1280 }],
      hasAudio: true,
    });
    const args = result.args.join(" ");
    expect(args).toContain("-f dash");
    expect(args).toContain("manifest.mpd");
  });

  it("runs inside the output directory, so the init segment lands next to the playlist", () => {
    const result = plan({ format: "hls", renditions: [{ width: 640 }], hasAudio: true });
    // FFmpeg writes the fMP4 init segment relative to its working directory:
    // without this, it would land in the directory the CLI was started from.
    expect(result.cwd).toBe(result.outputDir);
    expect(path.basename(result.cwd!)).toBe("hls");
  });

  it("maps the audio only when the source has one", () => {
    const withAudio = plan({
      format: "hls",
      renditions: [{ width: 640 }],
      hasAudio: true,
    }).args.join(" ");
    expect(withAudio).toContain("-map 0:a:0");
    expect(withAudio).toContain("a:0");

    const withoutAudio = plan({
      format: "hls",
      renditions: [{ width: 640 }],
      hasAudio: false,
    }).args.join(" ");
    expect(withoutAudio).not.toContain("-map 0:a:0");
    expect(withoutAudio).not.toContain("a:0");
  });

  it("refuses a job without any rendition", () => {
    expect(() => plan({ format: "hls", renditions: [] })).toThrow(/rendition/i);
  });

  it("keeps only the renditions the source can produce", () => {
    // A 640px source: 1920 and 1280 would only upscale it.
    const usable = renditionsForWidth(DEFAULT_VIDEO_RENDITIONS, 640);
    expect(usable.map((r) => r.width)).toEqual([640]);

    // A source wider than every rendition still gets one.
    expect(renditionsForWidth(DEFAULT_VIDEO_RENDITIONS, 320).length).toBe(1);
    // A source wider than the whole ladder gets all of them.
    expect(renditionsForWidth(DEFAULT_VIDEO_RENDITIONS, 4000).length).toBe(
      DEFAULT_VIDEO_RENDITIONS.length
    );
  });

  it("derives a bitrate from the width when none is given", () => {
    expect(renditionBitrateKbps({ width: 1920 })).toBeGreaterThan(
      renditionBitrateKbps({ width: 640 })
    );
    expect(renditionBitrateKbps({ width: 640, bitrateKbps: 1234 })).toBe(1234);
  });
});

describeMedia("MED-02: the adaptive stream, end to end", () => {
  beforeEach(() => {
    dir = tmpProjectWithVideo();
  });

  it("packages HLS into the project and every reference resolves", async () => {
    const result = await mediaStreamProject(dir, { source: "assets/hero.mp4", format: "hls" });
    expect(result.exitCode).toBe(0);

    const streamDir = path.join(dir, "assets", "video", "hero-hls");
    expect(fs.existsSync(streamDir)).toBe(true);

    const master = fs.readFileSync(path.join(streamDir, "master.m3u8"), "utf-8");
    expect(master).toContain("#EXTM3U");
    expect(master).toContain("index");

    // Every file the master playlist refers to has to exist next to it.
    const variantPlaylists = [...master.matchAll(/^(index\S+\.m3u8)$/gm)].map((m) => m[1]);
    expect(variantPlaylists.length).toBeGreaterThan(0);
    for (const playlist of variantPlaylists) {
      expect(fs.existsSync(path.join(streamDir, playlist))).toBe(true);
      const body = fs.readFileSync(path.join(streamDir, playlist), "utf-8");
      const init = /#EXT-X-MAP:URI="([^"]+)"/.exec(body)?.[1];
      expect(init).toBeTruthy();
      expect(fs.existsSync(path.join(streamDir, init!))).toBe(true);
      const segment = /^(\S+\.m4s)$/m.exec(body)?.[1];
      expect(segment).toBeTruthy();
      expect(fs.existsSync(path.join(streamDir, segment!))).toBe(true);
    }
  }, 120000);

  it("packages DASH into its own directory", async () => {
    const result = await mediaStreamProject(dir, { source: "assets/hero.mp4", format: "dash" });
    expect(result.exitCode).toBe(0);

    const streamDir = path.join(dir, "assets", "video", "hero-dash");
    expect(fs.existsSync(path.join(streamDir, "manifest.mpd"))).toBe(true);

    // HLS and DASH must not share a directory.
    expect(fs.existsSync(path.join(dir, "assets", "video", "hero-hls"))).toBe(false);
  }, 120000);

  it("prints the <video> markup", async () => {
    const result = await mediaStreamProject(dir, {
      source: "assets/hero.mp4",
      format: "hls",
      json: true,
    });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.output) as any;
    expect(parsed.videoHtml).toContain("<video");
    expect(parsed.videoHtml).toContain("assets/video/hero-hls/master.m3u8");
    expect(parsed.manifest).toBe("assets/video/hero-hls/master.m3u8");
  }, 120000);

  it("probes the source for its audio track", async () => {
    const probe = await probeMedia(new Uint8Array(fs.readFileSync(path.join(dir, "assets", "hero.mp4"))));
    expect(probe.hasAudio).toBe(true);
    expect(probe.width).toBe(640);
    expect(probe.height).toBe(360);
    expect(probe.durationSec).toBeGreaterThan(0);
  }, 60000);

  it("reports a missing source as an invocation error", async () => {
    const result = await mediaStreamProject(dir, { source: "assets/nope.mp4", format: "hls" });
    expect(result.exitCode).toBe(2);
    expect(result.configError).toContain("not found");
  }, 30000);

  it.skipIf(!cliAvailable)("'nova media hls' works from the command line", () => {
    const stdout = execFileSync(
      process.execPath,
      [CLI, "media", "hls", "assets/hero.mp4", "--widths", "640,320"],
      { cwd: dir, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }
    );
    expect(stdout).toContain("Nova adaptive stream");
    expect(stdout).toContain("master.m3u8");
    expect(fs.existsSync(path.join(dir, "assets", "video", "hero-hls", "master.m3u8"))).toBe(true);
  }, 120000);

  it.skipIf(!cliAvailable)("'nova media' rejects an unknown subcommand", () => {
    let status = 0;
    try {
      execFileSync(process.execPath, [CLI, "media", "bogus"], {
        cwd: dir,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err: any) {
      status = err.status ?? 1;
    }
    expect(status).toBe(2);
  }, 30000);
});

describeMedia("MED-02: the hover-preview sprite sheet", () => {
  beforeEach(() => {
    dir = tmpProjectWithVideo();
  });

  it("stores a grid of frames and returns the CSS for it", async () => {
    const result = await mediaSpriteProject(dir, {
      source: "assets/hero.mp4",
      columns: 4,
      rows: 3,
      frameWidth: 160,
      frameHeight: 90,
    });
    expect(result.exitCode).toBe(0);

    const sheet = path.join(dir, "assets", "video", "hero-sprite.png");
    expect(fs.existsSync(sheet)).toBe(true);
    expect(result.output).toContain("160x90");
    expect(result.output).toContain(".nova-sprite");
    expect(result.output).toContain("background-size: 640px 270px");
  }, 120000);

  it.skipIf(!cliAvailable)("'nova media sprite' works from the command line", () => {
    const stdout = execFileSync(process.execPath, [CLI, "media", "sprite", "assets/hero.mp4"], {
      cwd: dir,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(stdout).toContain("Nova video sprite sheet");
    expect(fs.existsSync(path.join(dir, "assets", "video", "hero-sprite.png"))).toBe(true);
  }, 120000);
});

describe("MED-02: storing an asset set", () => {
  beforeEach(() => {
    dir = tmpProject();
  });

  it("stores the files with their structure", () => {
    const stored = importAssetSet(
      dir,
      "stream",
      {
        "master.m3u8": new Uint8Array([1, 2, 3]),
        "v0/index.m3u8": new Uint8Array([4, 5]),
      },
      { subdir: "video" }
    );

    expect(stored.path).toBe("assets/video/stream");
    expect(Object.keys(stored.files).sort()).toEqual(["master.m3u8", "v0/index.m3u8"]);
    expect(fs.existsSync(path.join(dir, "assets", "video", "stream", "v0", "index.m3u8"))).toBe(true);
    expect(stored.bytes).toBe(5);
  });

  it("refuses a path that escapes the directory", () => {
    expect(() =>
      importAssetSet(dir, "stream", { "../escape.txt": new Uint8Array([1]) }, { subdir: "video" })
    ).toThrow(/escapes/i);
    expect(fs.existsSync(path.join(dir, "assets", "escape.txt"))).toBe(false);
  });

  it("refuses an absolute path", () => {
    expect(() =>
      importAssetSet(dir, "stream", { "/etc/passwd": new Uint8Array([1]) }, { subdir: "video" })
    ).toThrow();
  });
});
