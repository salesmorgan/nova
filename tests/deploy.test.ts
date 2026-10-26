import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  DEPLOY_TARGETS,
  applyEnvironmentConfig,
  deployListResult,
  deployProjectResult,
  deployRollbackResult,
  findDeployTarget,
  loadDeployConfig,
  loadDeployLedger,
  newReleaseId,
  writeDeterministicZip,
} from "@nova/cli";

function tmpProject(): string {
  const dir = path.join(
    process.cwd(),
    `tmp-deploy-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "Deploy", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    'component App { render { view { text(content: "hello") } } }'
  );
  return dir;
}

let dir = "";

beforeEach(() => {
  dir = tmpProject();
});

afterEach(() => {
  if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("DEP-01: the deployment configuration", () => {
  it("reads the environments from nova.deploy.toml", () => {
    fs.writeFileSync(
      path.join(dir, "nova.deploy.toml"),
      [
        "[environments.production]",
        'public_path = "/"',
        "[environments.production.vars]",
        'API_URL = "https://api.example.com"',
        "FEATURE_NEW = true",
        "[environments.production.target]",
        'VERCEL_PROJECT = "my-app"',
        "",
      ].join("\n")
    );

    const config = loadDeployConfig(dir);
    expect(config.problems).toEqual([]);
    const production = config.environments.production;
    expect(production.publicPath).toBe("/");
    expect(production.vars?.API_URL).toBe("https://api.example.com");
    expect(production.vars?.FEATURE_NEW).toBe("true");
    expect(production.target?.VERCEL_PROJECT).toBe("my-app");
  });

  it("reports a malformed configuration instead of throwing", () => {
    fs.writeFileSync(path.join(dir, "nova.deploy.toml"), "this is = = not toml\n");
    const config = loadDeployConfig(dir);
    expect(config.problems.length).toBeGreaterThan(0);
  });

  it("is empty for a project without a configuration", () => {
    const config = loadDeployConfig(dir);
    expect(config.environments).toEqual({});
    expect(config.problems).toEqual([]);
  });
});

describe("DEP-01: the target adapters", () => {
  const context = {
    projectDir: "/project",
    siteDir: "/project/.nova/releases/20260101-0000-abcd",
    environment: "production",
    production: true,
    vars: {},
    releaseId: "20260101-0000-abcd",
    target: "vercel",
  };

  it("knows the common targets", () => {
    const ids = DEPLOY_TARGETS.map((target) => target.id);
    for (const id of ["local", "vercel", "netlify", "cloudflare", "github", "s3", "rsync"]) {
      expect(ids).toContain(id);
    }
    expect(findDeployTarget("nope")).toBeUndefined();
  });

  it("plans the Vercel deployment", () => {
    const target = findDeployTarget("vercel")!;
    const commands = target.plan({
      ...context,
      target: "vercel",
      vars: { VERCEL_PROJECT: "my-app" },
    });
    expect(commands.length).toBe(1);
    expect(commands[0].command).toBe("vercel");
    expect(commands[0].args).toContain("--prod");
    expect(commands[0].args).toContain("my-app");
  });

  it("plans the S3 deployment from the environment", () => {
    const target = findDeployTarget("s3")!;
    const commands = target.plan({
      ...context,
      target: "s3",
      vars: { S3_BUCKET: "my-bucket", S3_REGION: "eu-west-1" },
    });
    expect(commands[0].command).toBe("aws");
    expect(commands[0].args.join(" ")).toContain("s3://my-bucket/");
    expect(commands[0].args.join(" ")).toContain("--region eu-west-1");
  });

  it("publishes a preview to the environment branch, not to production", () => {
    const target = findDeployTarget("netlify")!;
    const commands = target.plan({
      ...context,
      target: "netlify",
      production: false,
      environment: "staging",
    });
    expect(commands[0].args.join(" ")).toContain("--alias staging");
    expect(commands[0].args).not.toContain("--prod");
  });
});

describe("DEP-02: the deterministic zip artifact", () => {
  it("packs the site sorted and fixed-timestamped", () => {
    const site = path.join(dir, "site");
    fs.mkdirSync(path.join(site, "sub"), { recursive: true });
    fs.writeFileSync(path.join(site, "index.html"), "<html></html>");
    fs.writeFileSync(path.join(site, "sub", "b.txt"), "world");
    fs.writeFileSync(path.join(site, "a.txt"), "hello");

    const out = path.join(dir, "one.zip");
    const entries = writeDeterministicZip(site, out);
    expect(entries).toBe(3);

    // The bytes are stable: packing the same site twice gives the same file.
    const again = path.join(dir, "two.zip");
    writeDeterministicZip(site, again);
    expect(fs.readFileSync(again).equals(fs.readFileSync(out))).toBe(true);
    expect(fs.existsSync(path.join(site, "one.zip"))).toBe(false);

    // A valid zip: the signatures of the start, the end, and the directory.
    const zip = fs.readFileSync(out);
    expect(zip.subarray(0, 4).toString("latin1")).toBe("PK\x03\x04");
    expect(zip.subarray(zip.length - 22, zip.length - 18).toString("latin1")).toBe("PK\x05\x06");
    expect(zip.toString("latin1")).toContain("PK\x01\x02");
  });

  it("refuses to store a non-ASCII path", () => {
    const site = path.join(dir, "site");
    fs.mkdirSync(site, { recursive: true });
    fs.writeFileSync(path.join(site, "\u00e9clair.html"), "x");
    expect(() => writeDeterministicZip(site, path.join(dir, "bad.zip"))).toThrow(/ASCII/);
  });

  it("publishes the site as the zip artifact of the release", async () => {
    const result = await deployProjectResult(dir, { target: "zip" });
    expect(result.exitCode).toBe(0);
    // The artifact defaults to .nova/artifacts/<release>.zip.
    const zip = path.join(dir, ".nova", "artifacts", `${result.release!.id}.zip`);
    expect(fs.existsSync(zip)).toBe(true);
    expect(fs.statSync(zip).size).toBeGreaterThan(0);
    expect(fs.readFileSync(zip).subarray(0, 4).toString("latin1")).toBe("PK\x03\x04");
    const ledger = loadDeployLedger(dir);
    expect(ledger[0].target).toBe("zip");
  });
});

describe("DEP-02: the deployment dry run", () => {
  it("shows the plan without running any command or recording a release", async () => {
    fs.writeFileSync(path.join(dir, "nova.deploy.toml"), `[environments.staging.target]\nVERCEL_PROJECT = "my-app"\n`, "utf-8");

    const result = await deployProjectResult(dir, { target: "vercel", environment: "staging", production: false, dryRun: true });
    expect(result.exitCode).toBe(0);
    expect(result.release).toBeUndefined();
    expect(result.output).toContain("Dry run: Vercel");
    expect(result.output).toContain("--target staging");
    expect(result.output).not.toContain("--prod");
    // Nothing was exported or recorded.
    expect(fs.existsSync(path.join(dir, ".nova"))).toBe(false);
    expect(deployListResult(dir).output).not.toContain("staging");
  });

  it("reports the plan as JSON when asked", async () => {
    const result = await deployProjectResult(dir, {
      target: "s3",
      dryRun: true,
      json: true,
    });
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.output);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.target).toBe("s3");
    expect(parsed.commands[0].command).toBe("aws");
  });
});

describe("DEP-01: the environment configuration is applied to the site", () => {
  it("replaces the placeholders and injects the configuration", () => {
    const site = path.join(dir, "site");
    fs.mkdirSync(site, { recursive: true });
    fs.writeFileSync(
      path.join(site, "index.html"),
      "<html><head><title>x</title></head><body><a href=\"/about\">about</a><p>{{API_URL}}</p></body></html>"
    );

    const replaced = applyEnvironmentConfig(
      site,
      { name: "production", vars: { API_URL: "https://api.example.com" } },
      "/sub"
    );

    expect(replaced).toBe(1);
    const html = fs.readFileSync(path.join(site, "index.html"), "utf-8");
    expect(html).toContain("https://api.example.com");
    expect(html).not.toContain("{{API_URL}}");
    expect(html).toContain("window.__NOVA_ENV__");
    // The public path is applied to the absolute links.
    expect(html).toContain('href="/sub/about"');
  });
});

describe("DEP-01: the deploy command", () => {
  it("rejects an unknown target", async () => {
    const result = await deployProjectResult(dir, { target: "nope" });
    expect(result.exitCode).toBe(2);
    expect(result.configError).toContain("Unknown deploy target");
  });

  it("rejects an unknown environment", async () => {
    const result = await deployProjectResult(dir, { target: "local", environment: "nope" });
    expect(result.exitCode).toBe(2);
    expect(result.configError).toContain("Unknown environment");
  });

  it("publishes the project and records the release", async () => {
    const destination = path.join(dir, "published");
    fs.writeFileSync(
      path.join(dir, "nova.deploy.toml"),
      [
        "[environments.production]",
        "[environments.production.vars]",
        'API_URL = "https://api.example.com"',
        "[environments.production.target]",
        `LOCAL_PATH = "${destination.replace(/\\/g, "\\\\")}"`,
        "",
      ].join("\n")
    );

    const result = await deployProjectResult(dir, { target: "local" });
    expect(result.exitCode).toBe(0);
    expect(result.release).toBeTruthy();

    // The site was published.
    expect(fs.existsSync(path.join(destination, "index.html"))).toBe(true);
    const html = fs.readFileSync(path.join(destination, "index.html"), "utf-8");
    expect(html).toContain("https://api.example.com");

    // The release is recorded.
    const ledger = loadDeployLedger(dir);
    expect(ledger.length).toBe(1);
    expect(ledger[0].target).toBe("local");
    expect(ledger[0].environment).toBe("production");
    expect(fs.existsSync(path.join(dir, ledger[0].artifact, "index.html"))).toBe(true);
  });

  it("lists the releases", async () => {
    const destination = path.join(dir, "published");
    fs.writeFileSync(
      path.join(dir, "nova.deploy.toml"),
      `[environments.production.target]\nLOCAL_PATH = "${destination.replace(/\\/g, "\\\\")}"\n`,
      "utf-8"
    );
    await deployProjectResult(dir, { target: "local" });

    const list = deployListResult(dir);
    expect(list.exitCode).toBe(0);
    expect(list.output).toContain("local");
    expect(list.output).toContain("production");
  });

  it("rolls back to a previous release by publishing its artifact again", async () => {
    const destination = path.join(dir, "published");
    fs.writeFileSync(
      path.join(dir, "nova.deploy.toml"),
      `[environments.production.target]\nLOCAL_PATH = "${destination.replace(/\\/g, "\\\\")}"\n`,
      "utf-8"
    );
    const first = await deployProjectResult(dir, { target: "local" });
    expect(first.exitCode).toBe(0);
    const releaseId = first.release!.id;

    // The site changes after the release.
    fs.writeFileSync(path.join(dir, "src", "index.nv"), 'component App { render { view { text(content: "v2") } } }');
    const second = await deployProjectResult(dir, { target: "local" });
    expect(second.exitCode).toBe(0);
    expect(fs.readFileSync(path.join(destination, "index.html"), "utf-8")).toContain("v2");

    // The rollback publishes the first release again.
    const rollback = await deployRollbackResult(dir, releaseId);
    expect(rollback.exitCode).toBe(0);
    expect(fs.readFileSync(path.join(destination, "index.html"), "utf-8")).not.toContain("v2");

    // The rollback is recorded as a new release.
    const ledger = loadDeployLedger(dir);
    expect(ledger.length).toBe(3);
    expect(ledger[0].result?.rollbackOf).toBe(releaseId);
  });

  it("refuses to roll back to an unknown release", async () => {
    const result = await deployRollbackResult(dir, "nope");
    expect(result.exitCode).toBe(2);
    expect(result.configError).toContain("Unknown release");
  });
});

describe("DEP-01: the release ids", () => {
  it("are unique and sortable", () => {
    const a = newReleaseId();
    const b = newReleaseId();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^\d{8}T\d{6}Z-[a-z0-9]{4}$/);
    expect(a < b || a > b).toBe(true);
  });
});
