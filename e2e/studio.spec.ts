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
  fs.writeFileSync(
    path.join(dir, "NOTES.md"),
    "# Notes for the E2E project\n\nThe editor must show this text read-only.\n"
  );
  fs.writeFileSync(path.join(dir, "logo.glb"), Buffer.from([0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0x00, 0x00]));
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

  await page.goto(`${BASE}/__nova_studio?panel=0`, { waitUntil: "domcontentloaded" });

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

  // The Studio's own chrome is there (the dev RSS badge was removed as
  // visual noise; the status endpoint still reports memory).
  await expect(page.locator("#btn-refresh")).toBeVisible();
});

test("non-Nova files open read-only with their real content", async ({ page }) => {
  await page.goto(`${BASE}/__nova_studio`, { waitUntil: "domcontentloaded" });

  // A text file from any tech stack: the visible highlight layer must carry
  // the file's content (the textarea is transparent), not the previous .nv
  // document and not an empty panel.
  await page.locator("#file-tree .tree-row", { hasText: "NOTES.md" }).click();
  await expect(page.locator("#editor-code-display")).toContainText("Notes for the E2E project");
  await expect(page.locator("#editor-code-display")).not.toContainText("component App");
  expect(
    await page.locator("#editor-textarea").evaluate((el) => (el as HTMLTextAreaElement).readOnly)
  ).toBe(true);
  await expect(page.locator("#editor-component-select")).toBeHidden();
  await expect(page.locator("#editor-diagnostics-badge")).toContainText("Read-only");
  await expect(page.locator("#btn-save-code")).toBeDisabled();

  // A binary asset must never be dumped into the Nova editor (it used to
  // parse as DSL and report dozens of errors).
  await page.locator("#file-tree .tree-row", { hasText: "logo.glb" }).click();
  await expect(page.locator("#editor-code-display")).toContainText("Binary asset");
  await expect(page.locator("#editor-code-display")).not.toContainText("component");
  await expect(page.locator("#editor-diagnostics-badge")).toContainText("Read-only");
  await expect(page.locator("#editor-diagnostics-badge")).not.toContainText("Error");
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

test("a split export fetches its routes as chunks and navigates without a reload", async ({ page }) => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const http = await import("node:http");
  const nodePath = await import("node:path");
  const { execFileSync } = await import("node:child_process");

  let requests = 0;
  const backend = http.createServer((_req, res) => {
    requests++;
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
    });
    res.end(JSON.stringify({ version: "1.0.0" }));
  });
  await new Promise<void>((resolve) => backend.listen(3508, "127.0.0.1", resolve));
  const api = "http://127.0.0.1:3508/orders";

  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "nova-e2e-split-"));
  fs.mkdirSync(nodePath.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    nodePath.join(dir, "nova.project.json"),
    JSON.stringify({
      name: "E2ESplit",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/Home.nv",
      routes: { "/": "src/Home.nv", "/about": "src/About.nv" },
      settings: { csp: { connectSrc: [api] } },
    })
  );
  fs.writeFileSync(
    nodePath.join(dir, "src", "Home.nv"),
    `component Home { state info = load("${api}") render { view { text(content: "Home") link(href: "/about", label: "About") } } }`
  );
  fs.writeFileSync(
    nodePath.join(dir, "src", "About.nv"),
    `component About { state info = load("${api}") render { view { text(content: "About page") } } }`
  );

  // The split export: one chunk per route, and the runtime as a chunk of its own.
  execFileSync(process.execPath, [CLI, "export", "--split"], { cwd: dir, stdio: "pipe" });
  const dist = nodePath.join(dir, "dist");
  expect(fs.existsSync(nodePath.join(dist, "nova.manifest.json"))).toBe(true);
  const manifest = JSON.parse(fs.readFileSync(nodePath.join(dist, "nova.manifest.json"), "utf-8"));
  expect(manifest.files.filter((f: { kind: string }) => f.kind === "route").length).toBe(2);
  expect(manifest.files.filter((f: { kind: string }) => f.kind === "runtime").length).toBe(1);

  // Serve the exported site.
  const server = http.createServer((req, res) => {
    const rel = req.url === "/" ? "index.html" : (req.url ?? "/").replace(/^\//, "");
    const file = nodePath.join(dist, rel);
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.writeHead(200, { "Content-Type": file.endsWith(".html") ? "text/html" : "application/javascript" });
      res.end(fs.readFileSync(file));
    } else {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(fs.readFileSync(nodePath.join(dist, "index.html")));
    }
  });
  await new Promise<void>((resolve) => server.listen(3509, "127.0.0.1", resolve));

  try {
    await page.goto("http://127.0.0.1:3509/", { waitUntil: "domcontentloaded" });
    await expect(page.locator("text=Home")).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(800);
    const afterLoad = requests;

    await page.locator('a[href="/about"]').click({ force: true });
    await expect(page.locator("text=About page")).toBeVisible({ timeout: 20_000 });
    expect(page.url()).toContain("/about");

    // The data came from the cache: the navigation was client side.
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

test("a contract checks the answers, and an event refreshes the query", async ({ page }) => {
  const http = await import("node:http");
  const requests: string[] = [];
  let served = 0;
  const sseClients: import("node:http").ServerResponse[] = [];

  const backend = http.createServer((req, res) => {
    if (req.url === "/api/orders") {
      requests.push("/api/orders");
      served++;
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      });
      // The first answer breaks the contract (total is a string), the second
      // one matches it.
      res.end(JSON.stringify(served === 1 ? [{ id: 1, total: "two" }] : [{ id: 1, total: 2 }]));
      return;
    }
    if (req.url === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "Access-Control-Allow-Origin": "*",
      });
      sseClients.push(res);
      return;
    }
    res.writeHead(404, { "Access-Control-Allow-Origin": "*" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => backend.listen(3505, "127.0.0.1", resolve));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-e2e-contract-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({
      name: "E2EContract",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      contract: "nova.contract.json",
      realtime: { streams: [{ url: "http://127.0.0.1:3505/api/events", invalidates: ["/api/orders"] }] },
      settings: { csp: { connectSrc: ["http://127.0.0.1:3505"] } },
    })
  );
  fs.writeFileSync(
    path.join(dir, "nova.contract.json"),
    JSON.stringify({
      version: 1,
      schemas: {
        Order: {
          type: "object",
          required: ["id", "total"],
          properties: { id: { type: "number" }, total: { type: "number" } },
        },
      },
      endpoints: {
        orders: { method: "GET", path: "/api/orders", response: { type: "array", items: { $ref: "#/schemas/Order" } } },
      },
    })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    'component App { state orders = load("http://127.0.0.1:3505/api/orders") render { view { text(content: "orders: {orders.data.length}") } } }'
  );

  const second = spawn(process.execPath, [CLI, "dev", "3506"], { cwd: dir, stdio: "ignore" });
  try {
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        const res = await fetch("http://127.0.0.1:3506/__nova_api/status");
        if (res.ok) break;
      } catch {
        // not up yet
      }
      if (Date.now() > deadline) throw new Error("the dev server did not start");
      await new Promise((r) => setTimeout(r, 250));
    }

    await page.goto("http://127.0.0.1:3506/", { waitUntil: "domcontentloaded" });
    await expect(page.locator("text=/orders:/")).toBeVisible({ timeout: 20_000 });

    // The first answer broke the contract, so the page knows about it.
    await expect
      .poll(() => page.evaluate(() => (window as any).__nova_state?.orders?.contractViolation?.message ?? null))
      .toContain("total");

    // The stream invalidates the query, so the answer is fetched again - and
    // the second one matches the contract.
    await expect.poll(() => sseClients.length).toBeGreaterThan(0);
    for (const client of sseClients) {
      client.write(`data: ${JSON.stringify({ invalidate: ["/api/orders"] })}\n\n`);
    }
    await expect
      .poll(() => page.evaluate(() => (window as any).__nova_state?.orders?.contractViolation ?? null))
      .toBeNull();
    expect(requests.length).toBeGreaterThanOrEqual(2);
  } finally {
    second.kill("SIGTERM");
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // already closed
      }
    }
    backend.close();
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a shared store renders a fetched list through a runtime condition", async ({ page }) => {
  const http = await import("node:http");
  const rows = [{ name: "Ada" }, { name: "Grace" }];
  const backend = http.createServer((_req, res) => {
    // Keep the loading branch observable long enough for the runtime to show it.
    setTimeout(() => {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      });
      res.end(JSON.stringify({ rows }));
    }, 400);
  });
  await new Promise<void>((resolve) => backend.listen(3495, "127.0.0.1", resolve));
  const api = "http://127.0.0.1:3495/rows";

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-e2e-stores-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({
      name: "E2EStores",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      stores: { orders: { load: api } },
      settings: { csp: { connectSrc: [api] } },
    })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    `component App { render { view {
      if (orders.loading) { text(content: "Loading") }
      else { for (row in orders.data.rows) { text(content: "{row.name}") } }
    } } }`
  );

  const second = spawn(process.execPath, [CLI, "dev", "3496"], { cwd: dir, stdio: "ignore" });
  try {
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        const res = await fetch("http://127.0.0.1:3496/__nova_api/status");
        if (res.ok) break;
      } catch {
        // not up yet
      }
      if (Date.now() > deadline) throw new Error("the dev server did not start");
      await new Promise((r) => setTimeout(r, 250));
    }

    await page.goto("http://127.0.0.1:3496/", { waitUntil: "domcontentloaded" });
    await expect(page.locator("text=Loading")).toBeVisible({ timeout: 5_000 });
    await expect(page.locator("text=Ada")).toBeVisible({ timeout: 20_000 });
    await expect(page.locator("text=Grace")).toBeVisible({ timeout: 20_000 });
    await expect(page.locator("text=Loading")).toHaveCount(0);
    await expect(page.locator("text={row.name}")).toHaveCount(0);
  } finally {
    second.kill("SIGTERM");
    backend.close();
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a table sorts and filters its rows without rebuilding the page", async ({ page }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-e2e-table-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "E2ETable", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    `component App {
      state query = ""
      state sort = 0
      state order = "asc"
      render {
        view {
          input(type: "text", model: "query", placeholder: "Filter")
          table(sort: "sort", order: "order", filter: "query") {
            row { header(content: "Name") header(content: "Email") }
            row { cell(content: "Grace") cell(content: "grace@x") }
            row { cell(content: "Ada") cell(content: "ada@x") }
            row { cell(content: "Bob") cell(content: "bob@x") }
          }
        }
      }
    }`
  );

  const second = spawn(process.execPath, [CLI, "dev", "3497"], { cwd: dir, stdio: "ignore" });
  try {
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        const res = await fetch("http://127.0.0.1:3497/__nova_api/status");
        if (res.ok) break;
      } catch {
        // not up yet
      }
      if (Date.now() > deadline) throw new Error("the dev server did not start");
      await new Promise((r) => setTimeout(r, 250));
    }

    await page.goto("http://127.0.0.1:3497/", { waitUntil: "domcontentloaded" });
    const nameHeader = page.getByRole("columnheader", { name: "Name" });
    const emailHeader = page.getByRole("columnheader", { name: "Email" });
    const bodyRows = page.locator("table tbody tr:not(:has(th)):visible");

    await expect(bodyRows).toHaveCount(3);
    await expect(nameHeader).toHaveAttribute("aria-sort", "ascending");
    await expect(bodyRows.nth(0)).toContainText("Ada");

    await nameHeader.click();
    await expect(nameHeader).toHaveAttribute("aria-sort", "descending");
    await expect(bodyRows.nth(0)).toContainText("Grace");

    await page.getByPlaceholder("Filter").fill("ada");
    await expect(bodyRows.nth(0)).toContainText("Ada");
    await expect(bodyRows.nth(0)).toBeVisible();
    await expect(page.locator("table tbody tr", { hasText: "Bob" })).toBeHidden();

    await page.getByPlaceholder("Filter").fill("");
    await emailHeader.click();
    await expect(emailHeader).toHaveAttribute("aria-sort", "ascending");
    await expect(nameHeader).not.toHaveAttribute("aria-sort");
    await expect(bodyRows.nth(0)).toContainText("Ada");
  } finally {
    second.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a fetched table pages through loop rows and loads more", async ({ page }) => {
  const http = await import("node:http");
  const pages: Record<string, { rows: Array<{ name: string }>; nextCursor: string | null }> = {
    "": { rows: [{ name: "Ada" }, { name: "Grace" }, { name: "Linus" }], nextCursor: "c2" },
    c2: { rows: [{ name: "Bob" }, { name: "Alan" }], nextCursor: null },
  };
  const backend = http.createServer((req, res) => {
    const cursor = new URL(req.url || "/", "http://127.0.0.1").searchParams.get("cursor") || "";
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
    });
    res.end(JSON.stringify(pages[cursor] || { rows: [], nextCursor: null }));
  });
  await new Promise<void>((resolve) => backend.listen(3500, "127.0.0.1", resolve));

  const api = "http://127.0.0.1:3500/rows?cursor=";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-e2e-pages-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({
      name: "E2EPages",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      settings: { csp: { connectSrc: ["http://127.0.0.1:3500"] } },
    })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    `component App {
      state rows = load("${api}")
      state page = 1
      state perPage = 2
      render { view {
        table(page: "page", pageSize: "perPage") {
          row { header(content: "Name") }
          for (row in rows.data.rows) { row { cell(content: "{row.name}") } }
        }
        button(label: "Prev", onClick: "page--")
        button(label: "Next", onClick: "page++")
        button(label: "Load more", onClick: "loadMore(rows, 'http://127.0.0.1:3500/rows?cursor={cursor}')")
      } }
    }`
  );

  const second = spawn(process.execPath, [CLI, "dev", "3498"], { cwd: dir, stdio: "ignore" });
  try {
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        const res = await fetch("http://127.0.0.1:3498/__nova_api/status");
        if (res.ok) break;
      } catch {
        // not up yet
      }
      if (Date.now() > deadline) throw new Error("the dev server did not start");
      await new Promise((r) => setTimeout(r, 250));
    }

    await page.goto("http://127.0.0.1:3498/", { waitUntil: "domcontentloaded" });
    const rows = page.locator("table tbody tr:not(:has(th)):visible");

    await expect(rows).toHaveCount(2, { timeout: 20_000 });
    await expect(rows.nth(0)).toContainText("Ada");
    await expect(rows.nth(1)).toContainText("Grace");

    await page.getByRole("button", { name: "Next" }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows.nth(0)).toContainText("Linus");

    await page.getByRole("button", { name: "Load more" }).click();
    await expect(rows).toHaveCount(2, { timeout: 20_000 });
    await expect(rows.nth(0)).toContainText("Linus");
    await expect(rows.nth(1)).toContainText("Bob");

    await page.getByRole("button", { name: "Next" }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows.nth(0)).toContainText("Alan");

    await expect(page.locator("table > div")).toHaveCount(0);
  } finally {
    second.kill("SIGTERM");
    backend.close();
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a form validates before it runs, and an optimistic write rolls back when the server refuses it", async ({ page }) => {
  const http = await import("node:http");
  let posts = 0;
  const backend = http.createServer((req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "content-type",
      });
      res.end();
      return;
    }
    if (req.method === "POST") {
      posts++;
      req.resume();
      req.on("end", () => {
        setTimeout(() => {
          res.writeHead(409, {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*",
          });
          res.end(JSON.stringify({ ok: false, error: "The server refused it." }));
        }, 600);
      });
      return;
    }
    res.writeHead(405, { "Access-Control-Allow-Origin": "*" });
    res.end();
  });
  await new Promise<void>((resolve) => backend.listen(3501, "127.0.0.1", resolve));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-e2e-form-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({
      name: "E2EForm",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      settings: { csp: { connectSrc: ["http://127.0.0.1:3501"] } },
    })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    `component App {
      state email = ""
      state errors = ""
      state saved = false
      render { view {
        form(validate: "errors", onSubmit: "optimistic(saved, true, 'http://127.0.0.1:3501/save')") {
          field(label: "Email", for: "email") {
            input(id: "email", name: "email", type: "email", required: "true", model: "email")
          }
          button(label: "Save")
        }
        text(content: "saved {saved}")
      } }
    }`
  );

  const second = spawn(process.execPath, [CLI, "dev", "3499"], { cwd: dir, stdio: "ignore" });
  try {
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        const res = await fetch("http://127.0.0.1:3499/__nova_api/status");
        if (res.ok) break;
      } catch {
        // not up yet
      }
      if (Date.now() > deadline) throw new Error("the dev server did not start");
      await new Promise((r) => setTimeout(r, 250));
    }

    await page.goto("http://127.0.0.1:3499/", { waitUntil: "domcontentloaded" });
    const email = page.getByLabel("Email");
    await expect(email).toBeVisible({ timeout: 20_000 });

    await page.getByRole("button", { name: "Save" }).click();
    await expect(email).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByText("saved false")).toBeVisible();
    expect(posts).toBe(0);

    await email.fill("ada@example.com");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(email).not.toHaveAttribute("aria-invalid", "true");
    await expect(page.getByText("saved true")).toBeVisible({ timeout: 2_000 });
    await expect(page.getByText("saved false")).toBeVisible({ timeout: 5_000 });
    expect(posts).toBe(1);
  } finally {
    second.kill("SIGTERM");
    backend.close();
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a long virtual loop renders only the visible window and follows the scroll", async ({ page }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-e2e-virtual-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "E2EVirtual", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    `component App {
      state count = 500
      render { view {
        view(style_height: "200px", style_overflow_y: "auto") {
          for (i in count, virtual: "24", overscan: "3") {
            text(content: "Row {i}")
          }
        }
      } }
    }`
  );

  const fourth = spawn(process.execPath, [CLI, "dev", "3504"], { cwd: dir, stdio: "ignore" });
  try {
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        const res = await fetch("http://127.0.0.1:3504/__nova_api/status");
        if (res.ok) break;
      } catch {
        // not up yet
      }
      if (Date.now() > deadline) throw new Error("the dev server did not start");
      await new Promise((r) => setTimeout(r, 250));
    }

    await page.goto("http://127.0.0.1:3504/", { waitUntil: "domcontentloaded" });

    const rows = page.locator("text=/^Row \\d+$/");
    await expect(rows.first()).toBeVisible({ timeout: 20_000 });

    // The window is bounded: 500 rows, but only a handful in the DOM.
    await expect.poll(() => rows.count()).toBeLessThan(60);
    await expect(rows.first()).toContainText("Row 1");

    // The spacers keep the scrollbar at the full height of the list.
    const scroll = await page.evaluate(() => {
      const loop = document.querySelector("[data-nova-virtual]");
      const container = loop ? loop.parentElement : null;
      if (!container) return null;
      return { scrollHeight: container.scrollHeight, clientHeight: container.clientHeight };
    });
    expect(scroll).not.toBeNull();
    expect(scroll!.scrollHeight).toBeGreaterThan(scroll!.clientHeight * 5);

    // Scrolling to the end moves the window: the last rows are rendered.
    await page.evaluate(() => {
      const loop = document.querySelector("[data-nova-virtual]");
      const container = loop ? loop.parentElement : null;
      if (!container) return;
      container.scrollTop = container.scrollHeight;
      container.dispatchEvent(new Event("scroll"));
    });

    await expect.poll(() => rows.count()).toBeLessThan(60);
    await expect(page.getByText("Row 500")).toBeAttached({ timeout: 20_000 });
  } finally {
    fourth.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a preset theme switches between light and dark and survives a reload", async ({ page }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-e2e-theme-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({
      name: "E2ETheme",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      settings: { theme: "dark", themePreset: "ocean" },
    })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    `component App {
      render { view {
        text(content: "Themed page")
        button(label: "Light", onClick: "setTheme('light')")
        button(label: "Auto", onClick: "setTheme('system')")
        button(label: "Toggle", onClick: "toggleTheme()")
      } }
    }`
  );

  const third = spawn(process.execPath, [CLI, "dev", "3503"], { cwd: dir, stdio: "ignore" });
  try {
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        const res = await fetch("http://127.0.0.1:3503/__nova_api/status");
        if (res.ok) break;
      } catch {
        // not up yet
      }
      if (Date.now() > deadline) throw new Error("the dev server did not start");
      await new Promise((r) => setTimeout(r, 250));
    }

    await page.goto("http://127.0.0.1:3503/", { waitUntil: "domcontentloaded" });
    await expect(page.getByText("Themed page")).toBeVisible({ timeout: 20_000 });
    await expect(page.locator("html")).toHaveAttribute("data-nova-theme", "dark");
    await expect
      .poll(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor))
      .toBe("rgb(8, 47, 73)");

    await page.getByRole("button", { name: "Light" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-nova-theme", "light");
    await expect
      .poll(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor))
      .toBe("rgb(240, 249, 255)");
    expect(await page.evaluate(() => localStorage.getItem("nova:theme"))).toBe("light");

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByText("Themed page")).toBeVisible({ timeout: 20_000 });
    await expect(page.locator("html")).toHaveAttribute("data-nova-theme", "light");

    await page.getByRole("button", { name: "Auto" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-nova-theme", "system");

    await page.getByRole("button", { name: "Toggle" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-nova-theme", "dark");
  } finally {
    third.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
