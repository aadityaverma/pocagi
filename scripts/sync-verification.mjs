// Operator-only GET sync via an authenticated HTTPS proxy. No API secrets here.
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { saveVerification } from "../server/verification.js";

const [owner, linkId] = process.argv.slice(2);
if (!/^[a-f0-9]{64}$/.test(owner) || !/^plink_[A-Za-z0-9]+$/.test(linkId) || !process.env.HTTPS_PROXY) {
  throw new Error("Use an authenticated proxy, wallet receipt ID and Razorpay link ID");
}
function get(path) {
  const raw = execFileSync("curl", ["-q","-fsS","--max-time","15","https://api.razorpay.com/v1/" + path],
    { stdio:["ignore","pipe","ignore"] });
  return JSON.parse(raw);
}
const link = get("payment_links/" + linkId);
let payment, refund;
if (link.status === "paid") {
  const paid = link.payments.filter(p => p.status === "captured" || p.status === "refunded");
  if (paid.length !== 1 || !/^pay_[A-Za-z0-9]+$/.test(paid[0].payment_id)) throw new Error("Review payment identity");
  const id = paid[0].payment_id;
  payment = get("payments/" + id);
  const refunds = get("payments/" + id + "/refunds");
  if (refunds.count > 1) throw new Error("Review multiple refunds");
  refund = refunds.items[0];
}
const dir = join(homedir(),".local/share/pocagi-market");
console.log("Verification synced:",saveVerification(dir,owner,link,payment,refund));
