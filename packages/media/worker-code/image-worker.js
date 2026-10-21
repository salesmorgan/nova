/**
 * Image processing worker (GAP-MED-01) — plain CommonJS, run as a real
 * `worker_threads` worker **file** (not an eval-ed string) so that
 * `require("sharp")` and friends resolve against this package's dependencies
 * rather than the process working directory.
 *
 * Protocol: receives `{ __novaType: "job", __novaJobId, request }` where
 * `request = { kind, input, params }`, and replies with
 * `{ __novaType: "result", __novaJobId, ok: true, result }` where `result` is
 * `{ output, format, width, height, meta }` (`output` = base64 bytes) — or
 * `{ ok: false, error }`.
 *
 * Job kinds:
 * - "image.ladder"      — responsive ladder (AVIF/WebP/JPEG/PNG) + srcset +
 *                         <picture> markup, LQIP placeholder, dominant colour
 * - "image.optimize"    — single-image re-encode/resize
 * - "image.trace"       — raster → SVG (vectorizer)
 * - "image.optimize-svg"— SVG optimization (SVGO)
 */

const { parentPort } = require("node:worker_threads");

function progress(jobId, value, message) {
  parentPort.postMessage({
    __novaType: "progress",
    __novaJobId: jobId,
    progress: value,
    message: message,
  });
}

function result(jobId, ok, output, error) {
  parentPort.postMessage({
    __novaType: "result",
    __novaJobId: jobId,
    ok: ok,
    result: output,
    error: error,
  });
}

function toBase64(buf) {
  return Buffer.from(buf).toString("base64");
}

const DEFAULT_LADDER_CONFIG = {
  widths: [320, 640, 768, 1024, 1280, 1920],
  formats: ["avif", "webp", "jpeg", "png"],
  quality: 80,
  fit: "inside",
};

/** Intrinsic width/height attributes (prevents layout shift). */
function intrinsicAttrs(metadata) {
  if (!metadata || !metadata.width || !metadata.height) return "";
  return ' width="' + metadata.width + '" height="' + metadata.height + '"';
}

/**
 * A tiny blurred placeholder (LQIP) as an inline data URI — the classic
 * "blur-up" technique: a ~20px wide JPEG keeps the preview stable while the
 * full image loads.
 */
async function buildLqip(input) {
  try {
    const sharp = require("sharp");
    const buf = await sharp(input)
      .resize({ width: 20, withoutEnlargement: true })
      .blur(1.2)
      .jpeg({ quality: 40 })
      .toBuffer();
    return "data:image/jpeg;base64," + Buffer.from(buf).toString("base64");
  } catch {
    return null;
  }
}

/** The dominant colour of the image as a `#rrggbb` string (for placeholders). */
async function dominantColor(input) {
  try {
    const sharp = require("sharp");
    const out = await sharp(input)
      .resize({ width: 1, height: 1 })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const data = out && out.data;
    if (!data || data.length < 3) return null;
    const hex = function (n) {
      return n.toString(16).padStart(2, "0");
    };
    return "#" + hex(data[0]) + hex(data[1]) + hex(data[2]);
  } catch {
    return null;
  }
}

