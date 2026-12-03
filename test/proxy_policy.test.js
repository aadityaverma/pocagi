import { test } from "node:test";
import assert from "node:assert/strict";
import { proxyDecision } from "../src/proxy_policy.js";

test("an allowlisted host is relayed", () => {
  assert.equal(proxyDecision("https://api.chucknorris.io/jokes/random").allow, true);
});

test("a subdomain entry matches its subdomains", () => {
  assert.equal(proxyDecision("https://cdn-lfs.hf.co/x").allow, true);
});

test("an unlisted host is refused", () => {
  const d = proxyDecision("https://example.com/");
  assert.equal(d.allow, false);
  assert.match(d.reason, /allowlist/);
});

test("loopback is refused even though it is not on the allowlist anyway", () => {
  for (const u of ["http://localhost:8787/", "http://127.0.0.1/", "http://10.0.0.5/"]) {
    const d = proxyDecision(u);
    assert.equal(d.allow, false, u);
    assert.equal(d.reason, "private address");
  }
});

test("cloud metadata endpoints are refused", () => {
  // 169.254.0.0/16 is link-local, so the private-range check catches the AWS
  // address first. What matters is that it is refused, not which rule fired.
  assert.equal(proxyDecision("http://169.254.169.254/latest/meta-data/").allow, false);
  // This one is a name, not an address, so it needs its own rule.
  assert.equal(
    proxyDecision("http://metadata.google.internal/computeMetadata/v1/").reason,
    "metadata endpoint",
  );
});

test("non-http protocols are never relayed", () => {
  assert.match(proxyDecision("file:///etc/passwd").reason, /not relayed/);
});

test("garbage is refused rather than throwing", () => {
  assert.equal(proxyDecision("not a url at all").allow, false);
});

test("the private check runs before the allowlist", () => {
  // A host that is somehow both must still be refused.
  const d = proxyDecision("http://127.0.0.1/huggingface.co");
  assert.equal(d.reason, "private address");
});
