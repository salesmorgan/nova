import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { DiagnosticCodes } from "@nova/diagnostics";
import type { Diagnostic } from "@nova/diagnostics";
import { validateComponentSpec } from "@nova/project-model";
import type { ComponentSpec } from "@nova/project-model";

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
  /**
   * Declarative contributions, applied at build time. They are inert data
   * (no worker is started), so they work in sync builds, exports and SSR.
   */
  contributes?: {
    /** Components the plugin adds to every page of the project. */
    components?: ComponentSpec[];
  };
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
  /**
   * The raw manifest the package ships (the bridge into the `@nova/plugins`
   * SDK derives its author-facing PluginSpec from exactly this).
   */
  manifest: PluginManifest;
}

export interface PluginHostOptions {
  /** The project's root. */
  projectDir: string;
  /** The permission store's answer to "is this capability granted?". */
  resolveCapability: CapabilityResolver;
  /** The worker factory. The tests inject their own. */
  createWorker?: (script: string) => PluginWorker;
  /**
   * Kill a plugin's worker after this many idle milliseconds (no calls, no
   * pending work) and respawn it on the next call (GAP-RT-01: an idle plugin
   * must not cost a thread). 0 keeps the worker forever (default).
   */
  workerIdleTimeoutMs?: number;
}

/**
 * Auto-discovers the installed plugin packages of a project.
 *
 * It starts from the names the manifest declares, then scans the project's
 * `node_modules` (top-level and one `@scope` level deep) for any package
 * shipping a `nova.plugin.json`. The result is sorted and de-duplicated, so
 * a plugin installed without being declared still surfaces in the dev
 * server's plugin surface.
 */
