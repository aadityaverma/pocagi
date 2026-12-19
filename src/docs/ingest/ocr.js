// OCR for scanned PDF pages and images (lane C). tesseract.js 7, self-hosted.
//
// Nothing here may touch a CDN: worker, core and language data come from an
// options object whose defaults point at our own files (see
// scripts/copy_ocr_assets.mjs, which fills web_demo/ocr/).
import { LIMITS, MODEL_VERSION, ParseError, contentId } from "../model/types.js";
import { PDFJS_SAFE_OPTIONS } from "./pdf.js";

// pdf.js 6 needs Promise.withResolvers (Node < 22, older browsers lack it).
if (typeof Promise.withResolvers !== "function") {
  Promise.withResolvers = function withResolvers() {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };
}

export const LOW_CONFIDENCE = 60;

const IS_NODE = typeof process !== "undefined" && !!process.versions?.node && typeof window === "undefined" && typeof importScripts === "undefined";

/** Default self-hosted asset locations (browser). Directories end with "/". */
export const DEFAULT_OCR_PATHS = Object.freeze({
  workerPath: "/ocr/worker.min.js",
  corePath: "/ocr/core/",
  langPath: "/ocr/lang/",
});

/**
 * Resolve tesseract options. Relative browser paths are made absolute (the
 * tesseract worker is created from a blob URL, where relative paths break).
 * Throws if any path points at a CDN.
 */
export async function resolveTesseractOptions(tess = {}) {
  let o;
  if (IS_NODE) {
    // Node (tests, scripts): tesseract's own worker and the core from node_modules; language data from the
    // installed package, never the CDN. No cache files in the working directory.
    const mod = "node:module";
    const { createRequire } = await import(mod);
    const pmod = "node:path";
    const path = await import(pmod);
    const req = createRequire(import.meta.url);
    const langPath = path.dirname(req.resolve("@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz"));
    o = { langPath, cacheMethod: "none", gzip: true, ...tess };
  } else {
    o = { ...DEFAULT_OCR_PATHS, cacheMethod: "write", gzip: true, ...tess };
  }
  const base = !IS_NODE && globalThis.location?.href;
  for (const k of ["workerPath", "corePath", "langPath"]) {
    if (o[k] == null) continue;
    if (base && !/^[a-z]+:/i.test(o[k])) o[k] = new URL(o[k], base).href;
    assertSelfHosted(k, o[k], base);
  }
  return o;
}

/**
 * In a browser every OCR asset must come from our own origin (an allow-list: the old deny-list of CDN names let any
 * other host through). In Node (tests, scripts) only local paths and file: URLs are accepted.
 */
export function assertSelfHosted(key, url, base) {
  const bad = () => new Error(`OCR ${key} must be self-hosted, got ${url}`);
  const text = String(url);
  if (!base) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^file:/i.test(text)) throw bad();
    return;
  }
  let u;
  try { u = new URL(text, base); } catch { throw bad(); }
  if (u.origin !== new URL(base).origin) throw bad();
}

/** [width, height] from a PNG or JPEG header without decoding it, or null when unreadable. */
export function imageSize(b) {
  if (b[0] === 0x89 && b[1] === 0x50 && b.length >= 24) {
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    return [dv.getUint32(16), dv.getUint32(20)];
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (m === 0xff) { i++; continue; }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return [(b[i + 7] << 8) | b[i + 8], (b[i + 5] << 8) | b[i + 6]];
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      i += 2 + ((b[i + 2] << 8) | b[i + 3]);
    }
  }
  return null;
}

function assertImageSize(bytes) {
  const size = imageSize(bytes);
  if (!size || !size[0] || !size[1]) throw new ParseError("This image could not be read.", "unsupported");
  if (size[0] * size[1] > LIMITS.maxImagePixels) {
    throw new ParseError(`This image is ${size[0]} x ${size[1]} pixels, over the ${LIMITS.maxImagePixels / 1e6} million pixel limit.`, "too_large");
  }
}

function abortError() {
  const e = new Error("OCR cancelled");
  e.name = "AbortError";
  return e;
}

async function makeWorker(tess, signal, logger) {
  if (signal?.aborted) throw abortError();
  const mod = await import("tesseract.js");
  const createWorker = mod.createWorker || mod.default.createWorker;
  const opts = await resolveTesseractOptions(tess);
  const { lang = "eng", ...rest } = opts;
  const worker = await createWorker(lang, 1, { ...rest, logger });
  return worker;
}

