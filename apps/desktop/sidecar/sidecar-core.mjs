/**
 * The sidecar's body, separated from the process entry so the packaged build
 * can bundle it (GAP-PKG-01 Phase 2).
 *
 * The contract with the shell:
 * - one line of JSON on stdout when the server is ready:
 *   `{"type":"ready","port":3000,"studio":"http://127.0.0.1:3000/__nova_studio"}`
 * - optionally one line about an available update (F-76):
 *   `{"type":"update","available":true,"version":"0.2.0",...}`
 * - one line of JSON on stdout when the server stops: `{"type":"stopped"}`
 * - the process exits when the server stops (the shell watches it).
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";

/**
 * The engine identity check (the pragmatic A1/techstack boundary).
 *
 * Inside the packaged layout (`runtime.json` next to the `app/` bundle) the
 * sidecar verifies that it is running **Nova's vendored engine** - the exact
 * Node binary and the exact sidecar bundle whose hashes the packager wrote -
 * before doing anything else. A mismatch fails closed: a swapped engine is
 * not this install's sidecar. In development (no `runtime.json`) the check
 * is skipped and the identity is only reported.
 *
 * @param {(message: string) => void} [emitError]
 * @param {{ scriptPath?: string, version?: string, exit?: (code: number) => void }} [ctx]
 *   injection points for the tests (defaults: the running process).
 * @returns {{ kind: string, node: string, verified: boolean, runtimePath?: string }}
 */
export function verifyEngineIdentity(emitError, ctx = {}) {
  const version = ctx.version ?? process.version;
  const exit = ctx.exit ?? ((code) => process.exit(code));
  const identity = {
    kind: "nova-runtime",
    node: version,
    verified: false,
  };
  try {
    const scriptPath = path.resolve(ctx.scriptPath ?? process.argv[1] ?? "");
    const runtimeFile = path.resolve(path.dirname(scriptPath), "..", "runtime.json");
    if (!fs.existsSync(runtimeFile)) return identity;
    const runtime = JSON.parse(fs.readFileSync(runtimeFile, "utf-8"));
    identity.runtimePath = runtimeFile;
    identity.kind = "nova-runtime-bundled";
    const problems = [];
    const hash = (file) => fs.existsSync(file)
      ? crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")
      : null;
    if (runtime.sidecar?.sha256 && hash(scriptPath) !== runtime.sidecar.sha256) {
      problems.push("the sidecar bundle does not match runtime.json");
    }
    if (runtime.node?.sha256) {
      const nodePath = path.resolve(
        path.dirname(scriptPath),
        "..",
        "node",
        process.platform === "win32" ? "node.exe" : "node"
      );
      if (hash(nodePath) !== runtime.node.sha256) {
        problems.push("the vendored engine binary does not match runtime.json");
      }
    }
    if (runtime.node?.version && runtime.node.version !== version) {
      problems.push(
        `the engine is ${version}, but this install shipped ${runtime.node.version}`
      );
    }
    if (problems.length > 0) {
      emitError?.(
        `The vendored runtime failed verification: ${problems.join("; ")}. ` +
          "Reinstall Nova - the installation is damaged or was modified."
      );
      exit(1);
      // Not reached when exit terminates the process (the real one does).
      return identity;
    }
    identity.verified = true;
  } catch {
    identity.verified = false;
  }
  return identity;
}

export function parseSidecarArgs(argv) {
  const options = { projectDir: process.cwd(), port: 0, applyUpdate: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port") {
      const value = Number(argv[++i]);
      if (Number.isInteger(value) && value >= 0 && value <= 65535) options.port = value;
    } else if (arg === "--apply-update") {
      options.applyUpdate = true;
    } else if (!arg.startsWith("--")) {
      options.projectDir = path.resolve(arg);
    }
  }
  return options;
}

/**
 * The preview's own origin (GAP-SEC-04 Phase B).
 *
 * The Studio is served by the DevServer on 127.0.0.1:PORT. The separate
 * preview window must not share that origin, or its page could read the
 * Studio's DOM/token. This proxy listens on a second loopback port and
 * forwards only the previewable surface (pages, assets, HMR and the canvas
 * relay); the Studio shell and the project API are never proxied. The browser
 * then enforces the origin boundary for real, and the Studio API additionally
 * requires its capability token on every call.
 */
