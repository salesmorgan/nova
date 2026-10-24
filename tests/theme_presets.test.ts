import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Tokenizer, Parser } from "@nova/language";
import {
  NOVA_THEME_PRESETS,
  resolveNovaThemePreset,
  validateProjectManifest,
  NovaProjectManifest,
} from "@nova/project-model";
import { DevServer, WebCompiler, renderStudioHtml } from "@nova/web-engine";
import { DiagnosticCodes } from "@nova/diagnostics";
import * as fs from "node:fs";
import * as path from "node:path";

function parse(src: string) {
  const result = new Parser(new Tokenizer(src).tokenize(), "App.nv", 1, 1).parse();
  if (!result.root) throw new Error("expected a root element");
  return result.root;
}

const SOURCE = `component App {
  state themeLabel = "dark"
  render {
    view {
      text(content: "Theme: {themeLabel}")
      button(label: "Light", onClick: "setTheme('light')")
      button(label: "Toggle", onClick: "toggleTheme()")
    }
  }
}`;

function extractScripts(html: string): { attrs: string; body: string }[] {
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  const out: { attrs: string; body: string }[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    if (/\bsrc\s*=/.test(match[1] || "")) continue;
    out.push({ attrs: match[1] || "", body: match[2] });
  }
  return out;
}

