import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * The component library (drop-in page sections) and the canvas text editing
 * (double-click to edit), driven in the real browser.
 */

const CLI = path.resolve("packages/cli/dist/bin.js");
const PORT = 3512;
const BASE = `http://127.0.0.1:${PORT}`;

let server: ChildProcess | undefined;
let projectDir = "";
let entryFile = "";

function makeProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-e2e-canvas-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "E2ECanvas", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    'component App { render { view { text(content: "Edit me") } } }'
  );
  return dir;
}

test.beforeAll(async () => {
  projectDir = makeProject();
  entryFile = path.join(projectDir, "src", "index.nv");
  server = spawn(process.execPath, [CLI, "dev", String(PORT)], {
    cwd: projectDir,
    stdio: ["ignore", "pipe", "pipe"],
  });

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

test("the library inserts a snippet section into the document", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto(`${BASE}/__nova_studio?panel=0`, { waitUntil: "domcontentloaded" });
  // The library lives in the Elements view (the Explorer is the default side bar).
  await page.locator("#ab-elements").click();
  const frame = page.frameLocator("#preview-frame");
  await expect(frame.locator("text=Edit me")).toBeVisible({ timeout: 20_000 });

  // The library panel stays collapsed until the user opens it.
  await expect(page.locator("#library-section")).toBeVisible();
  await expect(page.locator("#library-content")).toBeHidden();
  await page.locator("#library-toggle").click();
  const grid = page.locator("#library-grid");
  await expect(grid.locator(".palette-btn").first()).toBeVisible({ timeout: 10_000 });

  // Search filters it.
  await page.locator("#library-search").fill("pricing");
  await expect(grid.locator(".palette-btn")).toHaveCount(1);
  await page.locator("#library-search").fill("");

  // Insert the hero section; it lands in the document and the source.
  await grid.locator(".palette-btn", { hasText: "Hero section" }).click();
  await expect(page.locator("#tree-container")).toContainText("headline", { timeout: 15_000 });
  await expect
    .poll(async () => (fs.existsSync(entryFile) ? fs.readFileSync(entryFile, "utf-8") : ""))
    .toContain("Your headline here");

  // A second insert gets its own ids (no collision). The wait keeps the two
  // document operations from racing on a stale document model.
  await page.waitForTimeout(400);
  await grid.locator(".palette-btn", { hasText: "Hero section" }).click();
  await expect
    .poll(async () => {
      const source = fs.existsSync(entryFile) ? fs.readFileSync(entryFile, "utf-8") : "";
      return (source.match(/Your headline here/g) || []).length;
    }, { timeout: 20_000 })
    .toBe(2);

  expect(errors).toEqual([]);
});

test("double-click edits text on the canvas and writes it back", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (msg) => console.log("[console]", msg.type(), msg.text().slice(0, 160)));

  await page.goto(`${BASE}/__nova_studio`, { waitUntil: "domcontentloaded" });
  const frame = page.frameLocator("#preview-frame");
  const target = frame.locator("text=Edit me").first();
  await expect(target).toBeVisible({ timeout: 20_000 });

  // Bisect: watch for outbound text_change posts without wrapping postMessage
  // by polling the source, and observe messages via a monitor event listener
  // registered early with capture.

  // Double-click turns the element into an inline editor.
  await target.dblclick();
  const editor = frame.locator('[data-nova-id][contenteditable="true"]').first();
  await expect(editor).toBeVisible();
  await expect(editor).toHaveCSS("outline-style", /dashed/);

  // Type the new text and commit with Enter.
  await editor.fill("Edited on canvas");
  await editor.press("Enter");
  await page.waitForTimeout(2500);
  console.log("[trace] source after commit:", (fs.readFileSync(entryFile, "utf8").match(/Edited on canvas/g) || []).length, "hits");

  // The source file carries the committed text.
  await expect
    .poll(async () => (fs.existsSync(entryFile) ? fs.readFileSync(entryFile, "utf-8") : ""))
    .toContain("Edited on canvas");

  // After repatch the element is no longer an editor.
  await expect(frame.locator('[data-nova-id][contenteditable="true"]')).toHaveCount(0, { timeout: 15_000 });

  expect(errors).toEqual([]);
});
