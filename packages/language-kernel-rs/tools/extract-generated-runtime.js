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
  ["const mediaRuntimeScript = `", "MEDIA_RUNTIME_SCRIPT"],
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

// ---------------------------------------------------------------------------
// The Studio shell (`renderStudioHtml`, web-engine ~11072): a ~268k template.
// Its TS is transformed with esbuild and evaluated in this script with every
// static dependency (escapeHtml, jsStringLiteral, NOVA_THEME_PRESETS,
// PERFORMANCE_LIMITS) bound, so the `${...}` slot map is reproduced exactly
// without enumerating it by hand. The runtime inputs arrive as probe values
// whose three escaping forms (HTML-escaped / JS-literal / raw) are all
// distinct strings; the produced page is turned into a template by replacing
// each known form with a U+0001-classified marker the Rust composer later
// fills:
//   \u0001APPHTML\u0001  -> escapeHtml(appName)
//   \u0001APPJS\u0001    -> JSON.stringify(appName)   (script contexts)
//   \u0001APPRAW\u0001   -> appName                    (plain flows)
//   \u0001ENTRYHTML\u0001 -> escapeHtml(entryFile)
//   \u0001ENTRYJS\u0001   -> jsStringLiteral(entryFile)
//   \u0001ENTRYRAW\u0001  -> entryFile
// ---------------------------------------------------------------------------

function sliceTsFunction(fileText, anchor) {
  const at = fileText.indexOf(anchor);
  if (at < 0) throw new Error("anchor not found: " + anchor);
  const open = fileText.indexOf("{", at);
  let depth = 0;
  let end = open;
  for (let i = open; i < fileText.length; i++) {
    const c = fileText[i];
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) { end = i; break; }
    }
  }
  return fileText.slice(at, end + 1);
}

// The function-slice scanner must be template-literal aware: inside a
// backtick template only escaped braces count; `${...}` opens expression
// code whose braces are tracked until it closes back into the template.
function sliceFunctionBalanced(fileText, anchor) {
  const at = fileText.indexOf(anchor);
  if (at < 0) throw new Error("anchor not found: " + anchor);
  const open = fileText.indexOf("{", at);
  const CODE = 0, TEMPLATE = 1, TEMPLATE_EXPR = 2;
  let mode = CODE;
  let depth = 0;
  let exprDepth = 0;
  let end = -1;
  let i = open;
  while (i < fileText.length && end < 0) {
    const c = fileText[i];
    if (mode === TEMPLATE) {
      if (c === "\\") { i += 2; continue; }
      if (c === "`") { mode = CODE; i++; continue; }
      if (c === "$" && fileText[i + 1] === "{") { mode = TEMPLATE_EXPR; exprDepth = 0; i += 2; continue; }
      i++;
      continue;
    }
    if (mode === TEMPLATE_EXPR) {
      if (c === "\\") { i += 2; continue; }
      if (c === "`") { mode = TEMPLATE; i++; continue; }
      if (c === "{") { exprDepth++; i++; continue; }
      if (c === "}") {
        if (exprDepth > 0) { exprDepth--; i++; continue; }
        mode = TEMPLATE; i++; continue;
      }
      i++;
      continue;
    }
    if (c === "/") {
      const n = fileText[i + 1];
      if (n === "/") { i = fileText.indexOf("\n", i); if (i < 0) break; continue; }
      if (n === "*") { i = fileText.indexOf("*/", i); if (i < 0) break; i += 2; continue; }
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      i++;
      while (i < fileText.length && fileText[i] !== c) { if (fileText[i] === "\\") i++; i++; }
      i++;
      continue;
    }
    if (c === "`") { mode = TEMPLATE; i++; continue; }
    if (c === "{") { depth++; i++; continue; }
    if (c === "}") {
      depth--;
      if (depth === 0) { end = i; break; }
      i++;
      continue;
    }
    i++;
  }
  if (end < open) throw new Error("unbalanced function slice: " + anchor);
  return fileText.slice(at, end + 1);
}


function tsToJs(tsCode) {
  return esbuild.transformSync(tsCode, { loader: "ts", target: "esnext" }).code;
}

