import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { verifyEngineIdentity } from "../apps/desktop/sidecar/sidecar-core.mjs";

/** A fake packaged layout: <root>/app/script.cjs + <root>/runtime.json. */
function makeRuntime(extra: Record<string, unknown> = {}): { root: string; scriptPath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nova-engine-"));
  const scriptPath = path.join(root, "app", "nova-sidecar.cjs");
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(scriptPath, "sidecar");
  // The vendored engine binary is faked with a readable file.
  fs.mkdirSync(path.join(root, "node"), { recursive: true });
  const enginePath = path.join(root, "node", process.platform === "win32" ? "node.exe" : "node");
  fs.writeFileSync(enginePath, "engine");
  const hash = (file: string) =>
    crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const runtime = {
    sidecar: { sha256: hash(scriptPath) },
    node: { version: process.version, sha256: hash(enginePath) },
    ...extra,
  };
  fs.writeFileSync(
    path.join(root, "runtime.json"),
    JSON.stringify(runtime, null, 2)
  );
  return { root, scriptPath };
}

describe("engine identity (the pragmatic Nova-only runtime boundary)", () => {
  it("reports an identity outside the packaged layout (development)", () => {
    const seen: string[] = [];
    const identity = verifyEngineIdentity((m) => seen.push(m), {
      scriptPath: path.join(os.tmpdir(), "nowhere", "app", "x.cjs"),
    });
    expect(identity.kind).toBe("nova-runtime");
    expect(identity.verified).toBe(false);
    expect(identity.runtimePath).toBeUndefined();
    expect(seen).toHaveLength(0);
  });

  it("verifies and marks the bundled engine when everything matches", () => {
    const { scriptPath } = makeRuntime();
    const identity = verifyEngineIdentity(undefined, { scriptPath });
    expect(identity.kind).toBe("nova-runtime-bundled");
    expect(identity.verified).toBe(true);
    expect(identity.runtimePath).toBeTruthy();
  });

  it("fails closed when the sidecar bundle was swapped", () => {
    const { scriptPath } = makeRuntime();
    fs.writeFileSync(scriptPath, "tampered");
    const seen: string[] = [];
    let exited = 0;
    const identity = verifyEngineIdentity(
      (m) => seen.push(m),
      { scriptPath, exit: (code) => (exited = code) }
    );
    expect(identity.verified).toBe(false);
    expect(exited).toBe(1);
    expect(seen.join(" ")).toMatch(/sidecar bundle does not match runtime\.json/);
  });

  it("fails closed when the vendored engine binary was swapped", () => {
    const { scriptPath, root } = makeRuntime();
    fs.writeFileSync(path.join(root, "node", process.platform === "win32" ? "node.exe" : "node"), "engine-tampered");
    const seen: string[] = [];
    let exited = 0;
    const identity = verifyEngineIdentity(
      (m) => seen.push(m),
      { scriptPath, exit: (code) => (exited = code) }
    );
    expect(identity.verified).toBe(false);
    expect(exited).toBe(1);
    expect(seen.join(" ")).toMatch(/engine binary does not match/);
  });

  it("fails closed on an engine version drift", () => {
    const { scriptPath } = makeRuntime({ node: { version: "v9.9.9", sha256: crypto.randomBytes(32).toString("hex") } });
    const seen: string[] = [];
    let exited = 0;
    verifyEngineIdentity(
      (m) => seen.push(m),
      { scriptPath, exit: (code) => (exited = code) }
    );
    expect(exited).toBe(1);
    expect(seen.join(" ")).toMatch(/this install shipped v9\.9\.9/);
  });
});
