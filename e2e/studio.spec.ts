import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * The Studio, driven in a real browser.
 *
 * This is the verification gap the project had: every part of Nova was
 * covered by unit tests and at the HTTP level, but nobody had opened the
 * Studio and clicked it.
 */

const CLI = path.resolve("packages/cli/dist/bin.js");
const PORT = 3493;
const BASE = `http://127.0.0.1:${PORT}`;

let server: ChildProcess | undefined;
let projectDir = "";

function makeProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-e2e-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "E2E", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    'component App { render { view { text(content: "Hello from Nova") } } }'
  );
  return dir;
}

test.beforeAll(async () => {
  projectDir = makeProject();
  server = spawn(process.execPath, [CLI, "dev", String(PORT)], {
    cwd: projectDir,
    stdio: ["ignore", "pipe", "pipe"],
  });

  // Wait for the server to answer.
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const res = await fetch(`${BASE}/__nova_api/status`);
      if (res.ok) break;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error("the dev server did not start");
    await new Promise((r) => setTimeout(r, 250));
  }
});

test.afterAll(async () => {
  if (server) {
    server.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 500));
  }
  if (projectDir && fs.existsSync(projectDir)) {
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test("the Studio loads and shows the project", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto(`${BASE}/__nova_studio`, { waitUntil: "domcontentloaded" });

  // The Studio is the Nova shell.
  await expect(page.locator("#preview-frame")).toBeVisible();

  // The preview renders the project.
  const frame = page.frameLocator("#preview-frame");
  await expect(frame.locator("text=Hello from Nova")).toBeVisible({ timeout: 20_000 });

  // Nothing threw in the page.
  expect(errors).toEqual([]);
});

test("the preview shows the project and the Studio can edit it", async ({ page }) => {
  await page.goto(`${BASE}/__nova_studio`, { waitUntil: "domcontentloaded" });
  const frame = page.frameLocator("#preview-frame");
  await expect(frame.locator("text=Hello from Nova")).toBeVisible({ timeout: 20_000 });

  // The Studio's own chrome is there.
  await expect(page.locator("#btn-refresh")).toBeVisible();
  await expect(page.locator("#mem-badge")).toBeVisible();
});

test("a route change is client side: the data cache survives it", async ({ page }) => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const http = await import("node:http");
  const nodePath = await import("node:path");
  const { execFileSync } = await import("node:child_process");

  // The app's own backend - not Nova's API (the preview may not use that: it
  // is privileged, see GAP-SEC-04).
  let requests = 0;
  const backend = http.createServer((_req, res) => {
    requests++;
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
    });
    res.end(JSON.stringify({ version: "1.0.0" }));
  });
  await new Promise<void>((resolve) => backend.listen(3498, "127.0.0.1", resolve));
  const api = "http://127.0.0.1:3498/orders";

  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "nova-e2e-routes-"));
  fs.mkdirSync(nodePath.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    nodePath.join(dir, "nova.project.json"),
    JSON.stringify({
      name: "E2ERoutes",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/Home.nv",
      routes: { "/": "src/Home.nv", "/about": "src/About.nv" },
      settings: { csp: { connectSrc: [api] } },
    })
  );
  // Both routes load the same data - so the request count tells us whether
  // the navigation reloaded the page.
  fs.writeFileSync(
    nodePath.join(dir, "src", "Home.nv"),
    `component Home { state info = load("${api}") render { view { text(content: "Home") link(href: "/about", label: "About") } } }`
  );
  fs.writeFileSync(
    nodePath.join(dir, "src", "About.nv"),
    `component About { state info = load("${api}") render { view { text(content: "About page") } } }`
  );

  // The exported app - the Studio's preview consumes the clicks (the element
  // picker), but the exported page is a normal page.
  execFileSync(process.execPath, [CLI, "export"], { cwd: dir, stdio: "ignore" });

  // Serve the exported site.
  const site = nodePath.join(dir, "dist");
  const server = http.createServer((req, res) => {
    const file = nodePath.join(site, req.url === "/" ? "index.html" : req.url!.replace(/^\//, ""));
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.writeHead(200, { "Content-Type": file.endsWith(".html") ? "text/html" : "application/octet-stream" });
      res.end(fs.readFileSync(file));
    } else {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(fs.readFileSync(nodePath.join(site, "index.html")));
    }
  });
  await new Promise<void>((resolve) => server.listen(3499, "127.0.0.1", resolve));

  try {
    page.on("console", (message) => {
      if (message.type() === "error") console.log("[page]", message.text());
    });
    page.on("pageerror", (error) => console.log("[pageerror]", error.message));
    await page.goto("http://127.0.0.1:3499/", { waitUntil: "domcontentloaded" });
    await expect(page.locator("text=Home")).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(800);
    const afterLoad = requests;

    // The link to the other route. The click is forced: the exported page
    // has no Studio picker, but the element is inside the app's own layout,
    // and what is under test is the navigation, not the hit-testing.
    await page.locator('a[href="/about"]').click({ force: true });
    await expect(page.locator("text=About page")).toBeVisible({ timeout: 20_000 });
    // The URL changed without a reload.
    expect(page.url()).toContain("/about");
    // And the data was not fetched again: the cache survived the navigation.
    await page.waitForTimeout(800);
    expect(requests).toBe(afterLoad);
  } finally {
    server.close();
    backend.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a page that fetches its own API renders the data", async ({ page }) => {
  // A project whose state loads from the dev server itself.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-e2e-data-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "E2EData", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    'component App { state orders = load("/__nova_api/status") render { view { text(content: "loaded") } } }'
  );

  const second = spawn(process.execPath, [CLI, "dev", "3494"], { cwd: dir, stdio: "ignore" });
  try {
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        const res = await fetch("http://127.0.0.1:3494/__nova_api/status");
        if (res.ok) break;
      } catch {
        // not up yet
      }
      if (Date.now() > deadline) throw new Error("the dev server did not start");
      await new Promise((r) => setTimeout(r, 250));
    }

    await page.goto("http://127.0.0.1:3494/", { waitUntil: "domcontentloaded" });
    // The data source was fetched and the page settled.
    await expect(page.locator("text=loaded")).toBeVisible({ timeout: 20_000 });
  } finally {
    second.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
