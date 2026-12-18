// Majority vote over N parsed widget replies. Pure; no model, no DOM.
//
// A reply is either a node array or a record `{nodes, issues}` (what runUiTurn
// returns). Replies whose issues include "parse_failed" (or with no nodes) are
// invalid and do not vote.
//
// Algorithm
//  1. pattern(reply): the MULTISET of node types over the whole tree (children
//     and any nested arrays of typed nodes are walked), sorted and joined, e.g.
//     "button,section,slider,text". Order is ignored on purpose: two replies
//     with the same widgets in a different order are the same answer shape.
//  2. The pattern with the most valid replies wins.
//  3. Tie between patterns: the one whose reply appears first (lowest index)
//     wins, i.e. "first valid". `ties` lists every pattern that tied at the top.
//  4. Among replies with the winning pattern, the winner is the medoid: the
//     reply with the highest mean similarity to the other members (ties: lowest
//     index). With one member it is that member.
//
// similarity(a, b) = 0.5 * typeJaccard + 0.5 * textJaccard
//   typeJaccard: multiset Jaccard of node types, sum(min counts) / sum(max counts)
//   textJaccard: Jaccard of the sets of lowercase alphanumeric tokens drawn from
//                every string value in the tree except `type` (both empty -> 1).
// Within one pattern typeJaccard is 1, so the medoid is chosen by text overlap.

const isNode = (v) => v && typeof v === "object" && typeof v.type === "string";

function walk(value, visit) {
  if (Array.isArray(value)) for (const v of value) walk(v, visit);
  else if (value && typeof value === "object") {
    if (isNode(value)) visit(value);
    for (const v of Object.values(value)) if (v && typeof v === "object") walk(v, visit);
  }
}

export function typeCounts(nodes) {
  const c = new Map();
  walk(nodes, (n) => c.set(n.type, (c.get(n.type) ?? 0) + 1));
  return c;
}

export function patternOf(nodes) {
  const out = [];
  for (const [t, k] of typeCounts(nodes)) for (let i = 0; i < k; i++) out.push(t);
  return out.sort().join(",");
}

export function textTokens(nodes) {
  const toks = new Set();
  const take = (v, key) => {
    if (typeof v === "string") {
      if (key !== "type") for (const t of v.toLowerCase().match(/[a-z0-9]+/g) ?? []) toks.add(t);
    } else if (Array.isArray(v)) v.forEach((x) => take(x, key));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) take(x, k);
  };
  take(nodes);
  return toks;
}

export function similarity(a, b) {
  const ca = typeCounts(a), cb = typeCounts(b);
  let inter = 0, union = 0;
  for (const t of new Set([...ca.keys(), ...cb.keys()])) {
    const x = ca.get(t) ?? 0, y = cb.get(t) ?? 0;
    inter += Math.min(x, y);
    union += Math.max(x, y);
  }
  const typeSim = union ? inter / union : 1;
  const ta = textTokens(a), tb = textTokens(b);
  let ti = 0;
  for (const t of ta) if (tb.has(t)) ti++;
  const tu = ta.size + tb.size - ti;
  return 0.5 * typeSim + 0.5 * (tu ? ti / tu : 1);
}

const nodesOf = (r) => (Array.isArray(r) ? r : r?.nodes ?? []);
const isValid = (r) => {
  if (!r) return false;
  if (!Array.isArray(r) && (r.issues ?? []).includes("parse_failed")) return false;
  return nodesOf(r).length > 0;
};

/**
 * @returns {{winner, winnerIndex, pattern, agreement, ties, valid, n}}
 *   winner: the chosen reply (as passed in) or null if none valid.
 *   agreement: share of VALID replies with the winning pattern (0 if none valid).
 *   ties: patterns tied for most votes (length 1 when there is no tie).
 */
export function vote(replies) {
  const n = replies.length;
  const groups = new Map(); // pattern -> indices, in first-seen order
  replies.forEach((r, i) => {
    if (!isValid(r)) return;
    const p = patternOf(nodesOf(r));
    if (!groups.has(p)) groups.set(p, []);
    groups.get(p).push(i);
  });
  const valid = [...groups.values()].reduce((s, g) => s + g.length, 0);
  if (!valid) return { winner: null, winnerIndex: -1, pattern: null, agreement: 0, ties: [], valid: 0, n };
  const best = Math.max(...[...groups.values()].map((g) => g.length));
  const ties = [...groups].filter(([, g]) => g.length === best).map(([p]) => p);
  const pattern = ties[0]; // Map keeps first-seen order -> first valid wins
  const members = groups.get(pattern);
  let winnerIndex = members[0], top = -1;
  if (members.length > 2) {
    for (const i of members) {
      const s = members.reduce((acc, j) => (j === i ? acc : acc + similarity(nodesOf(replies[i]), nodesOf(replies[j]))), 0) / (members.length - 1);
      if (s > top + 1e-12) { top = s; winnerIndex = i; }
    }
  }
  return { winner: replies[winnerIndex], winnerIndex, pattern, agreement: best / valid, ties, valid, n };
}
