import assert from "node:assert";
import { performance } from "node:perf_hooks";
import {
  Tokenizer,
  Parser,
  printNovaElement,
  printNovaComponent,
  unescapeNovaString,
  escapeNovaString,
} from "../packages/language/dist/index.js";
import { DiagnosticCodes } from "../packages/diagnostics/dist/index.js";

console.log("=================================================================");
console.log(" EMPIRICAL CHALLENGER: MILESTONE 1 DEEP ADVERSARIAL STRESS HARNESS");
console.log("=================================================================\n");

let totalTests = 0;
let passedTests = 0;

function runTest(name, fn) {
  totalTests++;
  process.stdout.write(`[Test ${totalTests}] ${name} ... `);
  const t0 = performance.now();
  try {
    fn();
    const duration = (performance.now() - t0).toFixed(2);
    console.log(`PASS (${duration}ms)`);
    passedTests++;
  } catch (err) {
    console.log(`FAIL!`);
    console.error(err);
    process.exitCode = 1;
  }
}

// --------------------------------------------------------------------------
// 1. 1,000 ITERATION PROPERTY-BASED AST ROUND-TRIP FUZZER
// --------------------------------------------------------------------------
runTest("1,000 randomized AST trees multi-step round-trip idempotency", () => {
  const tags = ["view", "button", "Card", "Header", "Sidebar"];
  const leafTags = ["text", "image"];

  function genNode(depth, maxDepth) {
    const isLeaf = depth >= maxDepth;
    const tag = isLeaf ? leafTags[Math.floor(Math.random() * leafTags.length)] : tags[Math.floor(Math.random() * tags.length)];

    const attributes = {};
    const styles = {};

    const attrCount = Math.floor(Math.random() * 4);
    for (let i = 0; i < attrCount; i++) {
      const k = `attr_${i}`;
      const pick = Math.random();
      if (pick < 0.25) {
        attributes[k] = (Math.random() - 0.5) * 1000;
      } else if (pick < 0.5) {
        attributes[k] = Math.random() > 0.5;
      } else if (pick < 0.75) {
        attributes[k] = `str_"escaped"_\\\\_${i}`;
      } else {
        attributes[k] = `utf_こんにちは_🚀_${i}`;
      }
    }

    if (Math.random() > 0.5) {
      styles["offset"] = (Math.random() - 0.5) * 100;
      styles["color"] = "#ff00aa";
    }

    const children = [];
    if (!isLeaf && !leafTags.includes(tag)) {
      const childCount = Math.floor(Math.random() * 3);
      for (let c = 0; c < childCount; c++) {
        children.push(genNode(depth + 1, maxDepth));
      }
    }

    return {
      id: `${tag}-${depth}-${Math.floor(Math.random() * 100000)}`,
      tag,
      attributes,
      styles,
      children,
    };
  }

  for (let iter = 0; iter < 1000; iter++) {
    const root = genNode(0, 3);
    const compName = `Comp${iter}`;

    // Cycle 1: Serialize
    const s1 = printNovaComponent(compName, root);
    const p1 = new Parser(new Tokenizer(s1).tokenize(), "fuzz.nova").parse();
    assert.strictEqual(p1.diagnostics.length, 0, `Diagnostics on cycle 1 (iter ${iter})`);
    assert.ok(p1.root, `Root defined on cycle 1 (iter ${iter})`);

    // Cycle 2: Serialize parsed
    const s2 = printNovaComponent(compName, p1.root);
    const p2 = new Parser(new Tokenizer(s2).tokenize(), "fuzz.nova").parse();
    assert.strictEqual(p2.diagnostics.length, 0, `Diagnostics on cycle 2 (iter ${iter})`);

    // Cycle 3: Serialize again -> Strict string idempotency
    const s3 = printNovaComponent(compName, p2.root);
    assert.strictEqual(s3, s2, `Cycle 2 and 3 string equality (iter ${iter})`);

    // Cycle 4: Serialize again -> Confirmed stable
    const p3 = new Parser(new Tokenizer(s3).tokenize(), "fuzz.nova").parse();
    const s4 = printNovaComponent(compName, p3.root);
    assert.strictEqual(s4, s3, `Cycle 3 and 4 string equality (iter ${iter})`);
  }
});

// --------------------------------------------------------------------------
// 2. PATHOLOGICAL STRING LITERAL FUZZER
// --------------------------------------------------------------------------
runTest("Pathological string literals with chaotic escapes, newlines, and quotes", () => {
  const alphabet = ['\\', '"', "'", '\n', '\r', '\t', 'a', '1', ' ', '🚀', '한', '/'];

  for (let i = 0; i < 500; i++) {
    const len = Math.floor(Math.random() * 30);
    let str = "";
    for (let c = 0; c < len; c++) {
      str += alphabet[Math.floor(Math.random() * alphabet.length)];
    }

    const root = {
      id: "text-root",
      tag: "text",
      attributes: { content: str },
      styles: {},
      children: [],
    };

    const s1 = printNovaComponent("PathoApp", root);
    const p1 = new Parser(new Tokenizer(s1).tokenize(), "patho.nova").parse();
    assert.strictEqual(p1.diagnostics.length, 0, `Failed to parse escaped string: ${JSON.stringify(str)}`);
    assert.strictEqual(p1.root.attributes.content, str, `Content mismatch on: ${JSON.stringify(str)}`);

    const s2 = printNovaComponent("PathoApp", p1.root);
    assert.strictEqual(s2, s1, `String idempotency failed on: ${JSON.stringify(str)}`);
  }
});

