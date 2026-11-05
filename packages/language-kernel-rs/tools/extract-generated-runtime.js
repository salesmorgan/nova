// Extracts the @nova/web-engine document runtime literals with template
// escape semantics applied (\` -> `, \\ -> \, \/ -> /, \u00a0 -> nbsp, ...)
// while keeping `${...}` interpolations as raw text, then regenerates
// packages/language-kernel-rs/src/generated_runtime.rs.
// Also computes the TS `canonicalEmbeddedFnSource(validateNovaValue)` string
// (esbuild minify of the self-contained function in project-model/contracts.ts).
const fs = require("fs");
const path = require("path");

const ROOT = "C:/Users/sudha/Downloads/my own techstack";
const TS = path.resolve(ROOT, "packages/web-engine/src/index.ts");
const OUT = path.resolve(ROOT, "packages/language-kernel-rs/src/generated_runtime.rs");
const src = fs.readFileSync(TS, "utf8");

// esbuild lives inside the workspace deps (pnpm layout).
let esbuild;
try {
  esbuild = require(require.resolve("esbuild", { paths: [path.join(ROOT, "packages/web-engine")] }));
} catch {
  esbuild = require("esbuild");
}

// `canonicalEmbeddedFnSource`: strip TS types, then minify (loader js,
// target es2020) exactly like the TS helper does on `fn.toString()`.
function canonicalFnSource(functionName) {
  const contracts = fs.readFileSync(path.resolve(ROOT, "packages/project-model/src/contracts.ts"), "utf8");
  const at = contracts.indexOf("export function " + functionName + "(");
  if (at < 0) throw new Error("function not found: " + functionName);
  const open = contracts.indexOf("{", at);
  let depth = 0;
  let end = open;
  for (let i = open; i < contracts.length; i++) {
    const c = contracts[i];
    if (c === "{" || c === "(" || c === "[") depth++;
    else if (c === "}" || c === ")" || c === "]") {
      depth--;
      if (depth === 0) { end = i; break; }
    }
  }
  let ts = contracts.slice(at, end + 1).replace(/^export /, "");
  // Replicate the TS runtime's canonicalEmbeddedFnSource pipeline: the fn
  // arrives type-stripped (vite/oxc keeps `undefined` spelled out), then is
  // minified with loader "js". esbuild's own TS loader rewrites
  // `undefined` to `void 0`, which changes the minifier's identifier
  // assignment — so strip types with esbuild at target esnext, restore
  // `void 0` -> `undefined`, then minify in a second pass. The trailing
  // newline transformSync emits is embedded by the TS runtime verbatim.
  const stripped = esbuild.transformSync(ts, { loader: "ts", target: "esnext" }).code.replace(/void 0/g, "undefined");
  return esbuild.transformSync(stripped, { loader: "js", minify: true, target: "es2020" }).code;
}

function findLiteralRawSlice(anchorText, fromIndex) {
  const anchor = src.indexOf(anchorText, fromIndex);
  if (anchor < 0) throw new Error("anchor not found: " + anchorText);
  const open = src.indexOf("`", anchor);
  let i = open + 1;
  while (i < src.length) {
    if (src[i] === "\\") { i += 2; continue; }
    if (src[i] === "`") break;
    i += 1;
  }
  if (i >= src.length) throw new Error("no close for: " + anchorText);
  return { slice: src.slice(open + 1, i), nextFrom: i + 1 };
}

