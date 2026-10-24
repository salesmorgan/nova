import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { createFfmpegPlanner } from "@nova/media";
import { mediaAudioProject } from "@nova/cli";
import { processMediaToAsset } from "@nova/web-engine";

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

function tmpProject(): string {
  const root = path.join(
    process.cwd(),
    `tmp-audio-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "nova.project.json"),
    JSON.stringify({ name: "Audio", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(root, "src", "index.nv"),
    'component App { render { view { text(content: "hi") } } }'
  );
  return root;
}

/** A real 3-second tone as the source, in a wav container. */
function tmpProjectWithTone(): string {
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
      "sine=frequency=440:duration=3",
      path.join(root, "assets", "tone.wav"),
    ],
    { stdio: "ignore" }
  );
  return root;
}

afterEach(() => {
  if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("F-50: the audio.transcode planner", () => {
  const planner = createFfmpegPlanner();

  beforeEach(() => {
    dir = tmpProject();
  });

  function plan(params: Record<string, unknown>) {
    return planner(
      { kind: "audio.transcode", input: new Uint8Array(), params },
      { workDir: dir, inputPath: path.join(dir, "in.wav"), outputPath: path.join(dir, "out.bin") }
    );
  }

  it("plans mp3 with libmp3lame and drops the picture", () => {
    const result = plan({ preset: "mp3", bitrate: "192k" });
    expect(result.format).toBe("mp3");
    const args = result.args!.join(" ");
    expect(args).toContain("-vn");
    expect(args).toContain("-c:a libmp3lame");
    expect(args).toContain("-b:a 192k");
    expect(result.outputPath!.endsWith("out.mp3")).toBe(true);
  });

  it("plans ogg with libvorbis and m4a with aac", () => {
    expect(plan({ preset: "ogg" }).format).toBe("ogg");
    expect(plan({ preset: "ogg" }).args?.join(" ")).toContain("-c:a libvorbis");
    expect(plan({ preset: "m4a" }).format).toBe("m4a");
    expect(plan({ preset: "m4a" }).args?.join(" ")).toContain("-c:a aac");
    expect(plan({ preset: "m4a" }).outputPath?.endsWith("out.m4a")).toBe(true);
  });

  it("defaults to mp3 at 128k", () => {
    const result = plan({});
    expect(result.format).toBe("mp3");
    expect(result.args.join(" ")).toContain("-b:a 128k");
  });

  it("carries the trim as -ss/-t", () => {
    const args = plan({ preset: "mp3", start: 1.5, duration: 2 }).args.join(" ");
    expect(args).toContain("-ss 1.5");
    expect(args).toContain("-t 2");
  });
});

describeMedia("F-50: audio conversion end to end", () => {
  beforeEach(() => {
    dir = tmpProjectWithTone();
  });

  it("converts a wav to mp3 through the CLI", async () => {
    const result = await mediaAudioProject(dir, { source: "assets/tone.wav" });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("Stored in: assets/audio");
    expect(result.output).toContain("<audio controls");
    expect(fs.existsSync(path.join(dir, "assets", "audio", "tone.mp3"))).toBe(true);
  });

  it("trims and converts with --json", async () => {
    const result = await mediaAudioProject(dir, {
      source: "assets/tone.wav",
      preset: "ogg",
      startSec: 0.5,
      durationSec: 1,
      json: true,
    });
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.output) as any;
    expect(payload.format).toBe("ogg");
    expect(fs.existsSync(path.join(dir, "assets", "audio", "tone-trim.ogg"))).toBe(true);
  });

  it("rejects a bad invocation without touching ffmpeg", async () => {
    const missing = await mediaAudioProject(dir, {});
    expect(missing.exitCode).toBe(2);
    expect(missing.configError).toContain("requires a source");
  });

  it("runs through the real CLI binary", async () => {
    if (!cliAvailable) return;
    const { execFileSync: exec } = await import("node:child_process");
    const out = exec(process.execPath, [CLI, "media", "audio", "assets/tone.wav", "--json"], {
      cwd: dir,
      encoding: "utf-8",
    });
    const payload = JSON.parse(out) as any;
    expect(payload.format).toBe("mp3");
  });
});

describeMedia("F-50: the Studio audio endpoint", () => {
  beforeEach(() => {
    dir = tmpProjectWithTone();
  });

  it("converts and stores the audio as an asset", async () => {
    const asset = await processMediaToAsset({
      projectDir: dir,
      sourcePath: "assets/tone.wav",
      kind: "audio.transcode",
      params: { preset: "m4a", bitrate: "96k" },
      fileName: "tone-conv.m4a",
      subdir: "audio",
    });
    expect(asset.format).toBe("m4a");
    expect(asset.bytes).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(dir, "assets", "audio", "tone-conv.m4a"))).toBe(true);
  });

  it("serves POST /__nova_api/media/audio-convert", async () => {
    const { DevServer } = await import("@nova/web-engine");
    const server = new DevServer();
    const port = await server.start(path.join(dir, "src", "index.nv"), 0);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/__nova_api/media/audio-convert`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourcePath: "assets/tone.wav", preset: "ogg", bitrate: "128k" }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.success).toBe(true);
      expect(body.asset.format).toBe("ogg");
      expect(body.asset.path).toBe("assets/audio/tone.ogg");

      const bad = await fetch(`http://127.0.0.1:${port}/__nova_api/media/audio-convert`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(bad.status).toBe(400);
    } finally {
      await server.stop();
    }
  });

  it("renders an audio element with its attributes", async () => {
    const { WebCompiler } = await import("@nova/web-engine");
    const { Tokenizer, Parser } = await import("@nova/language");
    const parsed = new Parser(new Tokenizer('component App { render { view { audio(src: "assets/audio/tone.mp3", controls: "true") {} } } }').tokenize(), "App.nv", 1, 1).parse();
    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(parsed.root!, {} as never);
    expect(html).toContain("<audio");
    expect(html).toContain("controls");
    expect(html).toContain('src="assets/audio/tone.mp3"');
  });
});
