// Lane D: the formula engine against workbooks recalculated by real Excel (test/fixtures/docs/excel-ref).
import test from "node:test";
import assert from "node:assert/strict";
import { workbookFromXlsx } from "./docs_d_helpers.js";
import { buildGraph, matchReport, whatIf, supportedFunctions, functionsIn, publicValue } from "../src/docs/formula/index.js";

const REF = new URL("./fixtures/docs/excel-ref/", import.meta.url).pathname;
const load = (name) => buildGraph(workbookFromXlsx(`${REF}${name}.xlsx`));

// Every remaining difference from Excel, with the reason. Anything not listed fails the test.
const ALLOW = {
  finance: {
    mismatch: { "Summary!B18": "locale-grouping" }, // Excel on the machine that saved these used Indian digit grouping (15,91,713) in TEXT(x,"#,##0")
    unsupported: {},
    minMatch: 93,
  },
  sales: { mismatch: {}, unsupported: {}, minMatch: 331 },
  messy: {
    mismatch: { "Messy!E1": "cycle", "Messy!E2": "cycle" }, // deliberate circular pair; Excel saved "", we report #CYCLE!
    unsupported: { "Messy!D14": "INDIRECT", "Messy!D15": "OFFSET" }, // dependency-hiding: cached value kept and flagged
    minMatch: 37,
  },
};

const TOTAL_FORMULAS = { finance: 94, sales: 331, messy: 41 };

for (const name of Object.keys(ALLOW)) {
  test(`matchReport ${name}: matches Excel except allow-listed cells`, () => {
    const r = matchReport(load(name));
    const a = ALLOW[name];
    assert.equal(r.total, TOTAL_FORMULAS[name]);
    assert.ok(r.match >= a.minMatch, `${name}: ${r.match} matched, expected at least ${a.minMatch}`);
    for (const m of r.mismatches) {
      assert.equal(a.mismatch[m.cell], m.class, `unexpected mismatch ${m.cell} ${m.f}: Excel ${m.expected}, engine ${m.actual}`);
    }
    for (const u of r.unsupportedCells) {
      assert.ok(u.reason.includes(a.unsupported[u.cell]), `unexpected unsupported cell ${u.cell} ${u.f}: ${u.reason}`);
    }
    assert.equal(r.match + r.mismatch + r.unsupported + r.volatile, r.total);
  });
}

test("matchReport overall: at least the trial's 460/466", () => {
  let match = 0;
  let total = 0;
  for (const n of Object.keys(ALLOW)) {
    const r = matchReport(load(n));
    match += r.match;
    total += r.total;
  }
  assert.equal(total, 466);
  assert.ok(match >= 460, `${match}/466`);
});

// ---- what-if against Excel's own recalculated copies -------------------------

const SCENARIOS = {
  finance: [
    ["Inputs", "B2", 0.1],
    ["Inputs", "B3", 120],
    ["Inputs", "B4", 1500],
    ["Inputs", "B6", 45702],
  ],
  sales: [
    ["Data", "D2", 50],
    ["Analysis", "B15", "Widget"],
    ["Data", "E3", 99],
  ],
  messy: [
    ["Messy", "A1", 8],
    ["Messy", "A3", 20],
    ["Messy", "A7", 5],
    ["Messy", "A2", -1],
  ],
};

function agrees(a, b, f) {
  if (a.t === "empty" && b.v === "") return true;
  if (b.t === "empty" && a.v === "") return true;
  if (a.t !== b.t) return false;
  if (a.t === "number") {
    const d = Math.abs(a.v - b.v);
    return d <= 1e-9 * Math.max(Math.abs(a.v), Math.abs(b.v)) || d < 1e-12;
  }
  if (a.v === b.v) return true;
  // known class: TEXT digit grouping follows the machine locale
  return /\bTEXT\s*\(/i.test(f) && a.t === "string" && a.v.replace(/,/g, "") === b.v.replace(/,/g, "");
}

// Excel disagreements we accept and why (beyond cells the engine itself reports as not recalculable).
const WI_ALLOW = {
  "messy.0": { "Messy!D34": "LOOKUP on unsorted data: Excel's binary-search quirk (-3), formulajs gives #N/A" },
};

let agreedCells = 0;
let comparedCells = 0;
for (const [name, list] of Object.entries(SCENARIOS)) {
  list.forEach(([sheet, cell, value], i) => {
    test(`whatIf ${name}.wi${i} (${sheet}!${cell} = ${value}) agrees with Excel`, () => {
      const g = load(name);
      const excel = load(`${name}.wi${i}`);
      const watch = [...g.formulas.keys()];
      const r = whatIf(g, { set: { [`${sheet}!${cell}`]: value }, watch });
      const flagged = new Set(r.cannotRecalc.map((c) => c.cell));
      const allow = WI_ALLOW[`${name}.${i}`] || {};
      for (const k of watch) {
        const ex = publicValue(excel.vals.get(k));
        comparedCells++;
        if (agrees(ex, r.after[k], g.formulas.get(k).f)) { agreedCells++; continue; }
        // cells the engine says it could not recalculate, deliberate cycles and the allow-list may differ
        const cyc = g.cycleCells.has(k);
        assert.ok(flagged.has(k) || cyc || allow[k], `${k} (${g.formulas.get(k).f}): Excel ${JSON.stringify(ex.v)}, engine ${JSON.stringify(r.after[k].v)}`);
      }
      assert.ok(r.recomputed > 0 && r.recomputed < g.formulas.size, "partial recalculation");
      assert.ok(r.changedCount > 0);
    });
  });
}

test("whatIf: overall agreement with Excel is at least 99% of cells", () => {
  // runs after the scenarios above (node:test runs tests in order within a file)
  assert.ok(comparedCells > 0);
  assert.ok(agreedCells / comparedCells >= 0.99, `${agreedCells}/${comparedCells}`);
});

// ---- function coverage -------------------------------------------------------

const KNOWN_UNSUPPORTED = new Set(["INDIRECT", "OFFSET"]);

test("every function the fixture workbooks use is implemented, except the dependency-hiding ones", () => {
  const supported = new Set(supportedFunctions());
  const used = new Set();
  for (const n of Object.keys(ALLOW)) {
    for (const fc of load(n).formulas.values()) for (const fn of functionsIn(fc.f)) used.add(fn);
  }
  assert.ok(used.size >= 40, `fixtures use ${used.size} functions`);
  const missing = [...used].filter((f) => !supported.has(f) && !KNOWN_UNSUPPORTED.has(f));
  assert.deepEqual(missing, []);
});

test("functions that fast-formula-parser only stubs are served by the fallback", () => {
  const supported = new Set(supportedFunctions());
  const wasStubs = ["MAX", "MIN", "MEDIAN", "LARGE", "COUNTA", "COUNTBLANK", "COUNTIFS", "SUMIFS", "AVERAGEIFS", "MATCH", "LOOKUP", "RANK", "NPV", "IRR", "PMT", "LEN", "UPPER", "XLOOKUP"];
  for (const f of wasStubs) assert.ok(supported.has(f), `${f} must be implemented`);
  for (const f of ["INDIRECT", "OFFSET", "LAMBDA", "FILTER"]) assert.ok(!supported.has(f), `${f} must not be claimed as supported`);
  assert.ok(supportedFunctions().length >= 400);
});
