// Decides whether the action-node relay may fetch a URL.
//
// Kept separate from the server so the policy is unit-testable without binding
// a port, and so the rules are reviewable in one place. An action node in a
// flow issues arbitrary HTTP, which a browser page cannot do across origins --
// but relaying it unconditionally would turn this server into an open proxy,
// usable to reach private networks and to launder traffic. Deny by default.

/// Hosts the relay will fetch. Exact host, or a leading dot for subdomains.
export const ALLOWED_HOSTS = [
  "api.chucknorris.io",
  "huggingface.co",
  ".hf.co",
];

const PRIVATE_V4 =
  /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

export function proxyDecision(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return { allow: false, reason: "not a url" };
  }

  // Only ever speak HTTP(S): file:, gopher: and friends are not ours to relay.
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { allow: false, reason: `protocol ${url.protocol} not relayed` };
  }

  const host = url.hostname.toLowerCase();

  // Block the loopback and private ranges outright, before the allowlist, so a
  // permissive entry can never be turned into a path into the private network.
  if (host === "localhost" || host.endsWith(".localhost") || PRIVATE_V4.test(host)) {
    return { allow: false, reason: "private address" };
  }
  // Cloud metadata endpoints are the classic SSRF target.
  if (host === "169.254.169.254" || host === "metadata.google.internal") {
    return { allow: false, reason: "metadata endpoint" };
  }

  const allowed = ALLOWED_HOSTS.some((entry) =>
    entry.startsWith(".") ? host.endsWith(entry) : host === entry,
  );
  if (!allowed) {
    return { allow: false, reason: `host ${host} is not on the allowlist` };
  }

  return { allow: true, url: url.toString() };
}