function sliceArrayLiteral(fileText, anchor) {
  const at = fileText.indexOf(anchor);
  if (at < 0) throw new Error("array anchor not found: " + anchor);
  // The anchor may carry a type annotation (`NovaThemePreset[]`), so the real
  // literal starts at the first `[` that follows the initializer - either the
  // bare `[` of an array literal or the `Object.freeze([` wrapper.
  const freeze = fileText.indexOf("Object.freeze(", at);
  const open = fileText.indexOf("[", freeze >= 0 ? freeze : at);
  let depth = 0;
  let end = open;
  for (let i = open; i < fileText.length; i++) {
    const c = fileText[i];
    if (c === "[") depth++;
    else if (c === "]") {
      depth--;
      if (depth === 0) { end = i; break; }
    }
  }
  return fileText.slice(open, end + 1);
}

const themePresetsSrc = fs.readFileSync(path.resolve(ROOT, "packages/project-model/src/theme-presets.ts"), "utf8");
const NOVA_THEME_PRESETS = new Function("return " + sliceArrayLiteral(themePresetsSrc, "export const NOVA_THEME_PRESETS"))();
const PERFORMANCE_LIMITS = { devServerRssBudgetMb: 100, studioMeterWarnMb: 80 };

const escapeHtmlJs = tsToJs(sliceTsFunction(src, "export function escapeHtml(").replace(/^export /, ""));
const jsStringLiteralJs = tsToJs(sliceTsFunction(src, "export function jsStringLiteral(").replace(/^export /, ""));
const editDeps = src.slice(src.indexOf("const HTML_ESCAPE_TEST"), src.indexOf("};", src.indexOf("const HTML_ESCAPE_MAP")) + 2);
// `const` decls fail Function bodies; demote them.
const escapeDepsJs = tsToJs(editDeps).replace(/const HTML_/g, "var HTML_");
const studioJs = tsToJs(sliceFunctionBalanced(src, "export function renderStudioHtml(").replace(/^export /, ""));

const APP_PROBE = "APPNAME_&<>\"'X";
const ENTRY_PROBE = "ENTRY_&<>\"'X";
const studioFactory = new Function(
  "NOVA_THEME_PRESETS",
  "PERFORMANCE_LIMITS",
  escapeDepsJs + "\n" + escapeHtmlJs + "\n" + jsStringLiteralJs + "\n" + studioJs + "\nreturn renderStudioHtml(" + JSON.stringify(APP_PROBE) + ", " + JSON.stringify(ENTRY_PROBE) + ");",
);
const probed = studioFactory(NOVA_THEME_PRESETS, PERFORMANCE_LIMITS);

// Turn the probed page into the marker template. Order matters: the JS-literal
// form (JSON.stringify with \/ extracted above) is the narrowest pattern and
// must be replaced before the HTML-escaped one, which in turn precedes the raw.
function escapeHtml(str) {
  return str.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}
function jsStringLiteral(value) {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}
const studioTemplate = probed
  .split(jsStringLiteral(APP_PROBE)).join("\u0001APPJS\u0001")
  .split(jsStringLiteral(ENTRY_PROBE)).join("\u0001ENTRYJS\u0001")
  .split(escapeHtml(APP_PROBE)).join("\u0001APPHTML\u0001")
  .split(escapeHtml(ENTRY_PROBE)).join("\u0001ENTRYHTML\u0001")
  .split(APP_PROBE).join("\u0001APPRAW\u0001")
  .split(ENTRY_PROBE).join("\u0001ENTRYRAW\u0001");
if (!studioTemplate.includes("\u0001ENTRYHTML\u0001")) {
  throw new Error("studio template: probe did not classify");
}

let studioRaw = null;
for (let depth = 2; depth <= 64; depth++) {
  const d = "#".repeat(depth);
  if (!studioTemplate.includes('"' + d)) { studioRaw = "r" + d + '"' + studioTemplate + '"' + d; break; }
}
if (studioRaw === null) throw new Error("STUDIO_SHELL_TEMPLATE: no raw level");
parts.push(`pub const STUDIO_SHELL_TEMPLATE: &str = ${studioRaw};`);
parts.push("");
console.log("STUDIO_SHELL_TEMPLATE lines", studioTemplate.split("\n").length, "markers", (studioTemplate.match(/\u0001/g) || []).length);

fs.writeFileSync(OUT, parts.join("\n"), "utf8");
console.log("WROTE", OUT);
