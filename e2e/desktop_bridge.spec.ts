import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * GAP-SEC-04 Phase B / F-76: the Studio and the preview in **separate
 * windows** (the desktop shell layout). The Studio is opened with
 * `?desktop=1` - its embedded iframe is replaced by the server relay - and
 * the preview page connects to the relay as a standalone document. Selecting
 * an element in the preview must drive the Studio's inspector, and the
 * Studio's selection must highlight in the preview.
 */

const CLI = path.resolve("packages/cli/dist/bin.js");
const PORT = 3531;
const BASE = `http://127.0.0.1:${PORT}`;

let server: ChildProcess | undefined;
let projectDir = "";
let entryFile = "";

function makeProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-e2e-bridge-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "E2EBridge", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    'component App { render { view { text(content: "Bridge target") } } }'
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

test("clicking an element in the separate preview selects it in the Studio", async ({ page, context }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  const preview = await context.newPage();
  preview.on("pageerror", (error) => errors.push(error.message));

  await page.goto(`${BASE}/__nova_studio?desktop=1&panel=0`, { waitUntil: "domcontentloaded" });
  await preview.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });

  // Desktop mode: the embedded iframe is hidden and the note is shown.
  await expect(page.locator("#desktop-preview-note")).toBeVisible({ timeout: 20_000 });
  await expect(page.locator("#preview-frame")).toBeHidden();

  // The standalone preview connected to the relay and shows the page.
  await expect(preview.locator("text=Bridge target")).toBeVisible({ timeout: 20_000 });

  // Selecting the text in the preview drives the Studio through the relay.
  await preview.locator("text=Bridge target").click();
  await expect(page.locator("#inspector-header")).toContainText("text", { timeout: 20_000 });

  // And the Studio's selection highlights back in the preview window.
  await expect(preview.locator("#__nova_select_overlay")).toBeVisible();

  expect(errors).toEqual([]);
});

test("an inspector style edit in the Studio reaches the separate preview", async ({ page, context }) => {
  const preview = await context.newPage();
  await page.goto(`${BASE}/__nova_studio?desktop=1`, { waitUntil: "domcontentloaded" });
  await preview.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });

  await preview.locator("text=Bridge target").click();
  await expect(page.locator("#inspector-header")).toContainText("text", { timeout: 20_000 });

  const padding = page.locator('#inspector-body input[placeholder="16px"]').first();
  await padding.fill("13px");
  await padding.press("Enter");

  // The source file carries the style...
  await expect
    .poll(() => (fs.existsSync(entryFile) ? fs.readFileSync(entryFile, "utf-8") : ""))
    .toContain("style_padding");

  // ...and the rebuilt preview (the compiled page reloads itself through the
  // live channel) shows it.
  const target = preview.locator("text=Bridge target").first();
  await expect
    .poll(async () => target.evaluate((el) => getComputedStyle(el).paddingTop).catch(() => ""), {
      timeout: 30_000,
    })
    .toBe("13px");
});
