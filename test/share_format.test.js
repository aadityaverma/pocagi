// Share format v1 (lane A2): canonical encoding, golden bytes, signing, strict JSON, schema limits.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canon, signedBytes, DOMAIN } from "../src/share/canon.js";
import { parseStrictJson } from "../src/share/json.js";
import { SCHEMA, LIMITS, validateShare, schemaVersion, filterNodes } from "../src/share/schema.js";
import { signShare, verifyShare, publicKeyHex, signBytes, verifyBytes, peerId, newSeedHex, toHex, fromHex } from "../src/share/sign.js";

const golden = JSON.parse(readFileSync(new URL("./fixtures/share_golden_v1.json", import.meta.url), "utf8"));

const base = () => structuredClone(golden.envelope);

test("canon: sorted keys, no whitespace, serde_json string escapes", () => {
  assert.equal(canon({ b: 1, a: [true, false, null], c: { z: "x", y: 0 } }), '{"a":[true,false,null],"b":1,"c":{"y":0,"z":"x"}}');
  assert.equal(canon({ undef: undefined, k: 1 }), '{"k":1}', "absent keys are omitted, never null");
  assert.equal(canon("\u0001\u001f\"\\\n\r\t\b\f"), '"\\u0001\\u001f\\"\\\\\\n\\r\\t\\b\\f"');
  assert.equal(canon("e\u0301"), '"\u00e9"', "NFC");
  assert.equal(canon(-0), "0");
});

test("canon: refuses what Rust and JS would print differently", () => {
  for (const bad of [NaN, Infinity, 2 ** 53, 1e16, 1e15 + 0.5, 1e-6, 0.000001, 1e21, "\ud800", { "é": 1 }, () => 1, 10n, Symbol("x"), new Date(), new Map()]) {
    assert.throws(() => canon({ v: bad }), /canon/, String(typeof bad));
  }
  assert.equal(canon([2 ** 53 - 1, 1e-5, 123456789012345.5]), "[9007199254740991,0.00001,123456789012345.5]");
});

test("golden fixture: canonical text, signed bytes and signature are fixed", async () => {
  assert.equal(canon(golden.envelope), golden.canonical);
  for (const c of golden.canon_cases) assert.equal(canon(c.input), c.canonical);
  const sb = signedBytes(golden.envelope);
  assert.equal(toHex(sb), golden.signed_bytes_hex);
  assert.equal(toHex(sb.slice(0, 16)), golden.domain_hex);
  assert.equal(DOMAIN, "pocagi.share.v1\0");
  assert.equal(await publicKeyHex(golden.seed_hex), golden.pk);
  assert.equal(await signBytes(sb, golden.seed_hex), golden.sig, "Ed25519 is deterministic");
  assert.equal(await peerId(golden.pk), golden.peer_id);
  // independent implementation (noble) agrees with the WebCrypto path
  const { ed25519 } = await import("@noble/curves/ed25519.js");
  assert.equal(toHex(ed25519.sign(sb, fromHex(golden.seed_hex))), golden.sig);
  assert.ok(ed25519.verify(fromHex(golden.sig), sb, fromHex(golden.pk)));
});

test("canon ignores pk/sig and key order of the input", () => {
  const e = base(), shuffled = Object.fromEntries(Object.entries(e).reverse());
  assert.deepEqual(signedBytes({ ...shuffled, pk: "x", sig: "y" }), signedBytes(e));
});

test("sign and verify round trip; every kind of tampering is caught", async () => {
  const seed = newSeedHex();
  const s = await signShare(base(), seed);
  assert.deepEqual(await verifyShare(s), { state: "valid", ok: true, peerId: await peerId(s.pk) });
  for (const edit of [(x) => { x.question += "!"; }, (x) => { x.nodes[1].rows[0][1] = "9,999"; }, (x) => { x.createdAt = "2026-12-23T10:00:00Z"; }, (x) => { x.extra = 1; }, (x) => { x.sig = "00".repeat(64); }, (x) => { x.pk = "00".repeat(32); }]) {
    const t = structuredClone(s);
    edit(t);
    assert.equal((await verifyShare(t)).ok, false);
  }
  const { sig: _s, ...unsigned } = s;
  assert.equal((await verifyShare(unsigned)).state, "unsigned");
  // another domain does not verify: the swarm envelope domain must not be accepted as a share signature
  const other = await signBytes(new TextEncoder().encode("pocagi.swarm.envelope.v1\0" + canon(base())), seed);
  assert.equal(await verifyBytes(signedBytes(base()), s.pk, other), false);
});

test("unknown extra keys in v1 are ignored by validation but covered by the signature", async () => {
  const e = { ...base(), future: { x: 1 } };
  const s = await signShare(e, newSeedHex());
  assert.equal((await verifyShare(s)).ok, true);
  s.future.x = 2;
  assert.equal((await verifyShare(s)).ok, false);
});

