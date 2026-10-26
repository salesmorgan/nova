#!/usr/bin/env node
/**
 * Publishes the update artifacts to a git branch (F-76, the public
 * `latest.json` hosting half of A1).
 *
 * The signed `latest.json` embeds absolute artifact URLs from
 * NOVA_UPDATE_BASE_URL, so the manifest and the files it names must reach that
 * public directory together. This script publishes the release's artifacts
 * under `<prefix>/` of a git branch - typically `gh-pages` of the same
 * repository, so NOVA_UPDATE_BASE_URL is the GitHub Pages URL of `<prefix>`.
 *
 * Usage:
 *   node scripts/publish-update-pages.mjs --artifacts <dir> --manifest <file>
 *        [--branch gh-pages] [--prefix update] [--remote origin]
 *        [--message "text"]
 *
 * The branch contents outside `<prefix>/` are left alone: the site the
 * repository publishes there is not the updater's to delete. When the branch
 * does not exist yet it is created as an orphan (a fresh history) - the first
 * release bootstraps the branch.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { execFileSync } from "node:child_process";

function error(message) {
  process.stderr.write(`publish-update-pages: ${message}\n`);
  process.exit(2);
}

function run(args, options = {}) {
  const result = execFileSync("git", args, { encoding: "utf-8", ...options });
  return result.toString();
}

function main() {
  const argv = process.argv.slice(2);
  let artifacts = "";
  let manifest = "";
  let branch = "gh-pages";
  let prefix = "update";
  let remote = "origin";
  let message = "";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--artifacts") artifacts = argv[++i] ?? "";
    else if (argv[i] === "--manifest") manifest = argv[++i] ?? "";
    else if (argv[i] === "--branch") branch = argv[++i] ?? branch;
    else if (argv[i] === "--prefix") prefix = argv[++i] ?? prefix;
    else if (argv[i] === "--remote") remote = argv[++i] ?? remote;
    else if (argv[i] === "--message") message = argv[++i] ?? "";
    else error(`unknown option '${argv[i]}'`);
  }
  if (!artifacts) error("--artifacts <dir> is required");
  if (!fs.existsSync(artifacts) || !fs.statSync(artifacts).isDirectory()) {
    error(`not a directory: ${artifacts}`);
  }
  if (!manifest || !fs.existsSync(manifest)) error(`--manifest must be an existing file, got: ${manifest}`);

  // `--remote` is a remote name inside the current repository, or an
  // explicit URL (a hostless CI step may throw the URL at it directly).
  let url = "";
  try {
    url = run(["remote", "get-url", remote], { stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    url = "";
  }
  if (!url) url = remote;

  const work = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(work, "nova-update-pages-"));
  process.on("exit", () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* removing the temp clone is best effort */
    }
  });

  // Clone the release branch - or bootstrap it as an orphan when missing.
  const branchExists = run(["ls-remote", "--heads", url, branch]).trim() !== "";
  if (branchExists) {
    run(["clone", "--branch", branch, "--depth", "1", url, dir]);
  } else {
    run(["init", "--initial-branch", branch, dir]);
    run(["-C", dir, "remote", "add", "origin", url]);
  }

  // Replace only the updater's subtree.
  const target = path.join(dir, prefix);
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  fs.cpSync(artifacts, target, { recursive: true });
  fs.copyFileSync(manifest, path.join(target, path.basename(manifest)));

  // Config is per-invocation: fall back to a fixed identity when the
  // environment does not supply one, so the commit always has an author.
  function gitConfig(name) {
    try {
      return run(["config", name]).trim();
    } catch {
      return "";
    }
  }
  run(["-C", dir, "config", "user.name", gitConfig("user.name") || "nova-updater"]);
  run(["-C", dir, "config", "user.email", gitConfig("user.email") || "nova-updater@localhost"]);
  run(["-C", dir, "add", "--all", "."]);
  const status = run(["-C", dir, "status", "--porcelain"]);
  if (status.trim() === "") {
    process.stdout.write("Nothing changed since the last published update.\n");
    return;
  }
  run(["-C", dir, "commit", "-m", message || `Nova update ${new Date().toISOString()}`]);
  if (branchExists) {
    run(["-C", dir, "push", "origin", `HEAD:refs/heads/${branch}`]);
  } else {
    run(["-C", dir, "push", "-u", "origin", `HEAD:refs/heads/${branch}`]);
  }
  const files = fs.readdirSync(target);
  process.stdout.write(`Published ${files.length} file(s) to ${branch}:${prefix}/\n`);
}

main();