async function handleLadder(jobId, input, params) {
  const baseWidths = params.widths ?? DEFAULT_LADDER_CONFIG.widths;
  // 1x/2x variants: the retina set is the 1x widths doubled (a 640px slot
  // also serves a 1280px display).
  const widths =
    params.retina === true
      ? Array.from(
          new Set(
            baseWidths
              .slice()
              .map(function (w) {
                return w * 2;
              })
              .concat(baseWidths)
          )
        ).sort(function (a, b) {
          return a - b;
        })
      : baseWidths;
  const config = {
    widths: widths,
    formats: params.formats ?? DEFAULT_LADDER_CONFIG.formats,
    quality: params.quality ?? DEFAULT_LADDER_CONFIG.quality,
    fit: params.fit ?? DEFAULT_LADDER_CONFIG.fit,
  };

  const sharp = require("sharp");
  const metadata = await sharp(input).metadata();

  progress(jobId, 0.1, "Analyzing image metadata");

  const ladder = {};
  // A requested width larger than the source produces an identical copy (sharp
  // never enlarges), so those widths are skipped instead of emitting a
  // duplicate entry in every srcset.
  // A crop narrows the source: the usable widths are measured against the
  // cropped box, not against the whole image.
  const crop = params.crop && Number(params.crop.w) > 0 && Number(params.crop.h) > 0 ? params.crop : null;
  const sourceWidth = crop ? Number(crop.w) : metadata.width || 0;
  const usableWidths =
    sourceWidth > 0
      ? config.widths.filter(function (w) {
          return w <= sourceWidth;
        })
      : config.widths;
  // A source smaller than every requested width still gets one variant.
  const ladderWidths = usableWidths.length > 0 ? usableWidths : [config.widths[0]];
  let completed = 0;
  const total = ladderWidths.length * config.formats.length;

  for (const width of ladderWidths) {
    ladder[width] = {};
    for (const format of config.formats) {
      completed++;
      const pct = 0.1 + (completed / total) * 0.85;
      progress(jobId, pct, "Encoding " + width + "w " + format);

      let pipeline = sharp(input);
      if (crop) {
        pipeline = pipeline.extract({
          left: Math.max(0, Math.round(Number(crop.x) || 0)),
          top: Math.max(0, Math.round(Number(crop.y) || 0)),
          width: Math.max(1, Math.round(Number(crop.w))),
          height: Math.max(1, Math.round(Number(crop.h))),
        });
      }
      pipeline = pipeline.resize({
        width: width,
        withoutEnlargement: true,
        fit: config.fit,
      });

      if (format === "avif") {
        pipeline = pipeline.avif({ quality: config.quality });
      } else if (format === "webp") {
        pipeline = pipeline.webp({ quality: config.quality });
      } else if (format === "jpeg") {
        pipeline = pipeline.jpeg({ quality: config.quality, mozjpeg: true });
      } else if (format === "png") {
        pipeline = pipeline.png({ compressionLevel: 9 });
      }

      const buf = await pipeline.toBuffer();
      // The *actual* encoded width (a narrower source is never enlarged), so
      // the srcset descriptors never claim a width the file does not have.
      const outMeta = await sharp(buf).metadata();
      const actualWidth = outMeta.width || width;
      ladder[width] = ladder[width] || {};
      ladder[width][format] =
        "data:image/" +
        (format === "jpeg" ? "jpeg" : format) +
        ";base64," +
        Buffer.from(buf).toString("base64");
      ladder[width][format + "@w"] = actualWidth;
      ladder[width][format + "@h"] = outMeta.height || 0;
    }
  }

  progress(jobId, 0.95, "Generating srcset strings");

  const srcset = {};
  for (const format of config.formats) {
    const seenWidths = {};
    const entries = [];
    for (const w of ladderWidths) {
      const bucket = ladder[w];
      if (!bucket || !bucket[format]) continue;
      const actual = bucket[format + "@w"] || w;
      // Two requested widths can clamp to the same actual width; a srcset
      // must list every width only once.
      if (seenWidths[actual]) continue;
      seenWidths[actual] = true;
      entries.push(bucket[format] + " " + actual + "w");
    }
    srcset[format] = entries.join(", ");
  }

  let pictureHtml = "<picture>\n";
  for (const format of config.formats) {
    if (format === "avif" || format === "webp") {
      pictureHtml +=
        '  <source type="image/' + format + '" srcset="' + srcset[format] + '">\n';
    }
  }
  const fallbackFormat = config.formats.indexOf("jpeg") >= 0 ? "jpeg" : config.formats[0];
  const fallbackWidth = ladderWidths[Math.floor(ladderWidths.length / 2)];
  pictureHtml +=
    '  <img src="' +
    ladder[fallbackWidth][fallbackFormat] +
    '" alt="" loading="lazy"' +
    intrinsicAttrs(metadata) +
    ">\n";
  pictureHtml += "</picture>";

  progress(jobId, 1.0, "Done");

  const lqip = await buildLqip(input);
  const color = await dominantColor(input);

  const payload = {
    ladder: ladder,
    srcset: srcset,
    pictureHtml: pictureHtml,
    originalWidth: metadata.width,
    originalHeight: metadata.height,
    config: config,
    lqip: lqip,
    dominantColor: color,
  };

  return {
    output: toBase64(Buffer.from(JSON.stringify(payload), "utf-8")),
    format: "json",
    width: metadata.width,
    height: metadata.height,
    meta: {
      originalWidth: metadata.width,
      originalHeight: metadata.height,
      formats: config.formats,
      widths: config.widths,
      lqip: lqip,
      dominantColor: color,
    },
  };
}

/**
 * The blur-up placeholder of a single image: a tiny blurred JPEG plus the
 * dominant colour and the intrinsic size. No variants are written, so it is
 * cheap enough to run for every image of a live preview.
 */
async function handleLqip(jobId, input, params) {
  progress(jobId, 0.3, "Building the placeholder");

  const sharp = require("sharp");
  const metadata = await sharp(input).metadata();
  const lqip = await buildLqip(input);
  const color = await dominantColor(input);

  const payload = {
    lqip: lqip,
    dominantColor: color,
    width: metadata.width || 0,
    height: metadata.height || 0,
  };

  progress(jobId, 1.0, "Done");

  return {
    output: toBase64(Buffer.from(JSON.stringify(payload), "utf-8")),
    format: "json",
    width: payload.width,
    height: payload.height,
    meta: {
      lqip: lqip,
      dominantColor: color,
    },
  };
}

