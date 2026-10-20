import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import {
  DevServer,
  recoverTransactions,
  writeFileTransactional,
} from "@nova/web-engine";

const createdDirs: string[] = [];
const activeServers: DevServer[] = [];

function tmpDir(prefix: string): string {
  const dir = path.join(
    process.cwd(),
    `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  fs.mkdirSync(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const server of activeServers.splice(0)) {
    try {
      await server.stop();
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

function journalDir(projectDir: string): string {
  return path.join(projectDir, ".nova", "journal");
}

interface PendingTransaction {
  id: string;
  target: string;
  staged?: string;
  backup?: string;
  corruptRecord?: boolean;
}

function seedPendingTransaction(projectDir: string, tx: PendingTransaction): void {
  const jdir = journalDir(projectDir);
  fs.mkdirSync(jdir, { recursive: true });
  if (tx.staged !== undefined) fs.writeFileSync(path.join(jdir, `${tx.id}.new`), tx.staged, "utf-8");
  if (tx.backup !== undefined) fs.writeFileSync(path.join(jdir, `${tx.id}.bak`), tx.backup, "utf-8");
  const recordPath = path.join(jdir, `${tx.id}.json`);
  if (tx.corruptRecord) {
    fs.writeFileSync(recordPath, "{ this is not json", "utf-8");
  } else {
    fs.writeFileSync(
      recordPath,
      JSON.stringify({ id: tx.id, target: tx.target, hadBackup: tx.backup !== undefined, createdAt: Date.now() }),
      "utf-8"
    );
  }
}

function journalEntries(projectDir: string): string[] {
  const jdir = journalDir(projectDir);
  return fs.existsSync(jdir) ? fs.readdirSync(jdir) : [];
}

describe("writeFileTransactional", () => {
  it("writes content and leaves no journal artifacts on success", () => {
    const projectDir = tmpDir("rt-project");
    const target = path.join(projectDir, "src", "index.nv");

    const txId = writeFileTransactional(projectDir, target, "hello");
    expect(typeof txId).toBe("string");
    expect(fs.readFileSync(target, "utf-8")).toBe("hello");

    writeFileTransactional(projectDir, target, "world");
    expect(fs.readFileSync(target, "utf-8")).toBe("world");

    expect(journalEntries(projectDir)).toEqual([]);
  });

  it("refuses to write outside the project root", () => {
    const projectDir = tmpDir("rt-project");
    const outside = path.join(projectDir, "..", "escape.nv");
    expect(() => writeFileTransactional(projectDir, outside, "x")).toThrow();
  });
});

describe("recoverTransactions", () => {
  it("is a no-op when there is no journal", () => {
    const projectDir = tmpDir("rt-project");
    const report = recoverTransactions(projectDir);
    expect(report.recovered).toEqual([]);
    expect(report.failed).toEqual([]);
  });

  it("rolls forward an interrupted save when the target is unchanged", () => {
    const projectDir = tmpDir("rt-project");
    const target = path.join(projectDir, "src", "index.nv");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "OLD", "utf-8");

    seedPendingTransaction(projectDir, {
      id: "tx-1",
      target: "src/index.nv",
      staged: "NEW",
      backup: "OLD",
    });

    const report = recoverTransactions(projectDir);
    expect(report.failed).toEqual([]);
    expect(report.recovered).toHaveLength(1);
    expect(report.recovered[0].action).toBe("rolled-forward");
    expect(fs.readFileSync(target, "utf-8")).toBe("NEW");
    expect(journalEntries(projectDir)).toEqual([]);
  });

  it("rolls back and keeps newer content when the target changed externally", () => {
    const projectDir = tmpDir("rt-project");
    const target = path.join(projectDir, "src", "index.nv");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "EXTERNAL", "utf-8");

    seedPendingTransaction(projectDir, {
      id: "tx-2",
      target: "src/index.nv",
      staged: "NEW",
      backup: "OLD",
    });

    const report = recoverTransactions(projectDir);
    expect(report.recovered[0].action).toBe("rolled-back");
    expect(fs.readFileSync(target, "utf-8")).toBe("EXTERNAL");
    expect(journalEntries(projectDir)).toEqual([]);
  });

  it("rolls forward a new-file write that never landed", () => {
    const projectDir = tmpDir("rt-project");
    const target = path.join(projectDir, "src", "new.nv");

    seedPendingTransaction(projectDir, {
      id: "tx-3",
      target: "src/new.nv",
      staged: "CONTENT",
    });

    const report = recoverTransactions(projectDir);
    expect(report.recovered[0].action).toBe("rolled-forward");
    expect(fs.readFileSync(target, "utf-8")).toBe("CONTENT");
  });

  it("cleans a completed transaction without touching the target", () => {
    const projectDir = tmpDir("rt-project");
    const target = path.join(projectDir, "src", "index.nv");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "NEW", "utf-8");

    // Record + backup remain, but the staged file was already renamed away.
    seedPendingTransaction(projectDir, { id: "tx-4", target: "src/index.nv", backup: "OLD" });

    const report = recoverTransactions(projectDir);
    expect(report.recovered[0].action).toBe("cleaned");
    expect(fs.readFileSync(target, "utf-8")).toBe("NEW");
    expect(journalEntries(projectDir)).toEqual([]);
  });

  it("discards a record whose target escapes the project", () => {
    const projectDir = tmpDir("rt-project");
    const evil = path.join(projectDir, "..", "evil-recovery.txt");

    seedPendingTransaction(projectDir, {
      id: "tx-5",
      target: "../evil-recovery.txt",
      staged: "pwned",
    });

    const report = recoverTransactions(projectDir);
    expect(report.recovered[0].action).toBe("cleaned");
    expect(fs.existsSync(evil)).toBe(false);
    expect(journalEntries(projectDir)).toEqual([]);
  });

  it("reports a corrupt record as failed without crashing", () => {
    const projectDir = tmpDir("rt-project");
    seedPendingTransaction(projectDir, {
      id: "tx-6",
      target: "src/index.nv",
      staged: "NEW",
      corruptRecord: true,
    });

    const report = recoverTransactions(projectDir);
    expect(report.failed).toHaveLength(1);
    expect(report.failed[0].action).toBe("failed");
  });

  it("sweeps orphaned staging and temp files", () => {
    const projectDir = tmpDir("rt-project");
    const jdir = journalDir(projectDir);
    fs.mkdirSync(jdir, { recursive: true });
    fs.writeFileSync(path.join(jdir, "orphan.new"), "x", "utf-8");
    fs.writeFileSync(path.join(jdir, "orphan.bak"), "x", "utf-8");
    fs.writeFileSync(path.join(jdir, "leftover.tmp"), "x", "utf-8");

    const report = recoverTransactions(projectDir);
    expect(report.recovered.length).toBeGreaterThanOrEqual(2);
    expect(journalEntries(projectDir)).toEqual([]);
  });

  it("is idempotent", () => {
    const projectDir = tmpDir("rt-project");
    const target = path.join(projectDir, "src", "index.nv");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "OLD", "utf-8");
    seedPendingTransaction(projectDir, { id: "tx-7", target: "src/index.nv", staged: "NEW", backup: "OLD" });

    recoverTransactions(projectDir);
    const second = recoverTransactions(projectDir);
    expect(second.recovered).toEqual([]);
    expect(second.failed).toEqual([]);
    expect(fs.readFileSync(target, "utf-8")).toBe("NEW");
  });
});

describe("DevServer startup recovery", () => {
  it("reconciles an interrupted write and reports it", async () => {
    const projectDir = tmpDir("rt-server");
    fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, "nova.project.json"),
      JSON.stringify({ name: "RT", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" }),
      "utf-8"
    );
    const entry = path.join(projectDir, "src", "index.nv");
    fs.writeFileSync(entry, "component Old { render { view(class: \"old\") {} } }", "utf-8");

    seedPendingTransaction(projectDir, {
      id: "tx-server",
      target: "src/index.nv",
      staged: "component New { render { view(class: \"new\") {} } }",
      backup: "component Old { render { view(class: \"old\") {} } }",
    });

    const server = new DevServer();
    activeServers.push(server);
    await server.start(projectDir, 0);

    expect(fs.readFileSync(entry, "utf-8")).toContain("New");
    expect(server.getRecoveryReport().recovered.length).toBeGreaterThanOrEqual(1);
    expect(journalEntries(projectDir)).toEqual([]);
  });
});
