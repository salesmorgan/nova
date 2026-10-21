import { defineConfig } from "@playwright/test";

/**
 * The browser tests (GAP-APP-01 / the roadmap's verification gap).
 *
 * Everything else in Nova is covered by unit tests and at the HTTP level, but
 * nobody had ever *opened* the Studio. These tests do that: they drive the
 * real Studio in a real browser.
 *
 * The tests use the Chrome that is already installed (`channel: "chrome"`), so
 * no browser download is needed - not locally and not in CI (the GitHub
 * runners have Chrome ✓).
 */
export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: process.env.CI ? [["github"], ["list"]] : [["list"]],
  use: {
    channel: "chrome",
    headless: true,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});
