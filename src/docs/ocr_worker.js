// Module worker entry for OCR. Thin over ingest/ocr.js.
//   in:  {type:"ocr_pdf", id?, bytes, pages:number[], tess?}
//        {type:"ocr_image", id?, bytes, name, tess?}
//        {type:"cancel"}
//   out: {type:"progress", id, page, pages, fraction}
//        {type:"result", id, blocks, issues}          (ocr_pdf)
//        {type:"result", id, parsed}                  (ocr_image)
//        {type:"error", id, message, cancelled?}
import { ocrImage, ocrPdfPages } from "./ingest/ocr.js";

let controller = null;

// In the browser worker pdf.js needs its own worker file (web_demo/docs/pdf.worker.min.mjs, next to this file);
// Node (tests) runs pdf.js without one. Both use the legacy build, see ingest/pdf.js.
const IN_BROWSER_WORKER = typeof WorkerGlobalScope !== "undefined" && typeof self !== "undefined" && self instanceof WorkerGlobalScope;
let pdfjsP = null;
function browserPdfjs() {
  return (pdfjsP ||= import("pdfjs-dist/legacy/build/pdf.mjs").then((lib) => {
    lib.GlobalWorkerOptions.workerSrc = new URL("pdf.worker.min.mjs" + self.location.search, self.location.href).href;
    return lib;
  }));
}

export async function handle(msg, post) {
  if (msg.type === "cancel") {
    controller?.abort();
    return;
  }
  if (msg.type !== "ocr_pdf" && msg.type !== "ocr_image") return;
  controller?.abort();
  const c = (controller = new AbortController());
  const id = msg.id;
  const onProgress = (p) => post({ type: "progress", id, ...p });
  try {
    if (msg.type === "ocr_pdf") {
      const issues = [];
      const pdfjs = IN_BROWSER_WORKER ? await browserPdfjs() : undefined;
      const blocks = await ocrPdfPages(msg.bytes, msg.pages, { onProgress, signal: c.signal, tess: msg.tess, issues, pdfjs });
      post({ type: "result", id, blocks, issues });
    } else {
      const parsed = await ocrImage(msg.bytes, msg.name, { onProgress, signal: c.signal, tess: msg.tess });
      post({ type: "result", id, parsed });
    }
  } catch (e) {
    post({ type: "error", id, message: e.message, cancelled: e.name === "AbortError" });
  } finally {
    if (controller === c) controller = null;
  }
}

if (typeof self !== "undefined" && typeof self.postMessage === "function" && typeof window === "undefined") {
  self.onmessage = (e) => handle(e.data, (m) => self.postMessage(m));
}
