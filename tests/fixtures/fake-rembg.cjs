// A stand-in `rembg` binary for the tests: responds to --version and, for a
// cutout run ("i <input> <output> ..."), writes an actual PNG with alpha.
const fs = require("node:fs");
const zlib = require("node:zlib");
if (process.argv.includes("--version")) {
  process.stdout.write("fake-rembg 1.0.0\n");
  process.exit(0);
}
if (process.env.FAKE_REMBG_FAIL) {
  process.stderr.write("fake-rembg: the runtime is broken\n");
  process.exit(3);
}
const i = process.argv.indexOf("i");
if (i === -1) {
  process.stderr.write("usage: fake-rembg i <input> <output>\n");
  process.exit(1);
}
const output = process.argv[i + 2];

/**
 * A real 1x1 RGBA PNG, built by hand: the cutout "model output" is a valid
 * PNG whose pixel alpha is 0 (the background is gone).
 */
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32 ? zlib.crc32(body) : crcTable(body), 0);
  return Buffer.concat([len, body, crc]);
}
function crcTable(buffer) {
  let crc = 0xffffffff;
  for (let n = 0; n < buffer.length; n++) {
    crc ^= buffer[n];
    for (let k = 0; k < 8; k++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(1, 0); // width
ihdr.writeUInt32BE(1, 4); // height
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
const raw = Buffer.from([0, 0, 0, 0, 0]); // filter + (r,g,b,a)=0
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", ihdr),
  chunk("IDAT", zlib.deflateSync(raw)),
  chunk("IEND", Buffer.alloc(0)),
]);

process.stdout.write("# 0%\n# 50%\n");
fs.writeFileSync(output, png);