/** Run `fn(worker)` with a worker that is always terminated, and killed promptly on abort. */
async function withWorker(tess, signal, fn, logger) {
  let worker = null;
  let aborted = false;
  let onAbort;
  const abortP = new Promise((_, rej) => {
    onAbort = () => {
      aborted = true;
      if (worker) worker.terminate().catch(() => {});
      rej(abortError());
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  abortP.catch(() => {});
  try {
    worker = await Promise.race([makeWorker(tess, signal, logger), abortP]);
    if (aborted) throw abortError();
    return await Promise.race([fn(worker), abortP]);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (worker) await worker.terminate().catch(() => {});
  }
}

function paragraphsToBlocks(data, page, idPrefix, startIdx = 0) {
  const blocks = [];
  let i = startIdx;
  for (const b of data.blocks || []) {
    for (const p of b.paragraphs || []) {
      const text = (p.text || "").replace(/\s*\n\s*/g, " ").replace(/\s+/g, " ").trim();
      if (!text) continue;
      blocks.push({
        id: `${idPrefix}-b${++i}`,
        kind: "paragraph",
        text,
        prov: { ...(page ? { page } : {}), source: "ocr", confidence: Math.round(p.confidence ?? data.confidence ?? 0) },
      });
    }
  }
  if (!blocks.length && (data.text || "").trim()) {
    blocks.push({
      id: `${idPrefix}-b${++i}`,
      kind: "paragraph",
      text: data.text.replace(/\s+/g, " ").trim(),
      prov: { ...(page ? { page } : {}), source: "ocr", confidence: Math.round(data.confidence ?? 0) },
    });
  }
  return blocks;
}

function sniffImage(bytes) {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "jpeg";
  return null;
}

/**
 * OCR a PNG or JPEG.
 * @returns {Promise<import("../model/types.js").ParsedFile>}
 */
export async function ocrImage(bytes, name, { onProgress, signal, tess } = {}) {
  bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (bytes.length > LIMITS.maxFileBytes) throw new ParseError("File is larger than 20 MB.", "too_large");
  if (!sniffImage(bytes)) throw new ParseError("Only PNG and JPEG images can be read.", "unsupported");
  assertImageSize(bytes);
  const issues = [];
  let blocks = [];
  onProgress?.({ page: 1, pages: 1, fraction: 0 });
  await withWorker(tess, signal, async (worker) => {
    const { data } = await worker.recognize(bytes, {}, { blocks: true, text: true });
    blocks = paragraphsToBlocks(data, 1, "p1");
    if (data.confidence < LOW_CONFIDENCE) {
      issues.push({ level: "warning", message: `Low OCR confidence (${Math.round(data.confidence)}%): the text may be wrong.`, where: "image" });
    }
    if (!blocks.length) issues.push({ level: "warning", message: "No text found in the image.", where: "image" });
  }, (m) => {
    if (m.status === "recognizing text") onProgress?.({ page: 1, pages: 1, fraction: Math.min(0.99, m.progress) });
  });
  onProgress?.({ page: 1, pages: 1, fraction: 1 });
  return {
    version: MODEL_VERSION,
    id: await contentId(bytes),
    name,
    kind: "image",
    size: bytes.length,
    parsedAt: Date.now(),
    doc: { blocks, pages: 1 },
    issues,
  };
}

// ---- PDF page images -------------------------------------------------------

let pdfjsPromise;
async function getPdfjs() {
  pdfjsPromise ||= IS_NODE ? import("pdfjs-dist/legacy/build/pdf.mjs") : import("pdfjs-dist/build/pdf.mjs");
  return pdfjsPromise;
}

/** Minimal 24-bit BMP from raw pixels (kind: 1 gray 8bpp, 2 RGB 24bpp, 3 RGBA 32bpp). */
export function encodeBmp(data, width, height, channels) {
  const rowBytes = (width * 3 + 3) & ~3;
  const out = new Uint8Array(54 + rowBytes * height);
  const dv = new DataView(out.buffer);
  out[0] = 0x42; out[1] = 0x4d;
  dv.setUint32(2, out.length, true);
  dv.setUint32(10, 54, true);
  dv.setUint32(14, 40, true);
  dv.setInt32(18, width, true);
  dv.setInt32(22, height, true);
  dv.setUint16(26, 1, true);
  dv.setUint16(28, 24, true);
  dv.setUint32(34, rowBytes * height, true);
  for (let y = 0; y < height; y++) {
    let o = 54 + (height - 1 - y) * rowBytes;
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * channels;
      if (channels === 1) { out[o++] = data[s]; out[o++] = data[s]; out[o++] = data[s]; }
      else if (channels === 3) { out[o++] = data[s + 2]; out[o++] = data[s + 1]; out[o++] = data[s]; }
      else {
        // RGBA: composite over white (transparent backgrounds would otherwise turn black).
        const a = data[s + 3] / 255;
        out[o++] = Math.round(data[s + 2] * a + 255 * (1 - a));
        out[o++] = Math.round(data[s + 1] * a + 255 * (1 - a));
        out[o++] = Math.round(data[s] * a + 255 * (1 - a));
      }
    }
  }
  return out;
}

/**
 * Typical scan: the page paints exactly one image and no text. Returns the
 * decoded image as BMP bytes (what tesseract reads without a canvas), or null.
 */
export async function extractSingleImage(pdfjs, page) {
  const { OPS } = pdfjs;
  const ops = await page.getOperatorList();
  let imageName = null;
  let inline = null;
  let count = 0;
  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    if (fn === OPS.showText || fn === OPS.showSpacedText || fn === OPS.nextLineShowText || fn === OPS.nextLineSetSpacingShowText) return null;
    if (fn === OPS.paintImageXObject) { count++; imageName = ops.argsArray[i][0]; }
    else if (fn === OPS.paintInlineImageXObject) { count++; inline = ops.argsArray[i][0]; }
    else if (fn === OPS.paintImageMaskXObject || fn === OPS.paintImageXObjectRepeat || fn === OPS.paintSolidColorImageMask) return null;
  }
  if (count !== 1) return null;
  let img = inline;
  if (!img) {
    img = await new Promise((resolve) => {
      let done = false;
      const t = setTimeout(() => !done && resolve(null), 10000);
      const get = (store) => {
        try { store.get(imageName, (v) => { done = true; clearTimeout(t); resolve(v); }); return true; } catch { return false; }
      };
      if (!get(page.objs) && !get(page.commonObjs)) { clearTimeout(t); resolve(null); }
    });
  }
  if (!img?.data || !img.width || !img.height) return null;
  if (img.width * img.height > LIMITS.maxImagePixels) return null; // render it at a capped size instead
  const channels = img.data.length / (img.width * img.height);
  if (![1, 3, 4].includes(channels)) return null;
  return encodeBmp(img.data, img.width, img.height, channels);
}

/**
 * Browser renderer: page -> PNG bytes via OffscreenCanvas at ~300 dpi, capped in pixels.
 * Injectable: tests pass their own `renderPage`.
 */
export async function renderPageOffscreen(page, { dpi = 300, maxPixels = 16_000_000 } = {}) {
  if (typeof OffscreenCanvas === "undefined") throw new Error("No canvas available to render this page.");
  const base = page.getViewport({ scale: 1 });
  let scale = dpi / 72;
  const px = base.width * scale * base.height * scale;
  if (px > maxPixels) scale *= Math.sqrt(maxPixels / px);
  const viewport = page.getViewport({ scale });
  const canvas = new OffscreenCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, canvas, viewport }).promise;
  const blob = await canvas.convertToBlob({ type: "image/png" });
  return new Uint8Array(await blob.arrayBuffer());
}

