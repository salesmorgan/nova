/**
 * Challenger 2 Adversarial Stress Test Suite for Milestone 1 (@nova/language)
 *
 * This empirical challenge suite probes edge cases, stress boundaries,
 * idempotency invariants, Windows CRLF nuances, numeric extremes,
 * container/button nesting matrices, and error recovery storms.
 */

import { describe, it, expect } from "vitest";
import {
  Tokenizer,
  Parser,
  unescapeNovaString,
  escapeNovaString,
  printNovaElement,
  printNovaComponent,
  Token,
} from "@nova/language";
import { CancellationTokenSource, CancellationError } from "@nova/core";
import { DiagnosticCodes } from "@nova/diagnostics";
import { ElementNode } from "@nova/project-model";

// Helper to strip non-semantic auto-generated IDs for recursive AST equivalence
function stripNodeIds(node: ElementNode): any {
  return {
    tag: node.tag,
    attributes: { ...node.attributes },
    styles: { ...node.styles },
    children: (node.children || []).map((c) =>
      typeof c === "string" ? c : stripNodeIds(c)
    ),
  };
}

function parseComponent(source: string) {
  const tokenizer = new Tokenizer(source);
  const tokens = tokenizer.tokenize();
  const parser = new Parser(tokens, "test.nv");
  return parser.parse();
}

function wrapElementInComponent(elemSource: string, compName = "TestComp"): string {
  return `component ${compName} {\n  render {\n${elemSource}\n  }\n}\n`;
}

