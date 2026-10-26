import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { mediaCutoutProject } from "@nova/cli";
import { planRembg, probeRembg, listBackgroundRemovalAdapters, ensureRembgAdapter } from "@nova/media";

const FAKE_REMBG = path.join(process.cwd(), "tests", "fixtures", "fake-rembg.cjs");

let dirs: string[] = [];

function tmpProject(): string {
  const root = path.join(
    process.cwd(),
    `tmp-rembg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(path.join(root, "assets", "images"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "nova.project.json"),
    JSON.stringify({ name: "Rembg", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "src", "index.nv"),
    'component App { render { view { text(content: "hello") } } }'
  );
  // A fake JPEG-ish source (any bytes; the adapter hands them to the tool).
  fs.writeFileSync(path.join(root, "assets", "images", "hero.png"), Buffer.from([1, 2, 3, 4]));
  dirs.push(root);
  return root;
}

afterEach(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

describe("MED-03: the rembg adapter plans its argv without a shell", () => {
  it("plans `rembg i <in> <out> --model <model>`", () => {
    const plan = planRembg(["assets/images/hero.png"], "out", { model: "isnet-general-use" });
    expect(plan.command).toBe("rembg");
    expect(plan.args).toEqual(["i", plan.input, plan.output, "--model", "isnet-general-use"]);
    expect(plan.output.endsWith(".png")).toBe(true);
  });

  it("passes the tool-arg words in front (a .cmd shim becomes node <cli.js>)", () => {
    // Quoted sections keep their spaces; unquoted words separate.
    const plan = planRembg(["x.png"], "out", { toolArg: 'node "cli.js"' });
    expect(plan.args).toEqual(["node", "cli.js", "i", plan.input, plan.output, "--model", "u2net"]);
    // A quoted path with spaces is one word.
    const spaced = planRembg(["x.png"], "out", {
      toolArg: '"C:\\Program Files\\a b\\rembg-cli.js"',
    });
    expect(spaced.args).toEqual([
      "C:\\Program Files\\a b\\rembg-cli.js",
      "i",
      spaced.input,
      spaced.output,
      "--model",
      "u2net",
    ]);
    // A bare (unquoted) value stays exactly one word: a spaced path need
    // not be memorized as a quoting exercise.
    const bare = planRembg(["x.png"], "out", { toolArg: "C:\\Program Files\\a b\\x.js" });
    expect(bare.args[0]).toBe("C:\\Program Files\\a b\\x.js");
  });

  it("probes the tool up front", async () => {
    const probe = await probeRembg({ tool: "node", toolArg: `"${FAKE_REMBG}"` });
    expect(probe.ok).toBe(true);
    expect(probe.version).toContain("fake-rembg");
  });
});

describe("MED-03: the rembg adapter runs a cutout end to end", () => {
  it("registers 'rembg' and stores the alpha PNG (original kept)", async () => {
    const dir = tmpProject();
    const result = await mediaCutoutProject(dir, {
      source: "assets/images/hero.png",
      adapter: "rembg",
      tool: "node",
      toolArg: FAKE_REMBG,
    });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("Nova cutout");
    expect(result.output).toContain("Model: u2net");
    expect(listBackgroundRemovalAdapters()).toContain("rembg");

    // The cutout is a real PNG with alpha (what the fake wrote).
    const stored = fs
      .readdirSync(path.join(dir, "assets", "cutouts"))
      .find((name) => name.startsWith("hero-cutout") && name.endsWith(".png"));
    expect(stored).toBeTruthy();
    const bytes = fs.readFileSync(path.join(dir, "assets", "cutouts", stored!));
    expect(bytes.subarray(1, 4).toString("latin1")).toBe("PNG");

    // The original is exactly what it was.
    expect(fs.readFileSync(path.join(dir, "assets", "images", "hero.png")).equals(Buffer.from([1, 2, 3, 4]))).toBe(true);
  });

  it("a named model gets its own adapter id and the argv carries it", async () => {
    const dir = tmpProject();
    const result = await mediaCutoutProject(dir, {
      source: "assets/images/hero.png",
      adapter: "rembg-isnet-general-use",
      tool: "node",
      toolArg: FAKE_REMBG,
      model: "isnet-general-use",
    });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("Model: isnet-general-use");
  });

  it("a failing runtime is a runtime problem (exit 3), not a layout one", async () => {
    const dir = tmpProject();
    process.env.FAKE_REMBG_FAIL = "1";
    try {
      const result = await mediaCutoutProject(dir, {
        source: "assets/images/hero.png",
        adapter: "rembg",
        tool: "node",
        toolArg: FAKE_REMBG,
      });
      expect(result.exitCode).toBe(3);
    } finally {
      delete process.env.FAKE_REMBG_FAIL;
    }
  });

  it("a missing runtime is a configuration problem (exit 2) with the install hint", async () => {
    const dir = tmpProject();
    const result = await mediaCutoutProject(dir, {
      source: "assets/images/hero.png",
      adapter: "rembg",
      tool: "nova-medic-no-such-tool",
    });
    expect(result.exitCode).toBe(2);
    expect(result.configError).toContain("pip install rembg");
  });

  it("exposes the cutout through the Studio API (POST /__nova_api/media/cutout)", async () => {
    const { DevServer } = await import("@nova/web-engine");
    const dir = tmpProject();
    const server = new DevServer();
    const port = await server.start(path.join(dir, "src", "index.nv"), 0);
    try {
      // Validation first: a missing sourcePath is a 400 before any tool runs.
      const invalid = await fetch(`http://127.0.0.1:${port}/__nova_api/media/cutout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ timeSec: 0 }),
      });
      expect(invalid.status).toBe(400);
      expect((await invalid.json()).error).toMatch(/sourcePath/);

      // With the runtime configured through the built-in rembg mode, the
      // endpoint stores the cutout like the CLI.
      ensureRembgAdapter({ tool: "node", toolArg: FAKE_REMBG });
      const run = await fetch(`http://127.0.0.1:${port}/__nova_api/media/cutout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourcePath: "assets/images/hero.png", adapter: "rembg" }),
      });
      expect(run.status).toBe(200);
      const body = (await run.json()) as any;
      expect(body.success).toBe(true);
      expect(body.asset.path).toMatch(/^assets\/cutouts\/hero-cutout.*\.png$/);
    } finally {
      await server.stop();
    }
  });
});
