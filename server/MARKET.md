# Pocagi marketplace switches

Default: no public marketplace, purchases or payouts. The standalone ₹1 verification link is not a wallet order. It grants no credits; its payment events have no matching ledger order (market.js).

## Local checks

From the worktree root run `bash scripts/market-local.sh` after npm ci. The simulator is at http://127.0.0.1:18764/market. Run `bun test server/market.test.js` and `node --test test/billing_bridge.test.js`. For test/e2e/market.spec.cjs use a disposable HOME, the built simulator web_demo, an unused loopback E2E_PORT, matching E2E_LIVE=http://127.0.0.1:PORT and POCAGI_MARKET=simulate. This test uses separate Chromium contexts and stub inference.

## Google accounts

Local launcher: scripts/market-local.sh loads the public ID from ~/.config/pocagi/google-client-id when the environment variable is unset. Use http://localhost:18764/market for sign-in. No OAuth credentials are bundled into the WASM application.

The standalone /market page loads Google Identity Services only after a sign-in click. Set POCAGI_GOOGLE_CLIENT_ID to the dedicated web client ID in the private service environment. No Google client secret, refresh token or Google API access is needed. Authorize the exact development origins http://localhost, http://localhost:18764 and http://127.0.0.1:18764, and the intended site https://pocagi.com. Use the same development origin as the guest wallet to keep its cookie. The chat canvas retains its isolation headers. See https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid and https://developers.google.com/identity/gsi/web/guides/verify-google-id-token .

server/google-account.js verifies signature, audience, issuer, expiry, nonce and verified email. The subject, not email, determines the account. Session tokens are rotated, hashed at rest and expire after seven days. No signup credits. Only an unclaimed simulation wallet may attach to a new account on explicit opt-in. No guest merge into existing accounts, no cross-mode conversion. Back up the ledger and verification directory together. Google sign-in does not grant provider payout approval.

## Before any future activation

For a separate verification receipt, the operator can run `node scripts/sync-verification.mjs OWNER LINK_ID` through a credentialed HTTPS proxy. Use only the intended signed-in wallet's receiptOwner from its own state response. This GET-only import checks the link, payment and refund, saves a private summary outside the web root and never touches credits. The refresh button reloads the latest imported evidence, not Razorpay itself. Resync pending cases before marking complete. One verification link per wallet is supported.

- Release: build.sh accepts POCAGI_MARKET_BUILD=1 for the distinct live rail without test hooks. Only use a reviewed signed release; deploy.sh checks POCAGI_PUBLIC_MARKET=1 before publishing this bridge. Neither setting authorizes deployment. Do not deploy the repository's server/app.ts over the shared VPS server.
- Hosting: run one instance of server/market-service.js, loopback only, POCAGI_MARKET=live and POCAGI_PUBLIC_MARKET=1. Route /market, /api/market and its two hooks to this service. Only the TLS proxy may supply Host pocagi.com and X-Pocagi-Proxy (private shared secret, at least 32 characters). Strip all inbound identity and proxy headers. Let the service authenticate Google sessions; leave the sign-in page accessible. Hooks require raw request bytes, signature and proxy header but no user session. Do not cache these routes.
- Secrets: put runtime values in a private service environment outside the repo, not the build or logs. See market.env.example. Configure payment credentials and an independent payment webhook secret. Preserve and back up the service user's ~/.local/share/pocagi-market/live.json. No horizontal replicas. Test restore and reconcile outstanding holds before switching hosts.
- Purchases: POCAGI_LIVE_PACKS=1 permits new orders from approved POCAGI_PACKS. Leave payment.captured delivery to /api/market/payments-hook running when stopping new sales. Callback and webhook share one order credit. Test refund and dispute procedures separately; this service does not automate clawbacks.
- Providers: onboarding records a request, not KYC approval. After independent verification, map the wallet ID to a verified RazorpayX UPI fund account in POCAGI_APPROVED_PROVIDERS. Never accept payout details from browser requests. Set the agreed integer paise per credit, approve the economics and configure separate RazorpayX credentials, account, source IP allowlist and payout webhook secret.
- Payouts: POCAGI_LIVE_PAYOUTS=1 permits whole earned credits only, at least ₹1, to approved destinations. POCAGI_MAX_DAILY_PAYOUT_PAISE (integer paise, at least 100) caps each provider's pending and paid withdrawals over a rolling 24 hours; without it the service refuses to start with payouts on. Route payout state changes to /api/market/payouts-hook including processed, reversed, rejected, failed and cancelled. Keep reconciliation running when stopping new payouts. Unknown submissions stay reserved; investigate by reference in RazorpayX before manual recovery. Never send a new payout for an unresolved reference.
- Switches are read at startup. Restart only the isolated service after authorized changes. Keep the public gate off until authenticated ingress, live account permissions, reconciliation, backups and release review are complete.

Integration contracts: https://razorpay.com/docs/api/payments/payment-links/create-standard , https://razorpay.com/docs/webhooks/validate-test/ , https://razorpay.com/docs/api/x/payouts/create/vpa?preferred-country=US , https://razorpay.com/docs/webhooks/payouts .
