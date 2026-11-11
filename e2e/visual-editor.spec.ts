import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * F-62 (Phase 5: quality, DX and observability) - driving the visual editor
 * in the real browser: palette insertion, the inspector's element +
 * style editing, and the conflict panel when the file changes on disk.
 */

const CLI = path.resolve("packages/cli/dist/bin.js");
const PORT = 3510;
const BASE = `http://127.0.0.1:${PORT}`;

let server: ChildProcess | undefined;
let projectDir = "";
let entryFile = "";

function makeProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-e2e-editor-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "E2EEditor", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    'component App { render { view { text(content: "Editor target") } } }'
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

test("the palette inserts an element and the inspector takes over", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto(`${BASE}/__nova_studio?panel=0`, { waitUntil: "domcontentloaded" });

  // The palette and the component tree live in the Elements view (the
  // Explorer is the default side bar, VS Code-style).
  await page.locator("#ab-elements").click();

  // The document and the preview are there.
  const frame = page.frameLocator("#preview-frame");
  await expect(frame.locator("text=Editor target")).toBeVisible({ timeout: 20_000 });
  await expect(page.locator("#inspector-header")).toContainText("No element selected");
  await expect(page.locator('#tree-container .empty-state')).toBeHidden();

  // Insert a card from the palette (a click inserts it under the selected node).
  await page.locator('.palette-btn', { hasText: "+ Card" }).click();
  await expect(page.locator("#inspector-header")).toContainText("card", { caseInsensitive: true });

  // The tree shows the new element and the project model received the insert.
  await expect(page.locator("#tree-container")).toContainText("card");
  await expect
    .poll(async () => {
      const doc = await (await fetch(`${BASE}/__nova_api/project`)).json();
      return JSON.stringify(doc).includes('"card"');
    })
    .toBe(true);

  // The source editor received the same insert (one model everywhere).
  await expect
    .poll(async () => (await fetch(`${BASE}/__nova_api/source?path=src/index.nv`)).text())
    .toContain("card");

  expect(errors).toEqual([]);
});

test("the inspector edits a style and the change lands in the source", async ({ page }) => {
  await page.goto(`${BASE}/__nova_studio?panel=0`, { waitUntil: "domcontentloaded" });
  await page.locator("#ab-elements").click();
  const frame = page.frameLocator("#preview-frame");
  await expect(frame.locator("text=Editor target")).toBeVisible({ timeout: 20_000 });

  // Select the text element through the tree.
  const textNode = page.locator("#tree-container span, #tree-container div").filter({ hasText: /^text$/ }).first();
  await textNode.click();
  await expect(page.locator("#inspector-header")).toContainText("text");

  // The padding control (placeholder 16px) writes into the element's styles.
  const padding = page.locator('#inspector-body input[placeholder="16px"]').first();
  await padding.fill("12px");
  await padding.press("Enter");

  // The source file now carries the style (the inspector -> operation -> source write-back).
  await expect
    .poll(async () => fs.existsSync(entryFile) ? fs.readFileSync(entryFile, "utf-8") : "")
    .toContain("style_padding");

  // And the preview element shows it. The preview may reload between the
  // write-back and this assertion, so poll the computed style (a detached
  // frame retries) instead of a one-shot CSS expectation.
  const previewText = frame.locator('p', { hasText: "Editor target" }).first();
  await expect
    .poll(
      async () =>
        previewText
          .evaluate((el) => getComputedStyle(el).paddingTop)
          .catch(() => ""),
      { timeout: 30_000 }
    )
    .toBe("12px");
});

test("a source conflict surfaces the resolution panel and Keep Mine wins", async ({ page }) => {
  await page.goto(`${BASE}/__nova_studio?panel=0`, { waitUntil: "domcontentloaded" });
  const frame = page.frameLocator("#preview-frame");
  await expect(frame.locator("text=Editor target")).toBeVisible({ timeout: 20_000 });

  // Open the in-studio code editor and load its current source.
  await page.locator("#btn-view-code").click();
  await expect(page.locator("#editor-textarea")).toBeVisible({ timeout: 10_000 });
  await page.waitForFunction(() => (document.getElementById("editor-textarea") as HTMLTextAreaElement).value.length > 0);
  const sourceText = await page.locator("#editor-textarea").inputValue();
  const ours = sourceText.replace("Editor target", "Editor mine");
  await page.locator("#editor-textarea").fill(ours);

  // Someone else edits the same file on disk while we were editing.
  await page.waitForTimeout(300);
  fs.writeFileSync(entryFile, sourceText.replace("Editor target", "Editor disk"));

  // Saving into a moved base must raise the conflict panel, never overwrite.
  await page.locator("#btn-save-code").click();
  await expect(page.locator("#editor-conflict")).toBeVisible({ timeout: 10_000 });
  await expect(page.locator("#conflict-theirs")).toContainText("Editor disk");
  await expect(page.locator("#conflict-ours")).toContainText("Editor mine");

  // Keep Mine: the editor copy is written, the panel clears, the preview follows.
  await page.locator("#btn-conflict-mine").click();
  await expect(page.locator("#editor-conflict")).toBeHidden({ timeout: 10_000 });
  await expect
    .poll(async () => fs.readFileSync(entryFile, "utf-8"))
    .toContain("Editor mine");

  // Back to the canvas view, where the kept change is live.
  await page.locator("#btn-view-canvas").click();
  await expect(frame.locator("text=Editor mine")).toBeVisible({ timeout: 20_000 });
});
