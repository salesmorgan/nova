import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { watchAssets, scanAssets, importAsset, removeAsset } from "@nova/assets";

function tmpDir(prefix: string): string {
  const dir = path.join(
    process.cwd(),
    `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

describe("watchAssets", () => {
  let dir: string;

  beforeEach(() => {
    dir = tmpDir("watch-assets");
    fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
  });

  afterEach(() => {
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("calls onInitial with the initial scan", async () => {
    fs.writeFileSync(path.join(dir, "assets", "a.png"), Buffer.from("a"));
    const onInitial = vi.fn();
    const watcher = watchAssets(dir, { onInitial, debounceMs: 50 });
    expect(onInitial).toHaveBeenCalledTimes(1);
    const index = onInitial.mock.calls[0][0];
    expect(index.assets.length).toBe(1);
    expect(index.assets[0].path).toBe("assets/a.png");
    watcher.close();
  });

  it("calls onChange after debounce when a file is added", async () => {
    fs.writeFileSync(path.join(dir, "assets", "a.png"), Buffer.from("a"));
    const onInitial = vi.fn();
    const onChange = vi.fn();
    const watcher = watchAssets(dir, { onInitial, onChange, debounceMs: 50 });
    await new Promise((r) => setTimeout(r, 100));
    onInitial.mockClear();
    onChange.mockClear();

    fs.writeFileSync(path.join(dir, "assets", "b.png"), Buffer.from("b"));
    await new Promise((r) => setTimeout(r, 150));
    expect(onChange).toHaveBeenCalledTimes(1);
    const index = onChange.mock.calls[0][0];
    expect(index.assets.length).toBe(2);
    const paths = index.assets.map((a: any) => a.path).sort();
    expect(paths).toEqual(["assets/a.png", "assets/b.png"]);
    watcher.close();
  });

  it("calls onChange when a file is modified", async () => {
    fs.writeFileSync(path.join(dir, "assets", "a.png"), Buffer.from("a"));
    const onChange = vi.fn();
    const watcher = watchAssets(dir, { onChange, debounceMs: 50 });
    await new Promise((r) => setTimeout(r, 100));
    onChange.mockClear();

    fs.writeFileSync(path.join(dir, "assets", "a.png"), Buffer.from("aa"));
    await new Promise((r) => setTimeout(r, 500));
    expect(onChange).toHaveBeenCalledTimes(1);
    const index = onChange.mock.calls[0][0];
    const asset = index.assets.find((a: any) => a.path === "assets/a.png");
    expect(asset?.size).toBe(2);
    watcher.close();
  });

  it("calls onChange when a file is deleted", async () => {
    fs.writeFileSync(path.join(dir, "assets", "a.png"), Buffer.from("a"));
    fs.writeFileSync(path.join(dir, "assets", "b.png"), Buffer.from("b"));
    const onChange = vi.fn();
    const watcher = watchAssets(dir, { onChange, debounceMs: 50 });
    await new Promise((r) => setTimeout(r, 100));
    onChange.mockClear();

    fs.rmSync(path.join(dir, "assets", "a.png"));
    await new Promise((r) => setTimeout(r, 150));
    expect(onChange).toHaveBeenCalledTimes(1);
    const index = onChange.mock.calls[0][0];
    expect(index.assets.length).toBe(1);
    expect(index.assets[0].path).toBe("assets/b.png");
    watcher.close();
  });

  it("closes and stops watching", async () => {
    fs.writeFileSync(path.join(dir, "assets", "a.png"), Buffer.from("a"));
    const onChange = vi.fn();
    const watcher = watchAssets(dir, { onChange, debounceMs: 50 });
    await new Promise((r) => setTimeout(r, 100));
    onChange.mockClear();
    watcher.close();

    fs.writeFileSync(path.join(dir, "assets", "b.png"), Buffer.from("b"));
    await new Promise((r) => setTimeout(r, 150));
    expect(onChange).not.toHaveBeenCalled();
  });

  it("exposes current index via getter", async () => {
    fs.writeFileSync(path.join(dir, "assets", "a.png"), Buffer.from("a"));
    const watcher = watchAssets(dir, { debounceMs: 50 });
    await new Promise((r) => setTimeout(r, 100));
    expect(watcher.index).not.toBeNull();
    expect(watcher.index?.assets.length).toBe(1);
    watcher.close();
    expect(watcher.index).toBeNull();
  });
});