import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * F-61 (Phase 5: quality, DX and observability) - a visual-regression
 * baseline. The Studio's look is a product surface, so a committed
 * screenshot of its preview must stay the reference. Update it
 * deliberately with:  npx playwright test visual-baseline --update-snapshots
 */

const CLI = path.resolve("packages/cli/dist/bin.js");
const PORT = 3512;
const BASE = `http://127.0.0.1:${PORT}`;

let server: ChildProcess | undefined;
let projectDir = "";

function makeProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-e2e-visual-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({
      name: "E2EVisual",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      settings: { theme: "light" },
    })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    `component App {
      render {
        view {
          text(content: "Baseline page")
          card { text(content: "Card body") }
          button(label: "Baseline button")
        }
      }
    }`
  );
  return dir;
}

test.beforeAll(async () => {
  projectDir = makeProject();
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

test("the preview's look matches the committed baseline", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto(`${BASE}/__nova_studio?panel=0`, { waitUntil: "domcontentloaded" });

  // The baseline is the page's own look: switch to the full-browser view (the
  // same Ctrl+2 shortcut the header button uses) so the screenshot depends on
  // the preview only, not on the split-view share.
  await page.keyboard.press("Control+2");
  await expect(page.locator("#studio-stage")).toHaveClass(/stage-canvas/, { timeout: 10_000 });

  const frame = page.frameLocator("#preview-frame");
  await expect(frame.locator("text=Baseline page")).toBeVisible({ timeout: 20_000 });
  await expect(frame.locator("text=Card body")).toBeVisible();
  await frame.locator("button", { hasText: "Baseline button" }).waitFor();

  // The preview settles before the pixel check (fonts, paint, overlay sync).
  await page.waitForTimeout(700);

  // The committed baseline screenshot was captured on Windows (the product's
  // calibrated platform). Linux Chrome renders with different font
  // anti-aliasing, so the pixel diff only runs on win32; the structural
  // checks above already cover content and layout on every platform.
  test.skip(process.platform !== "win32", "pixel baseline is Windows-calibrated");

  await expect(page.locator("#preview-frame")).toHaveScreenshot("studio-preview.png", {
    maxDiffPixelRatio: 0.02,
    animations: "disabled",
  });
});
