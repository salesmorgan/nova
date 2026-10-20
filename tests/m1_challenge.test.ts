/**
 * Milestone 1 Empirical Challenge & Adversarial Stress Suite
 *
 * Designed by Challenger 1 to stress-test @nova/language:
 * 1. Deeply nested structures & wide trees & long attribute lists
 * 2. Property-based AST round-trip fuzzing & multi-cycle idempotency
 * 3. Complex string escaping (CRLF, LF, backslashes, quotes, unicode, trailing slashes)
 * 4. Negative numbers, floating point numbers, booleans, and mixed attribute values
 * 5. Button element child hierarchy preservation
 * 6. Error recovery, diagnostic deduplication, and bounds checking
 * 7. Cooperative cancellation safety
 */

import { describe, it, expect } from "vitest";
import {
  Tokenizer,
  Parser,
  printNovaElement,
  printNovaComponent,
  unescapeNovaString,
  escapeNovaString,
} from "@nova/language";
import { DiagnosticCodes } from "@nova/diagnostics";
import { ElementNode } from "@nova/project-model";
import { CancellationTokenSource, CancellationError } from "@nova/core";

// Helper to parse a component and return parsed result
function parseComponent(source: string, uri = "test.nv") {
  const tokens = new Tokenizer(source).tokenize();
  return new Parser(tokens, uri).parse();
}

// Deep structural equality helper for AST nodes (ignoring offset-dependent IDs)
function assertASTStructurallyEqual(a: ElementNode, b: ElementNode): void {
  expect(a.tag).toBe(b.tag);
  expect(a.attributes).toEqual(b.attributes);
  expect(a.styles).toEqual(b.styles);
  expect(a.children.length).toBe(b.children.length);

  for (let i = 0; i < a.children.length; i++) {
    const childA = a.children[i];
    const childB = b.children[i];
    if (typeof childA === "string" || typeof childB === "string") {
      expect(childA).toBe(childB);
    } else {
      assertASTStructurallyEqual(childA, childB);
    }
  }
}