// --------------------------------------------------------------------------
// 3. ADVERSARIAL RANDOM FUZZ PARSER (CRASH-RESISTANCE & BOUNDED RECOVERY)
// --------------------------------------------------------------------------
runTest("Adversarial random character fuzzing: zero crashes, finite execution, bounded diagnostics", () => {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789{}():,\"'-_@#$%^&*!~`+=<>?/ \t\r\n\\";

  for (let i = 0; i < 200; i++) {
    const len = Math.floor(Math.random() * 100) + 5;
    let junk = "";
    for (let c = 0; c < len; c++) {
      junk += chars[Math.floor(Math.random() * chars.length)];
    }

    // Must never throw unhandled exception or enter infinite loop
    const tokens = new Tokenizer(junk).tokenize();
    assert.ok(tokens.length > 0);
    const result = new Parser(tokens, "junk.nova").parse();
    assert.ok(result.diagnostics.length >= 0);
    assert.ok(result.diagnostics.length <= tokens.length + 5, "Diagnostics count is strictly bounded");
  }
});

// --------------------------------------------------------------------------
// 4. EXTREME SCALE: 80 LEVELS DEEP HIERARCHY
// --------------------------------------------------------------------------
runTest("Extreme scale: 80 levels deep element tree parse & print", () => {
  const depth = 80;
  let tree = `text(content: "DeepLeaf")`;
  for (let i = depth - 1; i >= 0; i--) {
    tree = `view(d: ${i}) {\n${tree}\n}`;
  }
  const src = `component Deep80 {\n  render {\n${tree}\n  }\n}\n`;

  const parsed = new Parser(new Tokenizer(src).tokenize(), "deep80.nova").parse();
  assert.strictEqual(parsed.diagnostics.length, 0);

  const emitted = printNovaComponent("Deep80", parsed.root);
  const reParsed = new Parser(new Tokenizer(emitted).tokenize(), "deep80.nova").parse();
  assert.strictEqual(reParsed.diagnostics.length, 0);
});

// --------------------------------------------------------------------------
// 5. EXTREME SCALE: 1,000 ATTRIBUTES ON SINGLE ELEMENT
// --------------------------------------------------------------------------
runTest("Extreme scale: 1,000 attributes on single element", () => {
  const count = 1000;
  const parts = [];
  for (let i = 0; i < count; i++) {
    parts.push(`k_${i}: -${i}`);
  }
  const src = `component MassiveAttr {\n  render {\n    view(${parts.join(", ")}) {}\n  }\n}\n`;

  const parsed = new Parser(new Tokenizer(src).tokenize(), "attr1000.nova").parse();
  assert.strictEqual(parsed.diagnostics.length, 0);
  assert.strictEqual(Object.keys(parsed.root.attributes).length, count);

  const emitted = printNovaComponent("MassiveAttr", parsed.root);
  const reParsed = new Parser(new Tokenizer(emitted).tokenize(), "attr1000.nova").parse();
  assert.strictEqual(reParsed.diagnostics.length, 0);
  assert.strictEqual(Object.keys(reParsed.root.attributes).length, count);
});

// --------------------------------------------------------------------------
// 6. BUTTON HIERARCHY PRESERVATION UNDER MULTI-LAYER NESTING
// --------------------------------------------------------------------------
runTest("Button hierarchy preservation with heterogeneous child nodes", () => {
  const src = `component ButtonStress {
  render {
    button(id: "btn-0") {
      view(class: "v-1") {
        button(id: "btn-1") {
          text(content: "Inner Button Text")
          image(src: "/btn-icon.png")
        }
      }
      text(content: "Sibling Text")
    }
  }
}`;
  const parsed = new Parser(new Tokenizer(src).tokenize(), "btn.nova").parse();
  assert.strictEqual(parsed.diagnostics.length, 0);
  assert.strictEqual(parsed.root.tag, "button");
  assert.strictEqual(parsed.root.children.length, 2);

  // Cycle 1..5
  let currentSrc = printNovaComponent("ButtonStress", parsed.root);
  for (let c = 1; c <= 5; c++) {
    const res = new Parser(new Tokenizer(currentSrc).tokenize(), "btn.nova").parse();
    assert.strictEqual(res.diagnostics.length, 0, `Diagnostics in button cycle ${c}`);
    assert.strictEqual(res.root.tag, "button");
    assert.strictEqual(res.root.children.length, 2);
    const nextSrc = printNovaComponent("ButtonStress", res.root);
    assert.strictEqual(nextSrc, currentSrc, `String stability in button cycle ${c}`);
    currentSrc = nextSrc;
  }
});

console.log("\n=================================================================");
console.log(` SUMMARY: ${passedTests} / ${totalTests} TESTS PASSED CLEANLY!`);
console.log("=================================================================\n");
