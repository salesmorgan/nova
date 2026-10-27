// Stages the built napi addon next to the loader: cargo produces
// nova_language_kernel.dll; Node needs `nova.node` (what index.js requires).
const fs = require("node:fs");
const path = require("node:path");

const crate = path.resolve(__dirname, "..");
const dll = path.join(crate, "target", "release", "nova_language_kernel.dll");
if (!fs.existsSync(dll)) {
  console.error("no release addon at " + dll + " - run `cargo build --release --features addon` under an msvc toolchain first");
  process.exit(1);
}
fs.copyFileSync(dll, path.join(crate, "nova.node"));
console.log("staged nova.node");