function cooked(slice) {
  let out = "";
  for (let i = 0; i < slice.length; i++) {
    const c = slice[i];
    if (c !== "\\") { out += c; continue; }
    const n = slice[i + 1];
    if (n === undefined) { out += c; break; }
    switch (n) {
      case "n": out += "\n"; i++; break;
      case "t": out += "\t"; i++; break;
      case "r": out += "\r"; i++; break;
      case "b": out += "\b"; i++; break;
      case "f": out += "\f"; i++; break;
      case "v": out += "\v"; i++; break;
      case "0": out += "\0"; i++; break;
      case "`": out += "`"; i++; break;
      case "$": out += "$"; i++; break;
      case "\\": out += "\\"; i++; break;
      case "/": out += "/"; i++; break;
      case "x": {
        const hex = slice.slice(i + 2, i + 4);
        out += String.fromCharCode(parseInt(hex, 16) || 0);
        i += 3;
        break;
      }
      case "u": {
        if (slice[i + 2] === "{") {
          const end = slice.indexOf("}", i + 2);
          const hex = slice.slice(i + 3, end);
          out += String.fromCodePoint(parseInt(hex, 16) || 0);
          i = end;
        } else {
          const hex = slice.slice(i + 2, i + 6);
          const code = parseInt(hex, 16);
          out += isNaN(code) ? "u" + hex : String.fromCharCode(code);
          i += 5;
        }
        break;
      }
      default: out += n; i++;
    }
  }
  return out;
}

const specs = [
  ["const dialogRuntime = bodyHtml.indexOf('data-nova-component=\"dialog\"') >= 0", "DIALOG_RUNTIME_SCRIPT"],
  ["const liveReloadScript = options.enableLiveReload", "LIVE_RELOAD_SCRIPT"],
  ["const studioBridgeScript = options.enableStudioBridge", "STUDIO_BRIDGE_SCRIPT"],
  ["const islandsRuntimeScript = bodyHtml.indexOf(\"data-nova-widget-src\") >= 0", "ISLANDS_RUNTIME_SCRIPT"],
  ["const reactivityScript = hasReactivity", "REACTIVITY_RUNTIME_BODY"],
  ["const actionDispatcherScript = `", "ACTION_DISPATCHER_SCRIPT"],
  ["export const FLAG_RUNTIME_SCRIPT = `", "FLAG_RUNTIME_SCRIPT"],
  ["export const ANALYTICS_RUNTIME_SCRIPT = `", "ANALYTICS_RUNTIME_SCRIPT"],
  ["export const REPLAY_RUNTIME_SCRIPT = `", "REPLAY_RUNTIME_SCRIPT"],
  ["export const AUTH_RUNTIME_SCRIPT = `", "AUTH_RUNTIME_SCRIPT"],
];

const parts = [
  "//! Generated from `@nova/web-engine` `src/index.ts` by the cooked-literal",
  "//! extractor: the TS template literals the document shell emits with",
  "//! template escape semantics applied (\\` -> backtick, \\${ -> ${, plus",
  "//! \\\\, \\/, \\u00a0, ...) and `${...}` kept as raw text. Do not edit by",
  "//! hand; the differential document test (`tests/kernel_serve.test.ts`)",
  "//! fails if the TS source drifts away.",
  "",
];
let from = 0;
for (const [anchor, name] of specs) {
  const { slice, nextFrom } = findLiteralRawSlice(anchor, from);
  from = nextFrom;
  const text = cooked(slice);
  let raw = null;
  for (let depth = 2; depth <= 64; depth++) {
    const d = "#".repeat(depth);
    if (!text.includes('"' + d)) { raw = "r" + d + '"' + text + '"' + d; break; }
  }
  if (raw === null) throw new Error(name + ": no raw-string level fits");
  parts.push(`pub const ${name}: &str = ${raw};`);
  parts.push("");
  console.log(name, "lines", text.split("\n").length);
}
const validateSource = canonicalFnSource("validateNovaValue");
let validateRaw = null;
for (let depth = 2; depth <= 64; depth++) {
  const d = "#".repeat(depth);
  if (!validateSource.includes('"' + d)) { validateRaw = "r" + d + '"' + validateSource + '"' + d; break; }
}
if (validateRaw === null) throw new Error("NOVA_VALIDATE_FN_SOURCE: no raw level");
parts.push(`pub const NOVA_VALIDATE_FN_SOURCE: &str = ${validateRaw};`);
parts.push("");
console.log("NOVA_VALIDATE_FN_SOURCE chars", validateSource.length);
fs.writeFileSync(OUT, parts.join("\n"), "utf8");
console.log("WROTE", OUT);
