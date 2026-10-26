/**
 * GAP-DEP-01 — deployment and publish workflows.
 *
 * A deployment is: export the project to a static site, apply the
 * environment's configuration, publish the result through a target adapter,
 * and record the release so it can be rolled back.
 *
 * The adapters do not talk to a provider API: they plan the **commands** of
 * the provider's own CLI (`vercel`, `netlify`, `wrangler`, `aws`, `rsync`,
 * `git`). That keeps the credentials and the network in the provider's tool -
 * the same reason the media pipeline drives FFmpeg instead of implementing it.
 * Planning the commands separately also makes every adapter testable without
 * a provider account.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { parse as parseToml } from "smol-toml";
import type { BuildManifest } from "@nova/web-engine";
import { novaEnvScript } from "@nova/web-engine";

/** Where the deploy ledger and the release artifacts live. */
export const DEPLOY_STATE_DIR = ".nova";
export const DEPLOY_LEDGER_FILE = "deployments.json";
export const DEPLOY_CONFIG_FILE = "nova.deploy.toml";

/** One command of a deployment plan. */
export interface DeployCommand {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
}

/** What a target needs to publish. */
export interface DeployTargetContext {
  /** The project root. */
  projectDir: string;
  /** The exported site (the directory that is published). */
  siteDir: string;
  /** The environment name ("production" by default). */
  environment: string;
  /** Whether this is a production deployment. */
  production: boolean;
  /** The variables of the environment. */
  vars: Record<string, string>;
  /** The id of the release. */
  releaseId: string;
  /** The name of the target (also the name of its configuration section). */
  target: string;
}

/** A publish target. */
export interface DeployTarget {
  /** The id used on the command line. */
  id: string;
  /** The name shown in the UI. */
  name: string;
  /** The tools the target needs on the PATH. */
  requires: string[];
  /** The configuration keys the target reads from the environment section. */
  configKeys: string[];
  /** The commands that publish the site. */
  plan(context: DeployTargetContext): DeployCommand[];
  /**
   * Publishes the site itself, for the targets that need no external tool
   * (a local directory). It runs after the planned commands.
   */
  publish?(context: DeployTargetContext): void;
  /** What to tell the user when a tool is missing. */
  missingHint?: string;
}

/** A recorded deployment. */
export interface DeployRelease {
  /** The id of the release (also the name of its artifact directory). */
  id: string;
  /** The target it was published to. */
  target: string;
  /** The environment. */
  environment: string;
  /** Whether it was a production deployment. */
  production: boolean;
  /** When it was published (ISO). */
  createdAt: string;
  /** The project-relative path of the stored artifact (for a rollback). */
  artifact: string;
  /** What the target reported. */
  result?: Record<string, string>;
}

/** The environment configuration of a project. */
export interface DeployEnvironment {
  /** The name of the environment (filled in by the loader). */
  name?: string;
  /** The public path the site is served under. */
  publicPath?: string;
  /** The variables injected into the exported site. */
  vars?: Record<string, string>;
  /** The configuration of the target (bucket, project, repository...). */
  target?: Record<string, string>;
}

export interface DeployConfig {
  environments: Record<string, DeployEnvironment>;
  problems: string[];
}

/**
 * Read the deployment configuration (`nova.deploy.toml`).
 *
 * A malformed configuration is reported, never thrown: a project without a
 * deploy configuration is a normal project.
 */
export function loadDeployConfig(projectDir: string): DeployConfig {
  const file = path.join(path.resolve(projectDir), DEPLOY_CONFIG_FILE);
  const config: DeployConfig = { environments: {}, problems: [] };
  if (!fs.existsSync(file)) return config;

  let parsed: unknown;
  try {
    parsed = parseToml(fs.readFileSync(file, "utf-8"));
  } catch (err) {
    config.problems.push(
      `Could not parse ${DEPLOY_CONFIG_FILE}: ${err instanceof Error ? err.message : String(err)}`
    );
    return config;
  }

  const environments = (parsed as Record<string, unknown>)?.environments;
  if (environments === undefined) return config;
  if (typeof environments !== "object" || environments === null) {
    config.problems.push("[environments] must be a table of environments.");
    return config;
  }

  for (const [name, value] of Object.entries(environments as Record<string, unknown>)) {
    if (!value || typeof value !== "object") {
      config.problems.push(`The environment '${name}' must be a table.`);
      continue;
    }
    const section = value as Record<string, unknown>;
    const environment: DeployEnvironment = {};
    if (typeof section.public_path === "string") environment.publicPath = section.public_path;
    if (typeof section.publicPath === "string") environment.publicPath = section.publicPath;
    if (section.vars && typeof section.vars === "object") {
      const vars: Record<string, string> = {};
      for (const [key, item] of Object.entries(section.vars as Record<string, unknown>)) {
        if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
          vars[key] = String(item);
        }
      }
      environment.vars = vars;
    }
    if (section.target && typeof section.target === "object") {
      const target: Record<string, string> = {};
      for (const [key, item] of Object.entries(section.target as Record<string, unknown>)) {
        if (typeof item === "string") target[key] = item;
      }
      environment.target = target;
    }
    config.environments[name] = environment;
  }

  return config;
}

