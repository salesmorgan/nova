import { describe, it, expect, afterEach } from "vitest";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  assertDistributionReady,
  buildUpdateManifest,
  decodeSigningKey,
  platformKey,
  signingConfigFromEnv,
  tauriOverride,
} from "../apps/desktop/scripts/lib/signing.mjs";
import { signUpdateManifest, verifyUpdateManifest } from "@nova/cli";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("F-76: the installer signing configuration", () => {
  it("uses the certificate store thumbprint", () => {
    const signing = signingConfigFromEnv({ NOVA_SIGN_CERT_THUMBPRINT: "ABC123" });
    expect(signing.mode).toBe("thumbprint");
    expect(signing.config).toMatchObject({
      certificateThumbprint: "ABC123",
      digestAlgorithm: "sha256",
      timestampUrl: "http://timestamp.digicert.com",
    });
    expect(tauriOverride(signing)).toEqual({
      bundle: {
        windows: {
          certificateThumbprint: "ABC123",
          digestAlgorithm: "sha256",
          timestampUrl: "http://timestamp.digicert.com",
        },
      },
    });
  });

  it("builds a signtool wrapper for a PFX and keeps the password out of the config", () => {
    const signing = signingConfigFromEnv({
      NOVA_SIGN_PFX: "C:\\certs\\nova.pfx",
      NOVA_SIGN_PFX_PASSWORD: "secret",
      NOVA_SIGNTOOL: "C:\\tools\\signtool.exe",
    });
    expect(signing.mode).toBe("pfx");
    expect(signing.config.signCommand).toContain("sign-windows.mjs");
    expect(signing.config.signCommand).toContain("%1");
    expect(JSON.stringify(signing.config)).not.toContain("secret");
    expect(JSON.stringify(signing.config)).not.toContain("nova.pfx");
  });

  it("fails closed: no certificate refuses a distribution build unless allowed", () => {
    const signing = signingConfigFromEnv({});
    expect(signing.mode).toBe("none");
    expect(() => assertDistributionReady(signing)).toThrow(/without a signing certificate/);
    assertDistributionReady(signing, { allowUnsigned: true });
    expect(() => signingConfigFromEnv({ NOVA_SIGN_CERT_THUMBPRINT: "a", NOVA_SIGN_PFX: "b" })).toThrow(/not both/);
  });

  it("assembles a manifest from real artifacts and the release key signs it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-sign-"));
    dirs.push(dir);
    const msi = path.join(dir, "Nova_0.2.0_x64.msi");
    fs.writeFileSync(msi, "installer");
    const unsigned = buildUpdateManifest({
      version: "0.2.0",
      notes: "desktop",
      pubDate: "2026-10-25T00:00:00Z",
      artifacts: [{ file: msi, platform: platformKey("win32", "x64") }],
      baseUrl: "https://updates.example/nova/",
    });
    expect(unsigned.platforms["windows-x86_64"]!.url).toBe("https://updates.example/nova/Nova_0.2.0_x64.msi");
    expect(unsigned.platforms["windows-x86_64"]!.sha256).toBe(
      crypto.createHash("sha256").update("installer").digest("hex")
    );

    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const signed = signUpdateManifest(
      unsigned,
      privateKey.export({ type: "pkcs8", format: "pem" }).toString()
    );
    verifyUpdateManifest(signed, publicKey.export({ type: "spki", format: "pem" }).toString());
    expect(() => buildUpdateManifest({ version: "1", artifacts: [], baseUrl: "https://x" })).toThrow(/no artifacts/);
    expect(() =>
      buildUpdateManifest({ version: "1", artifacts: [{ file: path.join(dir, "missing.msi"), platform: "x" }], baseUrl: "https://x" })
    ).toThrow(/artifact not found/);
    expect(() => buildUpdateManifest({ version: "1", artifacts: [{ file: msi, platform: "x" }], baseUrl: "" })).toThrow(/BASE_URL/);
  });

  it("decodes a base64 signing key", () => {
    const pem = "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n";
    expect(decodeSigningKey(Buffer.from(pem, "utf-8").toString("base64"))).toBe(pem);
    expect(decodeSigningKey(pem)).toBe(pem);
    expect(() => decodeSigningKey("")).toThrow(/empty/);
  });
});
