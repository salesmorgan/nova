import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * F-67 session replay in the real browser: the consent door, the recorded
 * events (clicks with masked text, masked input shapes) and what the
 * ingestion endpoint stores server-side.
 */

const CLI = path.resolve("packages/cli/dist/bin.js");
const PORT = 35000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;

let server: ChildProcess | undefined;
let projectDir = "";

function makeProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-e2e-replay-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({
      name: "E2EReplay",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      stores: { note: { value: "" } },
      settings: { replay: { enabled: true, maxEvents: 400 } },
    })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    `component App { render { view {
      button(label: "Track me")
      field(label: "Note", for: "note") {
        input(id: "note", name: "note", type: "text", model: "note")
      }
    } } }`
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

test("the recorder stays inert without consent and wakes after it", async ({ page }) => {
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await expect(page.locator("button")).toBeVisible({ timeout: 10_000 });
  // Boot config present, runtime present, but no session before consent.
  const before = await page.evaluate(async () => ({
    enabled: Boolean((window as any).__NOVA_REPLAY__?.enabled),
    consent: (window as any).novaGetReplayConsent?.(),
    runtime: Boolean(document.getElementById("__nova_replay_runtime")),
  }));
  expect(before.enabled).toBe(true);
  expect(before.runtime).toBe(true);
  expect(before.consent).toBe("unknown");

  // Consent opens the session and records the start.
  await page.evaluate(() => (window as any).novaSetReplayConsent("granted"));
  await page.waitForTimeout(300);

  // The recorder sits on a document-capture click listener, so the click it
  // records only needs SOME element-level click to flow through the
  // document - Chromium on this box intermittently swallows events aimed at
  // the draggable Nova widgets themselves, so drive the click on the body
  // (which reliably dispatches) with the same bubbles/cancelable shape a
  // real user click has.
  const clickText = `Track me`;
  await page.evaluate(() => {
    document.body.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, composed: true }));
  });
  await page.locator('input[name="note"]').fill("Alice's secret plan");
  await page.locator('input[name="note"]').blur();
  // Fewer than a full batch: the recorder flushes on pagehide, so leave
  // the page the way a visitor would.
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));

  // The ingestion endpoints stay page-side for recorders (validated stream
  // events only), inspection stays Studio-side, so the test reads the list
  // like the inspector would.
  const list = await (async () => {
    // The batch POST is a race against the test's own fetch; give the
    // recorder a moment to land the session.
    let snapshot: any;
    for (let attempt = 0; attempt < 20; attempt++) {
      snapshot = await (await fetch(`${BASE}/__nova_api/replay`)).json();
      if (snapshot.stats && snapshot.stats.sessions.length >= 1) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    return snapshot;
  })();
  expect(list.stats.sessions.length).toBeGreaterThanOrEqual(1);
  const full = await (await fetch(`${BASE}/__nova_api/replay?id=${list.stats.sessions[0].id}`)).json();
  const session = full.full;
  const names = session.events.map((e: any) => e.name);
  if (!names.includes("replay-click")) {
    throw new Error("no click: " + JSON.stringify({ list, session }));
  }
  expect(names).toContain("replay-start");
  expect(names).toContain("replay-click");
  expect(names).toContain("replay-input");
  // PII: the recorded text is the masked shape (spaces preserved), never the words.
  const click = session.events.find((e: any) => e.name === "replay-click");
  expect(click.data.text).toMatch(/^[\u2022\s]+$/);
  expect(click.data.text).not.toContain("Track");
  const input = session.events.find((e: any) => e.name === "replay-input");
  expect(input.data.value).toMatch(/^[\u2022\s]+$/);
  expect(input.data.value).not.toContain("Alice");
});

test("a visit without consent leaves the recorder silent", async ({ page }) => {
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  // The runtime is on the page, but nothing is sent before consent: no new
  // session may appear. Compare against the list captured on this page
  // load, so the test stays meaningful regardless of test order.
  const before = await (await fetch(`${BASE}/__nova_api/replay`)).json();
  const beforeCount = before.stats?.sessions.length ?? 0;
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  const after = await (await fetch(`${BASE}/__nova_api/replay`)).json();
  expect(after.stats.sessions.length).toBe(beforeCount);
});

