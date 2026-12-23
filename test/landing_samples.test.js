import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { audit } from "../src/docs/formula/audit.js";
import { buildGraph, matchReport } from "../src/docs/formula/index.js";
import { parseWorkbook } from "../src/docs/ingest/xlsx.js";

const DIR = new URL("../samples/", import.meta.url).pathname;
const run = async (file) => {
  const parsed = await parseWorkbook(new Uint8Array(fs.readFileSync(DIR + file)), file);
  return { parsed, findings: audit(buildGraph(parsed.workbook), parsed.workbook) };
};

test("landing samples: the three workbooks parse and have formulas", async () => {
  for (const f of ["gst_invoice_register.xlsx", "monthly_budget_vs_actual.xlsx", "loan_emi_schedule.xlsx"]) {
    const { parsed } = await run(f);
    assert.ok(parsed.workbook.sheets.length >= 1, f);
    assert.equal(parsed.issues?.filter?.((i) => i.severity === "error").length ?? 0, 0, f);
  }
});

test("landing samples: GST register carries the planted faults, the other two are clean", async () => {
  const gst = (await run("gst_invoice_register.xlsx")).findings.map((f) => f.check);
  assert.ok(gst.includes("hard-coded"), gst.join());
  assert.ok(gst.includes("total-range"), gst.join());
  assert.deepEqual((await run("monthly_budget_vs_actual.xlsx")).findings, []);
  assert.deepEqual((await run("loan_emi_schedule.xlsx")).findings, []);
});

test("landing samples: every formula cell has a saved, non-error value", async () => {
  for (const f of ["gst_invoice_register.xlsx", "monthly_budget_vs_actual.xlsx", "loan_emi_schedule.xlsx"]) {
    const { parsed } = await run(f);
    let formulas = 0;
    const bad = [];
    for (const sh of parsed.workbook.sheets) for (const c of sh.cells) {
      if (!c.f) continue;
      formulas++;
      if (c.t === "error" || c.v === null || c.v === undefined || c.v === "" || c.v === "#ERROR!") bad.push(`${sh.name}!${c.a}`);
    }
    assert.ok(formulas > 0, f);
    assert.deepEqual(bad, [], `${f}: ${bad.length} formula cells without a usable saved value`);
  }
});

test("landing samples: the engine reproduces the saved values exactly (100% match)", async () => {
  for (const f of ["gst_invoice_register.xlsx", "monthly_budget_vs_actual.xlsx", "loan_emi_schedule.xlsx"]) {
    const { parsed } = await run(f);
    const rep = matchReport(buildGraph(parsed.workbook));
    assert.equal(rep.matchRate, 1, `${f}: ${rep.mismatch} mismatches`);
  }
});