test("version handling", async () => {
  assert.equal(schemaVersion({ schema: SCHEMA }), "ok");
  assert.equal(schemaVersion({ schema: "pocagi.share/v2" }), "newer");
  assert.equal(schemaVersion({ schema: "pocagi.share/v12" }), "newer");
  for (const s of ["pocagi.share/v0", "pocagi.share/v01", "pocagi.share/vx", "pocagi.share", "other/v1", 1, undefined]) assert.equal(schemaVersion({ schema: s }), "invalid", String(s));
  assert.equal((await verifyShare({ ...base(), schema: "pocagi.share/v2" })).state, "newer");
  assert.equal((await verifyShare({ schema: "x" })).state, "invalid");
});

test("strict JSON: duplicate keys, trailing data and depth are refused", () => {
  assert.deepEqual(parseStrictJson('{"a":[1,{"b":null}],"c":"\\u00e9"}'), { a: [1, { b: null }], c: "é" });
  assert.throws(() => parseStrictJson('{"a":1,"a":2}'), /duplicate/);
  assert.throws(() => parseStrictJson('{"a":{"b":1,"b":1}}'), /duplicate/);
  assert.throws(() => parseStrictJson('{"a":1} x'), /trailing/);
  assert.throws(() => parseStrictJson("[".repeat(40) + "]".repeat(40)), /deep/);
  assert.throws(() => parseStrictJson("{'a':1}"));
  assert.equal(Object.getPrototypeOf(parseStrictJson("{}")), Object.prototype);
  assert.equal(parseStrictJson('{"__proto__":1}').__proto__, 1);
});

test("validate: the golden envelope is valid; each cap bites", () => {
  assert.deepEqual(validateShare(golden.envelope, { requireSig: false }), { ok: true, errors: [] });
  assert.equal(validateShare({ ...golden.envelope, pk: golden.pk, sig: golden.sig }).ok, true);
  assert.equal(validateShare(golden.envelope).ok, false, "sig required by default");
  const bad = (edit, re) => {
    const e = base();
    edit(e);
    const v = validateShare(e, { requireSig: false });
    assert.equal(v.ok, false, re);
    assert.match(v.errors.join("|"), re);
  };
  bad((e) => { e.question = ""; }, /question/);
  bad((e) => { e.question = "x".repeat(1001); }, /question/);
  bad((e) => { e.summary = "x".repeat(4001); }, /summary/);
  bad((e) => { e.summary = "see [here](https://x.example)"; }, /markdown/);
  bad((e) => { e.createdAt = "2026-12-22T10:00:00.5Z"; }, /createdAt/);
  bad((e) => { e.createdAt = "2026-13-22T10:00:00Z"; }, /createdAt/);
  bad((e) => { e.citations = Array.from({ length: 13 }, () => ({ label: "a" })); }, /citations/);
  bad((e) => { e.notes = Array.from({ length: 11 }, () => "n"); }, /notes/);
  bad((e) => { e.notes = ["x".repeat(301)]; }, /notes/);
  bad((e) => { e.matchRate = 1.5; }, /matchRate/);
  bad((e) => { e.nodes = Array.from({ length: 201 }, () => ({ type: "divider" })); }, /nodes/);
  bad((e) => { e.nodes = [{ type: "table", columns: ["a"], rows: Array.from({ length: 21 }, () => ["x"]) }]; }, /rows/);
  bad((e) => { e.nodes = [{ type: "table", columns: Array.from({ length: 13 }, () => "c"), rows: [] }]; }, /columns/);
  bad((e) => { e.nodes = [{ type: "table", columns: ["a"], rows: [["x".repeat(201)]] }]; }, /cell/);
  bad((e) => { e.nodes = [{ type: "table", columns: ["a"], rows: [[5]] }]; }, /strings/);
  bad((e) => { e.nodes = [{ type: "section", children: [{ type: "section", children: [{ type: "section", children: [{ type: "text", md: "x" }] }] }] }]; }, /deeper/);
  bad((e) => { e.whatif = { inputs: [{ name: "1bad", label: "x", value: 1 }], outputs: [] }; }, /whatif/);
  bad((e) => { e.whatif = { inputs: [{ name: "a", label: "x", value: NaN }], outputs: [] }; }, /whatif|finite/);
  bad((e) => { e.nodes = [{ type: "text", md: "x".repeat(LIMITS.string + 1) }]; }, /longer/);
  bad((e) => { delete e.nodes; }, /nodes/);
});

test("filterNodes: only allowed types are drawn, the rest is counted", () => {
  const { nodes, dropped } = filterNodes([
    { type: "text", md: "ok" }, { type: "link", label: "x", url: "https://evil.example" }, { type: "button", label: "b" }, { type: "code", code: "x" },
    { type: "input" }, { type: "weird" }, "str", null, { type: "section", title: "s", children: [{ type: "section", title: "n", children: [] }, { type: "stat", label: "a", value: "1" }] },
  ]);
  assert.deepEqual(nodes.map((n) => n.type), ["text", "section"]);
  assert.deepEqual(nodes[1].children.map((n) => n.type), ["stat"]);
  assert.equal(dropped, 8);
});
