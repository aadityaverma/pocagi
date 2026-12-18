// Lane D: unit tests for references, names, cycles, partial recalculation, flags, explain and purity.
import test from "node:test";
import assert from "node:assert/strict";
import { makeWorkbook } from "./docs_d_helpers.js";
import { buildGraph, recalc, whatIf, explain, matchReport } from "../src/docs/formula/index.js";

const num = (res, k) => res.values[k].v;

test("references: same sheet, cross-sheet, quoted sheet names, ranges", () => {
  const g = buildGraph(makeWorkbook({
    Inputs: { A1: 10, A2: 20, A3: 30 },
    "My Sheet": { B1: 5, C1: "=Inputs!A1+B1", C2: "=SUM(Inputs!A1:A3)", C3: "='My Sheet'!B1*2", C4: "=SUM($B$1:B1)" },
    Out: { A1: "='My Sheet'!C1+'My Sheet'!C2" },
  }));
  const r = recalc(g);
  assert.equal(num(r, "My Sheet!C1"), 15);
  assert.equal(num(r, "My Sheet!C2"), 60);
  assert.equal(num(r, "My Sheet!C3"), 10);
  assert.equal(num(r, "My Sheet!C4"), 5);
  assert.equal(num(r, "Out!A1"), 75);
});

test("references: a cross-sheet cell is not confused with the same address on another range's sheet", () => {
  // regression: the stock dependency parser de-duplicates ignoring the sheet
  const g = buildGraph(makeWorkbook({
    A: { A1: 1, A2: 2, B1: "=SUM(A1:A2)+Z!A1" },
    Z: { A1: 100 },
  }));
  const r = whatIf(g, { set: { "Z!A1": 200 }, watch: ["A!B1"] });
  assert.equal(r.before["A!B1"].v, 103);
  assert.equal(r.after["A!B1"].v, 203);
});

test("references: whole columns and rows are bounded to the used range", () => {
  const g = buildGraph(makeWorkbook({
    S: { A1: 1, A2: 2, A3: 3, B1: 10, C1: 20, D1: "=SUM(A:A)", D2: "=SUM(1:1)", D3: "=COUNT(A:A)" },
  }));
  const r = recalc(g);
  assert.equal(num(r, "S!D1"), 6);
  assert.equal(num(r, "S!D2"), 1 + 10 + 20 + 6); // row 1 includes D1
  assert.equal(num(r, "S!D3"), 3);
  const w = whatIf(g, { set: { "S!A9": 100 }, watch: ["S!D1"] });
  assert.equal(w.after["S!D1"].v, 106); // an edit just outside the old used range still counts
});

test("references: absolute and mixed addresses behave", () => {
  const g = buildGraph(makeWorkbook({ S: { A1: 2, B1: "=$A$1*3", B2: "=A$1+$A1", B3: "=$a1" } }));
  const r = recalc(g);
  assert.deepEqual([num(r, "S!B1"), num(r, "S!B2")], [6, 4]);
});

test("defined names: workbook-scoped, sheet-scoped and a range name", () => {
  const g = buildGraph(makeWorkbook({
    Inputs: { B2: 0.1, B3: 100, A1: 1, A2: 2, A3: 3 },
    Calc: { A1: "=Rate*Base", A2: "=SUM(Vals)", A3: "=Local+1", B1: 7 },
    Other: { A1: "=Local" },
  }, [
    { name: "Rate", ref: "Inputs!$B$2" },
    { name: "Base", ref: "Inputs!$B$3" },
    { name: "Vals", ref: "Inputs!$A$1:$A$3" },
    { name: "Local", ref: "Calc!$B$1", sheet: "Calc" },
  ]));
  const r = recalc(g);
  assert.equal(num(r, "Calc!A1"), 10);
  assert.equal(num(r, "Calc!A2"), 6);
  assert.equal(num(r, "Calc!A3"), 8);
  assert.equal(r.values["Other!A1"].v, "#NAME?"); // sheet-scoped name is not visible on another sheet
  const w = whatIf(g, { set: { "Inputs!B2": 0.5 }, watch: ["Calc!A1"] });
  assert.equal(w.after["Calc!A1"].v, 50);
  assert.equal(w.recomputed, 1);
  assert.equal(explain(g, "Calc!A1").names.join(), "Rate,Base");
});

test("cycles are detected, not looped, and their dependents are marked", () => {
  const g = buildGraph(makeWorkbook({ S: { A1: "=B1+1", B1: "=A1+1", C1: "=A1*2", D1: "=5", E1: "=A1" } }));
  assert.deepEqual([...g.cycleCells].sort(), ["S!A1", "S!B1", "S!C1", "S!E1"]);
  const r = recalc(g);
  assert.equal(r.values["S!A1"].v, "#CYCLE!");
  assert.equal(r.values["S!C1"].v, "#CYCLE!");
  assert.equal(r.values["S!D1"].v, 5);
  assert.equal(r.cycles.length, 4);
  const self = buildGraph(makeWorkbook({ S: { A1: "=A1+1" } }));
  assert.equal(recalc(self).values["S!A1"].v, "#CYCLE!");
});

