import * as fs from "node:fs";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { DiagnosticCodes } from "@nova/diagnostics";
import type { Diagnostic } from "@nova/diagnostics";

/**
 * The sandboxed plugin host (EXT-01, Phase 2b).
 *
 * A plugin is a package that ships a `nova.plugin.json`:
 *
 *   {
 *     "entry": "plugin.worker.js",
 *     "capabilities": { "fs": ["./src"], "network": ["api.example.com"] }
 *   }
 *
 * The plugin's code runs in a **worker** - it never touches the page, the
 * DOM or the project's files directly. Everything privileged goes through
 * the host, and the host checks the **capability** for every single call
 * before it does anything. A call that was not approved is refused and
 * reported as `NOVA-EXT-8002` ("Plugin permission denied").
 *
 * The capability strings are the same ones the permission store already
 * uses: `fs:<path>` and `network:<host>`. The store is the single source
 * of truth; the host only asks "is this granted?".
 */

/** The plugin's own manifest, in the package. */
export interface PluginManifest {
  /** The worker script, relative to the package root. */
  entry?: string;
  /** The capabilities the plugin asks for. */
  capabilities?: {
    fs?: string[];
    network?: string[];
  };
  /** The plugin API version the plugin was written against. */
  apiVersion?: number;
}

/** The plugin API version this host speaks. */
export const PLUGIN_API_VERSION = 1;

/**
 * "Is this capability granted to this package?" The permission store
 * answers it; the host does not know about files or expiry.
 */
export type CapabilityResolver = (packageName: string, capability: string) => boolean;

/** The worker a plugin runs in. */
export interface PluginWorker {
  /** Call an operation the plugin exports. */
  call(operation: string, args: unknown): Promise<unknown>;
  /** Shut the worker down. */
  terminate(): Promise<void>;
}

/** A plugin the host found. */
export interface DiscoveredPlugin {
  /** The package name. */
  name: string;
  /** The package's directory. */
  dir: string;
  /** The absolute path of the worker script. */
  entry: string;
  /** The capabilities the plugin declares. */
  declared: { fs: string[]; network: string[] };
  /** The API version the plugin was written against. */
  apiVersion: number;
}

export interface PluginHostOptions {
  /** The project's root. */
  projectDir: string;
  /** The permission store's answer to "is this capability granted?". */
  resolveCapability: CapabilityResolver;
  /** The worker factory. The tests inject their own. */
  createWorker?: (script: string) => PluginWorker;
}

/** The error a denied call raises. */
export class PluginPermissionError extends Error {
  readonly code = DiagnosticCodes.EXT_PERMISSION_DENIED;
  constructor(
    readonly packageName: string,
    readonly capability: string
  ) {
    super(
      `The plugin '${packageName}' asked for '${capability}', which the project has not approved.`
    );
    this.name = "PluginPermissionError";
  }
}

/** The error a call that is not declared raises. */
export class PluginOperationError extends Error {
  constructor(operation: string) {
    super(`'${operation}' is not a host operation.`);
    this.name = "PluginOperationError";
  }
}

/**
 * The host operations a plugin may call. Every one of them is privileged,
 * and every one of them is checked.
 */
export const PLUGIN_HOST_OPERATIONS = ["fs.read", "network.fetch", "log"] as const;
export type PluginHostOperation = (typeof PLUGIN_HOST_OPERATIONS)[number];

/**
 * The capability a host operation needs.
 *
 * `fs.read` needs `fs:<path>` for the exact path; `network.fetch` needs
 * `network:<host>` for the host it talks to. `log` needs nothing: it only
 * writes to the console.
 */
export function capabilityForOperation(
  operation: string,
  args: { path?: string; url?: string; message?: string } | undefined
): string | null {
  if (operation === "fs.read") {
    const target = String(args?.path ?? "");
    return target ? `fs:${target}` : null;
  }
  if (operation === "network.fetch") {
    const url = String(args?.url ?? "");
    if (!url) return null;
    try {
      return `network:${new URL(url).host}`;
    } catch {
      return null;
    }
  }
  return null;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/**
 * The worker that runs a plugin, over the plugin protocol.
 *
 * The plugin's script speaks three messages:
 *   - `{ __novaType: "plugin-result", id, ok, value, error }` - the answer
 *     to a call.
 *   - `{ __novaType: "plugin-host-call", id, operation, args }` - the plugin
 *     asks the host for something privileged.
 *   - `{ __novaType: "plugin-host-result", id, ok, value, error }` - the
 *     host's answer.
 */
export class NodePluginWorker implements PluginWorker {
  private worker: Worker;
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  private host: {
    call: (operation: string, args: any) => Promise<unknown>;
  };

  constructor(script: string, host: { call: (operation: string, args: any) => Promise<unknown> }) {
    this.host = host;
    this.worker = new Worker(script);
    this.worker.on("message", (message: any) => this.handle(message));
    this.worker.on("error", (error: Error) => this.failAll(error));
  }

  private handle(message: any): void {
    if (!message || typeof message !== "object") return;
    if (message.__novaType === "plugin-result") {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.ok) pending.resolve(message.value);
      else {
        const error: any = new Error(String(message.error || "The plugin failed."));
        // The code survives the trip through the worker, so a refusal stays
        // a refusal and not a plain failure.
        if (message.code) error.code = message.code;
        pending.reject(error);
      }
      return;
    }
    if (message.__novaType === "plugin-host-call") {
      this.host
        .call(message.operation, message.args)
        .then((value) => {
          this.worker.postMessage({ __novaType: "plugin-host-result", id: message.id, ok: true, value });
        })
        .catch((error: any) => {
          this.worker.postMessage({
            __novaType: "plugin-host-result",
            id: message.id,
            ok: false,
            error: error?.message || String(error),
            code: error?.code,
          });
        });
    }
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  call(operation: string, args: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ __novaType: "plugin-call", id, operation, args });
    });
  }

  async terminate(): Promise<void> {
    this.failAll(new Error("The plugin was shut down."));
    await this.worker.terminate();
  }
}

