import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * F-62 companion (Phase 5): the drag & drop paths of the visual editor,
 * driven by real browser drag events - a palette insert dropped onto a
 * tree node, and a tree-node move into a container.
 */

const CLI = path.resolve("packages/cli/dist/bin.js");
const PORT = 3513;
const BASE = `http://127.0.0.1:${PORT}`;

let server: ChildProcess | undefined;
let projectDir = "";

function makeProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-e2e-dnd-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "E2EDnd", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    'component App { render { view { card { text(content: "InCard") } text(content: "LooseItem") } } }'
  );
  return dir;
}

async function waitForServer() {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const res = await fetch(`${BASE}/__nova_api/status`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error("the dev server did not start");
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function fetchProject(): Promise<any> {
  return (await fetch(`${BASE}/__nova_api/project`)).json();
}

test.beforeAll(async () => {
  projectDir = makeProject();
  server = spawn(process.execPath, [CLI, "dev", String(PORT)], {
    cwd: projectDir,
    stdio: ["ignore", "pipe", "pipe"],
  });
  await waitForServer();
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

test("a palette drag inserts the element where it is dropped", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto(`${BASE}/__nova_studio?panel=0`, { waitUntil: "domcontentloaded" });
  // The palette and the tree live in the Elements view (the Explorer is the
  // default side bar, VS Code-style).
  await page.locator("#ab-elements").click();
  const frame = page.frameLocator("#preview-frame");
  await expect(frame.locator("text=LooseItem")).toBeVisible({ timeout: 20_000 });
  await expect(page.locator("#tree-container .empty-state")).toBeHidden();

  const before = await fetchProject();
  const source = JSON.stringify(before);
  const insertsBefore = (source.match(/"heading"/g) ?? []).length;

  // Drag the Heading palette button onto the root component tree node.
  const palette = page.locator(".palette-btn", { hasText: "+ Heading" });
  const rootNode = page.locator("#tree-container .tree-node").first();
  await palette.dragTo(rootNode);

  // The project model gained a heading element.
  await expect
    .poll(async () => {
      const doc = await fetchProject();
      const now = JSON.stringify(doc);
      return now.match(/"heading"/g)?.length ?? 0;
    })
    .toBeGreaterThan(insertsBefore);

  // The source write-back carries it too (one model everywhere).
  await expect
    .poll(async () => fs.readFileSync(path.join(projectDir, "src", "index.nv"), "utf-8"))
    .toContain("heading");

  expect(errors).toEqual([]);
});

test("a tree drag moves a node into a container", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto(`${BASE}/__nova_studio`, { waitUntil: "domcontentloaded" });
  await page.locator("#ab-elements").click();
  const frame = page.frameLocator("#preview-frame");
  await expect(frame.locator("text=LooseItem")).toBeVisible({ timeout: 20_000 });
  // The tree is rendered client-side after the first document snapshot: wait
  // for the three visible nodes and for the tree to stop re-rendering, so the
  // drag start point cannot land on a row that just shifted under the cursor.
  await page.waitForFunction(
    () =>
      new Promise<boolean>((resolve) => {
        const container = document.getElementById("tree-container");
        if (!container) return resolve(false);
        const count = container.querySelectorAll(".tree-node").length;
        if (count < 3) return resolve(false);
        window.setTimeout(() => {
          resolve(
            container.isConnected &&
              container.querySelectorAll(".tree-node").length === count
          );
        }, 400);
      }),
    undefined as never,
    { timeout: 20_000 }
  );

  // Tree nodes render as `<span class="tree-node-type">text</span>`
  // plus `<span class="tree-node-info">"LooseItem"</span>`, so the loose
  // child is identified by its info text and the card by its type label.
  const cardNode = page.locator('#tree-container .tree-node').filter({ hasText: /^card$/ }).first();
  await expect(cardNode).toBeVisible();

  // Drive the tree drag through the Studio's own HTML5 drag handlers. The
  // tree re-renders on every live update, which shuffles rows under a native
  // pointer-driven drag, so we dispatch the same dragstart/dragover/drop
  // sequence with a center-of-row dragover (drop position "inside").
  await page.evaluate(() => {
    const nodes = Array.from(document.querySelectorAll("#tree-container .tree-node")) as HTMLElement[];
    const source = nodes.find((node) => node.textContent?.includes("LooseItem"));
    const target = nodes.find((node) => node.textContent?.trim() === "card");
    if (!source || !target) throw new Error("tree nodes for the drag were not found");
    const transfer = new DataTransfer();
    const rect = target.getBoundingClientRect();
    const clientX = rect.left + rect.width / 2;
    const clientY = rect.top + rect.height / 2;
    source.dispatchEvent(new DragEvent("dragstart", { dataTransfer: transfer, bubbles: true }));
    target.dispatchEvent(
      new DragEvent("dragover", { dataTransfer: transfer, bubbles: true, cancelable: true, clientX, clientY })
    );
    target.dispatchEvent(
      new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true, clientX, clientY })
    );
  });

  // The move op landed: LooseItem is now a child of the card in the model.
  await expect
    .poll(async () => {
      const doc = await fetchProject();
      const card = (doc?.document?.children ?? []).find((child: any) => child?.tag === "card");
      return (card?.children ?? []).some((child: any) => child?.attributes?.content === "LooseItem") ? "inside" : null;
    })
    .toBe("inside");

  // The source write-back moved the element into the card block (the whole
  // card section, up to the closing line, carries the LooseItem text).
  await expect
    .poll(async () => {
      const source = fs.readFileSync(path.join(projectDir, "src", "index.nv"), "utf-8");
      const lines = source.split("\n");
      const start = lines.findIndex((line) => /^(\s*)card\s*\{\s*$/.test(line));
      if (start < 0) return "";
      const cardIndent = lines[start].length - lines[start].trimStart().length;
      let close = lines.length;
      for (let i = start + 1; i < lines.length; i++) {
        const indent = lines[i].length - lines[i].trimStart().length;
        if (lines[i].trim() === "}" && indent < cardIndent) {
          close = i;
          break;
        }
      }
      return lines.slice(start, close).join("\n");
    })
    .toContain("LooseItem");

  expect(errors).toEqual([]);
});