describe("Challenger 2 — Adversarial Challenge Suite (@nova/language)", () => {
  // =========================================================================
  // 1. ROUND-TRIP FIDELITY & IDEMPOTENCY PROPERTY ORACLE
  // =========================================================================
  describe("Challenge 1: Round-Trip AST Idempotency & String Escape Invariance", () => {
    const complexStrings = [
      'Simple text',
      'He said "Hello World" and \'quoted\'',
      'Backslash: \\ and double backslash: \\\\ and triple: \\\\\\',
      'Path: C:\\Program Files\\Nova\\App',
      'Escapes: \\n \\r \\t \\b \\f \\v \\0 \\" \\\' \\\\',
      'Windows newline in string: line1\r\nline2',
      'Unix newline in string: line1\nline2',
      'Quotes mix: "double" and \'single\' and `backtick`',
      'Special chars: <div class="foo"> &copy; {test} (paren) : colon , comma',
      'Unicode: こんにちは世界 🚀 🌟 ⚡ 漢字 🦄',
      'Empty string: ',
      'Spaces only:    \t\t   ',
      'Leading and trailing quotes: ""hello""',
      'Regex-like string: ^[a-zA-Z0-9_.-]+$',
      'JSON-like string: {"name": "Nova", "version": 1, "active": true}',
    ];

    it.each(complexStrings)(
      "idempotently round-trips string content: %s",
      (content) => {
        // Construct AST directly
        const initialNode: ElementNode = {
          id: "text-init",
          tag: "text",
          attributes: { content },
          styles: {},
          children: [],
        };

        // Round 1: Serialize
        const printed1 = printNovaElement(initialNode, 4);
        const compSrc1 = wrapElementInComponent(printed1);

        // Parse Round 1
        const parseResult1 = parseComponent(compSrc1);
        expect(parseResult1.diagnostics).toHaveLength(0);
        expect(parseResult1.root).toBeDefined();
        expect(parseResult1.root?.attributes.content).toBe(content);

        // Round 2: Serialize again
        const printed2 = printNovaElement(parseResult1.root!, 4);
        const compSrc2 = wrapElementInComponent(printed2);

        // Mathematical Idempotency: f(f(x)) === f(x)
        expect(printed2).toBe(printed1);

        // Parse Round 2
        const parseResult2 = parseComponent(compSrc2);
        expect(parseResult2.diagnostics).toHaveLength(0);
        expect(stripNodeIds(parseResult2.root!)).toEqual(
          stripNodeIds(parseResult1.root!)
        );
      }
    );

    it("verifies unescapeNovaString and escapeNovaString bijection on escaped patterns", () => {
      const cases = [
        { raw: 'hello\\"world', unescaped: 'hello"world' },
        { raw: "hello\\'world", unescaped: "hello'world" },
        { raw: "hello\\\\world", unescaped: "hello\\world" },
        { raw: "hello\\nworld", unescaped: "hello\nworld" },
        { raw: "hello\\rworld", unescaped: "hello\rworld" },
        { raw: "hello\\tworld", unescaped: "hello\tworld" },
        { raw: "hello\\0world", unescaped: "hello\0world" },
        { raw: "hello\\\r\nworld", unescaped: "helloworld" },
        { raw: "hello\\\nworld", unescaped: "helloworld" },
        { raw: "hello\\\rworld", unescaped: "helloworld" },
      ];

      for (const { raw, unescaped } of cases) {
        expect(unescapeNovaString(raw)).toBe(unescaped);
      }
    });

    it("survives 10 consecutive round-trip cycles without character drift or explosion", () => {
      let currentSource = wrapElementInComponent(
        'text(content: "Deep \\"quote\\" and \\\\backslash\\\\ and newline\\nhere")'
      );

      let prevAST: any = null;
      for (let cycle = 0; cycle < 10; cycle++) {
        const parseRes = parseComponent(currentSource);
        expect(parseRes.diagnostics).toHaveLength(0);
        const stripped = stripNodeIds(parseRes.root!);

        if (prevAST !== null) {
          expect(stripped).toEqual(prevAST);
        }
        prevAST = stripped;

        const reprinted = printNovaComponent(
          parseRes.componentName || "TestComp",
          parseRes.root!
        );
        currentSource = reprinted;
      }
    });
  });

  // =========================================================================
  // 2. WINDOWS CRLF & MULTILINE TEMPLATE HANDLING
  // =========================================================================
  describe("Challenge 2: Windows CRLF Line Endings and Multiline Handling", () => {
    it("parses pure CRLF templates without spurious errors or offset misalignments", () => {
      const crlfSource =
        "// Header comment\r\n" +
        "component CRLFApp {\r\n" +
        "  render {\r\n" +
        '    view(id: "main", active: true) {\r\n' +
        '      text(content: "CRLF Success")\r\n' +
        "    }\r\n" +
        "  }\r\n" +
        "}\r\n";

      const res = parseComponent(crlfSource);
      expect(res.diagnostics).toHaveLength(0);
      expect(res.componentName).toBe("CRLFApp");
      expect(res.root?.tag).toBe("view");
      expect(res.root?.attributes.active).toBe(true);
      expect(res.root?.children[0]).toMatchObject({
        tag: "text",
        attributes: { content: "CRLF Success" },
      });
    });

    it("handles CRLF line continuation across multiple lines in string literals", () => {
      const source =
        'component App {\r\n  render {\r\n    text(content: "First Line \\\r\nSecond Line \\\r\nThird Line")\r\n  }\r\n}';
      const res = parseComponent(source);
      expect(res.diagnostics).toHaveLength(0);
      expect(res.root?.attributes.content).toBe("First Line Second Line Third Line");
    });

    it("correctly identifies unescaped CRLF newline as UNTERMINATED_STRING", () => {
      const illegalCrlf =
        'component App {\r\n  render {\r\n    text(content: "Unescaped\r\nNewline")\r\n  }\r\n}';
      const res = parseComponent(illegalCrlf);
      expect(res.diagnostics.length).toBeGreaterThan(0);
      const strDiag = res.diagnostics.find(
        (d) => d.code === DiagnosticCodes.LANG_UNTERMINATED_STRING
      );
      expect(strDiag).toBeDefined();
    });

    it("handles single line comments terminated by CR alone or CRLF", () => {
      const crComment = "component App {\r  render {\r// CR comment\rview {}\r}\r}";
      const res = parseComponent(crComment);
      expect(res.componentName).toBe("App");
      expect(res.root?.tag).toBe("view");
    });
  });

  // =========================================================================
  // 3. NUMERICS, ZERO, AND EXTREME VALUES
  // =========================================================================
  describe("Challenge 3: Negative Numbers, Zero, and Extreme Numeric Boundaries", () => {
    it("correctly tokenizes and parses full range of negative and positive numbers", () => {
      const testCases = [
        { code: "-10", expected: -10 },
        { code: "-0", expected: -0 },
        { code: "0", expected: 0 },
        { code: "0.0", expected: 0 },
        { code: "-0.5", expected: -0.5 },
        { code: "-.25", expected: -0.25 },
        { code: "42", expected: 42 },
        { code: "3.14159", expected: 3.14159 },
        { code: "9007199254740991", expected: 9007199254740991 }, // MAX_SAFE_INTEGER
        { code: "-9007199254740991", expected: -9007199254740991 }, // MIN_SAFE_INTEGER
      ];

      for (const { code, expected } of testCases) {
        const src = `component App { render { view(val: ${code}) {} } }`;
        const res = parseComponent(src);
        expect(res.diagnostics).toHaveLength(0);
        expect(res.root?.attributes.val).toBe(expected);
      }
    });

    it("preserves negative numbers in style properties", () => {
      const src =
        'component App { render { view(style_marginTop: -15, style_zIndex: -999, style_opacity: 0.0) {} } }';
      const res = parseComponent(src);
      expect(res.diagnostics).toHaveLength(0);
      expect(res.root?.styles.marginTop).toBe(-15);
      expect(res.root?.styles.zIndex).toBe(-999);
      expect(res.root?.styles.opacity).toBe(0);
    });

    it("round-trips negative numbers and styles through printNovaElement", () => {
      const initialNode: ElementNode = {
        id: "view-1",
        tag: "view",
        attributes: { offset: -42, ratio: -0.75, count: 0 },
        styles: { zIndex: -1, opacity: 0 },
        children: [],
      };

      const printed = printNovaElement(initialNode, 4);
      expect(printed).toContain("offset: -42");
      expect(printed).toContain("ratio: -0.75");
      expect(printed).toContain("count: 0");
      expect(printed).toContain("style_zIndex: -1");
      expect(printed).toContain("style_opacity: 0");

      const comp = wrapElementInComponent(printed);
      const res = parseComponent(comp);
      expect(res.diagnostics).toHaveLength(0);
      expect(res.root?.attributes.offset).toBe(-42);
      expect(res.root?.attributes.ratio).toBe(-0.75);
      expect(res.root?.attributes.count).toBe(0);
      expect(res.root?.styles.zIndex).toBe(-1);
      expect(res.root?.styles.opacity).toBe(0);
    });

    it("rejects non-numeric minus token separated by space without crashing", () => {
      const src = 'component App { render { view(val: - foo) {} } }';
      const res = parseComponent(src);
      expect(res.diagnostics.length).toBeGreaterThan(0);
      const unexp = res.diagnostics.find(
        (d) => d.code === DiagnosticCodes.LANG_UNEXPECTED_TOKEN
      );
      expect(unexp).toBeDefined();
    });
  });

  // =========================================================================
  // 4. BUTTON AND CONTAINER NESTING COMBINATORIAL MATRIX
  // =========================================================================
  describe("Challenge 4: Button and Element Hierarchy Serialization Matrix", () => {
    it("serializes button with text and image children properly", () => {
      const btnNode: ElementNode = {
        id: "btn-1",
        tag: "button",
        attributes: { id: "submit-btn", class: "btn-primary" },
        styles: {},
        children: [
          {
            id: "img-1",
            tag: "image",
            attributes: { src: "icon.svg", alt: "Submit Icon" },
            styles: {},
            children: [],
          },
          {
            id: "txt-1",
            tag: "text",
            attributes: { content: "Submit Order" },
            styles: {},
            children: [],
          },
        ],
      };

      const printed = printNovaElement(btnNode, 4);
      expect(printed).toContain("button(id: \"submit-btn\", class: \"btn-primary\") {");
      expect(printed).toContain("image(src: \"icon.svg\", alt: \"Submit Icon\")");
      expect(printed).toContain("text(content: \"Submit Order\")");
      expect(printed).toMatch(/}\s*$/);

      // Verify re-parsing
      const comp = wrapElementInComponent(printed);
      const res = parseComponent(comp);
      expect(res.diagnostics).toHaveLength(0);
      expect(res.root?.tag).toBe("button");
      expect(res.root?.children).toHaveLength(2);
      expect((res.root?.children[0] as ElementNode).tag).toBe("image");
      expect((res.root?.children[1] as ElementNode).tag).toBe("text");
    });

    it("serializes empty button with braces and not as a leaf node", () => {
      const emptyBtn: ElementNode = {
        id: "btn-empty",
        tag: "button",
        attributes: { label: "Click Me" },
        styles: {},
        children: [],
      };

      const printed = printNovaElement(emptyBtn, 4);
      expect(printed.trim()).toBe('button(label: "Click Me") {}');

      const comp = wrapElementInComponent(printed);
      const res = parseComponent(comp);
      expect(res.diagnostics).toHaveLength(0);
      expect(res.root?.tag).toBe("button");
      expect(res.root?.attributes.label).toBe("Click Me");
      expect(res.root?.children).toHaveLength(0);
    });

    it("preserves leaf nodes without empty braces", () => {
      const textNode: ElementNode = {
        id: "t1",
        tag: "text",
        attributes: { content: "Leaf" },
        styles: {},
        children: [],
      };
      const imgNode: ElementNode = {
        id: "i1",
        tag: "image",
        attributes: { src: "foo.png" },
        styles: {},
        children: [],
      };

      expect(printNovaElement(textNode, 2).trim()).toBe('text(content: "Leaf")');
      expect(printNovaElement(imgNode, 2).trim()).toBe('image(src: "foo.png")');
    });

    it("handles deeply nested alternating view and button hierarchies (15 levels)", () => {
      let root: ElementNode = {
        id: "leaf",
        tag: "text",
        attributes: { content: "Deep Leaf" },
        styles: {},
        children: [],
      };

      for (let i = 14; i >= 0; i--) {
        const tag = i % 2 === 0 ? "view" : "button";
        root = {
          id: `node-${i}`,
          tag,
          attributes: { depth: i },
          styles: {},
          children: [root],
        };
      }

      const printed = printNovaElement(root, 2);
      const comp = wrapElementInComponent(printed);
      const res = parseComponent(comp);
      expect(res.diagnostics).toHaveLength(0);

      // Verify depth
      let curr: ElementNode | undefined = res.root;
      let depth = 0;
      while (curr && curr.children && curr.children.length > 0) {
        depth++;
        const next = curr.children[0];
        curr = typeof next === "string" ? undefined : next;
      }
      expect(depth).toBe(15);
      expect(curr?.tag).toBe("text");
    });
  });

  // =========================================================================
  // 5. MALFORMED INPUT STORMS & DIAGNOSTIC DEDUPLICATION
  // =========================================================================
  describe("Challenge 5: Malformed Input Storms and Diagnostic Deduplication", () => {
    it("handles random punctuation storms without crashing or duplicate error entries", () => {
      const storm =
        "@#$%^&*~`+=|\\<>?/@#$%^&*~ component App { render { view {} } }";
      const res = parseComponent(storm);
      expect(res.diagnostics.length).toBeGreaterThan(0);

      // Verify deduplication invariant: all (code, start, end) keys must be unique
      const keys = res.diagnostics.map(
        (d) => `${d.code}:${d.primary?.start ?? -1}:${d.primary?.end ?? -1}`
      );
      const uniqueKeys = new Set(keys);
      expect(uniqueKeys.size).toBe(keys.length);
    });

    it("deduplicates diagnostic reporting on duplicate attributes", () => {
      const src =
        'component App { render { view(id: "first", id: "second", id: "third") {} } }';
      const res = parseComponent(src);
      expect(res.diagnostics.length).toBeGreaterThan(0);

      const dupDiags = res.diagnostics.filter(
        (d) => d.message.includes("was already declared")
      );
      // id: "second" and id: "third" each trigger one duplicate attribute error
      expect(dupDiags.length).toBe(2);

      // Check unique spans
      expect(dupDiags[0].primary?.start).not.toBe(dupDiags[1].primary?.start);
    });

    it("strictly flags and rejects raw 'style' attribute with LANG_INVALID_PROPERTY_VALUE", () => {
      const src =
        'component App { render { view(style: "color: red; margin: 0") {} } }';
      const res = parseComponent(src);
      const rawStyleDiag = res.diagnostics.find(
        (d) => d.code === DiagnosticCodes.LANG_INVALID_PROPERTY_VALUE && d.message.includes("Direct 'style' string attribute is forbidden")
      );
      expect(rawStyleDiag).toBeDefined();
    });

    it("recovers gracefully from missing attribute values and unclosed delimiters", () => {
      const cases = [
        'component App { render { view(id: ) {} } }',
        'component App { render { view(id: "test" {} } }',
        'component App { render { view { text(content: "hi") }',
        'component App { render { view {} }',
      ];

      for (const src of cases) {
        expect(() => {
          const res = parseComponent(src);
          expect(res.diagnostics.length).toBeGreaterThan(0);
        }).not.toThrow();
      }
    });

    it("parses comments placed between elements, attributes, and at file boundaries", () => {
      const src = `// File header
// Second comment line
component App { // After component
  // Before render
  render {
    // Before view
    view(
      // Comment before attr
      id: "v1",
      // Comment between attrs
      active: true
    ) {
      // Comment before child
      text(content: "test") // Comment after child
    } // Comment after view
  } // Comment after render
} // Comment at EOF`;

      const res = parseComponent(src);
      expect(res.diagnostics).toHaveLength(0);
      expect(res.componentName).toBe("App");
      expect(res.root?.tag).toBe("view");
      expect(res.root?.attributes.id).toBe("v1");
      expect(res.root?.attributes.active).toBe(true);
      expect(res.root?.children[0]).toMatchObject({
        tag: "text",
        attributes: { content: "test" },
      });
    });

    it("correctly handles single and double quotes containing each other", () => {
      const src1 = "component App { render { text(content: '\"') } }";
      const res1 = parseComponent(src1);
      expect(res1.diagnostics).toHaveLength(0);
      expect(res1.root?.attributes.content).toBe('"');
      const printed1 = printNovaElement(res1.root!, 2);
      expect(printed1.trim()).toBe('text(content: "\\"")');

      const reRes1 = parseComponent(wrapElementInComponent(printed1));
      expect(reRes1.diagnostics).toHaveLength(0);
      expect(reRes1.root?.attributes.content).toBe('"');

      const src2 = 'component App { render { text(content: "\'") } }';
      const res2 = parseComponent(src2);
      expect(res2.diagnostics).toHaveLength(0);
      expect(res2.root?.attributes.content).toBe("'");
      const printed2 = printNovaElement(res2.root!, 2);
      expect(printed2.trim()).toBe('text(content: "\'")');
    });

    it("fuzzes truncated prefixes across 50 characters without unhandled exceptions", () => {
      const validTemplate =
        'component FuzzApp {\n  render {\n    view(id: "v1", active: true, offset: -10) {\n      text(content: "hello")\n    }\n  }\n}\n';

      for (let len = 1; len <= validTemplate.length; len++) {
        const prefix = validTemplate.substring(0, len);
        expect(() => {
          const res = parseComponent(prefix);
          // Result must either have root or diagnostics
          expect(Array.isArray(res.diagnostics)).toBe(true);
        }).not.toThrow();
      }
    });

    it("fuzzes 100 randomized malformed lexical strings without unhandled exceptions or duplicate diagnostics", () => {
      const chars = "!@#$%^&*()_+-=[]{}|;':\",./<>?~`\0\r\n\t \\abcdef123";
      for (let i = 0; i < 100; i++) {
        let randStr = "";
        const len = 10 + Math.floor(Math.random() * 40);
        for (let j = 0; j < len; j++) {
          randStr += chars[Math.floor(Math.random() * chars.length)];
        }

        expect(() => {
          const tokenizer = new Tokenizer(randStr);
          const tokens = tokenizer.tokenize();
          const parser = new Parser(tokens, "fuzz.nv");
          const res = parser.parse();

          // Invariant: deduplication guarantees no duplicate (code, start, end)
          const keys = res.diagnostics.map(
            (d) => `${d.code}:${d.primary?.start ?? -1}:${d.primary?.end ?? -1}`
          );
          const uniqueKeys = new Set(keys);
          expect(uniqueKeys.size).toBe(keys.length);
        }).not.toThrow();
      }
    });

    it("property-based fuzzer: verifies multi-cycle AST round-trip idempotency across 50 synthetic ASTs", () => {
      const sampleTags = ["view", "button", "text", "image"];
      const sampleStrings = [
        "Simple",
        'Quote "test"',
        "Backslash \\\\",
        "CRLF \\\r\ncont",
        "Emoji 🌟",
        "",
      ];

      function generateRandomNode(depth: number): ElementNode {
        const isLeaf = depth >= 3;
        const tag = isLeaf
          ? Math.random() < 0.5
            ? "text"
            : "image"
          : sampleTags[Math.floor(Math.random() * sampleTags.length)];

        const attributes: Record<string, string | number | boolean> = {
          id: `node-${Math.floor(Math.random() * 10000)}`,
        };

        if (tag === "text") {
          attributes.content =
            sampleStrings[Math.floor(Math.random() * sampleStrings.length)];
        } else if (tag === "image") {
          attributes.src = "icon.png";
        } else {
          attributes.active = Math.random() < 0.5;
          attributes.count = Math.floor(Math.random() * 200) - 100; // includes negative numbers
        }

        const styles: Record<string, string | number> = {};
        if (Math.random() < 0.5) {
          styles.opacity = Math.random() < 0.5 ? 0 : 0.5;
          styles.zIndex = Math.floor(Math.random() * 10) - 5;
        }

        const children: ElementNode[] = [];
        if (!["text", "image"].includes(tag) && depth < 3) {
          const childCount = Math.floor(Math.random() * 3);
          for (let c = 0; c < childCount; c++) {
            children.push(generateRandomNode(depth + 1));
          }
        }

        return {
          id: attributes.id as string,
          tag,
          attributes,
          styles,
          children,
        };
      }

      for (let i = 0; i < 50; i++) {
        const root = generateRandomNode(0);
        const printed1 = printNovaElement(root, 4);
        const comp1 = wrapElementInComponent(printed1);

        const parse1 = parseComponent(comp1);
        expect(parse1.diagnostics).toHaveLength(0);
        expect(parse1.root).toBeDefined();

        const printed2 = printNovaElement(parse1.root!, 4);
        // Idempotency: printed representation converges immediately
        expect(printed2).toBe(printed1);

        const parse2 = parseComponent(wrapElementInComponent(printed2));
        expect(parse2.diagnostics).toHaveLength(0);
        expect(stripNodeIds(parse2.root!)).toEqual(stripNodeIds(parse1.root!));
      }
    });

    it("respects cooperative cancellation immediately", () => {
      const cts = new CancellationTokenSource();
      cts.cancel("Early challenge cancellation");

      const tokenizer = new Tokenizer("component App { render { view {} } }");
      expect(() => tokenizer.tokenize(cts.token)).toThrow(CancellationError);

      const tokens = new Tokenizer("component App { render { view {} } }").tokenize();
      const parser = new Parser(tokens, "cancelled.nv");
      expect(() => parser.parse(cts.token)).toThrow(CancellationError);
    });
  });
});
