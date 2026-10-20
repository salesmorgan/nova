import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  assetKindForExtension,
  atomicWriteFileSync,
  assertInsideRoot,
  findDuplicates,
  findUnusedAssets,
  hashBytes,
  importAsset,
  removeAsset,
  resolveAssetPath,
  sanitizeFileName,
  scanAssets,
} from "@nova/assets";

let root = "";

function write(rel: string, contents: string | Uint8Array): string {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, contents);
  return abs;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nova-assets-"));
});

afterEach(() => {
  if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
});

describe("asset kind mapping", () => {
  it("maps common extensions and defaults to other", () => {
    expect(assetKindForExtension(".PNG")).toBe("image");
    expect(assetKindForExtension("svg")).toBe("image");
    expect(assetKindForExtension("mp4")).toBe("video");
    expect(assetKindForExtension("woff2")).toBe("font");
    expect(assetKindForExtension("xyz")).toBe("other");
  });
});

describe("scanAssets", () => {
  it("indexes files with kind, size, and content hash", () => {
    write("assets/logo.svg", "<svg></svg>");
    write("assets/media/hero.mp4", "video-bytes");
    const index = scanAssets(root);
    const byPath = new Map(index.assets.map((a) => [a.path, a]));

    const logo = byPath.get("assets/logo.svg")!;
    expect(logo.kind).toBe("image");
    expect(logo.size).toBe(11);
    expect(logo.hash).toBe(hashBytes(new Uint8Array(Buffer.from("<svg></svg>"))));
    expect(byPath.get("assets/media/hero.mp4")!.kind).toBe("video");
  });

  it("marks assets referenced by project-relative path or basename as used", () => {
    write("assets/logo.svg", "<svg></svg>");
    write("assets/orphan.png", "unused-bytes");
    write("app.nv", '<image src="assets/logo.svg" />');

    const index = scanAssets(root, { now: () => 123 });
    const byPath = new Map(index.assets.map((a) => [a.path, a]));
    expect(byPath.get("assets/logo.svg")!.used).toBe(true);
    expect(byPath.get("assets/logo.svg")!.referencedBy).toEqual(["app.nv"]);
    expect(byPath.get("assets/orphan.png")!.used).toBe(false);
    expect(index.scannedSources).toBe(1);
    expect(index.generatedAt).toBe(123);
    expect(findUnusedAssets(index).map((a) => a.path)).toEqual(["assets/orphan.png"]);
  });

  it("detects usage via a bare basename reference", () => {
    write("assets/icon.svg", "<svg/>");
    write("theme.nv", "background: url(icon.svg);");
    const index = scanAssets(root);
    expect(index.assets[0].used).toBe(true);
  });

  it("does not treat files inside the assets dir as sources", () => {
    write("assets/data.nv", "assets/logo.svg");
    write("assets/logo.svg", "<svg/>");
    const index = scanAssets(root);
    expect(index.scannedSources).toBe(0);
    expect(index.assets.every((a) => !a.used)).toBe(true);
  });

  it("groups duplicate assets by content hash", () => {
    write("assets/a.png", "same");
    write("assets/b.png", "same");
    write("assets/c.png", "different");
    const dupes = findDuplicates(scanAssets(root));
    expect(dupes.size).toBe(1);
    const [group] = [...dupes.values()];
    expect(group.map((a) => a.path).sort()).toEqual(["assets/a.png", "assets/b.png"]);
  });

  it("returns an empty index for a project with no assets", () => {
    const index = scanAssets(root);
    expect(index.assets).toEqual([]);
    expect(index.assetsDir).toBe("assets");
  });
});