function startPreviewProxy(targetPort) {
  const blocked = (urlPath) =>
    urlPath.startsWith("/__nova_api/") || urlPath === "/__nova_studio" || urlPath === "/studio";
  const server = http.createServer((req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0];
    // The consented recorders (F-67 replay, F-35 analytics) ingest from the
    // previewed page itself; the image utilities (GAP-MED-01: LQIP + image
    // info) are pure read-and-compute calls. They are the only API calls the
    // preview needs.
    const recorder =
      req.method === "POST" &&
      (urlPath === "/__nova_api/replay" ||
        urlPath === "/__nova_api/analytics" ||
        urlPath === "/__nova_api/media/lqip" ||
        urlPath === "/__nova_api/media/image-info");
    if (blocked(urlPath) && !recorder) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("not found");
      return;
    }
    const headers = { ...req.headers, host: `127.0.0.1:${targetPort}` };
    // The DevServer rejects untrusted Origins; the proxy is the trusted
    // boundary and the preview's own origin is not the server's.
    delete headers.origin;
    const upstream = http.request(
      { host: "127.0.0.1", port: targetPort, path: req.url, method: req.method, headers },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      }
    );
    upstream.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      }
      res.end("preview proxy could not reach the server");
    });
    req.pipe(upstream);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({
        port,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

/**
 * Starts the DevServer, reports the port, optionally checks the signed update
 * manifest, and stops on SIGINT/SIGTERM.
 *
 * @param {new () => { start(dir: string, port: number): Promise<number>, stop(): Promise<void> }} DevServer
 * @param {{
 *   argv?: string[],
 *   updateCheck?: (options: object) => Promise<{available: boolean, version: string, platform: string, notes?: string}>,
 *   updateApply?: (options: object) => Promise<unknown>,
 * }} [hooks]
 */
export async function runSidecar(DevServer, hooks = {}) {
  // First, before anything starts: prove this is Nova's vendored engine.
  const engine = verifyEngineIdentity(hooks.emitError ?? ((message) => emit({ type: "error", message })));
  const options = parseSidecarArgs(hooks.argv ?? process.argv.slice(2));
  const server = new DevServer();

  let port;
  try {
    port = await server.start(options.projectDir, options.port);
  } catch (err) {
    emit({ type: "error", message: err instanceof Error ? err.message : String(err) });
    process.exit(1);
  }

  // GAP-SEC-04 Phase B: the preview gets its own origin, and the Studio API
  // requires its capability token for reads as well as writes.
  server.enableCapabilityGating({ gateReads: true });
  const previewProxy = await startPreviewProxy(port);

  // The desktop only opens the separate Preview window when there is
  // actually something to render: a bound .nv entry on disk, or the
  // project's own static index.html (root, src, public, dist, build).
  // Otherwise the empty "Nothing to preview yet" card would read like a
  // stray window; the Studio's embedded Browser view covers those cases.
  const hasPreview = (() => {
    const entry = server.entryFilePath;
    try {
      if (entry && fs.existsSync(entry) && fs.statSync(entry).isFile()) return true;
    } catch {}
    const dir = server.projectDir;
    if (!dir) return false;
    for (const sub of [".", "src", "public", "dist", "build"]) {
      const candidate = path.join(dir, sub, "index.html");
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return true;
      } catch {}
    }
    // A plain multi-page site may have no index.html at all; any top-level
    // HTML page is previewable too (the Browser can navigate from it).
    try {
      const firstHtml = fs
        .readdirSync(dir, { withFileTypes: true })
        .find((entry) => entry.isFile() && /\.html?$/i.test(entry.name));
      if (firstHtml) return true;
    } catch {}
    return false;
  })();

  emit({
    type: "ready",
    port,
    studio: `http://127.0.0.1:${port}/__nova_studio`,
    preview: `http://127.0.0.1:${previewProxy.port}/`,
    // The desktop shell keeps the separate preview window closed when
    // nothing is bound yet (a Welcome-screen boot) or when the bound
    // folder has nothing previewable: an empty preview window would
    // look like a stray terminal / dead end.
    hasProject: !!(server.projectDir || server.entryFilePath),
    hasPreview,
    engine,
  });

  // F-76: auto-update. The check runs in the background; a failure never
  // stops the editor (an offline machine is not a broken install).
  const manifestUrl = process.env.NOVA_UPDATE_MANIFEST;
  const publicKey = process.env.NOVA_UPDATE_PUBLIC_KEY;
  if (manifestUrl && publicKey && hooks.updateCheck) {
    void (async () => {
      try {
        const check = await hooks.updateCheck({
          manifestUrl,
          publicKey,
          currentVersion: process.env.NOVA_VERSION ?? "0.0.0",
          allowUnsigned: process.env.NOVA_UPDATE_ALLOW_UNSIGNED === "1",
        });
        if (check.available) {
          emit({ type: "update", available: true, version: check.version, platform: check.platform, notes: check.notes });
          if (process.env.NOVA_AUTO_UPDATE === "1" && hooks.updateApply) {
            await hooks.updateApply({
              manifestUrl,
              publicKey,
              currentVersion: process.env.NOVA_VERSION ?? "0.0.0",
              apply: true,
              allowUnsigned: process.env.NOVA_UPDATE_ALLOW_UNSIGNED === "1",
            });
          }
        }
      } catch (err) {
        emit({ type: "update", available: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
  }

  const shutdown = async () => {
    try {
      await previewProxy.close();
    } catch {}
    try {
      await server.stop();
    } catch {
      // The shell is going away anyway.
    }
    emit({ type: "stopped" });
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  return { port, previewPort: previewProxy.port, server };
}