/**
 * OCR the listed 1-based pages of a PDF.
 * @param {Uint8Array} pdfBytes
 * @param {number[]} pages
 * @param {{onProgress?:Function, signal?:AbortSignal, tess?:object,
 *   renderPage?:(page:any, pageNo:number)=>Promise<Uint8Array>, pdfjs?:any, issues?:object[]}} [opts]
 *   `renderPage` is the fallback renderer (default: OffscreenCanvas). `issues`, if given, receives warnings.
 * @returns {Promise<import("../model/types.js").Block[]>}
 */
export async function ocrPdfPages(pdfBytes, pages, { onProgress, signal, tess, renderPage = renderPageOffscreen, pdfjs, issues = [] } = {}) {
  const wanted = [...new Set(pages)].sort((a, b) => a - b);
  const todo = wanted.slice(0, LIMITS.maxOcrPages);
  const skipped = wanted.slice(LIMITS.maxOcrPages);
  if (skipped.length) {
    issues.push({ level: "warning", message: `OCR is limited to ${LIMITS.maxOcrPages} pages; ${skipped.length} page(s) were not read (${skipped[0]} onward).`, where: `page ${skipped[0]}` });
  }
  if (!todo.length) return [];
  pdfjs ||= await getPdfjs();
  const task = pdfjs.getDocument({ data: new Uint8Array(pdfBytes), ...PDFJS_SAFE_OPTIONS });
  const doc = await task.promise;
  const blocks = [];
  try {
    await withWorker(tess, signal, async (worker) => {
      for (let n = 0; n < todo.length; n++) {
        if (signal?.aborted) throw abortError();
        const pageNo = todo[n];
        const total = todo.length;
        onProgress?.({ page: pageNo, pages: total, fraction: n / total });
        if (pageNo < 1 || pageNo > doc.numPages) {
          issues.push({ level: "warning", message: `Page ${pageNo} does not exist.`, where: `page ${pageNo}` });
          continue;
        }
        const page = await doc.getPage(pageNo);
        let image = null;
        try {
          image = await extractSingleImage(pdfjs, page);
        } catch { /* fall through to rendering */ }
        if (!image) {
          try {
            image = await renderPage(page, pageNo);
          } catch (e) {
            issues.push({ level: "warning", message: `Page ${pageNo} could not be rendered for OCR: ${e.message}`, where: `page ${pageNo}` });
            page.cleanup?.();
            continue;
          }
        }
        const { data } = await worker.recognize(image, {}, { blocks: true, text: true });
        page.cleanup?.();
        const bs = paragraphsToBlocks(data, pageNo, `p${pageNo}`);
        blocks.push(...bs);
        if (!bs.length) issues.push({ level: "warning", message: "No text found on this page.", where: `page ${pageNo}` });
        else if (data.confidence < LOW_CONFIDENCE) {
          issues.push({ level: "warning", message: `Low OCR confidence (${Math.round(data.confidence)}%) on page ${pageNo}: the text may be wrong.`, where: `page ${pageNo}` });
        }
        onProgress?.({ page: pageNo, pages: total, fraction: (n + 1) / total });
      }
    }, (m) => {
      void m;
    });
  } finally {
    await task.destroy().catch(() => {});
  }
  return blocks;
}
