import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import {
  DevServer,
  redactPiiString,
  redactPiiDeep,
  countRedactedStrings,
} from "@nova/web-engine";

const createdDirs: string[] = [];
const activeServers: DevServer[] = [];

function tmpProject(): string {
  const dir = path.join(
    process.cwd(),
    `analytics-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "AnalyticsApp", version: "0.1.0", schemaVersion: 1, entry: "src/App.nv" }),
    "utf-8"
  );
  fs.writeFileSync(
    path.join(dir, "src", "App.nv"),
    `component App { render { view(class: "root") { text(content: "Hello") } } }`,
    "utf-8"
  );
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

async function startServer(): Promise<{ port: number; base: string }> {
  const dir = tmpProject();
  const server = new DevServer();
  activeServers.push(server);
  const port = await server.start(dir, 0);
  return { port, base: `http://127.0.0.1:${port}` };
}

describe("PII redaction (F-35)", () => {
  it("redacts email addresses", () => {
    expect(redactPiiString("Contact me at jane.doe@example.com please")).toBe(
      "Contact me at [redacted] please"
    );
  });

  it("redacts long digit runs (phones and card numbers)", () => {
    expect(redactPiiString("Call 555-123-4567")).toBe("Call [redacted]");
    expect(redactPiiString("Card: 4111 1111 1111 1111")).toBe("Card: [redacted]");
    expect(redactPiiString("id: 98765432")).toContain("[redacted]");
  });

  it("keeps short numbers that are not identifiers", () => {
    expect(redactPiiString("Exit code 3 of 12")).toBe("Exit code 3 of 12");
  });

  it("redacts IP addresses", () => {
    expect(redactPiiString("from 192.168.14.2")).toBe("from [redacted]");
  });

  it("walks nested payloads and reports what it changed", () => {
    const payload = {
      message: "user a@b.co spoke",
      nested: ["phone 555 867 5309", { safe: "no pii here", port: 443 }],
    };
    const redacted = redactPiiDeep(payload) as {
      message: string;
      nested: [string, { safe: string; port: number }];
    };
    expect(redacted.message).toBe("user [redacted] spoke");
    expect(redacted.nested[0]).toContain("[redacted]");
    expect(redacted.nested[1].safe).toBe("no pii here");
    expect(redacted.nested[1].port).toBe(443);
    expect(countRedactedStrings(payload)).toBe(2);
  });

  it("survives cyclic payloads without hanging", () => {
    const cyclic: any = { name: "x@a.io" };
    cyclic.self = cyclic;
    expect(() => redactPiiDeep(cyclic, 4)).not.toThrow();
  });
});

describe("analytics ingestion endpoints (F-35)", () => {
  it("accepts allowlisted events and redacts data before storing", async () => {
    const { base } = await startServer();

    const post = await fetch(`${base}/__nova_api/analytics`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        events: [
          { name: "nova-pageview", route: "/", at: 1234567890, data: {} },
          {
            name: "nova-track",
            route: "/checkout",
            data: { message: "reply to bills@example.com", cardNote: "4111 1111 1111 1111" },
          },
        ],
      }),
    });
    expect(post.status).toBe(200);
    expect((await post.json()).accepted).toBe(2);

    const stored = await (await fetch(`${base}/__nova_api/analytics`, { method: "GET" })).json();
    expect(stored.events.length).toBe(2);
    expect(stored.pageviews).toEqual({ "/": 1 });
    expect(JSON.stringify(stored)).not.toContain("@example.com");
    expect(JSON.stringify(stored)).not.toContain("4111");
    expect(stored.redacted).toBe(2);
    expect(stored.consentPolicy).toBe("no-event-is-stored-before-consent");

    const status = await (await fetch(`${base}/__nova_api/status`)).json();
    expect(status.observability.analytics).toBeTruthy();
    expect(status.observability.analytics.pageviews).toBe(1);
    expect(status.analytics.events).toBe(2);
  }, 30000);

  it("rejects unknown event names with 400", async () => {
    const { base } = await startServer();
    const res = await fetch(`${base}/__nova_api/analytics`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ events: [{ name: "everything-i-know-about-you", data: {} }] }),
    });
    expect([400, 413]).toContain(res.status);
    const data = await res.json();
    expect(data.success).toBe(false);
  }, 30000);

  it("rejects malformed and oversized requests", async () => {
    const { base } = await startServer();

    const malformed = await fetch(`${base}/__nova_api/analytics`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not json",
    });
    expect(malformed.status).toBe(400);

    // 51 events in one batch is over the batch cap.
    const many = Array.from({ length: 51 }, (_, i) => ({ name: "nova-pageview", route: `/r${i}`, data: {} }));
    const oversizeBatch = await fetch(`${base}/__nova_api/analytics`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ events: many }),
    });
    expect(oversizeBatch.status).toBe(413);
  }, 30000);
});