export function discoverPluginPackageNames(projectDir: string, declared: string[] = []): string[] {
  const names = new Set<string>(declared);
  const nodeModules = path.resolve(projectDir, "node_modules");
  if (fs.existsSync(nodeModules)) {
    for (const entry of fs.readdirSync(nodeModules, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      if (entry.name.startsWith("@")) {
        // A scoped package lives one level deeper.
        const scopeDir = path.join(nodeModules, entry.name);
        for (const sub of fs.readdirSync(scopeDir, { withFileTypes: true })) {
          if (sub.isDirectory() && fs.existsSync(path.join(scopeDir, sub.name, "nova.plugin.json"))) {
            names.add(`${entry.name}/${sub.name}`);
          }
        }
      } else if (fs.existsSync(path.join(nodeModules, entry.name, "nova.plugin.json"))) {
        names.add(entry.name);
      }
    }
  }
  return [...names].sort();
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
  private worker: Worker | null;
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  private host: {
    call: (operation: string, args: any) => Promise<unknown>;
  };
  private idleTimeoutMs: number;
  private reaper: ReturnType<typeof setTimeout> | null = null;
  private script: string;
  private messageListener: ((message: any) => void) | null = null;
  private errorListener: ((error: Error) => void) | null = null;

  constructor(
    script: string,
    host: { call: (operation: string, args: any) => Promise<unknown> },
    options: { idleTimeoutMs?: number } = {}
  ) {
    this.host = host;
    this.script = script;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 0;
    this.worker = this.start();
  }

  /** Start (or restart after an idle reap) the plugin's worker. */
  private start(): Worker {
    const worker = new Worker(this.script);
    this.messageListener = (message: any) => this.handle(message);
    this.errorListener = (error: Error) => this.failAll(error);
    worker.on("message", this.messageListener);
    worker.on("error", this.errorListener);
    this.scheduleReap();
    return worker;
  }

  /** Stop the reaper; the plugin was used, so it is not idle. */
  private markActivity(): void {
    if (this.reaper !== null) {
      clearTimeout(this.reaper);
      this.reaper = null;
    }
    this.scheduleReap();
  }

  private scheduleReap(): void {
    if (this.idleTimeoutMs <= 0) return;
    if (this.reaper !== null) clearTimeout(this.reaper);
    this.reaper = setTimeout(() => {
      this.reaper = null;
      const worker = this.worker;
      if (!worker || this.pending.size > 0) return;
      // The idle enforcement: the thread goes away, the plugin survives.
      worker.terminate();
      this.worker = null;
    }, this.idleTimeoutMs);
    this.reaper.unref?.();
  }

  private handle(message: any): void {
    if (!message || typeof message !== "object") return;
    if (message.__novaType === "plugin-result") {
      this.markActivity();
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
      const worker = this.worker;
      if (!worker) {
        this.failAll(new Error("The plugin's worker was reaped (idle)."));
        return;
      }
      this.host
        .call(message.operation, message.args)
        .then((value) => {
          if (this.worker) {
            this.worker.postMessage({ __novaType: "plugin-host-result", id: message.id, ok: true, value });
          }
        })
        .catch((error: any) => {
          if (this.worker) {
            this.worker.postMessage({
              __novaType: "plugin-host-result",
              id: message.id,
              ok: false,
              error: error?.message || String(error),
              code: error?.code,
            });
          }
        });
    }
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  /**
   * Has a plugin operation to run. The worker is respawned transparently when
   * an idle reap stopped it.
   */
  call(operation: string, args: unknown): Promise<unknown> {
    if (!this.worker) this.worker = this.start();
    this.markActivity();
    const id = this.nextId++;
    const worker = this.worker;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ __novaType: "plugin-call", id, operation, args });
    });
  }

  async terminate(): Promise<void> {
    if (this.reaper !== null) {
      clearTimeout(this.reaper);
      this.reaper = null;
    }
    this.failAll(new Error("The plugin was shut down."));
    const worker = this.worker;
    this.worker = null;
    if (worker) await worker.terminate();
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
        manifest,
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
      const create =
        this.options.createWorker ??
        ((script: string) =>
          new NodePluginWorker(script, { call: (o, a) => this.callHost(plugin, o, a) }, { idleTimeoutMs: this.options.workerIdleTimeoutMs }));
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

/**
 * A component a plugin contributes to the project (EXT-01 page contributions).
 * The spec is inert data; the pipeline registers it into the project graph
 * before validation, so pages can use it exactly like a `.nv` component.
 */
export interface PluginComponentContribution {
  /** The package that declared the component. */
  packageName: string;
  /** The validated spec (JSON, never code). */
  spec: ComponentSpec;
}

export interface DiscoveredPluginComponents {
  components: PluginComponentContribution[];
  diagnostics: Diagnostic[];
  /**
   * Content hash of every discovered `nova.plugin.json` (sorted). The export
   * and route-fragment caches include it, so editing a plugin manifest is a
   * cache miss instead of a stale page.
   */
  fingerprint: string;
}

function pluginManifestDiagnostic(
  packageName: string,
  code: string,
  title: string,
  message: string,
  projectRevision: number
): Diagnostic {
  return {
    id: `diag-ext-plugin-${packageName}-${code}`,
    code,
    severity: "warning",
    impact: "degraded",
    recovery: "continue",
    origin: "nova-web-engine",
    title,
    message,
    fingerprint: `fp:${code}:${packageName}`,
    projectRevision,
    primary: { uri: `node_modules/${packageName}/nova.plugin.json`, start: 0, end: 0 },
  };
}

/**
 * Discovers the declarative component contributions of the project's plugin
 * packages. A package without `nova.plugin.json` is not a plugin and is
 * skipped; a malformed manifest or an incompatible API version is reported
 * (`PROJ_INVALID_CONFIG` / `EXT_INCOMPATIBLE_API`) and contributes nothing.
 * Invalid specs are reported by `validateComponentSpec` and skipped, so one
 * broken component cannot fail the whole build.
 */
export function discoverPluginComponents(
  projectDir: string,
  packageNames: string[],
  projectRevision = 1
): DiscoveredPluginComponents {
  const components: PluginComponentContribution[] = [];
  const diagnostics: Diagnostic[] = [];
  const seen = new Set<string>();
  const fingerprint = crypto.createHash("sha256");
  const nodeModules = path.resolve(projectDir, "node_modules");

  for (const name of [...packageNames].sort()) {
    const packageDir = path.resolve(nodeModules, ...name.split("/"));
    // A package name must not escape node_modules.
    if (!packageDir.startsWith(nodeModules + path.sep)) continue;
    const manifestPath = path.join(packageDir, "nova.plugin.json");
    if (!fs.existsSync(manifestPath)) continue;

    let raw: string;
    try {
      raw = fs.readFileSync(manifestPath, "utf-8");
    } catch {
      continue;
    }
    fingerprint.update(`${name}:${crypto.createHash("sha256").update(raw).digest("hex")}\n`);

    let manifest: PluginManifest;
    try {
      manifest = JSON.parse(raw);
    } catch {
      diagnostics.push(
        pluginManifestDiagnostic(
          name,
          DiagnosticCodes.PROJ_INVALID_CONFIG,
          "Plugin manifest is not valid JSON",
          `The plugin '${name}' ships a 'nova.plugin.json' that cannot be parsed, so its contributions are ignored.`,
          projectRevision
        )
      );
      continue;
    }
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
      diagnostics.push(
        pluginManifestDiagnostic(
          name,
          DiagnosticCodes.PROJ_INVALID_CONFIG,
          "Plugin manifest is not an object",
          `The plugin '${name}' ships a 'nova.plugin.json' whose root is not an object, so its contributions are ignored.`,
          projectRevision
        )
      );
      continue;
    }

    const apiVersion = manifest.apiVersion;
    if (apiVersion !== undefined && apiVersion !== PLUGIN_API_VERSION) {
      diagnostics.push(
        pluginManifestDiagnostic(
          name,
          DiagnosticCodes.EXT_INCOMPATIBLE_API,
          "Plugin API version is not supported",
          `The plugin '${name}' targets plugin API ${String(apiVersion)}; this host speaks ${PLUGIN_API_VERSION}, so its contributions are ignored.`,
          projectRevision
        )
      );
      continue;
    }

    const contributes = manifest.contributes;
    if (contributes === undefined) continue;
    if (!contributes || typeof contributes !== "object" || Array.isArray(contributes)) {
      diagnostics.push(
        pluginManifestDiagnostic(
          name,
          DiagnosticCodes.PROJ_INVALID_CONFIG,
          "Plugin contributions are malformed",
          `The plugin '${name}' declares 'contributes' that is not an object, so its contributions are ignored.`,
          projectRevision
        )
      );
      continue;
    }
    const specs = contributes.components;
    if (specs === undefined) continue;
    if (!Array.isArray(specs)) {
      diagnostics.push(
        pluginManifestDiagnostic(
          name,
          DiagnosticCodes.PROJ_INVALID_CONFIG,
          "Plugin components are malformed",
          `The plugin '${name}' declares 'contributes.components' that is not an array, so its contributions are ignored.`,
          projectRevision
        )
      );
      continue;
    }

    for (const spec of specs) {
      const validation = validateComponentSpec(spec);
      // A plugin is an extension: a broken contribution is reported but must
      // not fail the project build, so spec errors are advisory here.
      diagnostics.push(
        ...validation.map((d) => ({
          ...d,
          severity: d.severity === "error" ? "warning" : d.severity,
          impact: d.severity === "error" ? "degraded" : d.impact,
          recovery: d.severity === "error" ? "continue" : d.recovery,
          projectRevision,
        }))
      );
      if (validation.some((d) => d.severity === "error")) continue;
      const component = spec as ComponentSpec;
      if (seen.has(component.name)) {
        diagnostics.push({
          id: `diag-ext-plugin-duplicate-${name}-${component.name}`,
          code: DiagnosticCodes.EXT_RESOLUTION_FAILED,
          severity: "warning",
          impact: "degraded",
          recovery: "continue",
          origin: "nova-web-engine",
          title: "Plugin component name is already taken",
          message: `The plugin '${name}' contributes '${component.name}', which another contribution already declared. Rename one of them.`,
          fingerprint: `fp:${DiagnosticCodes.EXT_RESOLUTION_FAILED}:${name}:${component.name}`,
          projectRevision,
          primary: { uri: `node_modules/${name}/nova.plugin.json`, start: 0, end: 0 },
        });
        continue;
      }
      seen.add(component.name);
      components.push({ packageName: name, spec: component });
    }
  }

  return { components, diagnostics, fingerprint: fingerprint.digest("hex") };
}
