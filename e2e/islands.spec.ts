import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * F-82 islands in the real browser: the TS entry is bundled by the dev
 * server, the runtime mounts it into the widget root and the bridge reaches
 * the page state.
 */

const CLI = path.resolve("packages/cli/dist/bin.js");
const PORT = 3513;
const BASE = `http://127.0.0.1:${PORT}`;

let server: ChildProcess | undefined;
let projectDir = "";

function makeProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-e2e-islands-"));
  fs.mkdirSync(path.join(dir, "src", "islands"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({
      name: "E2EIslands",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      stores: { counter: { value: 0 } },
    })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    'component App { render { view { widget(src: "src/islands/counter.ts", props: "{ \\"start\\": 7 }") { text(content: "island fallback") } } } }'
  );
  fs.writeFileSync(
    path.join(dir, "src", "islands", "counter.ts"),
    `export function mount(api: any) {
  const label = document.createElement("span");
  label.setAttribute("data-island-label", "1");
  label.textContent = "island-ready:" + String(api.props && api.props.start);
  api.root.appendChild(label);

  const button = document.createElement("button");
  button.setAttribute("data-island-btn", "1");
  button.textContent = "increment";
  button.addEventListener("click", () => {
    const next = Number(api.getState("counter") || 0) + 1;
    api.setState("counter", next);
    label.textContent = "island-ready:" + String(next);
  });
  api.root.appendChild(button);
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

test("the island mounts into the widget root with its props", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await expect(page.locator("[data-island-label]")).toHaveText(/^island-ready:7$/, { timeout: 10_000 });
  // The fallback children remain in the DOM as the island's no-JS content.
  await expect(page.locator("[data-nova-widget-src]")).toBeVisible();
  expect(errors).toEqual([]);
});

test("the island bridge writes page state and reacts to it", async ({ page }) => {
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await expect(page.locator("[data-island-btn]")).toBeVisible({ timeout: 10_000 });
  await page.locator("[data-island-btn]").click();
  await expect(page.locator("[data-island-label]")).toHaveText("island-ready:1", { timeout: 5_000 });
  await page.locator("[data-island-btn]").click();
  await expect(page.locator("[data-island-label]")).toHaveText("island-ready:2", { timeout: 5_000 });
  const state = await page.evaluate(() => (window as any).__nova_state?.counter);
  expect(state).toBe(2);
});
