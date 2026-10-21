import { test, expect } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";

/**
 * The dialog component, driven in a real browser.
 *
 * The dialog is the first component that carries behaviour, so the unit
 * tests can only prove the markup - the browser proves the behaviour: it
 * opens, it closes, and it answers the Escape key.
 */

const CLI = path.resolve("packages/cli/dist/bin.js");
const PORT = 3497;
const STUDIO_PORT = 3496;
const BASE = `http://127.0.0.1:${PORT}`;

test("a dialog opens, closes and answers the Escape key", async ({ page }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-e2e-dialog-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({
      name: "E2EDialog",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
    })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    `component App {
  render {
    view {
      button(onClick: "openDialog:settings", content: "Open the settings")
      dialog(id: "settings", title: "Settings") {
        text(content: "The dialog body")
        button(onClick: "closeDialog:settings", content: "Close it")
      }
    }
  }
}`
  );

  // The exported app: the Studio's preview consumes the clicks, but the
  // exported page is a normal page.
  execFileSync(process.execPath, [CLI, "export"], { cwd: dir, stdio: "ignore" });

  const site = path.join(dir, "dist");
  const server = http.createServer((req, res) => {
    const file = path.join(site, req.url === "/" ? "index.html" : req.url!.replace(/^\//, ""));
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.writeHead(200, { "Content-Type": file.endsWith(".html") ? "text/html" : "application/octet-stream" });
      res.end(fs.readFileSync(file));
    } else {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(fs.readFileSync(path.join(site, "index.html")));
    }
  });
  await new Promise<void>((resolve) => server.listen(PORT, "127.0.0.1", resolve));

  try {
    await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });

    const dialog = page.locator('[data-nova-dialog="settings"]');
    const body = page.locator(".nova-dialog-body");

    // It starts hidden.
    await expect(dialog).toBeHidden();

    // The button opens it.
    await page.getByRole("button", { name: "Open the settings" }).click();
    await expect(dialog).toBeVisible();
    await expect(body).toContainText("The dialog body");
    // The focus moved into the dialog: a dialog that opens without moving
    // the focus leaves the screen reader on the page behind it.
    await expect
      .poll(async () => dialog.evaluate((el) => el.contains(document.activeElement)))
      .toBe(true);

    // The close button closes it.
    await page.getByRole("button", { name: "Close it" }).click();
    await expect(dialog).toBeHidden();

    // The Escape key closes it too.
    await page.getByRole("button", { name: "Open the settings" }).click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a dialog opens in the Studio's canvas too", async ({ page }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-e2e-dialog-studio-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({
      name: "E2EDialogStudio",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
    })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    `component App {
  render {
    view {
      button(onClick: "openDialog:settings", content: "Open the settings")
      dialog(id: "settings", title: "Settings") {
        text(content: "The dialog body")
      }
    }
  }
}`
  );

  const dev = spawn(process.execPath, [CLI, "dev", String(STUDIO_PORT)], {
    cwd: dir,
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        const res = await fetch(`http://127.0.0.1:${STUDIO_PORT}/__nova_api/status`);
        if (res.ok) break;
      } catch {
        // not up yet
      }
      if (Date.now() > deadline) throw new Error("the dev server did not start");
      await new Promise((r) => setTimeout(r, 250));
    }

    await page.goto(`http://127.0.0.1:${STUDIO_PORT}/studio`, { waitUntil: "domcontentloaded" });
    const frame = page.frameLocator("#preview-frame");
    const dialog = frame.locator('[data-nova-dialog="settings"]');
    await expect(dialog).toBeHidden();

    // The action button is not a drag target, so the click reaches it.
    await frame.getByRole("button", { name: "Open the settings" }).click();
    await expect(dialog).toBeVisible();
  } finally {
    dev.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 500));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
