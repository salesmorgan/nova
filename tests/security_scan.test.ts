import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import {
  scanSecrets,
  scanDependencies,
  scanLockfileIntegrity,
  runSecurityScan,
  securityProjectResult,
  fingerprintOf,
} from "@nova/cli";
import { applySuppressions, parseSuppressions } from "@nova/diagnostics";

const CLI = path.resolve("packages/cli/dist/bin.js");
const cliAvailable = fs.existsSync(CLI);

const GITHUB_TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
const AWS_KEY = "AKIAIOSFODNN7EXAMPLE";

function tmpDir(prefix = "sec"): string {
  const dir = path.join(
    process.cwd(),
    `tmp-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function write(dir: string, relative: string, content: string): string {
  const file = path.join(dir, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf-8");
  return file;
}

describe("SEC-03: the secret scanner", () => {
  let dir = "";
  beforeEach(() => {
    dir = tmpDir("secrets");
  });
  afterEach(() => {
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("finds a token and never reveals the value", () => {
    write(dir, "src/config.ts", `const token = "${GITHUB_TOKEN}";\n`);

    const findings = scanSecrets(dir);
    expect(findings.length).toBe(1);
    const finding = findings[0];
    expect(finding.code).toBe("NOVA-SEC-1001");
    expect(finding.severity).toBe("error");
    expect(finding.primary?.uri).toBe("src/config.ts");
    expect(finding.message).not.toContain(GITHUB_TOKEN);
    expect(finding.message).toContain("sha256:");
  });

  it("never puts the secret into the rendered output", () => {
    write(dir, "src/config.ts", `const token = "${GITHUB_TOKEN}";\n`);

    const result = securityProjectResult(dir, { json: true });
    expect(result.output).not.toContain(GITHUB_TOKEN);
    const parsed = JSON.parse(result.output) as any;
    expect(parsed.findings.length).toBe(1);
    expect(JSON.stringify(parsed)).not.toContain(GITHUB_TOKEN);
  });

  it("reports a private key", () => {
    write(dir, "keys/id_rsa", "-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----\n");

    const findings = scanSecrets(dir);
    expect(findings.some((f) => f.code === "NOVA-SEC-1002")).toBe(true);
  });

  it("reports a credential embedded in a URL", () => {
    write(dir, "src/db.ts", 'const url = "postgres://admin:hunter2000@db.internal:5432/app";\n');

    const findings = scanSecrets(dir);
    const finding = findings.find((f) => f.code === "NOVA-SEC-1003");
    expect(finding).toBeTruthy();
    expect(finding!.message).not.toContain("hunter2000");
  });

  it("reports a possible secret as a warning and ignores placeholders", () => {
    write(dir, "src/app.ts", 'const apiKey = "s3cr3t-value-12345";\nconst other = "changeme-please-1234";\n');

    const findings = scanSecrets(dir);
    const finding = findings.find((f) => f.code === "NOVA-SEC-1004");
    expect(finding).toBeTruthy();
    expect(finding!.severity).toBe("warning");
    // The placeholder is not reported.
    expect(findings.length).toBe(1);
  });

  it("ignores the build folders", () => {
    write(dir, "node_modules/pkg/index.js", `const token = "${GITHUB_TOKEN}";\n`);
    write(dir, "dist/bundle.js", `const token = "${AWS_KEY}";\n`);
    write(dir, "src/app.ts", "export const ok = 1;\n");

    expect(scanSecrets(dir).length).toBe(0);
  });

  it("gives the same secret the same fingerprint", () => {
    write(dir, "a.ts", `const t = "${GITHUB_TOKEN}";\n`);
    write(dir, "b.ts", `const t = "${GITHUB_TOKEN}";\n`);

    const findings = scanSecrets(dir);
    expect(findings.length).toBe(2);
    // The secret fingerprint (in the message) identifies the credential
    // across files, even though the findings are located differently.
    const fingerprints = findings.map((f) => /sha256:([0-9a-f]+)/.exec(f.message)?.[1]);
    expect(fingerprints[0]).toBe(fingerprints[1]);
    expect(fingerprintOf(GITHUB_TOKEN)).toMatch(/^[0-9a-f]{12}$/);
  });

  it("reports the line of the finding", () => {
    write(dir, "src/config.ts", `// a comment\nexport const a = 1;\nconst token = "${GITHUB_TOKEN}";\n`);

    const findings = scanSecrets(dir);
    expect(findings[0].message).toContain("line 3");
  });
});

