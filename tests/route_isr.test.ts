import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ProjectPipeline } from "@nova/web-engine";
import { exportProjectResultAsync } from "@nova/cli";

const dirs: string[] = [];

function tempProject(files: Record<string, string> = {}, routes?: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-risr-"));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  const manifest: Record<string, unknown> = {
    name: "PerRouteIsr",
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

function threeRoutes(dirContent = "Home"): string {
  return tempProject(
    {
      "src/About.nv": 'component About { render { view { text(content: "About") } } }',
      "src/Contact.nv": 'component Contact { render { view { text(content: "Contact") } } }',
      "src/Team.nv": 'component Team { render { view { text(content: "Team") } } }',
      "src/index.nv": `component App { render { view { text(content: "${dirContent}") } } }`,
    },
    { "/about": "src/About.nv", "/contact": "src/Contact.nv", "/team": "src/Team.nv" }
  );
}

interface FragmentInput {
  key: string;
  html: string;
  reused?: boolean;
}

function previousFrom(
  inputs: Record<string, FragmentInput> | undefined
): Record<string, { key: string; html: string }> {
  const previous: Record<string, { key: string; html: string }> = {};
  for (const [route, input] of Object.entries(inputs ?? {})) {
    if (input) previous[route] = { key: input.key, html: input.html };
  }
  return previous;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("F-10 v3: per-route fragment reuse", () => {
  it("records every route's fragment key and renders all of them the first time", async () => {
    const dir = threeRoutes();
    const result = await ProjectPipeline.runAsync(dir);
    expect(result.success).toBe(true);
    const inputs = result.routeFragmentInputs ?? {};
    expect(Object.keys(inputs).sort()).toEqual(["/about", "/contact", "/team"]);
    for (const input of Object.values(inputs)) {
      expect(input!.key).toMatch(/^[0-9a-f]{64}$/);
      expect(input!.html.length).toBeGreaterThan(0);
      expect(input!.reused).toBe(false);
    }
  });

  it("answers every unchanged route from the keyed cache without a render", async () => {
    const dir = threeRoutes();
    const first = await ProjectPipeline.runAsync(dir);
    const inputs = first.routeFragmentInputs!;
    const second = await ProjectPipeline.runAsync(dir, { previousRouteFragments: previousFrom(inputs) });
    expect(second.success).toBe(true);
    for (const [route, input] of Object.entries(second.routeFragmentInputs ?? {})) {
      expect(input!.reused).toBe(true);
      expect(input!.key).toBe(inputs[route]!.key);
      expect(input!.html).toBe(inputs[route]!.html);
    }
    // The reuse is byte-invisible: the page is exactly as rendered fresh.
    expect(second.html).toBe(first.html);
  });

  it("recompiles only the route whose own file changed", async () => {
    const dir = threeRoutes();
    const first = await ProjectPipeline.runAsync(dir);
    fs.writeFileSync(
      path.join(dir, "src", "Contact.nv"),
      'component Contact { render { view { text(content: "Contact v2") } } }',
      "utf-8"
    );
    const second = await ProjectPipeline.runAsync(dir, { previousRouteFragments: previousFrom(first.routeFragmentInputs) });
    const inputs = second.routeFragmentInputs ?? {};
    expect(inputs["/contact"]!.reused).toBe(false);
    expect(inputs["/contact"]!.html).toContain("Contact v2");
    expect(inputs["/contact"]!.key).not.toBe(first.routeFragmentInputs!["/contact"]!.key);
    // The untouched routes answer from the cache and keep their bytes.
    for (const route of ["/about", "/team"]) {
      expect(inputs[route]!.reused).toBe(true);
      expect(inputs[route]!.html).toBe(first.routeFragmentInputs![route]!.html);
      expect(inputs[route]!.key).toBe(first.routeFragmentInputs![route]!.key);
    }
  });

  it("defeats the cache when a shared component changes", async () => {
    const dir = tempProject(
      {
        "src/About.nv": 'component About { render { view { SharedLD } } }',
        "src/Contact.nv": 'component Contact { render { view { SharedLD } } }',
        "src/Shared.nv": 'component SharedLD { render { view { text(content: "Shared v1") } } }',
      },
      { "/about": "src/About.nv", "/contact": "src/Contact.nv" }
    );
    const first = await ProjectPipeline.runAsync(dir);
    fs.writeFileSync(
      path.join(dir, "src", "Shared.nv"),
      'component SharedLD { render { view { text(content: "Shared v2") } } }',
      "utf-8"
    );
    const second = await ProjectPipeline.runAsync(dir, { previousRouteFragments: previousFrom(first.routeFragmentInputs) });
    const inputs = second.routeFragmentInputs ?? {};
    expect(inputs["/about"]!.reused).toBe(false);
    expect(inputs["/contact"]!.reused).toBe(false);
    expect(inputs["/about"]!.html).toContain("Shared v2");
    expect(inputs["/contact"]!.html).toContain("Shared v2");
  });
});

describe("F-10 v3: incremental export threads the fragments", () => {
  it("persists fragments.json in the cache record and skips unchanged route renders", async () => {
    const dir = threeRoutes();
    const out = path.join(dir, "dist");
    const first = await exportProjectResultAsync(dir, "dist", { split: true, incremental: true });
    expect(first.exitCode).toBe(0);

    const cacheDir = path.join(dir, ".nova", "cache", "export");
    const record = JSON.parse(fs.readFileSync(path.join(cacheDir, "cache.json"), "utf-8")) as {
      key: string;
      dir: string;
      fragmentsFile?: string;
    };
    expect(record.fragmentsFile).toBe("fragments.json");
    const stored = JSON.parse(fs.readFileSync(path.join(cacheDir, record.dir, "fragments.json"), "utf-8")) as Record<
      string,
      { key: string; html: string }
    >;
    expect(Object.keys(stored).sort()).toEqual(["/about", "/contact", "/team"]);

    // Change ONE route; the untouched routes must come out byte-identical.
    const aboutBefore = fs.readdirSync(path.join(out, "routes")).filter((f) => f.startsWith("about."));
    expect(aboutBefore.length).toBe(1);
    const contactBefore = fs.readdirSync(path.join(out, "routes")).filter((f) => f.startsWith("contact."));
    expect(contactBefore.length).toBe(1);
    const aboutBytesBefore = fs.readFileSync(path.join(out, "routes", aboutBefore[0]!));
    fs.writeFileSync(
      path.join(dir, "src", "Contact.nv"),
      'component Contact { render { view { text(content: "Contact v2") } } }',
      "utf-8"
    );
    const second = await exportProjectResultAsync(dir, "dist", { split: true, incremental: true });
    expect(second.exitCode).toBe(0);
    expect(second.cached).toBeUndefined();

    const aboutBytesAfter = fs.readFileSync(path.join(out, "routes", aboutBefore[0]!));
    expect(aboutBytesAfter.equals(aboutBytesBefore)).toBe(true);
    // The changed route's fragment carries the new markup; the entry page
    // references a fragment file per route and does not inline them (F-07).
    // (A rerendered fragment gets a new hashed name; the previous export's
    // file is pruned from the artifact - F-08.)
    const html = fs.readFileSync(path.join(out, "index.html"), "utf-8");
    const contactRef = /"src":"(routes\/contact\.[0-9a-f]{8}\.html)"/.exec(html);
    expect(contactRef).not.toBeNull();
    expect(fs.readFileSync(path.join(out, contactRef![1]!), "utf-8")).toContain("Contact v2");
    expect(fs.existsSync(path.join(out, "routes", contactBefore[0]!))).toBe(false);

    const inputs = (second as unknown as { routeFragmentInputs?: Record<string, { reused: boolean }> })
      .routeFragmentInputs;
    expect(inputs).toBeDefined();
    expect(inputs!["/contact"]!.reused).toBe(false);
    expect(inputs!["/about"]!.reused).toBe(true);
    expect(inputs!["/team"]!.reused).toBe(true);
  }, 60000);
});
