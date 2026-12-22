// The member's own number for a circle question, computed from the member's own workbook (spec S1 section 4, "Local policy
// still holds"). Runs in the docs worker. The number is returned to the page bridge ONLY to be masked and sent; it never
// goes into the peer log, a citation or any reply text.
//
// Policy, all enforced here and by peer.js `shareGate` (the same gate that guards peers' questions and shares):
//   - only files the owner switched "Answer peers from this file" on for;
//   - the column must be on that file's column allowlist, exactly (an empty allowlist shares nothing with a circle);
//   - at least 3 rows behind the number, a filter must leave at least 3 rows out, the overlap history applies;
//   - only count / sum / mean over one numeric column (mean = avg of the member's rows, an organisation's own number).
// Anything refused, small or missing returns {answered:false}: the engine then sends a masked zero with count 0, so absence
// does not reveal a small organisation.
import { shareGate } from "./peer.js";

const an = (s) => String(s ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
const NO = { answered: false };

/**
 * @param {{column:string, stat:"count"|"sum"|"mean", filter?:{col:string, op:"=", value:string|number}}} q a catalogue question
 * @param {{files:Array, qm:object, graphOf:Function, hist:object, t:number}} env files are peer.js `shared()` entries
 * @returns {Promise<{answered:boolean, value?:number, commit?:object}>}
 */
export async function circleValue(q, env) {
  if (!q || typeof q.column !== "string" || !["count", "sum", "mean"].includes(q.stat)) return NO;
  const { files, qm, graphOf, hist, t } = env;
  for (const f of files) {
    if (!f.parsed?.workbook || !f.flags?.shareAnswers) continue;
    const allow = new Set((f.flags.columns || []).map(an));
    if (!allow.has(an(q.column))) continue;
    if (q.filter && !allow.has(an(q.filter.col))) continue;
    let idx;
    try { idx = qm.getIndex(f.parsed, graphOf(f.parsed.id) ?? null); } catch { continue; }
    for (const info of idx.tables) {
      const ci = qm.findColumn(info, q.column);
      if (ci < 0 || (q.stat !== "count" && info.columns[ci].type === "text")) continue;
      if (q.filter && qm.findColumn(info, q.filter.col) < 0) continue;
      const agg = q.stat === "count" ? [{ fn: "count" }] : [{ fn: q.stat === "mean" ? "avg" : "sum", col: q.column }];
      const query = { kind: "table", file: f.id, table: info.id, ...(q.filter ? { filter: [{ col: q.filter.col, op: "=", value: q.filter.value }] } : {}), agg };
      let gate;
      try { gate = await shareGate(query, f, {}, { qm, graphOf, hist, t }); } catch { continue; }
      if (!gate || gate.refused) continue;
      let r;
      try { r = qm.run([f.parsed], query, { graph: graphOf }); } catch { continue; }
      const v = r?.rows?.[0]?.[0];
      if (r?.error || typeof v !== "number" || !Number.isFinite(v)) continue;
      return { answered: true, value: v, commit: gate.commit };
    }
  }
  return NO;
}
