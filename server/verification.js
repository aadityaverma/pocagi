// Read-only verification records. Never use a verification to mint credits.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function receiptOwner(uid) {
  return createHash("sha256").update("pocagi:receipt:" + uid).digest("hex");
}
function check(ok) {
  if (!ok) throw new Error("Verification evidence mismatch");
}
function path(dir, owner) {
  check(/^[a-f0-9]{64}$/.test(owner));
  return join(dir, "verification", owner + ".json");
}
export function readVerification(dir, owner) {
  const file = path(dir, owner);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
}
export function saveVerification(dir, owner, link, payment, refund) {
  check(link.amount === 100 && link.currency === "INR" && link.accept_partial === false &&
    /^pocagi_verify_[0-9]+$/.test(link.reference_id) && link.notes?.project === "pocagi" &&
    link.notes?.purpose === "verification_only" && /^plink_[A-Za-z0-9]+$/.test(link.id));
  const previous = readVerification(dir, owner);
  const record = { reference: link.reference_id, linkId: link.id, created: link.created_at,
    checked: Date.now(), amount: 100, status: link.status };
  if (payment) {
    check(link.status === "paid" && link.amount_paid === 100 && link.order_id === payment.order_id &&
      /^order_[A-Za-z0-9]+$/.test(payment.order_id) && payment.captured === true &&
      payment.amount === 100 && payment.currency === "INR" && /^pay_[A-Za-z0-9]+$/.test(payment.id) &&
      link.payments.some(p => p.payment_id === payment.id));
    Object.assign(record, { orderId: payment.order_id, paymentId: payment.id, paid: payment.created_at,
      method: payment.method, status: "captured" });
    if (refund) {
      check(refund.payment_id === payment.id && refund.amount === 100 && refund.currency === "INR" &&
        /^rfnd_[A-Za-z0-9]+$/.test(refund.id) && ["pending","processed","failed"].includes(refund.status));
      record.refundId = refund.id;
      record.requested = refund.created_at;
      record.status = refund.status;
    } else check(!payment.amount_refunded);
  } else check(!refund && ["created","expired","cancelled"].includes(link.status));
  if (previous) {
    check(previous.linkId === record.linkId && (!previous.paymentId || previous.paymentId === record.paymentId));
    check(!previous.refundId || previous.refundId === record.refundId);
    check(previous.status !== "processed" || record.status === "processed");
  }
  mkdirSync(join(dir,"verification"), { recursive:true, mode:0o700 });
  const file = path(dir,owner), tmp = file + "." + randomUUID();
  writeFileSync(tmp, JSON.stringify(record), { mode:0o600, flag:"wx" });
  renameSync(tmp,file);
  return record.status;
}
