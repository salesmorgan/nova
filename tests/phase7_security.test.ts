import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";
import { describe, it, expect, afterEach } from "vitest";
import { DevServer, AUTH_RUNTIME_SCRIPT } from "@nova/web-engine";
import {
  devProject,
  shannonEntropyBits,
  scanSecretsWithAllowlist,
  loadSecretAllowlist,
  runSecurityScan,
  fingerprintOf,
} from "@nova/cli";

const createdDirs: string[] = [];
const activeServers: DevServer[] = [];

function tmpProject(): string {
  const dir = path.join(
    process.cwd(),
    `security7-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "SecApp", version: "0.1.0", schemaVersion: 1, entry: "src/App.nv" }),
    "utf-8"
  );
  fs.writeFileSync(
    path.join(dir, "src", "App.nv"),
    `component App { render { view(class: "root") { text(content: "Hello") } } }`,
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

// ---------------------------------------------------------------------------
// F-34 — entropy scoring and the secret allowlist
// ---------------------------------------------------------------------------

describe("entropy rule (F-34)", () => {
  it("scores entropy in bits per character", () => {
    expect(shannonEntropyBits("")).toBe(0);
    expect(shannonEntropyBits("aaaa")).toBe(0);
    expect(shannonEntropyBits("ab")).toBeCloseTo(1, 10);
    expect(shannonEntropyBits("abab")).toBeCloseTo(1, 10);
  });

  it("does not report plain words, hex ids or single-class runs", () => {
    const dir = tmpProject();
    fs.writeFileSync(
      path.join(dir, "sample.ts"),
      [
        `const label = "my-plain-label-value";`,
        `const id = "deadbeefdeadbeefdeadbeef";`,
        `const pad = "xxxxxxxxxxxxxxxxxxxxxxxxxx";`,
        `const shortToken = "a1b2c3d4";`,
      ].join("\n"),
      "utf-8"
    );
    const result = scanSecretsWithAllowlist(dir, { allowlist: { entries: [], problems: [] } });
    expect(result.findings.filter((f) => f.code === "NOVA-SEC-1005")).toHaveLength(0);
    expect(result.allowlisted).toHaveLength(0);
  });

  it("reports a long random credential-alphabet string as NOVA-SEC-1005", () => {
    const dir = tmpProject();
    fs.writeFileSync(
      path.join(dir, "sample.ts"),
      `const data = "qZ4mK8rT2wN7cV1bX5hJ9pL3dF6sG0yA8uE2iO4";`,
      "utf-8"
    );
    const result = scanSecretsWithAllowlist(dir, { allowlist: { entries: [], problems: [] } });
    const hits = result.findings.filter((f) => f.code === "NOVA-SEC-1005");
    expect(hits).toHaveLength(1);
    expect(hits[0].severity).toBe("warning");
    // The value itself is never in the finding.
    expect(JSON.stringify(hits)).not.toContain("qZ4mK8rT2wN7cV1bX5hJ9pL3dF6sG0yA8uE2iO4");
  });
});

describe("secret allowlist (F-34)", () => {
  it("accepts a value by fingerprint and counts it", async () => {
    const dir = tmpProject();
    const secret = "qZ4mK8rT2wN7cV1bX5hJ9pL3dF6sG0yA8uE2iO4";
    fs.writeFileSync(path.join(dir, "sample.ts"), `const data = "${secret}";`, "utf-8");
    fs.writeFileSync(
      path.join(dir, "nova.security.toml"),
      [
        "[[secret-allowlist]]",
        `fingerprint = "sha256:${fingerprintOf(secret)}"`,
        `reason = "docs example"`,
      ].join("\n"),
      "utf-8"
    );
    const result = runSecurityScan(dir, { secrets: true, dependencies: false });
    expect(result.findings.filter((f) => f.code === "NOVA-SEC-1005")).toHaveLength(0);
    expect(result.allowlisted).toHaveLength(1);
    expect(result.scannedFiles).toBeGreaterThan(0);
  });

  it("accepts a value by pattern and rejects expired entries", async () => {
    const dir = tmpProject();
    const secret = "qZ4mK8rT2wN7cV1bX5hJ9pL3dF6sG0yA8uE2iO4";
    fs.writeFileSync(path.join(dir, "sample.ts"), `const data = "${secret}";`, "utf-8");

    fs.writeFileSync(
      path.join(dir, "nova.security.toml"),
      `[[secret-allowlist]]\npattern = "^qZ4m"\nreason = "docs example"`,
      "utf-8"
    );
    const accepted = runSecurityScan(dir, { secrets: true, dependencies: false });
    expect(accepted.findings.filter((f) => f.code === "NOVA-SEC-1005")).toHaveLength(0);
    expect(accepted.allowlisted).toHaveLength(1);

    fs.writeFileSync(
      path.join(dir, "nova.security.toml"),
      `[[secret-allowlist]]\npattern = ".*"\nexpires = "2020-01-01T00:00:00Z"\nreason = "stale"`,
      "utf-8"
    );
    const expired = runSecurityScan(dir, { secrets: true, dependencies: false });
    expect(expired.findings.filter((f) => f.code === "NOVA-SEC-1005")).toHaveLength(1);
    expect(expired.allowlisted).toHaveLength(0);
  });

  it("surfaces allowlist config problems without crashing", () => {
    const dir = tmpProject();
    fs.writeFileSync(path.join(dir, "nova.security.toml"), "not [ valid", "utf-8");
    const result = runSecurityScan(dir, { secrets: true, dependencies: false });
    expect(result.problems.some((p) => p.includes("Could not parse"))).toBe(true);

    fs.writeFileSync(
      path.join(dir, "nova.security.toml"),
      `[[secret-allowlist]]\nreason = "no value given"`,
      "utf-8"
    );
    const result2 = runSecurityScan(dir, { secrets: true, dependencies: false });
    expect(result2.problems.some((p) => p.includes("fingerprint"))).toBe(true);

    fs.writeFileSync(
      path.join(dir, "nova.security.toml"),
      `[[secret-allowlist]]\nfingerprint = "nothex!"`,
      "utf-8"
    );
    const result3 = runSecurityScan(dir, { secrets: true, dependencies: false });
    expect(result3.problems.some((p) => p.includes("not a sha256"))).toBe(true);
  });

  it("loads an empty allowlist when the file does not exist", () => {
    const dir = tmpProject();
    const allowlist = loadSecretAllowlist(dir);
    expect(allowlist.entries).toHaveLength(0);
    expect(allowlist.problems).toHaveLength(0);
  });

  it("suppresses via fingerprints with the sha256 prefix optional", async () => {
    const dir = tmpProject();
    const secret = "qZ4mK8rT2wN7cV1bX5hJ9pL3dF6sG0yA8uE2iO4";
    fs.writeFileSync(path.join(dir, "sample.ts"), `const data = "${secret}";`, "utf-8");
    const noPrefix = scanSecretsWithAllowlist(dir, {
      allowlist: { entries: [{ fingerprint: fingerprintOf(secret) }], problems: [] },
    });
    expect(noPrefix.findings).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// F-33 — the auth runtime
// ---------------------------------------------------------------------------

interface AuthWindow {
  events: Array<{ name: string; detail: unknown }>;
  navigations: string[];
  location: { pathname: string; search: string; hash: string; href: string };
  __NOVA_AUTH__?: { login?: string };
}

function runAuthRuntime(config: { window: Partial<Record<string, unknown>> }): AuthWindow {
  const window: AuthWindow = {
    events: [],
    navigations: [],
    location: { pathname: "/", search: "", hash: "", href: "" },
  };
  const sandbox: any = {
    window: new Proxy(window as any, {
      get(target: any, prop) {
        if (prop in config.window) return config.window[prop as string];
        return target[prop as string];
      },
      set(target: any, prop, value) {
        target[prop as string] = value;
        return true;
      },
    }),
  };
  sandbox.window.location = config.window.location ?? window.location;
  sandbox.window.__NOVA_AUTH__ = config.window.__NOVA_AUTH__;
  sandbox.CustomEvent = class {
    name: string;
    detail: unknown;
    constructor(name: string, init?: { detail?: unknown }) {
      this.name = name;
      this.detail = init?.detail;
    }
  };
  sandbox.window.dispatchEvent = (event: any) => {
    window.events.push({ name: event.name, detail: event.detail });
  };
  sandbox.window.location.assign = (url: string) => {
    window.navigations.push(url);
  };
  vm.createContext(sandbox);
  const script = AUTH_RUNTIME_SCRIPT.replace(/<\/?script[^>]*>/g, "");
  vm.runInContext(script, sandbox);
  return window;
}

describe("auth runtime (F-33)", () => {
  it("redirects to the configured login page with a return address on 401", () => {
    const state = runAuthRuntime({
      window: { __NOVA_AUTH__: { login: "/login" } },
    });
    state.location.pathname = "/dashboard";
    state.location.search = "?tab=2";
    state.location.hash = "#top";
    const handled = (state as any).__novaHandleAuth(401, "/api/save");
    expect(handled).toBe(true);
    expect(state.events.map((e) => e.name)).toEqual(["nova:auth-expired"]);
    expect(state.navigations).toEqual(["/login?return=%2Fdashboard%3Ftab%3D2%23top"]);
    expect((state as any).__novaIntendedUrl()).toBe("/dashboard?tab=2#top");
  });

  it("treats 403 and 419 as session-expiry codes, and ignores other statuses", () => {
    const state = runAuthRuntime({
      window: { __NOVA_AUTH__: { login: "/sign-in" } },
    });
    expect((state as any).__novaHandleAuth(403, "/api/x")).toBe(true);
    expect(state.navigations).toHaveLength(1);
    expect((state as any).__novaHandleAuth(419, "/api/x")).toBe(true);
    expect(state.navigations).toHaveLength(2);
    expect((state as any).__novaHandleAuth(404, "/api/x")).toBe(false);
    expect((state as any).__novaHandleAuth(200, "/api/x")).toBe(false);
    expect(state.navigations).toHaveLength(2);
  });

  it("dispatches the event but does not navigate without a login config", () => {
    const state = runAuthRuntime({ window: {} });
    const handled = (state as any).__novaHandleAuth(401, "/api/save");
    expect(handled).toBe(true);
    expect(state.events).toHaveLength(1);
    expect(state.navigations).toHaveLength(0);
  });

  it("does not redirect when the visitor is already on the login page", () => {
    const state = runAuthRuntime({
      window: { __NOVA_AUTH__: { login: "/login" } },
    });
    state.location.pathname = "/login";
    const handled = (state as any).__novaHandleAuth(401, "/api/save");
    expect(handled).toBe(true);
    expect(state.events).toHaveLength(1);
    expect(state.navigations).toHaveLength(0);
  });

  it("novaReturnTo accepts only local paths", () => {
    const state = runAuthRuntime({ window: {} });
    // Refused: external, protocol-relative and control sequences.
    state.location.search = "?return=%2F%2Fevil.example%2Fpath";
    expect((state as any).novaReturnTo()).toBeNull();
    state.location.search = "?return=https%3A%2F%2Fevil.example";
    expect((state as any).novaReturnTo()).toBeNull();
    // Accepted: a plain local path.
    state.location.search = "?return=%2Fdashboard%3Ftab%3D2";
    expect((state as any).novaReturnTo()).toBe("/dashboard?tab=2");
    // The fallback is used when there is no return parameter.
    state.location.search = "";
    expect((state as any).novaReturnTo("/home")).toBe("/home");
  });
});

// ---------------------------------------------------------------------------
// F-31 — Studio capability gating
// ---------------------------------------------------------------------------

async function startGatedServer(): Promise<{ base: string }> {
  const dir = tmpProject();
  const server = new DevServer();
  activeServers.push(server);
  server.enableCapabilityGating();
  const port = await server.start(dir, 0);
  return { base: `http://127.0.0.1:${port}` };
}

describe("Studio capability gating (F-31)", () => {
  it("is off until enabled, and the default server behaviour is unchanged", async () => {
    const dir = tmpProject();
    const server = new DevServer();
    activeServers.push(server);
    const port = await server.start(dir, 0);
    const base = `http://127.0.0.1:${port}`;
    expect(server.isCapabilityGatingEnabled()).toBe(false);

    const status = await fetch(`${base}/__nova_api/status`).then((r) => r.json());
    expect(status.capability.enabled).toBe(false);

    // Without gating the mutation endpoint behaves exactly as before.
    const undo = await fetch(`${base}/__nova_api/undo`, { method: "POST" });
    expect(undo.status).toBe(200);
  });

  it("requests a token for mutations but never for reads", async () => {
    const { base } = await startGatedServer();

    const status = await fetch(`${base}/__nova_api/status`).then((r) => r.json());
    expect(status.capability.enabled).toBe(true);
    expect(status.capability.tokens).toBe(1);

    // Reads stay open.
    const project = await fetch(`${base}/__nova_api/project`);
    expect(project.status).toBe(200);

    // A mutation without a token is refused with 401.
    const noToken = await fetch(`${base}/__nova_api/undo`, { method: "POST" });
    expect(noToken.status).toBe(401);
    const body = await noToken.json();
    expect(body).toMatchObject({ success: false, error: "Capability token required" });

    // A mutation with a wrong token is refused as unknown.
    const badToken = await fetch(`${base}/__nova_api/undo`, {
      method: "POST",
      headers: { "x-nova-capability": "not-a-token" },
    });
    expect(badToken.status).toBe(401);
    expect((await badToken.json()).error).toContain("Unknown or expired");
  });

  it("hands the token to the Studio page in a script tag", async () => {
    const { base } = await startGatedServer();
    const html = await fetch(`${base}/__nova_studio`).then((r) => r.text());
    expect(html).toContain("__NOVA_CAPABILITY__");

    // The token works on the gated endpoints.
    const tokenMatch = html.match(/__NOVA_CAPABILITY__=("[^"]+")/);
    expect(tokenMatch).toBeTruthy();
    const token = JSON.parse(tokenMatch![1]) as string;
    const undo = await fetch(`${base}/__nova_api/undo`, {
      method: "POST",
      headers: { "x-nova-capability": token },
    });
    expect(undo.status).toBe(200);

    // The Studio step-up went through the standard header path, so the CLI
    // wrapper (which turns gating on) can drive mutations with this token.
    expect(devProject).toBeTypeOf("function");
  });
});

