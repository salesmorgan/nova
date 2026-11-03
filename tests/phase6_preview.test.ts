import * as fs from "node:fs";
import * as nodeOs from "node:os";
import * as path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import {
  slugifyBranch,
  loadGitBranch,
  branchPreviewDir,
  listBranchPreviews,
  writePreviewMetadata,
  StaticPreviewServer,
  PREVIEW_ENVIRONMENTS_DIR,
} from "@nova/web-engine";
import { exportProjectResultAsync } from "@nova/cli";

const createdDirs: string[] = [];
const activeServers: StaticPreviewServer[] = [];

function tmpProject(): string {
  const dir = path.join(
    process.cwd(),
    `preview-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "PreviewApp", version: "0.1.0", schemaVersion: 1, entry: "src/App.nv" }),
    "utf-8"
  );
  fs.writeFileSync(
    path.join(dir, "src", "App.nv"),
    `component App { render { view(class: "root") { text(content: "Branch!") } } }`,
    "utf-8"
  );
  createdDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const server of activeServers.splice(0)) {
    try {
      await server.close();
    } catch {
      // ignore
    }
  }
  for (const dir of createdDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("branch slugs and git detection (F-63)", () => {
  it("turns odd branch names into safe directory slugs", () => {
    expect(slugifyBranch("feature/checkout-v2")).toBe("feature-checkout-v2");
    expect(slugifyBranch("hotfix!!")).toBe("hotfix");
    expect(slugifyBranch("   ")).toBe("branch");
    expect(slugifyBranch("a/b/c/name with spaces")).toBe("a-b-c-name-with-spaces");
  });

  it("falls back to main when git is unavailable", () => {
    const info = loadGitBranch(process.cwd() /* the repo itself has git */);
    expect(typeof info.branch).toBe("string");
    expect(info.branch.length).toBeGreaterThan(0);
    // A directory outside this checkout: git's discovery walks up the parent
    // chain, so the fallback needs somewhere no .git governs (the runner's
    // temp dir is outside the cloned work tree on every platform).
    const outside = loadGitBranch(fs.realpathSync(nodeOs.tmpdir()));
    expect(outside.branch).toBe("main");
  });

  it("maps a branch to .nova/previews/<slug>", () => {
    expect(branchPreviewDir("Feature/X")).toBe(path.join(".nova", "previews", "feature-x"));
    expect(PREVIEW_ENVIRONMENTS_DIR).toBe(path.join(".nova", "previews"));
  });
});

describe("branch preview export + static server (F-63)", () => {
  it("exports a branch site and serves it with security headers", async () => {
    const dir = tmpProject();
    const relative = branchPreviewDir("feature/site");
    const result = await exportProjectResultAsync(dir, relative.replace(/\\/g, "/"), {});
    expect(result.ok).toBe(true);

    const outDir = path.join(dir, relative);
    expect(fs.existsSync(path.join(outDir, "index.html"))).toBe(true);

    writePreviewMetadata(outDir, {
      branch: "feature/site",
      exportedAt: new Date().toISOString(),
    });

    const previews = listBranchPreviews(dir);
    expect(previews.length).toBe(1);
    expect(previews[0].branch).toBe("feature/site");
    expect(previews[0].hasSite).toBe(true);
    expect(typeof previews[0].exportedAt).toBe("string");

    const server = new StaticPreviewServer();
    activeServers.push(server);
    const port = await server.start(outDir, 0);
    expect(port).toBeGreaterThan(0);

    const page = await fetch(`http://127.0.0.1:${port}/`);
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(page.headers.get("Content-Security-Policy")).toBeTruthy();
    expect(html).toContain("Branch!");

    // A stale path under the root serves, a traversal does not.
    const missing = await fetch(`http://127.0.0.1:${port}/no-such-file.html`);
    expect(missing.status).toBe(404);
    const traversal = await fetch(`http://127.0.0.1:${port}/..%2F..%2Fnova.project.json`);
    expect([403, 404]).toContain(traversal.status);
    const post = await fetch(`http://127.0.0.1:${port}/`, { method: "DELETE" });
    expect(post.status).toBe(405);
  }, 60000);

  it("refuses to serve an empty preview directory", async () => {
    const dir = tmpProject();
    const server = new StaticPreviewServer();
    await expect(server.start(path.join(dir, PREVIEW_ENVIRONMENTS_DIR, "empty"), 0)).rejects.toThrow(
      /missing index.html/
    );
  });
});
