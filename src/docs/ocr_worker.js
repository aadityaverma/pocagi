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
      const blocks = await ocrPdfPages(msg.bytes, msg.pages, { onProgress, signal: c.signal, tess: msg.tess, issues });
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