async function handleOptimize(jobId, input, params) {
  const format = params.format ?? "webp";
  const quality = params.quality ?? 80;
  const width = params.width;
  const height = params.height;
  const fit = params.fit ?? "inside";

  progress(jobId, 0.2, "Optimizing to " + format);

  const sharp = require("sharp");
  let pipeline = sharp(input);
  if (width || height) {
    pipeline = pipeline.resize({ width: width, height: height, fit: fit });
  }

  if (format === "avif") {
    pipeline = pipeline.avif({ quality: quality });
  } else if (format === "webp") {
    pipeline = pipeline.webp({ quality: quality });
  } else if (format === "jpeg") {
    pipeline = pipeline.jpeg({ quality: quality, mozjpeg: true });
  } else if (format === "png") {
    pipeline = pipeline.png({ compressionLevel: 9 });
  }

  const buf = await pipeline.toBuffer();
  // The dimensions of the *encoded* result (after any resize), not the source.
  const outMeta = await sharp(buf).metadata();

  return {
    output: toBase64(buf),
    format: format,
    width: outMeta.width,
    height: outMeta.height,
    meta: { quality: quality },
  };
}

async function handleTrace(jobId, input, params) {
  progress(jobId, 0.2, "Tracing image to SVG");

  const { vectorize, ColorMode, PathSimplifyMode, Hierarchical } = require("@neplex/vectorizer");

  const mode = params.mode === "polygon" ? PathSimplifyMode.Polygon : PathSimplifyMode.Spline;
  const colorMode = params.binary === true ? ColorMode.Binary : ColorMode.Color;

  const config = {
    colorMode: colorMode,
    hierarchical: Hierarchical.Stacked,
    filterSpeckle: params.filterSpeckle ?? 4,
    colorPrecision: params.colorPrecision ?? 6,
    layerDifference: params.layerDifference ?? 16,
    mode: mode,
    cornerThreshold: params.cornerThreshold ?? 60,
    lengthThreshold: params.lengthThreshold ?? 4.0,
    maxIterations: params.maxIterations ?? 10,
    spliceThreshold: params.spliceThreshold ?? 45,
    pathPrecision: params.pathPrecision ?? 3,
  };

  const svg = await vectorize(Buffer.from(input), config);

  progress(jobId, 0.9, "Optimizing SVG");

  const { optimize } = require("svgo");
  const optimized = optimize(svg, {
    multipass: true,
    plugins: [
      "preset-default",
      "removeDimensions",
      "removeXMLNS",
      "cleanupNumericValues",
      "convertColors",
      "minifyStyles",
      "convertPathData",
      "removeComments",
      "removeMetadata",
      "removeEmptyContainers",
      "removeHiddenElems",
      "removeUnusedNS",
      "removeUselessDefs",
      "cleanupAttrs",
      "convertShapeToPath",
      "moveElemsAttrsToGroup",
      "moveGroupAttrsToElems",
      "collapseGroups",
    ],
  });

  return {
    output: toBase64(Buffer.from(optimized.data, "utf-8")),
    format: "svg",
    meta: { traced: true, colorMode: colorMode },
  };
}

async function handleOptimizeSvg(jobId, input, params) {
  const svg = new TextDecoder().decode(input);

  progress(jobId, 0.3, "Optimizing SVG");

  const { optimize } = require("svgo");
  const optimized = optimize(svg, {
    multipass: true,
    plugins: [
      "preset-default",
      "removeDimensions",
      "removeXMLNS",
      "cleanupNumericValues",
      "convertColors",
      "minifyStyles",
      "convertPathData",
      "removeComments",
      "removeMetadata",
      "removeEmptyContainers",
      "removeHiddenElems",
      "removeUnusedNS",
      "removeUselessDefs",
      "cleanupAttrs",
      "convertShapeToPath",
      "moveElemsAttrsToGroup",
      "moveGroupAttrsToElems",
      "collapseGroups",
    ],
  });

  return {
    output: toBase64(Buffer.from(optimized.data, "utf-8")),
    format: "svg",
  };
}

/**
 * The image's own facts: the dimensions, the format, whether it has an alpha
 * channel and the file size. Nothing is re-encoded, so it is cheap.
 */
async function handleInfo(jobId, input, params) {
  const sharp = require("sharp");
  progress(jobId, 0.5, "Reading the image metadata");
  const metadata = await sharp(input).metadata();
  const payload = {
    width: metadata.width || 0,
    height: metadata.height || 0,
    format: metadata.format || "",
    hasAlpha: metadata.hasAlpha === true,
    bytes: input.length,
  };
  // The worker's output is bytes: a JSON payload travels as base64, like
  // every other job.
  return {
    output: toBase64(Buffer.from(JSON.stringify(payload), "utf-8")),
    format: "json",
    width: payload.width,
    height: payload.height,
  };
}

const handlers = {
  "image.ladder": handleLadder,
  "image.info": handleInfo,
  "image.lqip": handleLqip,
  "image.optimize": handleOptimize,
  "image.trace": handleTrace,
  "image.optimize-svg": handleOptimizeSvg,
};

parentPort.on("message", function (msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.__novaType !== "job") return;

  const jobId = msg.__novaJobId;
  const request = msg.request;
  const kind = request.kind;
  const input = request.input;
  const params = request.params || {};

  const handler = handlers[kind];
  if (!handler) {
    result(jobId, false, undefined, "Unsupported image kind: " + kind);
    return;
  }

  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  handler(jobId, bytes, params)
    .then(function (output) {
      result(jobId, true, output);
    })
    .catch(function (error) {
      result(jobId, false, undefined, error && error.message ? error.message : String(error));
    });
});