/** The targets Nova can publish to. */
export const DEPLOY_TARGETS: readonly DeployTarget[] = Object.freeze([
  {
    id: "local",
    name: "A local directory",
    requires: [],
    configKeys: ["path"],
    plan: () => [],
    publish: (context) => {
      const destination = context.vars.LOCAL_PATH ?? "";
      if (!destination) {
        throw new Error("The environment section needs LOCAL_PATH (the directory to publish into).");
      }
      fs.rmSync(destination, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.cpSync(context.siteDir, destination, { recursive: true });
    },
    missingHint: "The environment section needs LOCAL_PATH (the directory to publish into).",
  },
  {
    id: "vercel",
    name: "Vercel",
    requires: ["vercel"],
    configKeys: ["project", "scope"],
    plan: (context) => {
      const project = context.vars.VERCEL_PROJECT ?? "";
      const args = ["deploy", context.siteDir];
      if (project) args.push("--project", project);
      if (context.production) args.push("--prod");
      else args.push("--target", context.environment);
      return [{ command: "vercel", args }];
    },
  },
  {
    id: "netlify",
    name: "Netlify",
    requires: ["netlify"],
    configKeys: ["site", "auth"],
    plan: (context) => {
      const site = context.vars.NETLIFY_SITE ?? "";
      const args = ["deploy", `--dir=${context.siteDir}`];
      if (site) args.push(`--site=${site}`);
      if (context.production) args.push("--prod");
      else args.push("--alias", context.environment);
      return [{ command: "netlify", args }];
    },
  },
  {
    id: "cloudflare",
    name: "Cloudflare Pages",
    requires: ["wrangler"],
    configKeys: ["project", "account"],
    plan: (context) => {
      const project = context.vars.CLOUDFLARE_PROJECT ?? "";
      const args = ["pages", "deploy", context.siteDir];
      if (project) args.push("--project-name", project);
      args.push("--branch", context.production ? "main" : context.environment);
      return [{ command: "wrangler", args }];
    },
  },
  {
    id: "github",
    name: "GitHub Pages",
    requires: ["git"],
    configKeys: ["repository", "branch", "path"],
    plan: (context) => {
      // Publishing to a branch of a repository: the site is committed into a
      // worktree of the target branch.
      const repository = context.vars.GITHUB_REPOSITORY ?? "";
      const branch = context.vars.GITHUB_PAGES_BRANCH ?? "gh-pages";
      const worktree = path.join(context.projectDir, DEPLOY_STATE_DIR, "publish", context.releaseId);
      return [
        { command: "git", args: ["clone", "--branch", branch, "--depth", "1", repository, worktree] },
        { command: "git", args: ["-C", worktree, "rm", "-rf", "."] },
        {
          command: "git",
          args: ["-C", worktree, "checkout", "HEAD", "--", "."],
        },
        { command: "git", args: ["-C", worktree, "add", "--all", "."] },
        {
          command: "git",
          args: ["-C", worktree, "commit", "-m", `Nova release ${context.releaseId}`],
        },
        { command: "git", args: ["-C", worktree, "push", "origin", branch] },
      ];
    },
    missingHint:
      "GitHub Pages needs a repository and a branch in the environment section (GITHUB_REPOSITORY, GITHUB_PAGES_BRANCH) and git on the PATH.",
  },
  {
    id: "s3",
    name: "Amazon S3",
    requires: ["aws"],
    configKeys: ["bucket", "region"],
    plan: (context) => {
      const bucket = context.vars.S3_BUCKET ?? "";
      const region = context.vars.S3_REGION ?? "";
      const prefix = context.vars.S3_PREFIX ?? "";
      const destination = `s3://${bucket}/${prefix}`;
      const args = ["s3", "sync", `${context.siteDir}/`, destination, "--delete"];
      if (region) args.push("--region", region);
      return [{ command: "aws", args }];
    },
    missingHint: "S3 needs the bucket in the environment section (S3_BUCKET).",
  },
  {
    id: "rsync",
    name: "rsync (any host)",
    requires: ["rsync"],
    configKeys: ["host", "path"],
    plan: (context) => {
      const host = context.vars.RSYNC_HOST ?? "";
      const remotePath = context.vars.RSYNC_PATH ?? "";
      const destination = host ? `${host}:${remotePath}` : remotePath;
      return [
        {
          command: "rsync",
          args: ["--archive", "--compress", "--delete", "--human-readable", `${context.siteDir}/`, destination],
        },
      ];
    },
    missingHint: "rsync needs the destination in the environment section (RSYNC_HOST, RSYNC_PATH).",
  },
  {
    id: "zip",
    name: "A zip artifact (manual upload)",
    requires: [],
    configKeys: ["path"],
    plan: () => [],
    publish: (context) => {
      const destination =
        context.vars.ZIP_PATH ??
        path.join(context.projectDir, DEPLOY_STATE_DIR, "artifacts", `${context.releaseId}.zip`);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      writeDeterministicZip(context.siteDir, destination);
    },
    missingHint: "The environment section optionally needs ZIP_PATH (where the zip is written).",
  },
]);

const ZIP_LOCAL_HEADER_SIZE = 30;
const ZIP_END_SIZE = 22;

/**
 * The CRC-32 of a buffer (the ISO 3309 polynomial, as zips use it).
 *
 * The table is built once; it makes the checksum cheap for large artifacts.
 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function zipCrc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * The DOS timestamp of all zip entries.
 *
 * A build artifact must byte-identical for the same source: a "now" timestamp
 * would make every release a different file (2020-01-01 00:00:00).
 */
const ZIP_FIXED_DOS_TIME = ((2020 - 1980) << 9) | (1 << 5) | 1;

/** The files under a directory, relative, sorted, directories last. */
function listZipFiles(dir: string, base = dir): { path: string; data: Buffer }[] {
  const files: { path: string; data: Buffer }[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listZipFiles(full, base));
    } else if (entry.isFile()) {
      const rel = path.relative(base, full).split(path.sep).join("/");
      files.push({ path: rel, data: fs.readFileSync(full) });
    }
  }
  return files;
}