describe("SEC-03: the dependency scanner", () => {
  let dir = "";
  beforeEach(() => {
    dir = tmpDir("deps");
  });
  afterEach(() => {
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reports a dependency that is not pinned to an exact version", () => {
    write(dir, "package.json", JSON.stringify({ name: "p", version: "1.0.0", dependencies: { left: "^1.2.3" } }));

    const findings = scanDependencies(dir);
    const finding = findings.find((f) => f.code === "NOVA-DEP-1001");
    expect(finding).toBeTruthy();
    expect(finding!.severity).toBe("warning");
    expect(finding!.message).toContain("left");
  });

  it("accepts an exact version and a workspace link", () => {
    write(
      dir,
      "package.json",
      JSON.stringify({
        name: "p",
        version: "1.0.0",
        dependencies: { left: "1.2.3", right: "workspace:*" },
      })
    );

    expect(scanDependencies(dir).filter((f) => f.code === "NOVA-DEP-1001").length).toBe(0);
  });

  it("reports a dependency that runs an install script", () => {
    write(dir, "package.json", JSON.stringify({ name: "p", version: "1.0.0", dependencies: { left: "1.2.3" } }));
    write(dir, "node_modules/left/package.json", JSON.stringify({ name: "left", scripts: { postinstall: "node x.js" } }));

    const findings = scanDependencies(dir);
    const finding = findings.find((f) => f.code === "NOVA-DEP-1002");
    expect(finding).toBeTruthy();
    expect(finding!.message).toContain("postinstall");
  });

  it("reports a lockfile entry without an integrity hash", () => {
    write(
      dir,
      "pnpm-lock.yaml",
      [
        "lockfileVersion: '9.0'",
        "",
        "packages:",
        "",
        "  'good@1.0.0':",
        "    resolution: {integrity: sha512-abc}",
        "",
        "  'bad@2.0.0':",
        "    resolution: {tarball: https://example.com/bad.tgz}",
        "",
      ].join("\n")
    );

    const findings = scanLockfileIntegrity(dir);
    expect(findings.length).toBe(1);
    expect(findings[0].code).toBe("NOVA-DEP-1003");
    expect(findings[0].message).toContain("bad@2.0.0");
    expect(findings[0].message).not.toContain("good@1.0.0");
  });

  it("accepts a lockfile where every entry has an integrity hash", () => {
    write(
      dir,
      "pnpm-lock.yaml",
      ["lockfileVersion: '9.0'", "", "packages:", "", "  'good@1.0.0':", "    resolution: {integrity: sha512-abc}", ""].join("\n")
    );

    expect(scanLockfileIntegrity(dir).length).toBe(0);
  });

  it("does not report the snapshot section of a pnpm lockfile", () => {
    // The `snapshots` section lists the same packages again, but without a
    // resolution - they are not tarballs and have no integrity hash.
    write(
      dir,
      "pnpm-lock.yaml",
      [
        "lockfileVersion: '9.0'",
        "",
        "packages:",
        "",
        "  'good@1.0.0':",
        "    resolution: {integrity: sha512-abc}",
        "",
        "snapshots:",
        "",
        "  'good@1.0.0':",
        "    dependencies:",
        "      other: 1.0.0",
        "",
        "  'other@1.0.0':",
        "    peerDependencies:",
        "      peer: 1.0.0",
        "",
      ].join("\n")
    );

    expect(scanLockfileIntegrity(dir).length).toBe(0);
  });
});

