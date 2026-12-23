// Per-source and global domain allow/deny lists. A policy is { allow?: string[], deny?: string[] }.
// Entries match the host itself and its subdomains. Deny wins. A non-empty allow list means
// "only these". Callers must surface a denial as a typed `blocked` error, never drop it silently.

const hostOf = (urlOrHost) => {
  try {
    return new URL(String(urlOrHost)).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return String(urlOrHost ?? "").toLowerCase();
  }
};
const norm = (d) => String(d).trim().toLowerCase().replace(/^\*?\./, "").replace(/\.$/, "");
const matches = (host, d) => host === d || host.endsWith(`.${d}`);

/** @returns {{allowed:boolean, domain:string, reason?:"denied"|"not_allowed"}} */
export function checkDomain(urlOrHost, policies = []) {
  const host = hostOf(urlOrHost);
  for (const p of policies) {
    if (!p) continue;
    if ((p.deny ?? []).map(norm).filter(Boolean).some((d) => matches(host, d))) return { allowed: false, domain: host, reason: "denied" };
  }
  for (const p of policies) {
    const allow = (p?.allow ?? []).map(norm).filter(Boolean);
    if (allow.length && !allow.some((d) => matches(host, d))) return { allowed: false, domain: host, reason: "not_allowed" };
  }
  return { allowed: true, domain: host };
}