/**
 * Write a zip archive of a directory.
 *
 * The entries are stored uncompressed in sorted order with a fixed timestamp,
 * so building the same site twice produces the same bytes (a verifiable
 * release artifact). The zip is valid for every unarchiver: local headers,
 * a central directory, and the end record.
 */
export function writeDeterministicZip(siteDir: string, destination: string): number {
  const entries = listZipFiles(siteDir);
  const chunks: Buffer[] = [];
  const central: { name: Buffer; crc: number; size: number; offset: number }[] = [];

  for (const entry of entries) {
    if (entry.path.length > 0xffff || entry.data.length > 0xffffffff) {
      throw new Error(`The file does not fit in a zip entry: ${entry.path}`);
    }
    const name = Buffer.from(entry.path, "utf-8");
    for (const byte of name) {
      if (byte > 0x7f) throw new Error(`The deploy zip only stores ASCII paths, found: ${entry.path}`);
    }
    const crc = zipCrc32(entry.data);
    const offset = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const header = Buffer.alloc(ZIP_LOCAL_HEADER_SIZE);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4); // version needed
    header.writeUInt16LE(0, 6); // flags
    header.writeUInt16LE(0, 8); // stored
    header.writeUInt16LE(ZIP_FIXED_DOS_TIME, 10);
    header.writeUInt16LE(ZIP_FIXED_DOS_TIME, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(entry.data.length, 18);
    header.writeUInt32LE(entry.data.length, 22);
    header.writeUInt16LE(name.length, 26);
    header.writeUInt16LE(0, 28);
    chunks.push(header, name, entry.data);
    central.push({ name, crc, size: entry.data.length, offset });
  }

  const centralStart = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  for (const entry of central) {
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(20, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(0, 8);
    record.writeUInt16LE(0, 10);
    record.writeUInt16LE(ZIP_FIXED_DOS_TIME, 12);
    record.writeUInt16LE(ZIP_FIXED_DOS_TIME, 14);
    record.writeUInt32LE(entry.crc, 16);
    record.writeUInt32LE(entry.size, 20);
    record.writeUInt32LE(entry.size, 24);
    record.writeUInt16LE(entry.name.length, 28);
    record.writeUInt16LE(0, 30);
    record.writeUInt16LE(0, 32);
    record.writeUInt16LE(0, 34);
    record.writeUInt16LE(0, 36);
    record.writeUInt32LE(entry.offset, 42);
    chunks.push(record, entry.name);
  }

  const end = Buffer.alloc(ZIP_END_SIZE);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(chunks.reduce((sum, chunk) => sum + chunk.length, 0) - centralStart, 12);
  end.writeUInt32LE(centralStart, 16);
  chunks.push(end);

  fs.writeFileSync(destination, Buffer.concat(chunks));
  return entries.length;
}

/** The target with that id, if there is one. */
export function findDeployTarget(id: string): DeployTarget | undefined {
  return DEPLOY_TARGETS.find((target) => target.id === id);
}

/** The id of a release: the time and a short random suffix. */
export function newReleaseId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const suffix = Math.random().toString(36).slice(2, 6);
  return `${stamp}-${suffix}`;
}