describe("SEC-03: the findings have to be dispositioned", () => {
  let dir = "";
  beforeEach(() => {
    dir = tmpDir("disp");
  });
  afterEach(() => {
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("accepts a finding when the suppression documents a reason", () => {
    write(dir, "src/config.ts", `const token = "${GITHUB_TOKEN}";\n`);
    write(
      dir,
      "nova.toml",
      [
        "[[suppressions]]",
        'code = "NOVA-SEC-1001"',
        'reason = "a fixture for the secret scanner"',
        "",
      ].join("\n")
    );

    const scan = runSecurityScan(dir);
    expect(scan.rawFindings.length).toBe(1);
    expect(scan.findings.length).toBe(0);
    expect(scan.suppressed).toContain("NOVA-SEC-1001");
  });

  it("keeps the finding when the suppression has no reason", () => {
    write(dir, "src/config.ts", `const token = "${GITHUB_TOKEN}";\n`);
    write(dir, "nova.toml", ['[[suppressions]]', 'code = "NOVA-SEC-1001"', ""].join("\n"));

    const scan = runSecurityScan(dir);
    expect(scan.findings.length).toBe(1);
    expect(scan.rejected).toContain("NOVA-SEC-1001");
    expect(scan.suppressed).not.toContain("NOVA-SEC-1001");
  });

  it("rejects a blanket silence of a security finding", () => {
    write(dir, "src/config.ts", `const token = "${GITHUB_TOKEN}";\n`);
    write(dir, "nova.toml", ['[diagnostics]', '"NOVA-SEC-1001" = "off"', ""].join("\n"));

    const scan = runSecurityScan(dir);
    expect(scan.findings.length).toBe(1);
    expect(scan.rejected).toContain("NOVA-SEC-1001");
  });

  it("still silences an ordinary code without a reason", () => {
    // The reason requirement is specific to security and dependency findings:
    // an ordinary code is silenced the way it always was.
    const config = parseSuppressions(['[diagnostics]', '"NOVA-LANG-2006" = "off"', ""].join("\n"));
    const result = applySuppressions(
      [
        {
          id: "d1",
          code: "NOVA-LANG-2006",
          severity: "warning",
          impact: "advisory",
          recovery: "continue",
          title: "t",
          message: "m",
          origin: "test",
          fingerprint: "fp1",
          primary: { uri: "a.nv", start: 0, end: 0 },
          projectRevision: 0,
        },
      ],
      config
    );

    expect(result.diagnostics.length).toBe(0);
    expect(result.silenced).toContain("NOVA-LANG-2006");
  });
});

describe("SEC-03: the command", () => {
  let dir = "";
  beforeEach(() => {
    dir = tmpDir("cmd");
  });
  afterEach(() => {
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("exits 0 when nothing is found", () => {
    write(dir, "src/app.ts", "export const ok = 1;\n");

    const result = securityProjectResult(dir);
    expect(result.exitCode).toBe(0);
    expect(result.ok).toBe(true);
  });

  it("exits 1 when a secret is found", () => {
    write(dir, "src/config.ts", `const token = "${GITHUB_TOKEN}";\n`);

    const result = securityProjectResult(dir);
    expect(result.exitCode).toBe(1);
    expect(result.ok).toBe(false);
    expect(result.output).not.toContain(GITHUB_TOKEN);
  });

  it.skipIf(!cliAvailable)("'nova security' exits 1 on a secret and prints no secret", () => {
    write(dir, "src/config.ts", `const token = "${GITHUB_TOKEN}";\n`);

    let status = 0;
    let stdout = "";
    try {
      stdout = execFileSync(process.execPath, [CLI, "security"], {
        cwd: dir,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err: any) {
      status = err.status ?? 1;
      stdout = String(err.stdout ?? "");
    }
    expect(status).toBe(1);
    expect(stdout).not.toContain(GITHUB_TOKEN);
    expect(stdout).toContain("NOVA-SEC-1001");
  });

  it.skipIf(!cliAvailable)("'nova security --json' emits machine-readable output", () => {
    write(dir, "src/config.ts", `const token = "${GITHUB_TOKEN}";\n`);

    let stdout = "";
    try {
      stdout = execFileSync(process.execPath, [CLI, "security", "--json"], {
        cwd: dir,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err: any) {
      stdout = String(err.stdout ?? "");
    }
    const parsed = JSON.parse(stdout) as any;
    expect(parsed.success).toBe(false);
    expect(parsed.findings[0].code).toBe("NOVA-SEC-1001");
    expect(stdout).not.toContain(GITHUB_TOKEN);
  });

  it.skipIf(!cliAvailable)("'nova security secrets' only runs the secret scan", () => {
    write(dir, "package.json", JSON.stringify({ name: "p", version: "1.0.0", dependencies: { left: "^1.2.3" } }));

    let stdout = "";
    try {
      stdout = execFileSync(process.execPath, [CLI, "security", "secrets"], {
        cwd: dir,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err: any) {
      stdout = String(err.stdout ?? "");
    }
    expect(stdout).not.toContain("NOVA-DEP-1001");
  });
});
