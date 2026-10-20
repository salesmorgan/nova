import { describe, it, expect } from "vitest";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  Tokenizer,
  Parser,
  incrementalTokenize,
  printNovaComponent,
  hasAccessibleName,
  collectAccessibilityDiagnostics,
} from "@nova/language";
import { sanitizeFileName, importAsset, removeAsset } from "@nova/assets";
import {
  ProjectDocument,
  ProjectGraph,
  createComponentRegistry,
  type DocumentModel,
  type ElementNode,
} from "@nova/project-model";
import { validateMotion } from "@nova/motion";
import { MediaCache } from "@nova/media";
import {
  fixProject,
  LineIndex,
  StreamTransport,
  LspServer,
  MemoryTransport,
  toLspDiagnostic,
  type LspDiagnostic,
} from "@nova/cli";

function parseSource(source: string, uri = "phase1.nv") {
  const tokens = new Tokenizer(source).tokenize();
  return new Parser(tokens, uri, 1, 1).parse();
}

function tmpDir(prefix: string): string {
  const dir = path.join(
    process.cwd(),
    `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function findTag(node: ElementNode, tag: string): ElementNode | undefined {
  if (node.tag === tag) return node;
  for (const child of node.children) {
    if (typeof child === "string") continue;
    const found = findTag(child, tag);
    if (found) return found;
  }
  return undefined;
}

describe("Phase 1 audit: language", () => {
  it("incrementalTokenize matches a cold tokenize when comment trivia rewrites a slash", () => {
    const prevSource = "a //b";
    const nextSource = "a /b";
    const prev = new Tokenizer(prevSource).tokenize();
    const res = incrementalTokenize(prevSource, prev, nextSource);
    expect(res.tokens).toEqual(new Tokenizer(nextSource).tokenize());
  });

  it("hasAccessibleName accepts alt; empty alt is still flagged", () => {
    const withAlt = parseSource('component App { render { image(src: "x.png", alt: "logo") } }');
    const image = findTag(withAlt.root!, "image");
    expect(image).toBeDefined();
    expect(hasAccessibleName(image!)).toBe(true);
    expect(collectAccessibilityDiagnostics(image!, "x.nv", 1, 1)).toEqual([]);

    const noAlt = parseSource('component App { render { image(src: "x.png") } }');
    const bare = findTag(noAlt.root!, "image");
    expect(collectAccessibilityDiagnostics(bare!, "x.nv", 1, 1).length).toBe(1);

    const emptyAlt = parseSource('component App { render { image(src: "x.png", alt: "") } }');
    const hollow = findTag(emptyAlt.root!, "image");
    // alt presence alone silences the a11y diagnostic, but hasAccessibleName
    // requires a non-empty value.
    expect(hasAccessibleName(hollow!)).toBe(false);
  });

  it("serializer preserves children of leaf/void elements", () => {
    // A void element (input) may not have children — that is now a parser
    // diagnostic — so the round-trip case uses a leaf element.
    const result = parseSource(
      'component App { render { text { text(content: "kept") } } }'
    );
    expect(result.root).toBeDefined();
    expect(result.diagnostics).toEqual([]);
    const printed = printNovaComponent(result.componentName!, result.root!);
    const roundTrip = parseSource(printed, "phase1-roundtrip.nv");
    expect(roundTrip.diagnostics).toEqual([]);
    const outer = findTag(roundTrip.root!, "text");
    expect(outer).toBeDefined();
    const inner = outer!.children.find(
      (c) => typeof c !== "string" && c.tag === "text"
    ) as ElementNode | undefined;
    expect(inner).toBeDefined();
    expect(inner!.attributes["content"]).toBe("kept");
  });

  it("missing-colon attribute resync keeps the children body parseable", () => {
    const source = 'component App { render { button(title: "T", label { text(content: "after") } } }';
    const result = parseSource(source);
    expect(result.diagnostics.map((d) => d.code)).toEqual(["NOVA-LANG-1002"]);
    expect(result.root).toBeDefined();
    const textChild = findTag(result.root!, "text");
    expect(textChild).toBeDefined();
    expect(textChild!.attributes["content"]).toBe("after");
  });
});

describe("Phase 1 audit: assets", () => {
  it("sanitizeFileName blocks Windows reserved names and trailing dots", () => {
    for (const name of ["CON", "con", "Con.any", "PRN", "AUX", "NUL", "COM1", "com9", "LPT4"]) {
      const out = sanitizeFileName(name);
      expect(out.startsWith("_"), `reserved name rejected: ${name} -> ${out}`).toBe(true);
    }
    expect(sanitizeFileName("COM10")).toBe("COM10");
    expect(sanitizeFileName("report.")).toBe("report");
    expect(sanitizeFileName("notes..")).toBe("notes");
    expect(sanitizeFileName("read me final .txt")).toBe("read me final .txt");
    expect(sanitizeFileName(".hidden")).toBe("hidden");
  });

  it("removeAsset refuses directories and missing paths", () => {
    const root = tmpDir("phase1-assets");
    expect(removeAsset(root, "")).toMatchObject({ removed: false, referencedBy: [] });
    expect(removeAsset(root, "missing.png")).toMatchObject({ removed: false, referencedBy: [] });
    fs.mkdirSync(path.join(root, "assets"), { recursive: true });
    fs.writeFileSync(path.join(root, "assets", "keepme.png"), Buffer.from([1]));
    expect(removeAsset(root, "assets")).toMatchObject({ removed: false, referencedBy: [] });
    expect(fs.existsSync(path.join(root, "assets", "keepme.png"))).toBe(true);
    const imported = importAsset(root, "ok.png", new Uint8Array([1, 2, 3]));
    expect(fs.existsSync(imported.absolutePath)).toBe(true);
    expect(removeAsset(root, imported.path).removed).toBe(true);
  });
});

describe("Phase 1 audit: component SDK registration", () => {
  it("registerInto survives components whose render throws and reports diagnostics", () => {
    const registry = createComponentRegistry();
    registry.register({
      name: "Boom",
      render: () => {
        throw new Error("boom");
      },
    });
    const graph = new ProjectGraph();
    let diagnostics: ReturnType<typeof registry.registerInto>;
    expect(() => {
      diagnostics = registry.registerInto(graph);
    }).not.toThrow();
    expect(diagnostics!.length).toBeGreaterThan(0);
    expect(graph.getComponentNames()).not.toContain("Boom");
  });
});

describe("Phase 1 audit: motion", () => {
  it("validates delay and accepts valid durations", () => {
    const bad = validateMotion({
      animations: [
        {
          name: "fade",
          duration: "0.3s",
          delay: "1q",
          keyframes: [{ offset: 0, properties: { opacity: "0" } }, { offset: 1, properties: { opacity: "1" } }],
        },
      ],
    });
    expect(bad.diagnostics.some((d) => (d.message as string).includes("delay"))).toBe(true);
    const negative = validateMotion({
      animations: [
        {
          name: "fade",
          duration: "0.3s",
          delay: -5,
          keyframes: [{ offset: 0, properties: { opacity: "0" } }, { offset: 1, properties: { opacity: "1" } }],
        },
      ],
    });
    expect(negative.diagnostics.some((d) => (d.message as string).includes("delay"))).toBe(true);
    for (const delay of ["0.2s", 50, 0]) {
      const good = validateMotion({
        animations: [
          {
            name: "fade",
            duration: 300,
            delay,
            keyframes: [{ offset: 0, properties: { opacity: "0" } }, { offset: 1, properties: { opacity: "1" } }],
          },
        ],
      });
      expect(good.diagnostics, `delay ${delay} should be valid`).toEqual([]);
    }
  });
});

describe("Phase 1 audit: media cache key", () => {
  it("distinguishes undefined, null and NaN params", () => {
    const input = new Uint8Array([1, 2, 3]);
    const k1 = MediaCache.key("resize", { w: undefined }, input);
    const k2 = MediaCache.key("resize", { w: null }, input);
    const k3 = MediaCache.key("resize", { w: Number.NaN }, input);
    const k4 = MediaCache.key("resize", {}, input);
    expect(new Set([k1, k2, k3, k4]).size).toBe(4);
    expect(MediaCache.key("resize", { a: 1, b: 2 }, input)).toBe(
      MediaCache.key("resize", { b: 2, a: 1 }, input)
    );
  });
});

describe("Phase 1 audit: project model", () => {
  it("validates very deep initial trees without stack overflow", () => {
    const depth = 20000;
    let node: DocumentModel["root"] = {
      id: "leaf",
      tag: "text",
      attributes: {},
      styles: {},
      children: [],
    };
    for (let i = 0; i < depth; i++) {
      node = { id: `n-${i}`, tag: "view", attributes: {}, styles: {}, children: [node as never] };
    }
    const model: DocumentModel = { uri: "deep.nv", version: 1, root: node as never };
    expect(() => new ProjectDocument(model)).not.toThrow();
  });

  it("still catches duplicate IDs and cycles deep in the tree", () => {
    let node: DocumentModel["root"] = {
      id: "dup",
      tag: "text",
      attributes: {},
      styles: {},
      children: [],
    };
    for (let i = 0; i < 3000; i++) {
      node = { id: `n-${i}`, tag: "view", attributes: {}, styles: {}, children: [node as never] };
    }
    node.children.push({ ...(node.children[0] as ElementNode) } as never);
    expect(() =>
      new ProjectDocument({ uri: "dupdeep.nv", version: 1, root: node as never })
    ).toThrow(/Duplicate node ID/);

    const cycleChild: ElementNode = { id: "child", tag: "view", attributes: {}, styles: {}, children: [] };
    const cycleRoot: ElementNode = { id: "root", tag: "view", attributes: {}, styles: {}, children: [cycleChild] };
    cycleChild.children.push(cycleRoot);
    expect(() => new ProjectDocument({ uri: "cycle.nv", version: 1, root: cycleRoot })).toThrow(
      "Cycle detected"
    );
  });
});

describe("Phase 1 audit: CLI fix cap", () => {
  it("honours maxFixes as a hard cap on the number of applied fixes", () => {
    const projectDir = tmpDir("phase1-fixcap");
    fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, "nova.project.json"),
      JSON.stringify({ name: "FixCap", version: "0.1.0", schemaVersion: 1, entry: "src/App.nv" }),
      "utf-8"
    );
    const file = path.join(projectDir, "src", "App.nv");
    fs.writeFileSync(
      file,
      'component App {\n  render {\n    text(content: "a)\n    text(content: "b)\n    text(content: "c)\n  }\n}\n',
      "utf-8"
    );
    const result = fixProject(projectDir, { apply: true, maxFixes: 2 });
    expect(result.exitCode).toBe(0);
    expect(result.applied.length).toBe(2);
    const content = fs.readFileSync(file, "utf-8");
    expect(content).toContain('"a)"');
    expect(content).toContain('"b)"');
    expect(content).toContain('"c)');
  });
});

describe("Phase 1 audit: LSP", () => {
  it("offsetAt never lands inside a CRLF terminator", () => {
    const index = new LineIndex("ab\r\ncd");
    expect(index.offsetAt({ line: 0, character: 2 })).toBe(2);
    expect(index.offsetAt({ line: 0, character: 3 })).toBe(2);
    expect(index.offsetAt({ line: 0, character: 50 })).toBe(2);
    expect(index.offsetAt({ line: 0, character: 0 })).toBe(0);
    expect(index.offsetAt({ line: 0, character: 1 })).toBe(1);
    const pos = index.positionAt(index.offsetAt({ line: 0, character: 7 }));
    expect(pos).toEqual({ line: 0, character: 2 });

    const lf = new LineIndex("ab\ncd");
    expect(lf.offsetAt({ line: 0, character: 2 })).toBe(2);
    expect(lf.offsetAt({ line: 0, character: 50 })).toBe(3);
  });

  it("framing ignores a decoy Content-Length mention inside a header", () => {
    const input = new EventEmitter();
    const output = { write: () => true };
    const transport = new StreamTransport(input, output);
    const received: unknown[] = [];
    transport.onMessage((m) => received.push(m));
    const body = JSON.stringify({ jsonrpc: "2.0", method: "decoy" });
    const frame = `X-Content-Length: 999\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
    input.emit("data", Buffer.from(frame, "utf8"));
    expect(received).toHaveLength(1);
    expect((received[0] as { method: string }).method).toBe("decoy");
  });

  it("didClose notifies onPublishDiagnostics with an empty list", async () => {
    const transport = new MemoryTransport();
    const seen: Array<{ uri: string; diagnostics: LspDiagnostic[] }> = [];
    const server = new LspServer(transport, {
      onPublishDiagnostics: (uri, diagnostics) => seen.push({ uri, diagnostics }),
    });
    server.listen();
    await transport.receive({
      jsonrpc: "2.0",
      method: "textDocument/didOpen",
      params: {
        textDocument: {
          uri: "file:///x.nv",
          text: 'component App { render { view { text(content: "oops) } } }',
        },
      },
    });
    expect(seen[seen.length - 1].diagnostics.length).toBeGreaterThan(0);
    await transport.receive({
      jsonrpc: "2.0",
      method: "textDocument/didClose",
      params: { textDocument: { uri: "file:///x.nv" } },
    });
    expect(seen[seen.length - 1]).toEqual({ uri: "file:///x.nv", diagnostics: [] });
  });

  it("relatedInformation ranges use the related document's own line index", () => {
    const primary = new LineIndex("abc");
    const other = new LineIndex("one\ntwo\nthree");
    const diag = {
      id: "d1",
      code: "NOVA-LANG-1000",
      severity: "error",
      impact: "blocking",
      recovery: "continue",
      origin: "nova-language",
      title: "t",
      message: "m",
      fingerprint: "f",
      primary: { uri: "a.nv", start: 0, end: 0 },
      related: [{ location: { uri: "b.nv", start: 4, end: 7 }, message: "see doc b" }],
    } as never;
    const lsp = toLspDiagnostic(diag, primary, {
      primaryUri: "a.nv",
      resolveIndex: () => other,
    });
    const rel = lsp.relatedInformation![0];
    expect(rel.location.range).toEqual({
      start: { line: 1, character: 0 },
      end: { line: 1, character: 3 },
    });
  });
});