test("an edit that creates no cycle but touches one reports it", () => {
  const g = buildGraph(makeWorkbook({ S: { A1: "=B1+1", B1: "=A1+1", C1: "=A1+X1", X1: 3 } }));
  const w = whatIf(g, { set: { "S!X1": 4 }, watch: ["S!C1"] });
  assert.ok(w.cannotRecalc.some((c) => c.cell === "S!C1" && c.kind === "cycle"));
});

test("partial recalculation touches only downstream cells and counts them", () => {
  const g = buildGraph(makeWorkbook({
    S: { A1: 1, A2: 2, B1: "=A1*2", B2: "=A2*2", C1: "=B1+1", D1: "=SUM(B1:B2)", E1: "=C1+D1", F1: "=B2+100" },
  }));
  assert.equal(g.formulas.size, 6);
  const w = whatIf(g, { set: { "S!A1": 10 }, watch: ["S!E1", "S!F1"] });
  assert.equal(w.recomputed, 4); // B1, C1, D1, E1
  assert.equal(w.after["S!E1"].v, 21 + 24);
  assert.equal(w.after["S!F1"].v, w.before["S!F1"].v);
  assert.equal(w.topChanged[0].cell, "S!E1"); // largest absolute change first
  assert.ok(w.topChanged.every((c) => c.cell !== "S!F1"));
  const none = whatIf(g, { set: { "S!A2": 2 } });
  assert.equal(none.changedCount, 0); // same value: recomputed but unchanged
});

test("editing a formula cell replaces it with a constant", () => {
  const g = buildGraph(makeWorkbook({ S: { A1: 1, B1: "=A1*2", C1: "=B1+1" } }));
  const w = whatIf(g, { set: { "S!B1": 50 }, watch: ["S!B1", "S!C1"] });
  assert.equal(w.after["S!B1"].v, 50);
  assert.equal(w.after["S!C1"].v, 51);
});

test("bad edit and watch addresses are rejected, not thrown", () => {
  const g = buildGraph(makeWorkbook({ S: { A1: 1, B1: "=A1" } }));
  const w = whatIf(g, { set: { "Nope!A1": 1, "S!zz": 2, "S!A1": {} }, watch: ["Nope!B1"] });
  assert.equal(w.rejected.length, 4);
});

test("unsupported functions keep cached values and their dependents are flagged", () => {
  const wb = makeWorkbook({
    S: { A1: 1, A2: 2, B1: '=INDIRECT("A"&2)', C1: "=B1+1", D1: "=SUM(A1:A2)", E1: "=FILTER(A1:A2,A1:A2>1)", F1: "=NOW()", G1: "=FROBNICATE(A1)", H1: "=A1" },
  });
  wb.sheets[0].cells.find((c) => c.a === "B1").v = 2;
  wb.sheets[0].cells.find((c) => c.a === "B1").t = "number";
  const g = buildGraph(wb);
  const st = (k) => [g.formulas.get(k).status, g.formulas.get(k).reason];
  assert.match(st("S!B1")[1], /INDIRECT/);
  assert.match(st("S!E1")[1], /FILTER/);
  assert.equal(st("S!F1")[0], "volatile");
  assert.match(st("S!G1")[1], /FROBNICATE/);
  assert.equal(st("S!D1")[0], null);
  const r = recalc(g);
  assert.equal(num(r, "S!B1"), 2); // cached value kept
  assert.equal(num(r, "S!C1"), 3);
  assert.ok(r.stale.some((s) => s.cell === "S!B1"));
  // an edit upstream of B1's formula: B1 can't be refreshed, C1 is recalculated from a stale value
  const g2 = buildGraph(makeWorkbook({ S: { A1: 1, B1: "=OFFSET(A1,0,0)", C1: "=B1+1" } }));
  const w = whatIf(g2, { set: { "S!A1": 9 }, watch: ["S!C1"] });
  const kinds = Object.fromEntries(w.cannotRecalc.map((c) => [c.cell, c.kind]));
  assert.equal(kinds["S!B1"], "unsupported"); // OFFSET(A1,...) is dirty but cannot be refreshed
  assert.equal(kinds["S!C1"], "stale-input"); // recalculated from B1's stale value
  assert.equal(w.after["S!C1"].v, 1); // B1 had no cached value, so it stays empty
  const g3 = buildGraph(makeWorkbook({ S: { A1: 1, Z1: 5, B1: 'INDIRECT("Z"&1)' ? '=INDIRECT("Z"&1)' : "" } }));
  const w3 = whatIf(g3, { set: { "S!A1": 9 } });
  assert.equal(w3.cannotRecalc.find((c) => c.cell === "S!B1").kind, "hidden-dependencies");
});

