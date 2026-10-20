import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { DevServer, renderStudioHtml } from "@nova/web-engine";
import { computeTextHash } from "@nova/diagnostics";
import {
  splitLines,
  diffLines,
  classifyEdit,
  threeWayMerge,
} from "@nova/web-engine";

const createdDirs: string[] = [];
const activeServers: DevServer[] = [];

function tmpProject(entry = "src/App.nv"): string {
  const dir = path.join(
    process.cwd(),
    `edt03-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "Edt03App", version: "0.1.0", schemaVersion: 1, entry }),
    "utf-8"
  );
  createdDirs.push(dir);
  return dir;
}

function writeEntry(dir: string, content: string, entry = "src/App.nv"): void {
  fs.writeFileSync(path.join(dir, entry), content, "utf-8");
}

afterEach(async () => {
  for (const server of activeServers.splice(0)) {
    try {
      await server.stop();
    } catch {
      // ignore
    }
  }
  for (const dir of createdDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

async function boot(dir: string, port: number): Promise<DevServer> {
  const server = new DevServer();
  activeServers.push(server);
  await server.start(dir, port);
  return server;
}

const BASE = `component App { render { view(class: "root") { text(content: "Base") } } }`;
const OURS = `component App { render { view(class: "root") { text(content: "Ours") } } }`;
const THEIRS = `component App { render { view(class: "root") { text(content: "Theirs") } } }`;

describe("EDT-03 merge primitives", () => {
  it("splitLines splits on newline and preserves trailing empty segment", () => {
    expect(splitLines("a\nb\nc")).toEqual(["a", "b", "c"]);
    expect(splitLines("a\nb\n")).toEqual(["a", "b", ""]);
    expect(splitLines("")).toEqual([""]);
  });

  it("threeWayMerge takes the changed side when the other is unchanged", () => {
    const base = "one\ntwo\nthree";
    expect(threeWayMerge(base, "ONE\ntwo\nthree", base).text).toBe("ONE\ntwo\nthree");
    expect(threeWayMerge(base, base, "one\nTWO\nthree").text).toBe("one\nTWO\nthree");
    expect(threeWayMerge(base, "ONE\ntwo\nthree", base).clean).toBe(true);
  });

  it("threeWayMerge cleanly combines non-overlapping edits from both sides", () => {
    const base = "a\nb\nc\nd";
    const ours = "A\nb\nc\nd";
    const theirs = "a\nb\nc\nD";
    const result = threeWayMerge(base, ours, theirs);
    expect(result.clean).toBe(true);
    expect(result.conflicts).toHaveLength(0);
    expect(result.text).toBe("A\nb\nc\nD");
  });

  it("threeWayMerge emits conflict markers for overlapping edits", () => {
    const base = "header\nmiddle\nfooter";
    const ours = "OURS\nmiddle\nfooter";
    const theirs = "THEIRS\nmiddle\nfooter";
    const result = threeWayMerge(base, ours, theirs);
    expect(result.clean).toBe(false);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0].oursLines).toEqual(["OURS"]);
    expect(result.conflicts[0].theirsLines).toEqual(["THEIRS"]);
    expect(result.text).toContain("<<<<<<< OURS");
    expect(result.text).toContain("=======");
    expect(result.text).toContain(">>>>>>> THEIRS");
  });

  it("threeWayMerge treats identical changes on both sides as clean", () => {
    const base = "x\ny";
    const same = "x\nY";
    const result = threeWayMerge(base, same, same);
    expect(result.clean).toBe(true);
    expect(result.text).toBe("x\nY");
  });

  it("classifyEdit identifies every sync status", () => {
    const base = "b";
    expect(classifyEdit(base, base, base)).toBe("up-to-date");
    expect(classifyEdit(base, "o", base)).toBe("local-changes");
    expect(classifyEdit(base, base, "t")).toBe("incoming-changes");
    expect(classifyEdit(base, "o", "t")).toBe("both-changed");
    expect(classifyEdit(base, "o", undefined)).toBe("both-changed");
    expect(classifyEdit(base, base, undefined)).toBe("deleted");
  });

  it("diffLines coalesces runs of insert/delete/equal", () => {
    const ops = diffLines("a\nb\nc", "a\nB\nc");
    expect(ops.map((o) => o.type)).toEqual(["equal", "delete", "insert", "equal"]);
    expect(ops[0].lines).toEqual(["a"]);
    expect(ops[1].lines).toEqual(["b"]);
    expect(ops[2].lines).toEqual(["B"]);
    expect(ops[3].lines).toEqual(["c"]);
  });

  it("diffLines handles pure append", () => {
    const ops = diffLines("a", "a\nb\nc");
    expect(ops[0]).toEqual({ type: "equal", lines: ["a"] });
    expect(ops[1]).toEqual({ type: "insert", lines: ["b", "c"] });
  });
});

describe("EDT-03 DevServer conflict-safe saves", () => {
  it("GET /__nova_api/source returns a stable content hash", async () => {
    const dir = tmpProject();
    writeEntry(dir, BASE);
    await boot(dir, 6311);

    const res = await fetch("http://127.0.0.1:6311/__nova_api/source");
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.source).toBe(BASE);
    expect(body.hash).toBe(computeTextHash(BASE));
    expect(typeof body.version).toBe("number");
  });

  it("clean save writes to disk and returns the new hash", async () => {
    const dir = tmpProject();
    writeEntry(dir, BASE);
    await boot(dir, 6312);

    const res = await fetch("http://127.0.0.1:6312/__nova_api/source", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: OURS, component: "App" }),
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.hash).toBe(computeTextHash(OURS));
    expect(fs.readFileSync(path.join(dir, "src", "App.nv"), "utf-8")).toBe(OURS);
  });

  it("adopts the disk version when only the disk changed (fast-forward)", async () => {
    const dir = tmpProject();
    writeEntry(dir, BASE);
    await boot(dir, 6313);

    await fetch("http://127.0.0.1:6313/__nova_api/source");
    writeEntry(dir, THEIRS);

    const res = await fetch("http://127.0.0.1:6313/__nova_api/source", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: BASE, component: "App" }),
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.adopted).toBe(true);
    expect(body.source).toBe(THEIRS);
  });

  it("reports synced when the editor buffer already matches disk", async () => {
    const dir = tmpProject();
    writeEntry(dir, BASE);
    await boot(dir, 6314);

    await fetch("http://127.0.0.1:6314/__nova_api/source");
    writeEntry(dir, THEIRS);

    const res = await fetch("http://127.0.0.1:6314/__nova_api/source", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: THEIRS, component: "App" }),
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.synced).toBe(true);
    expect(body.source).toBe(THEIRS);
    expect(fs.readFileSync(path.join(dir, "src", "App.nv"), "utf-8")).toBe(THEIRS);
  });

  it("returns 409 with a merge payload when both sides changed", async () => {
    const dir = tmpProject();
    writeEntry(dir, BASE);
    await boot(dir, 6315);

    await fetch("http://127.0.0.1:6315/__nova_api/source");
    writeEntry(dir, THEIRS);

    const res = await fetch("http://127.0.0.1:6315/__nova_api/source", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: OURS, component: "App" }),
    });
    const body = await res.json();
    expect(res.status).toBe(409);
    expect(body.success).toBe(false);
    expect(body.conflict).toBe(true);
    expect(body.status).toBe("both-changed");
    expect(body.base).toBe(BASE);
    expect(body.ours).toBe(OURS);
    expect(body.theirs).toBe(THEIRS);
    expect(body.merge).toBeDefined();
    expect(body.merge.clean).toBe(false);
    // Disk must remain untouched until the user resolves.
    expect(fs.readFileSync(path.join(dir, "src", "App.nv"), "utf-8")).toBe(THEIRS);
  });

  it("resolves a conflict with resolution 'mine'", async () => {
    const dir = tmpProject();
    writeEntry(dir, BASE);
    await boot(dir, 6316);

    await fetch("http://127.0.0.1:6316/__nova_api/source");
    writeEntry(dir, THEIRS);

    const res = await fetch("http://127.0.0.1:6316/__nova_api/source", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: OURS, component: "App", resolution: "mine" }),
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.source).toBe(OURS);
    expect(fs.readFileSync(path.join(dir, "src", "App.nv"), "utf-8")).toBe(OURS);
  });

  it("resolves a conflict with resolution 'theirs'", async () => {
    const dir = tmpProject();
    writeEntry(dir, BASE);
    await boot(dir, 6317);

    await fetch("http://127.0.0.1:6317/__nova_api/source");
    writeEntry(dir, THEIRS);

    const res = await fetch("http://127.0.0.1:6317/__nova_api/source", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: OURS, component: "App", resolution: "theirs" }),
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.source).toBe(THEIRS);
    expect(fs.readFileSync(path.join(dir, "src", "App.nv"), "utf-8")).toBe(THEIRS);
  });

  it("resolves a conflict with a user-edited merged text", async () => {
    const dir = tmpProject();
    writeEntry(dir, BASE);
    await boot(dir, 6318);

    await fetch("http://127.0.0.1:6318/__nova_api/source");
    writeEntry(dir, THEIRS);
    const merged = `component App { render { view(class: "root") { text(content: "Merged") } } }`;

    const res = await fetch("http://127.0.0.1:6318/__nova_api/source", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: merged, component: "App", resolution: "merged" }),
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.source).toBe(merged);
    expect(fs.readFileSync(path.join(dir, "src", "App.nv"), "utf-8")).toBe(merged);
  });

  it("rejects an unknown resolution value", async () => {
    const dir = tmpProject();
    writeEntry(dir, BASE);
    await boot(dir, 6319);

    const res = await fetch("http://127.0.0.1:6319/__nova_api/source", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: OURS, component: "App", resolution: "bogus" }),
    });
    expect(res.status).toBe(400);
  });
});

describe("EDT-03 Studio conflict UI", () => {
  const html = renderStudioHtml("Edt03App", "src/App.nv");

  it("renders the three-column conflict panel and controls", () => {
    expect(html).toContain('id="editor-conflict"');
    expect(html).toContain('id="conflict-base"');
    expect(html).toContain('id="conflict-ours"');
    expect(html).toContain('id="conflict-theirs"');
    expect(html).toContain("resolveSourceConflict('mine')");
    expect(html).toContain("resolveSourceConflict('theirs')");
    expect(html).toContain("resolveSourceConflict('merged')");
  });

  it("wires the base hash into the save path", () => {
    expect(html).toContain("editorBaseHash");
    expect(html).toContain("showSourceConflict");
    expect(html).toContain("hideSourceConflict");
  });

  it("the injected Studio script parses as valid JavaScript", () => {
    const start = html.indexOf("<script>") + 8;
    const end = html.lastIndexOf("</script>");
    const js = html.slice(start, end);
    expect(js.length).toBeGreaterThan(1000);
    expect(() => new Function(js)).not.toThrow();
  });
});
