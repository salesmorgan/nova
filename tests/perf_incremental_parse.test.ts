import { describe, it, expect } from "vitest";
import { Tokenizer, Parser, incrementalTokenize } from "@nova/language";

function cold(src: string) {
  return new Tokenizer(src).tokenize();
}

const BASE = `// Nova app
component App(count: 0) {
  state count = 1
  render {
    view(class: "app", padding: "4px") {
      heading(content: "Hello {count}")
      text "static text"
      button(label: "Go", onClick: "count += 1") {}
      image(src: "/a.png", alt: "logo")
      if (count > 2) {
        text(content: "big")
      }
    }
  }
}
`;

describe("GAP-PERF-02 incremental tokenization", () => {
  it("returns previous tokens verbatim when the source is unchanged", () => {
    const prev = cold(BASE);
    const res = incrementalTokenize(BASE, prev, BASE);
    expect(res.strategy).toBe("unchanged");
    expect(res.tokens).toBe(prev);
  });

  it("retokenizes only the changed region and matches a cold tokenize", () => {
    const prev = cold(BASE);
    const next = BASE.replace('class: "app"', 'class: "app-wide"');
    const res = incrementalTokenize(BASE, prev, next);
    expect(res.strategy).toBe("incremental");
    expect(res.retokenizedChars).toBeLessThan(next.length);
    expect(res.tokens).toEqual(cold(next));
  });

  it("matches a cold tokenize for edits inside string literals", () => {
    const prev = cold(BASE);
    const next = BASE.replace('"static text"', '"static text with \\"quote\\""');
    const res = incrementalTokenize(BASE, prev, next);
    expect(res.tokens).toEqual(cold(next));
  });

  it("matches a cold tokenize for insertions, deletions and multiline edits", () => {
    const prev = cold(BASE);
    const variants = [
      BASE.replace("component App", "component AppRoot"),
      BASE.replace("  state count = 1\n", ""),
      BASE.replace('text "static text"', 'text "static text"\n      text "another"'),
      BASE.replace("render {", "render {\n    // added comment"),
      BASE.replace("if (count > 2)", "if (count >= 2 && count !== 5)"),
      BASE.slice(0, BASE.length - 3),
      "  " + BASE,
    ];
    for (const next of variants) {
      expect(incrementalTokenize(BASE, prev, next).tokens).toEqual(cold(next));
    }
  });

  it("stays identical to a cold tokenize across a random chain of edits", () => {
    let s = BASE;
    let tokens = cold(s);
    let incrementalCount = 0;
    const rand = (() => {
      let seed = 12345;
      return () => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed / 0x7fffffff;
      };
    })();
    const chars = ` abcdefg(){}":,=<>!.,;\n\t0123456789/-*`;
    for (let i = 0; i < 400; i++) {
      const pos = Math.floor(rand() * (s.length + 1));
      const op = rand();
      let next: string;
      if (op < 0.4) {
        next = s.slice(0, pos) + chars[Math.floor(rand() * chars.length)] + s.slice(pos);
      } else if (op < 0.7 && s.length > 0) {
        const len = 1 + Math.floor(rand() * 5);
        next = s.slice(0, pos) + s.slice(Math.min(pos + len, s.length));
      } else {
        const insert = `x${i}`;
        next = s.slice(0, pos) + insert + s.slice(pos);
      }
      const res = incrementalTokenize(s, tokens, next);
      if (res.strategy === "incremental") incrementalCount++;
      expect(res.tokens).toEqual(cold(next));
      s = next;
      tokens = res.tokens;
    }
    expect(incrementalCount).toBeGreaterThan(0);
  });

  it("keeps parser output identical (offsets preserved) via incremental tokens", () => {
    const prev = cold(BASE);
    const next = BASE.replace('heading(content: "Hello {count}")', 'heading(content: "Hi {count}!")');
    const inc = incrementalTokenize(BASE, prev, next).tokens;
    const coldTokens = cold(next);
    const a = new Parser(inc, "t.nv", 1, 1).parse();
    const b = new Parser(coldTokens, "t.nv", 1, 1).parse();
    expect(a.diagnostics).toEqual(b.diagnostics);
    expect(JSON.stringify(a.root)).toBe(JSON.stringify(b.root));
    expect(a.componentName).toBe(b.componentName);
  });
});
