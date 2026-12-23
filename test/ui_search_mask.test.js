import { test } from "node:test";
import assert from "node:assert/strict";
import { maskText, maskMessages, hashToken } from "../src/ui/search/mask.js";

const R = (s, o) => maskText(s, o).text;

const table = [
  ["card (Luhn valid, spaced)", "pay 4111 1111 1111 1111 now", "pay [REDACTED:card] now"],
  ["card dashed", "4111-1111-1111-1111", "[REDACTED:card]"],
  ["a mistyped 4-4-4-4 card is still masked (and not half-read as an Aadhaar)", "id 4111 1111 1111 1112", "id [REDACTED:card]"],
  ["a longer digit run is not carved into an Aadhaar", "ref 2345 6789 0123 4567 8", "ref 2345 6789 0123 4567 8"],
  ["aadhaar grouped", "my aadhaar is 2345 6789 0123 ok", "my aadhaar is [REDACTED:aadhaar] ok"],
  ["aadhaar dashed", "2345-6789-0123", "[REDACTED:aadhaar]"],
  ["aadhaar plain 12 digits", "234567890123", "[REDACTED:aadhaar]"],
  ["PAN", "pan ABCDE1234F please", "pan [REDACTED:pan] please"],
  ["PAN lower case", "abcde1234f", "[REDACTED:pan]"],
  ["email", "mail me at Jane.Doe+x@example.co.uk today", "mail me at [REDACTED:email] today"],
  ["indian phone", "call 98765 43210", "call [REDACTED:phone]"],
  ["phone with country code", "call +91 98765 43210 now", "call [REDACTED:phone] now"],
  ["phone with brackets", "(415) 555-2671", "[REDACTED:phone]"],
  ["a year or a short number is left alone", "in 2019 there were 12345 cases", "in 2019 there were 12345 cases"],
  ["plain text untouched", "who won the 2022 world cup", "who won the 2022 world cup"],
];
for (const [name, input, want] of table) test(`mask: ${name}`, () => assert.equal(R(input), want));

test("an Aadhaar number is not half-matched as a phone", () => {
  const r = maskText("aadhaar 2345 6789 0123");
  assert.deepEqual(r.found, { aadhaar: 1 });
  assert.equal(r.text, "aadhaar [REDACTED:aadhaar]");
  assert.ok(!r.text.includes("phone"));
});

test("a card number is not read as an Aadhaar or phone", () => {
  assert.deepEqual(maskText("4111111111111111").found, { card: 1 });
});

test("several kinds in one text are all masked, with counts", () => {
  const r = maskText("a@b.io, c@d.io, ABCDE1234F, 98765 43210");
  assert.deepEqual(r.found, { email: 2, pan: 1, phone: 1 });
});

test("pseudonym mode is consistent, differs by value, and depends on the salt", () => {
  const a = R("a@b.io and a@b.io and c@d.io", { mode: "pseudonym" });
  const [x, y, z] = a.match(/\[email:[0-9a-f]{8}\]/g);
  assert.equal(x, y);
  assert.notEqual(x, z);
  assert.notEqual(R("a@b.io", { mode: "pseudonym", salt: "s1" }), R("a@b.io", { mode: "pseudonym", salt: "s2" }));
  assert.equal(R("A@B.io", { mode: "pseudonym" }), R("a@b.io", { mode: "pseudonym" })); // email case-insensitive
  assert.equal(hashToken("x", "s"), hashToken("x", "s"));
});

test("types filter and non-string input are safe", () => {
  assert.equal(R("a@b.io 98765 43210", { types: ["email"] }), "[REDACTED:email] 98765 43210");
  assert.equal(R(undefined), "");
});

test("maskMessages masks string contents and leaves the rest", () => {
  const msgs = [{ role: "system", content: "be brief" }, { role: "user", content: "mail a@b.io" }, { role: "user", content: [{ type: "image" }] }];
  const r = maskMessages(msgs);
  assert.equal(r.messages[1].content, "mail [REDACTED:email]");
  assert.equal(r.messages[0], msgs[0]);
  assert.equal(r.messages[2], msgs[2]);
  assert.deepEqual(r.found, { email: 1 });
  assert.equal(msgs[1].content, "mail a@b.io"); // input not mutated
});