describe("Milestone 1 Empirical Challenge Suite (@nova/language)", () => {
  // =========================================================================
  // 1. STRING ESCAPING & CORNER CASES (F-LANG-1, F-LANG-2)
  // =========================================================================
  describe("Adversarial String Escaping & Line Continuations", () => {
    it("handles complex combinations of double, single quotes, and backslashes idempotently", () => {
      const testCases = [
        `He said "Hello World" and 'quoted'`,
        `C:\\Users\\Default\\AppData\\Local\\Nova\\bin`,
        `Double\\\\Backslash\\\\And\\\\"Quotes\\\\"`,
        `Empty: "" and ''`,
        `Special chars: !@#$%^&*()_+-=[]{}|;:,.<>?/~\``,
        `Mixed: "Quotes" inside 'Single' and \\\\ escaped paths`,
      ];

      for (const rawStr of testCases) {
        const root: ElementNode = {
          id: "text-1",
          tag: "text",
          attributes: { content: rawStr },
          styles: {},
          children: [],
        };

        const compSrc1 = printNovaComponent("TestComp", root);
        const res1 = parseComponent(compSrc1);
        expect(res1.diagnostics.length).toBe(0);
        expect(res1.root?.attributes.content).toBe(rawStr);

        // Cycle 2
        const compSrc2 = printNovaComponent("TestComp", res1.root!);
        const res2 = parseComponent(compSrc2);
        expect(res2.diagnostics.length).toBe(0);
        expect(res2.root?.attributes.content).toBe(rawStr);

        // Multi-cycle string idempotency
        expect(compSrc2).toBe(compSrc1);

        // Cycle 3
        const compSrc3 = printNovaComponent("TestComp", res2.root!);
        expect(compSrc3).toBe(compSrc2);
      }
    });

    it("handles Unicode, emojis, and non-ASCII characters without corruption", () => {
      const unicodeStrings = [
        "こんにちは世界 (Japanese)",
        "مرحبا بالعالم (Arabic)",
        "Привет, мир (Russian)",
        "🚀🌟🔥💻🎉 (Multilingual emojis & astral plane characters)",
        "Café, façade, naïve, Schön, Øresund (Accented Latin)",
        "数学: ∀x ∈ ℝ, x² ≥ 0 ∧ ∑(1/n)",
      ];

      for (const text of unicodeStrings) {
        const source = `component UnicodeApp {\n  render {\n    text(content: "${escapeNovaString(text)}")\n  }\n}\n`;
        const res1 = parseComponent(source);
        expect(res1.diagnostics.length).toBe(0);
        expect(res1.root?.attributes.content).toBe(text);

        // Round trip
        const emitted = printNovaComponent("UnicodeApp", res1.root!);
        const res2 = parseComponent(emitted);
        expect(res2.diagnostics.length).toBe(0);
        expect(res2.root?.attributes.content).toBe(text);
      }
    });

    it("verifies CRLF, LF, and CR escaped line continuations collapse to empty strings", () => {
      const crlfSrc = `component App {\n  render {\n    text(content: "Hello\\\r\nWorld")\n  }\n}\n`;
      const lfSrc = `component App {\n  render {\n    text(content: "Hello\\\nWorld")\n  }\n}\n`;
      const mixedSrc = `component App {\n  render {\n    text(content: "Part1\\\r\nPart2\\\nPart3")\n  }\n}\n`;

      const crlfRes = parseComponent(crlfSrc);
      expect(crlfRes.diagnostics.length).toBe(0);
      expect(crlfRes.root?.attributes.content).toBe("HelloWorld");

      const lfRes = parseComponent(lfSrc);
      expect(lfRes.diagnostics.length).toBe(0);
      expect(lfRes.root?.attributes.content).toBe("HelloWorld");

      const mixedRes = parseComponent(mixedSrc);
      expect(mixedRes.diagnostics.length).toBe(0);
      expect(mixedRes.root?.attributes.content).toBe("Part1Part2Part3");
    });

    it("diagnoses unescaped raw newlines inside string literals as UNTERMINATED_STRING", () => {
      const unescapedCRLF = `component App {\n  render {\n    text(content: "broken\r\nstring")\n  }\n}\n`;
      const unescapedLF = `component App {\n  render {\n    text(content: "broken\nstring")\n  }\n}\n`;

      const crlfRes = parseComponent(unescapedCRLF);
      expect(crlfRes.diagnostics.some((d) => d.code === DiagnosticCodes.LANG_UNTERMINATED_STRING)).toBe(true);

      const lfRes = parseComponent(unescapedLF);
      expect(lfRes.diagnostics.some((d) => d.code === DiagnosticCodes.LANG_UNTERMINATED_STRING)).toBe(true);
    });

    it("handles trailing backslashes at end-of-file safely without infinite loops", () => {
      const trailingSlashSrc = `component App { render { text(content: "test\\`;
      const tokens = new Tokenizer(trailingSlashSrc).tokenize();
      const lastToken = tokens[tokens.length - 2]; // before EOF
      expect(lastToken.type).toBe("ERROR");
      expect(lastToken.error).toBe("UNTERMINATED_STRING");

      const res = new Parser(tokens, "trailing.nv").parse();
      expect(res.diagnostics.some((d) => d.code === DiagnosticCodes.LANG_UNTERMINATED_STRING)).toBe(true);
    });

    it("handles empty strings and strings of only quotes or backslashes", () => {
      const emptyStrSrc = `component App { render { view(a: "", b: '') {} } }`;
      const res = parseComponent(emptyStrSrc);
      expect(res.diagnostics.length).toBe(0);
      expect(res.root?.attributes.a).toBe("");
      expect(res.root?.attributes.b).toBe("");

      const printed = printNovaElement(res.root!);
      expect(printed).toContain('a: ""');
      expect(printed).toContain('b: ""');
    });
  });

  // =========================================================================
  // 2. NUMERIC & BOOLEAN ATTRIBUTE TYPES (F-LANG-3, F-LANG-4)
  // =========================================================================
  describe("Adversarial Numeric & Boolean Attribute Verification", () => {
    it("parses and serializes all varieties of numbers and booleans with exact types", () => {
      const numSrc = `component NumApp {
  render {
    view(
      intZero: 0,
      negZero: -0,
      positiveInt: 42,
      negativeInt: -100,
      positiveFloat: 3.14159,
      negativeFloat: -99.95,
      fractionNoZero: -.75,
      boolTrue: true,
      boolFalse: false,
      strNum: "100",
      strBool: "true",
      style_width: 100,
      style_top: -50,
      style_zIndex: -1,
      style_opacity: 0.85
    ) {}
  }
}`;
      const res = parseComponent(numSrc);
      expect(res.diagnostics.length).toBe(0);

      const attrs = res.root!.attributes;
      expect(typeof attrs.intZero).toBe("number");
      expect(attrs.intZero).toBe(0);

      expect(typeof attrs.positiveInt).toBe("number");
      expect(attrs.positiveInt).toBe(42);

      expect(typeof attrs.negativeInt).toBe("number");
      expect(attrs.negativeInt).toBe(-100);

      expect(typeof attrs.positiveFloat).toBe("number");
      expect(attrs.positiveFloat).toBe(3.14159);

      expect(typeof attrs.negativeFloat).toBe("number");
      expect(attrs.negativeFloat).toBe(-99.95);

      expect(typeof attrs.fractionNoZero).toBe("number");
      expect(attrs.fractionNoZero).toBe(-0.75);

      expect(typeof attrs.boolTrue).toBe("boolean");
      expect(attrs.boolTrue).toBe(true);

      expect(typeof attrs.boolFalse).toBe("boolean");
      expect(attrs.boolFalse).toBe(false);

      expect(typeof attrs.strNum).toBe("string");
      expect(attrs.strNum).toBe("100");

      expect(typeof attrs.strBool).toBe("string");
      expect(attrs.strBool).toBe("true");

      const styles = res.root!.styles;
      expect(styles.width).toBe(100);
      expect(styles.top).toBe(-50);
      expect(styles.zIndex).toBe(-1);
      expect(styles.opacity).toBe(0.85);

      // Multi-step round-trip serialization
      const emitted1 = printNovaComponent("NumApp", res.root!);
      const res2 = parseComponent(emitted1);
      expect(res2.diagnostics.length).toBe(0);
      expect(res2.root!.attributes.intZero).toBe(0);
      expect(res2.root!.attributes.negZero).toBe(0);
      expect(res2.root!.attributes.positiveInt).toBe(42);
      expect(res2.root!.attributes.negativeInt).toBe(-100);
      expect(res2.root!.attributes.positiveFloat).toBe(3.14159);
      expect(res2.root!.attributes.negativeFloat).toBe(-99.95);
      expect(res2.root!.attributes.fractionNoZero).toBe(-0.75);
      expect(res2.root!.attributes.boolTrue).toBe(true);
      expect(res2.root!.attributes.boolFalse).toBe(false);
      expect(res2.root!.attributes.strNum).toBe("100");
      expect(res2.root!.attributes.strBool).toBe("true");
      expect(res2.root!.styles).toEqual(res.root!.styles);

      const emitted2 = printNovaComponent("NumApp", res2.root!);
      expect(emitted2).toBe(emitted1);
    });

    it("verifies negative sign not followed by digit is treated as unexpected token", () => {
      const invalidNegSrc = `component App { render { view(val: -) {} } }`;
      const res = parseComponent(invalidNegSrc);
      expect(res.diagnostics.some((d) => d.code === DiagnosticCodes.LANG_UNEXPECTED_TOKEN)).toBe(true);
    });

    it("verifies minus in identifier names (kebab-case) is parsed as an identifier", () => {
      const kebabSrc = `component App { render { view(data-test-id: "test-node", aria-hidden: true) {} } }`;
      const res = parseComponent(kebabSrc);
      expect(res.diagnostics.length).toBe(0);
      expect(res.root!.attributes["data-test-id"]).toBe("test-node");
      expect(res.root!.attributes["aria-hidden"]).toBe(true);
    });
  });

  // =========================================================================
  // 3. BUTTON ELEMENT & CHILDREN SERIALIZATION (F-LANG-5)
  // =========================================================================
  describe("Button Element Hierarchy & Serialization", () => {
    it("serializes button with complex nested children (views, texts, images, custom buttons)", () => {
      const buttonComplexSrc = `component ButtonApp {
  render {
    button(id: "btn-main", class: "btn-cta") {
      view(class: "icon-wrapper") {
        image(src: "/icons/star.svg", alt: "Star")
      }
      text(content: "Click Me")
      button(id: "nested-btn", label: "SubAction") {
        text(content: "Nested Action")
      }
    }
  }
}`;
      const res1 = parseComponent(buttonComplexSrc);
      expect(res1.diagnostics.length).toBe(0);
      expect(res1.root?.tag).toBe("button");
      expect(res1.root?.children.length).toBe(3);

      const emitted1 = printNovaComponent("ButtonApp", res1.root!);
      expect(emitted1).toContain('button(id: "btn-main", class: "btn-cta") {');
      expect(emitted1).toContain('view(class: "icon-wrapper") {');
      expect(emitted1).toContain('image(src: "/icons/star.svg", alt: "Star")');
      expect(emitted1).toContain('text(content: "Click Me")');
      expect(emitted1).toContain('button(id: "nested-btn", label: "SubAction") {');

      // Round-trip 2
      const res2 = parseComponent(emitted1);
      expect(res2.diagnostics.length).toBe(0);
      assertASTStructurallyEqual(res1.root!, res2.root!);

      // Round-trip 3: string exactness
      const emitted2 = printNovaComponent("ButtonApp", res2.root!);
      expect(emitted2).toBe(emitted1);
    });

    it("serializes empty button as button(attrs) {} or button {}", () => {
      const emptyBtnSrc = `component EmptyBtnApp { render { button(class: "empty") {} } }`;
      const res = parseComponent(emptyBtnSrc);
      expect(res.diagnostics.length).toBe(0);

      const emitted = printNovaElement(res.root!);
      expect(emitted).toContain('button(class: "empty") {}');

      const reParsed = parseComponent(`component App { render {\n${emitted}\n} }`);
      expect(reParsed.diagnostics.length).toBe(0);
      expect(reParsed.root?.tag).toBe("button");
      expect(reParsed.root?.children.length).toBe(0);
    });
  });

  // =========================================================================
  // 4. DEEP STRUCTURES, LONG LISTS & SCALE (STRESS HARNESS)
  // =========================================================================
  describe("Scale & Stress Testing", () => {
    it("parses, prints, and round-trips a 50-level deeply nested element hierarchy", () => {
      const depth = 50;
      let nested = `text(content: "Bottom-Leaf")`;
      for (let i = depth - 1; i >= 0; i--) {
        nested = `view(level: ${i}) {\n${nested}\n}`;
      }
      const source = `component DeepApp {\n  render {\n${nested}\n  }\n}\n`;

      const t0 = performance.now();
      const res = parseComponent(source);
      const parseDuration = performance.now() - t0;

      expect(res.diagnostics.length).toBe(0);
      expect(res.root?.tag).toBe("view");
      expect(parseDuration).toBeLessThan(1000); // Must complete within 1 second

      // Traverse down to verify depth
      let curr = res.root;
      let count = 0;
      while (curr && curr.children && curr.children.length > 0) {
        count++;
        curr = curr.children[0] as ElementNode;
      }
      expect(count).toBe(depth);
      expect(curr?.tag).toBe("text");
      expect(curr?.attributes.content).toBe("Bottom-Leaf");

      // Verify print and reparse round-trip
      const printed = printNovaComponent("DeepApp", res.root!);
      const res2 = parseComponent(printed);
      expect(res2.diagnostics.length).toBe(0);
      assertASTStructurallyEqual(res.root!, res2.root!);
    });

    it("handles an element with 500 distinct attributes and styles without performance degradation", () => {
      const attrCount = 500;
      const attrParts: string[] = [];
      for (let i = 0; i < attrCount; i++) {
        if (i % 3 === 0) {
          attrParts.push(`attr_${i}: ${i}`);
        } else if (i % 3 === 1) {
          attrParts.push(`style_prop_${i}: -${i}.5`);
        } else {
          attrParts.push(`flag_${i}: ${i % 2 === 0}`);
        }
      }

      const source = `component WideApp {\n  render {\n    view(${attrParts.join(", ")}) {}\n  }\n}\n`;

      const t0 = performance.now();
      const res = parseComponent(source);
      const parseDuration = performance.now() - t0;

      expect(res.diagnostics.length).toBe(0);
      expect(parseDuration).toBeLessThan(1000);

      // Verify serialization round-trip
      const emitted = printNovaComponent("WideApp", res.root!);
      const res2 = parseComponent(emitted);
      expect(res2.diagnostics.length).toBe(0);
      expect(res2.root?.attributes).toEqual(res.root?.attributes);
      expect(res2.root?.styles).toEqual(res.root?.styles);
    });

    it("handles a container with 200 sibling children smoothly", () => {
      const childCount = 200;
      const childrenLines: string[] = [];
      for (let i = 0; i < childCount; i++) {
        childrenLines.push(`      text(id: "t-${i}", content: "Item ${i}")`);
      }
      const source = `component ListApp {\n  render {\n    view(count: ${childCount}) {\n${childrenLines.join("\n")}\n    }\n  }\n}\n`;

      const res = parseComponent(source);
      expect(res.diagnostics.length).toBe(0);
      expect(res.root?.children.length).toBe(childCount);

      const emitted = printNovaComponent("ListApp", res.root!);
      const res2 = parseComponent(emitted);
      expect(res2.diagnostics.length).toBe(0);
      expect(res2.root?.children.length).toBe(childCount);
    });
  });

  // =========================================================================
  // 5. PROPERTY-BASED RANDOM AST ROUND-TRIP FUZZER
  // =========================================================================
  describe("Property-Based Randomized AST Round-Trip Fuzzer", () => {
    function generateRandomAST(depth: number, maxDepth: number): ElementNode {
      const isLeaf = depth >= maxDepth;
      const tags = isLeaf ? ["text", "image"] : ["view", "button", "CardComponent"];
      const tag = tags[Math.floor(Math.random() * tags.length)];

      const attributes: Record<string, string | number | boolean> = {};
      const styles: Record<string, string | number> = {};

      // 1-3 random attributes
      const numAttrs = Math.floor(Math.random() * 3) + 1;
      for (let i = 0; i < numAttrs; i++) {
        const key = `prop_${depth}_${i}`;
        const typeChoice = Math.random();
        if (typeChoice < 0.3) {
          attributes[key] = (Math.random() - 0.5) * 200; // numbers (pos and neg)
        } else if (typeChoice < 0.6) {
          attributes[key] = Math.random() > 0.5; // boolean
        } else {
          attributes[key] = `val_"quoted"_\\\\_${i}`; // complex escaped string
        }
      }

      // Optional style
      if (Math.random() > 0.5) {
        styles[`margin_${depth}`] = Math.floor(Math.random() * 50) - 25;
      }

      const children: ElementNode[] = [];
      if (!isLeaf && ["view", "button", "CardComponent"].includes(tag)) {
        const numChildren = Math.floor(Math.random() * 3) + 1;
        for (let c = 0; c < numChildren; c++) {
          children.push(generateRandomAST(depth + 1, maxDepth));
        }
      }

      return {
        id: `${tag}-${depth}-${Math.floor(Math.random() * 10000)}`,
        tag,
        attributes,
        styles,
        children,
      };
    }

    it("fuzzes 100 randomly generated ASTs across 3 round-trip cycles with strict idempotency", () => {
      const iterations = 100;
      for (let i = 0; i < iterations; i++) {
        const ast = generateRandomAST(0, 4);
        const compName = `FuzzComp${i}`;

        // Cycle 1: Serialize
        const s1 = printNovaComponent(compName, ast);
        const res1 = parseComponent(s1);
        expect(res1.diagnostics.length).toBe(0);
        expect(res1.root).toBeDefined();

        // Cycle 2: Serialize parsed AST
        const s2 = printNovaComponent(compName, res1.root!);
        const res2 = parseComponent(s2);
        expect(res2.diagnostics.length).toBe(0);

        // Cycle 3: Strict string idempotency (s2 === s3)
        const s3 = printNovaComponent(compName, res2.root!);
        expect(s3).toBe(s2);

        // AST structural consistency check
        assertASTStructurallyEqual(res1.root!, res2.root!);
      }
    });
  });

  // =========================================================================
  // 6. ERROR RECOVERY, DIAGNOSTIC CASCAFE & BOUNDS (F-LANG-6)
  // =========================================================================
  describe("Error Recovery & Diagnostic Bounds", () => {
    it("reports exactly 1 diagnostic for unexpected characters without duplicate lexical reporting", () => {
      const src1 = `@ component App { render { view {} } }`;
      const res1 = parseComponent(src1);
      expect(res1.diagnostics.length).toBe(1);
      expect(res1.diagnostics[0].code).toBe(DiagnosticCodes.LANG_UNEXPECTED_TOKEN);

      const src2 = `component App { $#% render { view {} } }`;
      const res2 = parseComponent(src2);
      // Exactly 3 error tokens for 3 illegal characters
      expect(res2.diagnostics.length).toBe(3);
      for (const d of res2.diagnostics) {
        expect(d.code).toBe(DiagnosticCodes.LANG_UNEXPECTED_TOKEN);
      }
    });

    it("safely recovers from malformed attribute missing colon or comma", () => {
      const malformedAttrSrc = `component App {
  render {
    view(title "missing colon", count: 42 next: "missing comma") {
      text(content: "Recovered")
    }
  }
}`;
      const res = parseComponent(malformedAttrSrc);
      expect(res.diagnostics.length).toBeGreaterThan(0);
      expect(res.diagnostics.some((d) => d.code === DiagnosticCodes.LANG_MISSING_DELIMITER)).toBe(true);

      // Verify parser recovered and still parsed the child node!
      expect(res.root).toBeDefined();
      expect(res.root?.children.length).toBe(1);
      expect((res.root?.children[0] as ElementNode).tag).toBe("text");
    });

    it("rejects raw 'style' attribute with explicit diagnostic code", () => {
      const rawStyleSrc = `component App { render { view(style: "color: red;") {} } }`;
      const res = parseComponent(rawStyleSrc);
      expect(res.diagnostics.some((d) => d.code === DiagnosticCodes.LANG_INVALID_PROPERTY_VALUE)).toBe(true);
    });

    it("flags duplicate attributes on the same element", () => {
      const dupAttrSrc = `component App { render { view(title: "First", title: "Second") {} } }`;
      const res = parseComponent(dupAttrSrc);
      expect(res.diagnostics.some((d) => d.title === "Duplicate attribute")).toBe(true);
    });

    it("recovers from missing component declaration or missing render block", () => {
      const noCompSrc = `render { view {} }`;
      const noCompRes = parseComponent(noCompSrc);
      expect(noCompRes.diagnostics.some((d) => d.title === "Missing component declaration")).toBe(true);

      const noRenderSrc = `component App { view {} }`;
      const noRenderRes = parseComponent(noRenderSrc);
      expect(noRenderRes.diagnostics.some((d) => d.code === DiagnosticCodes.LANG_MALFORMED_BLOCK)).toBe(true);
    });
  });

  // =========================================================================
  // 7. CANCELLATION TOKEN COOPERATIVE INTERACTION
  // =========================================================================
  describe("Cooperative Cancellation Integration", () => {
    it("Tokenizer throws CancellationError immediately if token is pre-cancelled", () => {
      const cts = new CancellationTokenSource();
      cts.cancel();

      const tokenizer = new Tokenizer(`component App { render { view {} } }`);
      expect(() => tokenizer.tokenize(cts.token)).toThrow(CancellationError);
    });

    it("Parser throws CancellationError immediately if token is pre-cancelled", () => {
      const cts = new CancellationTokenSource();
      cts.cancel();

      const tokens = new Tokenizer(`component App { render { view {} } }`).tokenize();
      const parser = new Parser(tokens, "App.nv");
      expect(() => parser.parse(cts.token)).toThrow(CancellationError);
    });
  });
});
