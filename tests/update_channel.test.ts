import { describe, it, expect, afterAll } from "vitest";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import {
  applyUpdate,
  canonicalUpdatePayload,
  checkForUpdate,
  compareVersions,
  downloadUpdate,
  parseUpdateManifest,
  renderUpdateCheck,
  signUpdateManifest,
  updateCommandResult,
  updatePlatformKey,
  verifyUpdateManifest,
  type UpdateManifest,
} from "@nova/cli";

const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const installer = Buffer.from("fake-installer-bytes", "utf-8");
const installerSha = crypto.createHash("sha256").update(installer).digest("hex");

let server: http.Server | undefined;
let baseUrl = "";

async function serve(): Promise<void> {
  server = http.createServer((req, res) => {
    if (req.url === "/latest.json") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(signedManifest));
    } else if (req.url === "/Nova.msi") {
      res.end(installer);
    } else {
      res.statusCode = 404;
      res.end("not found");
    }
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
  const address = server!.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  baseUrl = `http://127.0.0.1:${address.port}`;
}

const unsigned: Omit<UpdateManifest, "signature"> = {
  version: "0.2.0",
  notes: "Scene timelines and the desktop installer.",
  pub_date: "2026-10-25T00:00:00Z",
  platforms: {
    "windows-x86_64": { url: "", sha256: installerSha, size: installer.byteLength },
    "linux-x86_64": { url: "", sha256: installerSha, size: installer.byteLength },
  },
};
const signedManifest = signUpdateManifest(unsigned, privatePem);

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
});

