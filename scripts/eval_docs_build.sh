#!/bin/bash
# Rebuild only the JS the docs eval needs into web_demo/ (a copy of docs-integration/web_demo). No cargo.
set -e
cd "$(dirname "$0")/.."
npx esbuild src/webllm_bridge.js --bundle --format=iife --global-name=webllm --outfile=web_demo/webllm_bridge.js --log-level=warning
npx esbuild src/webllm_worker.js --bundle --format=esm --outfile=web_demo/webllm_worker.js --log-level=warning
node scripts/build_docs.mjs >/dev/null
npx esbuild src/ui/eval/docs_browser.js --bundle --format=iife --outfile=web_demo/docs_eval.js --log-level=warning
cp scripts/eval_docs_page.html web_demo/docs_eval.html
mkdir -p web_demo/eval_fixtures
cp test/fixtures/docs/pending-excel/*.xlsx web_demo/eval_fixtures/
for f in service_terms.docx service_terms.pdf meeting_notes.docx ops_report_q3.pdf ops_report_p2.png scanned_invoice.pdf; do cp test/fixtures/docs/$f web_demo/eval_fixtures/; done
