import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";

const googleKeys = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"),
  { timeoutDuration: 5000, cooldownDuration: 30000 });
const random = () => randomBytes(32).toString("hex");
const digest = value => createHash("sha256").update(value).digest("hex");
const ttl = 7 * 86400;
// Pending sign-ins: 5 minutes each, at most PER_IP per client address, at most MAX_PENDING in all.
// When full, the oldest is dropped instead of refusing, so nobody can fill the table to block sign-in.
export const SIGNIN_TTL_MS = 300000, SIGNIN_PER_IP = 8, MAX_PENDING = 2048;
function check(condition) {
  if (!condition) throw new Error("Account verification failed");
}
export function googleAccounts(clientId, keys = googleKeys) {
  if (clientId) check(/^[0-9]+-[a-z0-9_-]+\.apps\.googleusercontent\.com$/i.test(clientId));
  function session(d, token) {
    const active = d.sessions?.[digest(token)];
    return active?.expires > Date.now() && d.accounts?.[active.subject] || null;
  }
  async function verify(credential, nonce) {
    check(clientId && typeof credential === "string" && credential.length < 12000);
    const {payload:p} = await jwtVerify(credential, keys, {
      algorithms:["RS256"], issuer:["https://accounts.google.com","accounts.google.com"],
      audience:clientId, requiredClaims:["sub","iat","exp","nonce"], maxTokenAge:"5m", clockTolerance:10,
    });
    check(p.nonce === nonce && p.aud === clientId && (!p.azp || p.azp === clientId) &&
      p.email_verified === true && typeof p.email === "string" && p.email.length <= 320 &&
      typeof p.sub === "string" && p.sub.length > 0 && p.sub.length <= 255);
    return { subject:digest("google:" + p.sub), email:p.email };
  }
  async function handle(d, token, q, guestId, ip = null) {
    const now = Date.now(), key = digest(token);
    d.accounts ??= {};
    d.sessions ??= {};
    d.signins ??= {};
    for (const table of [d.signins,d.sessions]) {
      for (const [id,r] of Object.entries(table)) if (r.expires <= now) delete table[id];
    }
    const user = session(d, token);
    const guest = guestId && d.users[guestId];
    const attachable = !!(guest && !guest.account);
    if (q.op === "identity") {
      return { data:{ enabled:!!clientId, attachable, account:user ? {
        email:user.email, id:user.id, created:user.created,
      } : null } };
    }
    if (q.op === "logout") {
      delete d.sessions[key];
      delete d.signins[key];
      return { data:{signedOut:true}, token:"", age:0 };
    }
    check(clientId && !user);
    const next = random();
    if (q.op === "googleStart") {
      delete d.signins[key];
      const from = ip ? digest("ip:" + ip) : null;
      if (from) check(Object.values(d.signins).filter(r => r.from === from).length < SIGNIN_PER_IP);
      const pending = Object.entries(d.signins).sort((x, y) => x[1].expires - y[1].expires);
      while (pending.length >= MAX_PENDING) delete d.signins[pending.shift()[0]];
      const nonce = random();
      d.signins[digest(next)] = {nonce, expires:now+SIGNIN_TTL_MS, guestId:attachable ? guestId : null, from};
      return {data:{clientId,nonce}, token:next, age:SIGNIN_TTL_MS/1000};
    }
    const flow = d.signins[key];
    check(q.op === "googleFinish" && flow && flow.expires > now);
    const {subject,email} = await verify(q.credential,flow.nonce);
    check(flow.expires > Date.now());
    delete d.signins[key];
    const created = !d.accounts[subject];
    const attach = created && q.attach === true;
    if (attach) check(attachable && guestId === flow.guestId);
    const account = d.accounts[subject] ??= {
      id: random().slice(0,20), uid:attach ? guestId : digest("wallet:" + subject), created:now,
    };
    // Claim the original ledger in place. Orders, receipts and holds never move.
    if (attach) guest.account = account.id;
    account.email = email;
    d.sessions[digest(next)] = { subject, expires:now+ttl*1000 };
    return { data:{created,attached:attach}, token:next, age:ttl };
  }
  return {session,handle};
}
