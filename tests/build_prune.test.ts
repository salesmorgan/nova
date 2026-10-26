import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ProjectPipeline, readBuildManifest } from "@nova/web-engine";
import { exportProjectResultAsync } from "@nova/cli";

const dirs: string[] = [];

function tempProject(files: Record<string, string> = {}, routes?: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-prune-"));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  const manifest: Record<string, unknown> = {
    name: "Prune",
    version: "0.1.0",
    schemaVersion: 1,
    entry: "src/index.nv",
  };
  if (routes !== undefined) manifest.routes = routes;
  fs.writeFileSync(path.join(dir, "nova.project.json"), JSON.stringify(manifest));
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    'component App { render { view { text(content: "Home") link(href: "/about", label: "About") } } }'
  );
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return dir;
}

function oneRouteProject(): string {
  return tempProject(
    { "src/About.nv": 'component About { render { view { text(content: "About") } } }' },
    { "/about": "src/About.nv" }
  );
}

const ABOUT_V2 = 'component About { render { view { text(content: "About v2") } } }';

function routeFiles(out: string, prefix: string): string[] {
  const manifest = readBuildManifest(out);
  return (manifest?.files ?? []).map((f) => f.path).filter((p) => p.startsWith(prefix));
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("F-08: stale hashed output is pruned from the artifact", () => {
  it("removes what a rebuild no longer emits, keeps user files, and reports it", async () => {
    const dir = oneRouteProject();
    const out = path.join(dir, "dist");
    const first = await exportProjectResultAsync(dir, "dist", { split: true, minify: true });
    expect(first.exitCode).toBe(0);

    const firstPaths = routeFiles(out, "");
    const oldAbout = routeFiles(out, "routes/about.");
    expect(oldAbout.length).toBe(1);

    fs.writeFileSync(path.join(out, "robots.txt"), "User-agent: *\n", "utf-8");
    fs.writeFileSync(path.join(dir, "src", "About.nv"), ABOUT_V2, "utf-8");

    const second = await exportProjectResultAsync(dir, "dist", { split: true, minify: true });
    expect(second.exitCode).toBe(0);

    const secondPaths = new Set(routeFiles(out, ""));
    for (const p of secondPaths) expect(fs.existsSync(path.join(out, p))).toBe(true);
    for (const p of firstPaths) {
      if (!secondPaths.has(p)) expect(fs.existsSync(path.join(out, p))).toBe(false);
    }
    expect(fs.existsSync(path.join(out, oldAbout[0]!))).toBe(false);
    const html = fs.readFileSync(path.join(out, "index.html"), "utf-8");
    expect(html).not.toContain(oldAbout[0]!);
    expect(fs.readFileSync(path.join(out, "robots.txt"), "utf-8")).toContain("User-agent");
    expect((second.warnings ?? []).some((w) => /stale file/.test(w))).toBe(true);
  }, 60000);

  it("prunes on the synchronous export too", () => {
    const dir = oneRouteProject();
    const out = path.join(dir, "dist");
    expect(ProjectPipeline.export(dir, "dist", { split: true, minify: true }).success).toBe(true);
    const oldAbout = routeFiles(out, "routes/about.");
    expect(oldAbout.length).toBe(1);

    fs.writeFileSync(path.join(dir, "src", "About.nv"), ABOUT_V2, "utf-8");
    expect(ProjectPipeline.export(dir, "dist", { split: true, minify: true }).success).toBe(true);

    const newAbout = routeFiles(out, "routes/about.");
    expect(newAbout.length).toBe(1);
    expect(newAbout[0]).not.toBe(oldAbout[0]);
    expect(fs.existsSync(path.join(out, oldAbout[0]!))).toBe(false);
  });

  it("prunes a newer build's files when an older artifact is replayed", async () => {
    const dir = oneRouteProject();
    const out = path.join(dir, "dist");
    const aboutSource = path.join(dir, "src", "About.nv");

    // Build A is primed as the cache record.
    const first = await exportProjectResultAsync(dir, "dist", { split: true, minify: true, incremental: true });
    expect(first.exitCode).toBe(0);
    const manifestA = readBuildManifest(out)!;
    const aboutA = routeFiles(out, "routes/about.");
    expect(aboutA.length).toBe(1);

    // Build B is a plain export: it prunes A's fragment, but leaves the cache
    // record pointing at A.
    fs.writeFileSync(aboutSource, ABOUT_V2, "utf-8");
    await exportProjectResultAsync(dir, "dist", { split: true, minify: true });
    const aboutB = routeFiles(out, "routes/about.");
    expect(aboutB.length).toBe(1);
    expect(aboutB[0]).not.toBe(aboutA[0]);
    expect(fs.existsSync(path.join(out, aboutA[0]!))).toBe(false);

    // Back to A's sources: the incremental export replays A over B's output.
    fs.writeFileSync(aboutSource, 'component About { render { view { text(content: "About") } } }', "utf-8");
    const replay = await exportProjectResultAsync(dir, "dist", { split: true, minify: true, incremental: true });
    expect(replay.exitCode).toBe(0);
    expect(replay.cached).toBe(true);
    expect(fs.existsSync(path.join(out, aboutA[0]!))).toBe(true);
    expect(fs.existsSync(path.join(out, aboutB[0]!))).toBe(false);
    expect(routeFiles(out, "")).toEqual(manifestA.files.map((f) => f.path));
  }, 60000);
});