describe("importAsset", () => {
  it("writes bytes under the assets dir and returns a record", () => {
    const result = importAsset(root, "hero.png", new Uint8Array([1, 2, 3]));
    expect(result.created).toBe(true);
    expect(result.path).toBe("assets/hero.png");
    expect(fs.readFileSync(result.absolutePath)).toEqual(Buffer.from([1, 2, 3]));
    expect(result.record.kind).toBe("image");
    expect(result.record.size).toBe(3);
  });

  it("honours a subdirectory", () => {
    const result = importAsset(root, "frame.jpg", new Uint8Array([9]), { subdir: "media" });
    expect(result.path).toBe("assets/media/frame.jpg");
    expect(fs.existsSync(result.absolutePath)).toBe(true);
  });

  it("de-duplicates identical content at the same name", () => {
    const first = importAsset(root, "a.bin", new Uint8Array([1]));
    const second = importAsset(root, "a.bin", new Uint8Array([1]));
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.path).toBe(first.path);
  });

  it("appends a suffix on a name clash with different content", () => {
    importAsset(root, "a.bin", new Uint8Array([1]));
    const second = importAsset(root, "a.bin", new Uint8Array([2]));
    expect(second.created).toBe(true);
    expect(second.path).toBe("assets/a-1.bin");
  });

  it("sanitizes path traversal in the file name", () => {
    const result = importAsset(root, "../../evil.png", new Uint8Array([1]));
    expect(result.path).toBe("assets/evil.png");
    expect(result.absolutePath.startsWith(path.join(root, "assets"))).toBe(true);
  });
});

describe("removeAsset", () => {
  it("refuses to remove a referenced asset and reports the sources", () => {
    write("assets/logo.svg", "<svg/>");
    write("app.nv", 'url(assets/logo.svg)');
    const result = removeAsset(root, "assets/logo.svg");
    expect(result.removed).toBe(false);
    expect(result.referencedBy).toEqual(["app.nv"]);
    expect(fs.existsSync(path.join(root, "assets/logo.svg"))).toBe(true);
  });

  it("removes an unused asset", () => {
    write("assets/orphan.png", "x");
    const result = removeAsset(root, "assets/orphan.png");
    expect(result.removed).toBe(true);
    expect(fs.existsSync(path.join(root, "assets/orphan.png"))).toBe(false);
  });

  it("removes a referenced asset when forced", () => {
    write("assets/logo.svg", "<svg/>");
    write("app.nv", "assets/logo.svg");
    const result = removeAsset(root, "assets/logo.svg", { force: true });
    expect(result.removed).toBe(true);
  });
});

describe("path safety", () => {
  it("resolveAssetPath rejects paths escaping the project", () => {
    expect(() => resolveAssetPath(root, "../outside.png")).toThrow(/escapes project root/);
    expect(resolveAssetPath(root, "assets/ok.png")).toBe(path.join(root, "assets/ok.png"));
  });

  it("assertInsideRoot allows the root and rejects escapes", () => {
    expect(assertInsideRoot(root, root)).toBe(path.resolve(root));
    expect(() => assertInsideRoot(root, path.join(root, "..", "x"))).toThrow();
  });

  it("allows in-root paths whose names merely start with '..'", () => {
    const target = path.join(root, "..cache", "x.png");
    expect(resolveAssetPath(root, path.join("..cache", "x.png"))).toBe(target);
    expect(assertInsideRoot(root, target)).toBe(target);
  });
});

describe("helpers", () => {
  it("sanitizeFileName strips directories and unsafe characters", () => {
    expect(sanitizeFileName("../../a:b*c?.png")).toBe("a_b_c_.png");
    expect(sanitizeFileName("")).toBe("asset");
    expect(sanitizeFileName("...")).toBe("asset");
  });

  it("atomicWriteFileSync writes the given bytes", () => {
    const abs = path.join(root, "assets", "x.bin");
    atomicWriteFileSync(abs, new Uint8Array([7, 8]));
    expect(fs.readFileSync(abs)).toEqual(Buffer.from([7, 8]));
    expect(fs.readdirSync(path.dirname(abs))).toEqual(["x.bin"]);
  });
});
