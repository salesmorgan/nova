import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { DevServer, renderStudioHtml } from "@nova/web-engine";

const createdDirs: string[] = [];
const activeServers: DevServer[] = [];

function tmpProject(): string {
  const dir = path.join(
    process.cwd(),
    `edt01-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "Edt01App", version: "0.1.0", schemaVersion: 1, entry: "src/App.nv" }),
    "utf-8"
  );
  fs.writeFileSync(
    path.join(dir, "src", "App.nv"),
    `component Edt01App { render { view(class: "root") { text(content: "Hello") } } }`,
    "utf-8"
  );
  createdDirs.push(dir);
  return dir;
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

async function startServer(): Promise<{ dir: string; base: string }> {
  const dir = tmpProject();
  const server = new DevServer();
  activeServers.push(server);
  const port = await server.start(dir, 0);
  return { dir, base: `http://127.0.0.1:${port}` };
}

function styleKeysUsedInInspector(html: string): string[] {
  const keys = new Set<string>();
  const re = /updateStyle\(\\?'([^'\\]+)\\?'/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) keys.add(m[1]);
  return [...keys].sort();
}

describe("GAP-EDT-01 full inspector controls", () => {
  it("exposes layout, spacing, typography and border controls wired to set_style", () => {
    const html = renderStudioHtml("Edt01App", "src/App.nv");
    const keys = new Set(styleKeysUsedInInspector(html));

    // Layout
    for (const k of ["display", "flex-direction", "justify-content", "align-items", "flex-wrap", "gap", "position", "overflow"]) {
      expect(keys.has(k), `missing layout control: ${k}`).toBe(true);
    }
    // Spacing & sizing
    for (const k of ["padding", "margin", "width", "height"]) {
      expect(keys.has(k), `missing spacing control: ${k}`).toBe(true);
    }
    // Typography
    for (const k of ["font-family", "font-weight", "font-size", "line-height", "letter-spacing", "text-align", "color"]) {
      expect(keys.has(k), `missing typography control: ${k}`).toBe(true);
    }
    // Borders & appearance
    for (const k of ["border-width", "border-style", "border-color", "border-radius", "box-shadow", "background"]) {
      expect(keys.has(k), `missing border control: ${k}`).toBe(true);
    }

    expect(html).toContain("Typography");
    expect(html).toContain("Borders");
  });

  it("persists inspector style edits to the Nova source", async () => {
    const { dir, base } = await startServer();

    const projData = await (await fetch(`${base}/__nova_api/project`)).json();
    const rootId = projData.document.id;

    const edits: Array<[string, string]> = [
      ["font-family", "Georgia"],
      ["font-weight", "700"],
      ["line-height", "1.5"],
      ["text-align", "center"],
      ["border-width", "2px"],
      ["border-style", "dashed"],
      ["border-color", "#ff0000"],
      ["gap", "12px"],
    ];
    for (const [property, value] of edits) {
      const res = await fetch(`${base}/__nova_api/operation`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "set_style", targetId: rootId, property, value }),
      });
      const data = await res.json();
      expect(data.success, `op failed for ${property}`).toBe(true);
    }

    const source = fs.readFileSync(path.join(dir, "src", "App.nv"), "utf-8");
    for (const [property] of edits) {
      expect(source, `source missing style_${property}`).toContain(`style_${property}:`);
    }
    // And the file must re-parse cleanly into the same document model.
    const reparsed = await (await fetch(`${base}/__nova_api/project`)).json();
    const styles = reparsed.document.styles || {};
    expect(styles["font-family"]).toBe("Georgia");
    expect(styles["border-color"]).toBe("#ff0000");
  });
});