function loadRuntime(html: string, prefersDark: boolean) {
  const reactivity = extractScripts(html).find((script) => script.attrs.includes("__nova_reactivity"));
  if (!reactivity) throw new Error("expected the reactivity script");
  const attrs: Record<string, string> = {};
  const events: { type: string; detail?: unknown }[] = [];
  const win: any = {
    __nova_state: {},
    addEventListener() {},
    dispatchEvent(event: { type: string; detail?: unknown }) {
      events.push({ type: event.type, detail: event.detail });
      return true;
    },
    location: { origin: "http://localhost", href: "http://localhost/" },
    localStorage: {
      value: "",
      getItem() { return this.value || null; },
      setItem(_key: string, value: string) { this.value = value; },
    },
    matchMedia: () => ({ matches: prefersDark }),
    parent: undefined,
  };
  const documentElement = {
    getAttribute(name: string) { return attrs[name] ?? null; },
    setAttribute(name: string, value: string) { attrs[name] = value; },
  };
  const doc = {
    documentElement,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  class CustomEventStub {
    type: string;
    detail?: unknown;
    constructor(type: string, init?: { detail?: unknown }) {
      this.type = type;
      this.detail = init?.detail;
    }
  }
  const fn = new Function("window", "document", "CustomEvent", "localStorage", reactivity.body);
  fn(win, doc, CustomEventStub, win.localStorage);
  return { win, attrs, events };
}

describe("F-52: fixed theme presets", () => {
  it("ships distinct light and dark palettes for every preset", () => {
    expect(NOVA_THEME_PRESETS.length).toBeGreaterThanOrEqual(5);
    const names = new Set<string>();
    for (const preset of NOVA_THEME_PRESETS) {
      expect(preset.name).toBeTruthy();
      expect(preset.label).toBeTruthy();
      expect(names.has(preset.name)).toBe(false);
      names.add(preset.name);
      for (const mode of ["light", "dark"] as const) {
        const palette = preset[mode];
        for (const value of Object.values(palette)) {
          expect(typeof value).toBe("string");
          expect(value.trim().length).toBeGreaterThan(0);
        }
        expect(palette.primaryColor).not.toBe("");
      }
    }
    expect(resolveNovaThemePreset("midnight")?.name).toBe("midnight");
    expect(resolveNovaThemePreset("ocean")?.name).toBe("ocean");
    expect(resolveNovaThemePreset("unknown")).toBeUndefined();
  });

  it("validates themePreset and warns for an unknown preset", () => {
    const manifest = (themePreset: unknown): NovaProjectManifest =>
      ({
        name: "Themed",
        version: "0.1.0",
        schemaVersion: 1,
        entry: "src/index.nv",
        settings: { themePreset: themePreset as string },
      }) as NovaProjectManifest;

    const valid = validateProjectManifest(manifest("ocean"));
    expect(valid.valid).toBe(true);
    expect(valid.diagnostics.some((d) => d.code === DiagnosticCodes.PROJ_INVALID_CONFIG && d.severity === "error")).toBe(false);

    const unknown = validateProjectManifest(manifest("dusk"));
    expect(unknown.valid).toBe(true);
    expect(unknown.diagnostics.some((d) => d.severity === "warning" && /Unknown theme preset/.test(d.message))).toBe(true);

    const empty = validateProjectManifest(manifest(""));
    expect(empty.valid).toBe(false);
    expect(empty.diagnostics.some((d) => d.code === DiagnosticCodes.PROJ_INVALID_CONFIG)).toBe(true);
  });
});

describe("F-38/F-52: compiled theme palettes", () => {
  it("emits both palettes, the boot script and a data-nova-theme mode", () => {
    const html = new WebCompiler().compileToHtml(parse(SOURCE), {
      enableReactivity: true,
      state: { themeLabel: "dark" },
      theme: "system",
      themePreset: "ocean",
    });

    expect(html).toContain('<html lang="en" data-nova-theme="system">');
    expect(html).toContain('__nova_theme_boot');
    expect(html).toContain(":root[data-nova-theme=\"light\"]");
    expect(html).toContain(":root[data-nova-theme=\"dark\"]");
    expect(html).toContain("@media (prefers-color-scheme: dark)");
    expect(html).toContain("--nova-primary: #0369a1");
    expect(html).toContain("--nova-primary: #22d3ee");
    expect(html).toContain("--nova-surface: #ffffff");
    expect(html).toContain("--nova-surface: #0c4a6e");
    expect(html).toContain("background: var(--nova-bg); color: var(--nova-text);");
  });

  it("lets themeTokens override the preset in both modes", () => {
    const html = new WebCompiler().compileToHtml(parse(SOURCE), {
      enableReactivity: true,
      theme: "light",
      themePreset: "forest",
      themeTokens: { primaryColor: "#ff0000", surfaceColor: "#eeeeee" },
    });
    expect(html).toContain("--nova-primary: #ff0000");
    expect(html).toContain("--nova-surface: #eeeeee");
    expect(html).not.toContain("--nova-primary: #047857");
    expect(html).not.toContain("--nova-primary: #34d399");
  });
});

describe("F-38: runtime theme switching", () => {
  it("sets, persists and announces a theme mode", () => {
    const html = new WebCompiler().compileToHtml(parse(SOURCE), {
      enableReactivity: true,
      state: { themeLabel: "dark" },
    });
    const { win, attrs, events } = loadRuntime(html, false);

    expect(win.setNovaTheme("light")).toBe(true);
    expect(attrs["data-nova-theme"]).toBe("light");
    expect(win.localStorage.value).toBe("light");
    expect(events.some((event) => event.type === "nova:theme-changed")).toBe(true);

    expect(win.setNovaTheme("sepia")).toBe(false);
    expect(attrs["data-nova-theme"]).toBe("light");
  });

  it("toggles from the current mode and handles system", () => {
    const html = new WebCompiler().compileToHtml(parse(SOURCE), {
      enableReactivity: true,
      state: { themeLabel: "dark" },
    });
    const { win, attrs } = loadRuntime(html, false);
    attrs["data-nova-theme"] = "dark";
    expect(win.toggleNovaTheme()).toBe(true);
    expect(attrs["data-nova-theme"]).toBe("light");
    expect(win.toggleNovaTheme()).toBe(true);
    expect(attrs["data-nova-theme"]).toBe("dark");

    attrs["data-nova-theme"] = "system";
    expect(win.toggleNovaTheme()).toBe(true);
    expect(attrs["data-nova-theme"]).toBe("dark");
  });

  it("exposes the declarative actions to the action evaluator", () => {
    const html = new WebCompiler().compileToHtml(parse(SOURCE), {
      enableReactivity: true,
      state: { themeLabel: "dark" },
    });
    const { win, attrs } = loadRuntime(html, false);
    const evalAction: (action: string) => boolean = win.__nova_eval_action;
    expect(evalAction("setTheme('light')")).toBe(true);
    expect(attrs["data-nova-theme"]).toBe("light");
    expect(evalAction("toggleTheme()")).toBe(true);
    expect(attrs["data-nova-theme"]).toBe("dark");
    expect(evalAction("setTheme('neon')")).toBe(false);
  });
});

describe("F-52: the Studio preset picker", () => {
  it("ships the fixed presets and persists the selected one", () => {
    const html = renderStudioHtml("App", "index.nv");
    expect(html).toContain("THEME_PRESETS");
    expect(html).toContain("applyThemePreset");
    expect(html).toContain("Midnight");
    expect(html).toContain("Ocean");
    expect(html).toContain("themePreset: currentThemePreset");
    for (const script of extractScripts(html)) {
      expect(() => new Function(script.body)).not.toThrow();
    }
  });
});

describe("F-52: the theme API", () => {
  let dir = "";
  let server: DevServer;
  let port = 0;

  beforeEach(async () => {
    dir = path.join(process.cwd(), `tmp-theme-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "nova.project.json"),
      JSON.stringify(
        {
          name: "Themed",
          version: "0.1.0",
          schemaVersion: 1,
          entry: "src/index.nv",
          settings: { theme: "dark", themePreset: "ocean" },
        },
        null,
        2
      )
    );
    fs.writeFileSync(path.join(dir, "src", "index.nv"), 'component App { render { view { text(content: "hi") } } }');
    server = new DevServer();
    port = await server.start(path.join(dir, "src", "index.nv"), 0);
  });

  afterEach(async () => {
    await server.stop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("serves the preset and saves a new one", async () => {
    const initial = (await (await fetch(`http://127.0.0.1:${port}/__nova_api/project`)).json()) as any;
    expect(initial.themePreset).toBe("ocean");

    const res = await fetch(`http://127.0.0.1:${port}/__nova_api/theme`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ theme: "light", themePreset: "sunset" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.themePreset).toBe("sunset");

    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "nova.project.json"), "utf-8"));
    expect(manifest.settings.theme).toBe("light");
    expect(manifest.settings.themePreset).toBe("sunset");
  });

  it("clears the preset when the client resets it", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/__nova_api/theme`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ themePreset: "" }),
    });
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.themePreset).toBeUndefined();
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "nova.project.json"), "utf-8"));
    expect(manifest.settings.themePreset).toBeUndefined();
  });
});
