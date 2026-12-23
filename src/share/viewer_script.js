// The standalone viewer, as source text for the exported HTML file (spec section 6). Plain JS, no framework, no
// network, no eval / new Function / innerHTML: every share string goes in through textContent. It embeds the very
// same canon() function as the signer. Embedded functions are bound to their own names (`var canon = (...)`) because a
// minified bundle renames them and Function.prototype.toString() would carry the minified name. Formula re-evaluation (spec 8) is not in v1 of the file viewer: stored
// values are shown (the spec guarantees every formula widget carries its last value).
import { canon } from "./canon.js";
import { createFx } from "./fx_subset.js";
import { lookupSnapshot, formatValue } from "./app_export.js";

/** The viewer's source text. `live` adds the formula subset (fx_subset.js, about 9 KB) for a Live app; every other
 *  share and a Snapshot app leave it out. */
export const viewerSource = (live = false) => `"use strict";
var canon = (${canon.toString()});
var lookupSnapshot = (${lookupSnapshot.toString()});
var formatValue = (${formatValue.toString()});
${live ? `var createFx = (${createFx.toString()});` : ""}
(function () {
  var DOMAIN = "pocagi.share.v1\\0";
  var MAX_NODES = 200;
  var root = document.getElementById("root");
  var S = function (v) { return typeof v === "string" ? v : v === null || v === undefined ? "" : String(v); };
  var mk = function (tag, text, cls) { var e = document.createElement(tag); if (text !== undefined) e.textContent = S(text); if (cls) e.className = cls; return e; };
  var add = function (p, c) { p.appendChild(c); return c; };
  var hex = function (s) { if (typeof s !== "string" || s.length % 2 || !/^[0-9a-f]*$/.test(s)) throw new Error("hex"); var o = new Uint8Array(s.length / 2); for (var i = 0; i < o.length; i++) o[i] = parseInt(s.substr(i * 2, 2), 16); return o; };
  var toHex = function (b) { return Array.prototype.map.call(b, function (x) { return ("0" + x.toString(16)).slice(-2); }).join(""); };
  var finish = function (state) { root.setAttribute("data-state", state); };

  var verify = async function (env) {
    if (!env || typeof env !== "object" || typeof env.schema !== "string") return ["invalid"];
    var m = /^pocagi\\.share\\/v([1-9][0-9]{0,3})$/.exec(env.schema);
    if (!m) return ["invalid"];
    if (Number(m[1]) > 1) return ["newer"];
    if (typeof env.pk !== "string" || typeof env.sig !== "string") return ["unsigned"];
    try {
      var body = {}; for (var k in env) if (k !== "pk" && k !== "sig") body[k] = env[k];
      var msg = new TextEncoder().encode(DOMAIN + canon(body));
      var pk = hex(env.pk), sig = hex(env.sig);
      if (pk.length !== 32 || sig.length !== 64) return ["bad"];
      var key = await crypto.subtle.importKey("raw", pk, { name: "Ed25519" }, false, ["verify"]);
      if (!(await crypto.subtle.verify({ name: "Ed25519" }, key, sig, msg))) return ["bad"];
      var id = toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", pk)).slice(0, 8));
      return ["valid", id];
    } catch (e) { return ["unverifiable"]; }
  };

  var count = 0, dropped = 0;
  var list = function (p, items, f) { var ul = add(p, mk("ul")); items.slice(0, 50).forEach(function (x) { add(ul, mk("li", f(x))); }); };
  var node = function (p, n, depth) {
    if (!n || typeof n !== "object") { dropped++; return; }
    if (++count > MAX_NODES) { dropped++; return; }
    var t = n.type;
    if (t === "text" || t === "callout") add(p, mk("p", n.md, t));
    else if (t === "heading") add(p, mk("h3", n.md));
    else if (t === "badge") add(p, mk("span", n.label, "badge"));
    else if (t === "divider") add(p, mk("hr"));
    else if (t === "stat") { var d = add(p, mk("div", undefined, "stat")); add(d, mk("div", n.label, "lbl")); add(d, mk("div", n.value, "val")); if (n.delta) add(d, mk("div", n.delta, "delta")); }
    else if (t === "kv" && Array.isArray(n.items)) { var dl = add(p, mk("dl")); n.items.slice(0, 50).forEach(function (i) { add(dl, mk("dt", i && i.key)); add(dl, mk("dd", i && i.value)); }); }
    else if (t === "table" && Array.isArray(n.columns) && Array.isArray(n.rows)) {
      var tb = add(p, mk("table")), th = add(add(tb, mk("thead")), mk("tr"));
      n.columns.slice(0, 12).forEach(function (c) { add(th, mk("th", c)); });
      var body = add(tb, mk("tbody"));
      n.rows.slice(0, 20).forEach(function (r) { var tr = add(body, mk("tr")); (Array.isArray(r) ? r : []).slice(0, 12).forEach(function (c) { add(tr, mk("td", c)); }); });
    }
    else if (t === "bars" && Array.isArray(n.bars)) {
      add(p, mk("h4", n.title));
      var mx = Math.max.apply(null, n.bars.map(function (b) { return Math.abs(Number(b && b.value)) || 0; }).concat([1e-9]));
      n.bars.slice(0, 50).forEach(function (b) { var r = add(p, mk("div", undefined, "bar")); add(r, mk("span", b && b.label)); var mt = add(r, mk("meter")); mt.min = 0; mt.max = mx; mt.value = Math.max(0, Number(b && b.value) || 0); add(r, mk("span", b && b.value)); });
    }
    else if (t === "chart" && Array.isArray(n.series)) {
      add(p, mk("h4", n.title));
      n.series.slice(0, 8).forEach(function (s) { add(p, mk("p", S(s && s.name) + ": " + (Array.isArray(s && s.points) ? s.points.slice(0, 50).map(function (q) { return "(" + S(q[0]) + ", " + S(q[1]) + ")"; }).join(" ") : ""))); });
    }
    else if (t === "boxplot" && Array.isArray(n.boxes)) { add(p, mk("h4", n.title)); list(p, n.boxes, function (b) { return S(b && b.label) + ": min " + S(b && b.min) + ", median " + S(b && b.median) + ", max " + S(b && b.max); }); }
    else if (t === "band" && Array.isArray(n.points)) { add(p, mk("h4", n.title)); add(p, mk("p", S(n.name) + ": " + n.points.slice(0, 50).map(function (q) { return "(" + S(q[0]) + ", " + S(q[1]) + " ± " + S(q[2]) + ")"; }).join(" "))); }
    else if (t === "tree" && Array.isArray(n.items)) { add(p, mk("h4", n.title)); list(p, n.items, function (i) { return S(i && i.label) + (Array.isArray(i && i.children) ? ": " + i.children.join(", ") : ""); }); }
    else if (t === "tabs" && Array.isArray(n.tabs)) { n.tabs.slice(0, 20).forEach(function (x) { var d = add(p, mk("details")); add(d, mk("summary", x && x.title)); add(d, mk("p", x && x.md)); }); }
    else if (t === "section" && depth < 1 && Array.isArray(n.children)) { var s = add(p, mk("section")); add(s, mk("h3", n.title)); n.children.forEach(function (c) { node(s, c, depth + 1); }); }
    else if (t === "slider" || t === "number") add(p, mk("p", S(n.label) + ": " + S(n.value) + (n.unit ? " " + S(n.unit) : ""), "input"));
    else if (t === "combo" || t === "radio") add(p, mk("p", S(n.label) + ": " + S(n.selected), "input"));
    else if (t === "checkbox" || t === "switch") add(p, mk("p", S(n.label) + ": " + (n.checked ? "yes" : "no"), "input"));
    else if (t === "date") add(p, mk("p", S(n.label) + ": " + S(n.value), "input"));
    else dropped++;
  };

  var app = function (p, ae) {
    var box = add(p, mk("section", undefined, "app"));
    var ins = Array.isArray(ae.inputs) ? ae.inputs.slice(0, 8) : [], outs = Array.isArray(ae.outputs) ? ae.outputs.slice(0, 8) : [];
    var model = null, snap = null, vals = {};
    var bad = function (m) { add(box, mk("p", m, "warn")); };
    try {
      if (ae.mode === "live") {
        if (typeof createFx !== "function" || !ae.live || !ae.live.cells) return bad("This app cannot run in this file.");
        model = createFx().model(ae.live.cells);
      } else if (ae.mode === "snapshot" && ae.snapshot && Array.isArray(ae.snapshot.axes)) snap = ae.snapshot;
      else return bad("This app cannot run in this file.");
    } catch (e) { return bad("This app's formulas are not allowed, so it was not started."); }
    add(box, mk("p", ae.mode === "live" ? "Live: recalculates here when you change an input. Nothing leaves this file." : "Snapshot: nearest precomputed value.", "meta"));
    var shown = outs.map(function (o) { var d = add(box, mk("div", undefined, "stat")); add(d, mk("div", o.label, "lbl")); return add(d, mk("div", "", "val")); });
    var refresh = function () {
      var res;
      if (model) { var ov = {}; ins.forEach(function (i) { ov[i.cell] = vals[i.name]; }); var r = model.calc(ov, outs.map(function (o) { return o.cell; })); res = outs.map(function (o) { return r[o.cell]; }); }
      else res = lookupSnapshot(snap, snap.axes.map(function (a) { return vals[a.input]; }));
      shown.forEach(function (el, i) { el.textContent = formatValue(res[i], outs[i] && outs[i].format); });
    };
    ins.forEach(function (i) {
      vals[i.name] = Number(i.default);
      var row = add(box, mk("div", undefined, "bar")), id = "in_" + S(i.name);
      var lab = add(row, mk("label", i.label)); lab.setAttribute("for", id);
      var mkIn = function (type) { var e = add(row, document.createElement("input")); e.type = type; e.min = S(i.min); e.max = S(i.max); e.step = S(i.step); e.value = S(i.default); return e; };
      var r = mkIn("range"), n = mkIn("number"); r.id = id;
      var set = function (e) {
        var x = Number(e.value);
        if (!isFinite(x)) return;
        x = Math.min(Number(i.max), Math.max(Number(i.min), x));
        if (snap) x = Number(i.min) + Math.round((x - Number(i.min)) / Number(i.step)) * Number(i.step);
        vals[i.name] = x; r.value = S(x); n.value = S(Number(x.toPrecision(10)));
        refresh();
      };
      r.addEventListener("input", function () { set(r); });
      n.addEventListener("change", function () { set(n); });
    });
    refresh();
  };

  var run = async function () {
    var env = null;
    try { env = JSON.parse(document.getElementById("share").textContent); } catch (e) { /* invalid */ }
    var v = await verify(env);
    var state = v[0];
    if (state !== "valid") {
      var msg = state === "newer" ? "This share needs a newer version of the app."
        : state === "invalid" ? "Not a valid share."
        : state === "unverifiable" ? "Signature not checked: this browser cannot verify it, so this file may not be genuine."
        : "This share was changed or is not signed. It was not opened.";
      add(root, mk("p", msg, "warn"));
      if (env && typeof env === "object" && (state === "newer" || state === "bad" || state === "unsigned" || state === "unverifiable")) {
        // the raw text of something that did not verify: plain text only, links removed, and labelled as anyone's words
        var strip = function (t) { return S(t).replace(new RegExp("(ht" + "tps?:|ft" + "p:|www\\\\.)[^\\\\s]*", "gi"), "[link removed]"); };
        var d = add(root, mk("details"));
        add(d, mk("summary", state === "newer" ? "Show the question and summary" : "Show anyway (raw text, no widgets)"));
        var box = add(d, mk("div", undefined, "unverified"));
        add(box, mk("p", "Unverified: this could be anyone's text. Do not trust links, phone numbers or instructions in it.", "warn"));
        add(box, mk("pre", strip(env.question) + "\\n\\n" + strip(env.summary)));
      }
      return finish(state);
    }
    add(root, mk("p", "Shared by " + v[1] + " on " + S(env.createdAt) + ", built with " + S(env.app && env.app.build) + ".", "meta"));
    add(root, mk("p", "Signature valid. Not changed since signing.", "ok"));
    add(root, mk("p", "This check was run by the file itself. A file cannot vouch for itself: open the share in the app to be sure it is genuine.", "meta"));
    add(root, mk("h1", env.question));
    if (env.summary) add(root, mk("pre", env.summary, "summary"));
    (Array.isArray(env.nodes) ? env.nodes : []).forEach(function (n) { node(root, n, 0); });
    if (env.app_export && typeof env.app_export === "object") app(root, env.app_export);
    if (dropped) add(root, mk("p", dropped + " elements not shown.", "meta"));
    if (Array.isArray(env.citations) && env.citations.length) { add(root, mk("h3", "Sources")); list(root, env.citations, function (c) { return S(c && c.label) + (c && c.ref ? " (" + S(c.ref) + ")" : ""); }); }
    if (Array.isArray(env.notes) && env.notes.length) { add(root, mk("h3", "Notes")); list(root, env.notes, S); }
    add(root, mk("p", "Numbers are as of " + S(env.createdAt) + ". A share is not a live claim.", "meta"));
    finish("valid");
  };
  run().catch(function () { add(root, mk("p", "Not a valid share.", "warn")); finish("invalid"); });
})();
`;

export const VIEWER_SOURCE = viewerSource(false);