/** The ledger of the releases of a project. */
export function loadDeployLedger(projectDir: string): DeployRelease[] {
  const file = path.join(path.resolve(projectDir), DEPLOY_STATE_DIR, DEPLOY_LEDGER_FILE);
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
    return Array.isArray(parsed?.releases) ? (parsed.releases as DeployRelease[]) : [];
  } catch {
    return [];
  }
}

/** Write the ledger back. */
export function saveDeployLedger(projectDir: string, releases: DeployRelease[]): void {
  const dir = path.join(path.resolve(projectDir), DEPLOY_STATE_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, DEPLOY_LEDGER_FILE);
  fs.writeFileSync(file, `${JSON.stringify({ releases }, null, 2)}\n`, "utf-8");
}

/** Record a release in the ledger. */
export function recordRelease(projectDir: string, release: DeployRelease): void {
  const releases = loadDeployLedger(projectDir);
  releases.unshift(release);
  saveDeployLedger(projectDir, releases);
}

/** The directory the artifact of a release is kept in. */
export function releaseArtifactDir(projectDir: string, releaseId: string): string {
  return path.join(path.resolve(projectDir), DEPLOY_STATE_DIR, "releases", releaseId);
}

/**
 * The files a build manifest lists that are not in the artifact (F-08).
 * An incomplete artifact must never be published.
 */
export function missingArtifactFiles(artifactDir: string, manifest: BuildManifest): string[] {
  const missing: string[] = [];
  for (const file of manifest.files) {
    if (!fs.existsSync(path.join(artifactDir, file.path))) missing.push(file.path);
  }
  return missing;
}

/**
 * Apply the environment's configuration to an exported site.
 *
 * The variables are injected as `window.__NOVA_ENV__` (so the compiled app
 * can read them) and the `{{VAR}}` placeholders in the HTML are replaced.
 */
export function applyEnvironmentConfig(
  siteDir: string,
  environment: DeployEnvironment,
  publicPath?: string
): number {
  const vars = environment.vars ?? {};
  const htmlFile = path.join(siteDir, "index.html");
  if (!fs.existsSync(htmlFile)) return 0;

  let html = fs.readFileSync(htmlFile, "utf-8");
  let replaced = 0;

  for (const [key, value] of Object.entries(vars)) {
    const placeholder = new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, "g");
    if (placeholder.test(html)) {
      html = html.replace(new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, "g"), value);
      replaced++;
    }
  }

  if (publicPath && publicPath !== "/") {
    html = html.replace(/(href|src)="\/(?!\/)/g, `$1="${publicPath.replace(/\/$/, "")}/`);
  }

  // The configuration is also injected as a script, so the app can read it
  // without knowing the placeholders (`novaEnvScript` also escapes `<` so a
  // variable can never close the script tag early).
  const script = novaEnvScript((environment as { name?: string }).name ?? "", vars);
  html = html.includes("</head>") ? html.replace("</head>", `${script}\n</head>`) : script + html;

  fs.writeFileSync(htmlFile, html, "utf-8");
  return replaced;
}

/** The result of running a deployment. */
export interface DeployExecutionResult {
  /** The commands that were run. */
  commands: DeployCommand[];
  /** The output of the commands. */
  output: string;
}

/**
 * Run a deployment plan.
 *
 * The commands are executed without a shell, so nothing in the environment
 * configuration can be interpreted as a command.
 */
export function runDeployPlan(commands: DeployCommand[]): DeployExecutionResult {
  const output: string[] = [];
  for (const command of commands) {
    output.push(
      execFileSync(command.command, command.args, {
        cwd: command.cwd,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
        env: command.env ? { ...process.env, ...command.env } : undefined,
        timeout: 15 * 60 * 1000,
      })
    );
  }
  return { commands, output: output.join("\n") };
}

/** The tools of a target that are not on the PATH. */
export function missingDeployTools(target: DeployTarget): string[] {
  return target.requires.filter((tool) => {
    try {
      execFileSync(process.platform === "win32" ? `${tool}.cmd` : tool, ["--version"], {
        stdio: "ignore",
      });
      return false;
    } catch {
      return true;
    }
  });
}