test("external links, structured references and unknown functions are flagged unsupported", () => {
  const g = buildGraph(makeWorkbook({
    S: { A1: 1, B1: "=[1]Sheet1!A1+1", B2: "=SUM(Table1[Qty])", B3: "=LET(x,1,x+1)", B4: "=A1#", B5: "=SUM(Sheet1:Sheet3!A1)" },
  }));
  for (const k of ["S!B1", "S!B2", "S!B3", "S!B4", "S!B5"]) assert.equal(g.formulas.get(k).status, "unsupported", k);
});

test("string literals do not trigger flags", () => {
  const g = buildGraph(makeWorkbook({ S: { A1: '="INDIRECT(x) [1] Table1[a]"&"!"' } }));
  assert.equal(g.formulas.get("S!A1").status, null);
  assert.equal(recalc(g).values["S!A1"].v, "INDIRECT(x) [1] Table1[a]!");
});

test("XLOOKUP shim", () => {
  const g = buildGraph(makeWorkbook({
    S: { A1: "a", A2: "B", A3: "c", B1: 1, B2: 2, B3: 3, C1: '=XLOOKUP("b",A1:A3,B1:B3)', C2: '=XLOOKUP("z",A1:A3,B1:B3,"none")', C3: '=XLOOKUP("z",A1:A3,B1:B3)', C4: "=XLOOKUP(2.5,B1:B3,A1:A3,,-1)", C5: '=XLOOKUP("c*",A1:A3,B1:B3,,2)', C6: '=XLOOKUP("a",A1:A3,B1:B3,,0,-1)' },
  }));
  const r = recalc(g);
  assert.deepEqual(["C1", "C2", "C3", "C4", "C5", "C6"].map((c) => r.values[`S!${c}`].v), [2, "none", "#N/A", "B", 3, 1]);
});

test("glue: dates become serials, errors map by type, RANK aliases RANK.EQ, IF is untouched", () => {
  const g = buildGraph(makeWorkbook({
    S: { A1: 3, A2: 1, A3: 2, B1: "=DATE(2025,1,15)", B2: "=EDATE(B1,1)", B3: "=1/0", B4: "=IFERROR(1/0,-1)", B5: "=RANK(A1,A1:A3)", B6: '=IF(A1>2,"big","small")', B7: "=MAX(A1:A3)", B8: "=SUMIFS(A1:A3,A1:A3,\">1\")", B9: "=VLOOKUP(2,A1:A3,1,FALSE)", B10: "=NPV(0.1,A1:A3)" },
  }));
  const r = recalc(g);
  assert.equal(num(r, "S!B1"), 45672);
  assert.equal(num(r, "S!B2"), 45703);
  assert.equal(num(r, "S!B3"), "#DIV/0!");
  assert.equal(num(r, "S!B4"), -1);
  assert.equal(num(r, "S!B5"), 1);
  assert.equal(num(r, "S!B6"), "big");
  assert.equal(num(r, "S!B7"), 3);
  assert.equal(num(r, "S!B8"), 5);
  assert.equal(num(r, "S!B9"), 2);
  assert.ok(Math.abs(num(r, "S!B10") - (3 / 1.1 + 1 / 1.21 + 2 / 1.331)) < 1e-9);
  assert.equal(r.values["S!B3"].t, "error");
});

test("explain: formula, direct precedents with values, bounded tree", () => {
  const g = buildGraph(makeWorkbook({
    Inputs: { A1: 2, A2: 3 },
    Calc: { A1: "=Inputs!A1*Inputs!A2", A2: "=A1+1", A3: "=SUM(A1:A2)", A4: "=A3*2" },
  }));
  const e = explain(g, "Calc!A3");
  assert.equal(e.formula, "SUM(A1:A2)");
  assert.equal(e.precedents.length, 1);
  assert.equal(e.precedents[0].kind, "range");
  assert.equal(e.precedents[0].ref, "Calc!A1:A2");
  assert.equal(e.tree.children.length, 2);
  const a2 = e.tree.children.find((c) => c.cell === "Calc!A2");
  assert.equal(a2.children[0].cell, "Calc!A1");
  assert.equal(a2.children[0].children.length, 2); // Inputs!A1, Inputs!A2 leaves
  const e4 = explain(g, "Calc!A4");
  assert.equal(e4.precedents[0].kind, "cell");
  assert.equal(e4.precedents[0].value.v, g.vals.get("Calc!A3") ?? null);
  assert.equal(explain(g, "Inputs!A1").formula, null);
  assert.ok(explain(g, "Nope!A1").error);
});