export class PluginHost {
  private workers = new Map<string, PluginWorker>();
  private diagnostics: Diagnostic[] = [];

  constructor(private readonly options: PluginHostOptions) {}

  /** The findings so far: a denied call is a diagnostic, not a silent error. */
  getDiagnostics(): Diagnostic[] {
    return this.diagnostics.slice();
  }

  /** The plugins the project has installed, with what they declare. */
  discover(packageNames: string[]): DiscoveredPlugin[] {
    const found: DiscoveredPlugin[] = [];
    for (const name of packageNames) {
      const dir = path.join(this.options.projectDir, "node_modules", ...name.split("/"));
      const manifestPath = path.join(dir, "nova.plugin.json");
      if (!fs.existsSync(manifestPath)) continue;
      let manifest: PluginManifest;
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
      } catch {
        continue;
      }
      const entry = String(manifest.entry || "");
      if (!entry) continue;
      const entryPath = path.resolve(dir, entry);
      // The entry must stay inside the package: a plugin cannot point the
      // host at a file anywhere on the disk.
      if (!entryPath.startsWith(path.resolve(dir) + path.sep)) continue;
      if (!fs.existsSync(entryPath)) continue;
      found.push({
        name,
        dir,
        entry: entryPath,
        declared: {
          fs: Array.isArray(manifest.capabilities?.fs) ? manifest.capabilities!.fs! : [],
          network: Array.isArray(manifest.capabilities?.network) ? manifest.capabilities!.network! : [],
        },
        apiVersion: typeof manifest.apiVersion === "number" ? manifest.apiVersion : PLUGIN_API_VERSION,
      });
    }
    return found;
  }

  /**
   * Call an operation a plugin exports.
   *
   * The plugin runs in its worker; everything it asks the host for is
   * checked against the approved capabilities.
   */
  async call(
    plugin: DiscoveredPlugin,
    operation: string,
    args: unknown = {}
  ): Promise<unknown> {
    if (plugin.apiVersion !== PLUGIN_API_VERSION) {
      throw new Error(
        `The plugin '${plugin.name}' speaks the plugin API ${plugin.apiVersion}, but this host speaks ${PLUGIN_API_VERSION}.`
      );
    }
    let worker = this.workers.get(plugin.name);
    if (!worker) {
      const create = this.options.createWorker ?? ((script: string) => new NodePluginWorker(script, { call: (o, a) => this.callHost(plugin, o, a) }));
      worker = create(plugin.entry);
      this.workers.set(plugin.name, worker);
    }
    return worker.call(operation, args);
  }

  /**
   * The host's privileged operation. This is where a capability is checked:
   * every single call, every single time.
   */
  async callHost(plugin: DiscoveredPlugin, operation: string, args: any): Promise<unknown> {
    if (operation === "log") {
      const message = String(args?.message ?? "");
      // eslint-disable-next-line no-console
      console.log(`[${plugin.name}] ${message}`);
      return null;
    }

    const capability = capabilityForOperation(operation, args);
    if (!capability) {
      throw new PluginOperationError(operation);
    }
    if (!this.options.resolveCapability(plugin.name, capability)) {
      this.diagnostics.push(this.deniedDiagnostic(plugin, capability));
      throw new PluginPermissionError(plugin.name, capability);
    }

    if (operation === "fs.read") {
      const target = path.resolve(this.options.projectDir, String(args.path));
      // The read stays inside the project, whatever the grant says.
      if (!target.startsWith(path.resolve(this.options.projectDir) + path.sep)) {
        throw new PluginPermissionError(plugin.name, `fs:${String(args.path)}`);
      }
      return fs.readFileSync(target, "utf-8");
    }

    if (operation === "network.fetch") {
      const url = String(args.url);
      const response = await fetch(url);
      return { status: response.status, body: await response.text() };
    }

    throw new PluginOperationError(operation);
  }

  private deniedDiagnostic(plugin: DiscoveredPlugin, capability: string): Diagnostic {
    return {
      id: `diag-ext-permission-${plugin.name}-${capability}`,
      code: DiagnosticCodes.EXT_PERMISSION_DENIED,
      severity: "error",
      impact: "blocking",
      recovery: "blocked",
      origin: "nova-web-engine",
      title: "Plugin permission denied",
      message: `The plugin '${plugin.name}' asked for '${capability}', which the project has not approved.`,
      fingerprint: `fp:${DiagnosticCodes.EXT_PERMISSION_DENIED}:${plugin.name}:${capability}`,
      projectRevision: 1,
      primary: { uri: plugin.name, start: 0, end: 0 },
    };
  }

  /** Shut every worker down. */
  async close(): Promise<void> {
    for (const worker of this.workers.values()) {
      await worker.terminate();
    }
    this.workers.clear();
  }
}