describe("F-76: the update channel", () => {
  it("compares versions like semver, including prereleases", () => {
    expect(compareVersions("0.2.0", "0.1.0")).toBe(1);
    expect(compareVersions("0.1.0", "0.1.0")).toBe(0);
    expect(compareVersions("0.1.0", "0.2.0")).toBe(-1);
    expect(compareVersions("1.0.0", "1.0.0-beta.2")).toBe(1);
    expect(compareVersions("1.0.0-beta.2", "1.0.0-beta.10")).toBe(-1);
    expect(compareVersions("v2.0.0", "1.9.9")).toBe(1);
  });

  it("maps the platform key", () => {
    expect(updatePlatformKey("win32", "x64")).toBe("windows-x86_64");
    expect(updatePlatformKey("darwin", "arm64")).toBe("darwin-aarch64");
    expect(updatePlatformKey("linux", "x64")).toBe("linux-x86_64");
  });

  it("signs and verifies the canonical payload, and rejects tampering", () => {
    verifyUpdateManifest(signedManifest, publicPem);
    // Key order does not matter: the canonical payload is stable.
    const reordered: UpdateManifest = {
      signature: signedManifest.signature,
      platforms: signedManifest.platforms,
      pub_date: signedManifest.pub_date,
      notes: signedManifest.notes,
      version: signedManifest.version,
    };
    verifyUpdateManifest(reordered, publicPem);
    expect(canonicalUpdatePayload(unsigned)).toBe(canonicalUpdatePayload(reordered as Omit<UpdateManifest, "signature">));

    const tampered: UpdateManifest = { ...signedManifest, version: "9.9.9" };
    expect(() => verifyUpdateManifest(tampered, publicPem)).toThrow(/signature is invalid/);
    expect(() => verifyUpdateManifest({ ...signedManifest, signature: undefined }, publicPem)).toThrow(/not signed/);
    verifyUpdateManifest({ ...signedManifest, signature: undefined }, publicPem, { allowUnsigned: true });
  });

  it("rejects malformed manifests before any network use", () => {
    expect(() => parseUpdateManifest("{")).toThrow(/not JSON/);
    expect(() => parseUpdateManifest({ version: "1.0.0" })).toThrow(/platforms/);
    expect(() => parseUpdateManifest({ version: "1.0.0", platforms: { x: { url: "file:///x", sha256: "a".repeat(64) } } })).toThrow(/http/);
    expect(() => parseUpdateManifest({ version: "1.0.0", platforms: { x: { url: "https://x", sha256: "nope" } } })).toThrow(/sha256/);
  });

  it("checks a served manifest, verifies it and selects the platform", async () => {
    await serve();
    const manifestWithUrls: Omit<UpdateManifest, "signature"> = {
      ...unsigned,
      platforms: {
        "windows-x86_64": { url: `${baseUrl}/Nova.msi`, sha256: installerSha, size: installer.byteLength },
        "linux-x86_64": { url: `${baseUrl}/Nova.msi`, sha256: installerSha, size: installer.byteLength },
      },
    };
    const served = signUpdateManifest(manifestWithUrls, privatePem);
    server!.removeAllListeners("request");
    server!.on("request", (req, res) => {
      if (req.url === "/latest.json") {
        res.end(JSON.stringify(served));
      } else if (req.url === "/Nova.msi") {
        res.end(installer);
      } else {
        res.statusCode = 404;
        res.end("not found");
      }
    });

    const upToDate = await checkForUpdate({
      manifestUrl: `${baseUrl}/latest.json`,
      publicKey: publicPem,
      currentVersion: "0.2.0",
      platform: "windows-x86_64",
    });
    expect(upToDate.available).toBe(false);
    expect(upToDate.entry).toBeUndefined();

    const available = await checkForUpdate({
      manifestUrl: `${baseUrl}/latest.json`,
      publicKey: publicPem,
      currentVersion: "0.1.0",
      platform: "linux-x86_64",
    });
    expect(available.available).toBe(true);
    expect(available.entry?.sha256).toBe(installerSha);

    const wrongKey = crypto.generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
    await expect(
      checkForUpdate({ manifestUrl: `${baseUrl}/latest.json`, publicKey: wrongKey, currentVersion: "0.1.0" })
    ).rejects.toThrow(/signature is invalid/);
    await expect(
      checkForUpdate({ manifestUrl: `${baseUrl}/missing.json`, publicKey: publicPem, currentVersion: "0.1.0" })
    ).rejects.toThrow(/HTTP 404/);
  });

  it("reports a newer release with no artifact for this platform", async () => {
    if (baseUrl === "") await serve();
    const linuxOnly = signUpdateManifest(
      {
        ...unsigned,
        platforms: { "linux-x86_64": { url: `${baseUrl}/Nova.msi`, sha256: installerSha } },
      },
      privatePem
    );
    server!.removeAllListeners("request");
    server!.on("request", (req, res) => {
      if (req.url === "/latest.json") res.end(JSON.stringify(linuxOnly));
      else if (req.url === "/Nova.msi") res.end(installer);
      else {
        res.statusCode = 404;
        res.end("not found");
      }
    });
    const check = await updateCommandResult({
      manifestUrl: `${baseUrl}/latest.json`,
      publicKey: publicPem,
      currentVersion: "0.1.0",
      platform: "windows-x86_64",
    });
    expect(check.check.available).toBe(true);
    expect(check.check.entry).toBeUndefined();
    expect(check.installer).toBeUndefined();
    expect(renderUpdateCheck(check.check)).toContain("No installer is published for windows-x86_64");
  });

  it("downloads the installer only after a hash check", async () => {
    if (baseUrl === "") await serve();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-update-"));
    const entry = { url: `${baseUrl}/Nova.msi`, sha256: installerSha };
    const file = await downloadUpdate(entry, dir);
    expect(fs.readFileSync(file).equals(installer)).toBe(true);
    await expect(downloadUpdate({ ...entry, sha256: "0".repeat(64) }, dir)).rejects.toThrow(/hash does not match/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("does not download without --apply, and launches the installer with it", async () => {
    if (baseUrl === "") await serve();
    const served = signUpdateManifest(
      { ...unsigned, platforms: { [updatePlatformKey()]: { url: `${baseUrl}/Nova.msi`, sha256: installerSha } } },
      privatePem
    );
    server!.removeAllListeners("request");
    server!.on("request", (req, res) => {
      if (req.url === "/latest.json") res.end(JSON.stringify(served));
      else if (req.url === "/Nova.msi") res.end(installer);
      else {
        res.statusCode = 404;
        res.end("not found");
      }
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-update-"));
    const checkOnly = await updateCommandResult({
      manifestUrl: `${baseUrl}/latest.json`,
      publicKey: publicPem,
      currentVersion: "0.1.0",
      directory: dir,
    });
    expect(checkOnly.check.available).toBe(true);
    expect(checkOnly.installer).toBeUndefined();
    expect(fs.readdirSync(dir)).toEqual([]);

    const spawned: { command: string; args: string[] }[] = [];
    const applied = await updateCommandResult({
      manifestUrl: `${baseUrl}/latest.json`,
      publicKey: publicPem,
      currentVersion: "0.1.0",
      apply: true,
      directory: dir,
      spawnImpl: ((command: string, args: string[]) => {
        spawned.push({ command, args });
        return { unref: () => undefined };
      }) as unknown as typeof import("node:child_process").spawn,
    });
    expect(applied.installer).toBeDefined();
    expect(fs.existsSync(applied.installer!)).toBe(true);
    expect(spawned.length).toBe(1);
    if (process.platform === "win32") {
      expect(spawned[0]!.command).toBe("msiexec");
      expect(spawned[0]!.args[0]).toBe("/i");
    }
    expect(renderUpdateCheck(applied.check, { applied: true, installer: applied.installer })).toContain("installer was started");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("exposes the install plan per platform", () => {
    const plan = applyUpdate("unused.msi", { spawnImpl: (() => ({ unref: () => undefined })) as unknown as typeof import("node:child_process").spawn });
    if (process.platform === "win32") {
      expect(plan.command).toBe("msiexec");
      expect(plan.args).toEqual(["/i", "unused.msi"]);
    }
  });
});