test("explain: depth and node limits truncate the tree", () => {
  const cells = { A1: 1 };
  for (let i = 2; i <= 60; i++) cells[`A${i}`] = `=A${i - 1}+1`;
  const g = buildGraph(makeWorkbook({ S: cells }));
  const countNodes = (n) => 1 + (n.children || []).reduce((s, c) => s + countNodes(c), 0);
  const shallow = explain(g, "S!A60", { depth: 2 });
  assert.ok(countNodes(shallow.tree) <= 4);
  assert.equal(shallow.tree.children[0].children[0].truncated, true);
  const small = explain(g, "S!A60", { depth: 100, maxNodes: 5 });
  assert.ok(countNodes(small.tree) <= 6);
  assert.ok(JSON.stringify(small).length < 5000);
});

test("explain: a cycle does not recurse forever", () => {
  const g = buildGraph(makeWorkbook({ S: { A1: "=B1+1", B1: "=A1+1" } }));
  const e = explain(g, "S!A1", { depth: 10 });
  assert.ok(JSON.stringify(e.tree).includes('"cycle":true'));
});

test("buildGraph, recalc and whatIf never mutate their input", () => {
  const wb = makeWorkbook({ I: { A1: 1, A2: 2 }, S: { A1: "=SUM(I!A1:A2)", B1: "=A1*2" } });
  const frozen = JSON.stringify(wb);
  const g = buildGraph(wb);
  const before = JSON.stringify([...g.vals]);
  recalc(g);
  const w = whatIf(g, { set: { "I!A1": 100 }, watch: ["S!B1"] });
  assert.equal(w.after["S!B1"].v, 204);
  assert.equal(JSON.stringify(wb), frozen);
  assert.equal(JSON.stringify([...g.vals]), before);
  // a second what-if from the same graph is independent of the first
  assert.equal(whatIf(g, { set: { "I!A1": 5 }, watch: ["S!B1"] }).after["S!B1"].v, 14);
  const set = { "I!A1": 7 };
  whatIf(g, { set });
  assert.deepEqual(set, { "I!A1": 7 });
});

test("matchReport on a workbook with cached values flags a wrong cached value", () => {
  const wb = makeWorkbook({ S: { A1: 2, B1: "=A1*2" } });
  const b1 = wb.sheets[0].cells.find((c) => c.a === "B1");
  b1.t = "number"; b1.v = 4;
  assert.equal(matchReport(buildGraph(wb)).match, 1);
  b1.v = 5;
  const r = matchReport(buildGraph(wb));
  assert.equal(r.mismatch, 1);
  assert.equal(r.mismatches[0].expected, 5);
  assert.equal(r.mismatches[0].actual, 4);
});

test("recalc timing on a 20k-formula workbook is interactive", () => {
  const cells = { A1: 1 };
  for (let i = 2; i <= 20000; i++) cells[`A${i}`] = `=A${i - 1}+1`;
  const g = buildGraph(makeWorkbook({ S: cells }));
  const r = recalc(g);
  assert.equal(r.values["S!A20000"].v, 20000);
  assert.ok(r.ms < 5000, `${r.ms} ms`);
  const w = whatIf(g, { set: { "S!A1": 5 }, watch: ["S!A20000"] });
  assert.equal(w.after["S!A20000"].v, 20004);
});

test("INDEX on another sheet reads that sheet (single cell, 2-D, and with MATCH)", () => {
  const wb = { names: [], sheets: [
    { name: "Main", hidden: false, range: "A1:C1", merges: [], tables: [], cells: [
      { a: "A1", t: "number", v: 0, f: "INDEX(Data!B1:B3,2)" },
      { a: "B1", t: "number", v: 0, f: "INDEX(Data!A1:B3,3,2)" },
      { a: "C1", t: "number", v: 0, f: 'INDEX(Data!B1:B3,MATCH("y",Data!A1:A3,0))' } ] },
    { name: "Data", hidden: false, range: "A1:B3", merges: [], tables: [], cells: [
      { a: "A1", t: "string", v: "x" }, { a: "B1", t: "number", v: 10 },
      { a: "A2", t: "string", v: "y" }, { a: "B2", t: "number", v: 42 },
      { a: "A3", t: "string", v: "z" }, { a: "B3", t: "number", v: 99 } ] } ] };
  const { values } = recalc(buildGraph(wb));
  assert.deepEqual(["Main!A1", "Main!B1", "Main!C1"].map((k) => values[k].v), [42, 99, 42]);
});
