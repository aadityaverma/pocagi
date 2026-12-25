# P1: on-chain payment rail for the Priority lane (test networks only)

A second rail beside `mock`. Buyers lock test tokens in a contract; providers are paid from signatures the buyer's
browser already produces while an answer streams. No server, no operator, no pocagi token.

## Why a running tab
An answer costs a tiny amount, less than a transaction. So each (buyer, provider) pair has one **tab** covering many
answers. The chain sees at most: deposit, open tab, claim, reclaim.

    buyer wallet  --deposit + authorise browser key-->  PocagiTabs contract
    buyer browser --tab voucher (on Assign)---------->  provider browser --openTab-->  contract (funds now locked)
    buyer browser --running total (every receipt)---->  provider browser --claim---->  contract pays provider

## Parts
| Part | Where |
|---|---|
| `PocagiTabs.sol`: deposits, tabs, claims, reclaim. No owner, no upgrade, no fee | chain |
| `src/chain_rail.js`: browser key, EIP-712 signing and checking, tab ledger, chain reads | browser |
| `src/chain_bridge.js`: loaded by the app only in a browser set up on `pay.html` | browser |
| `src/chain_abi.js`: the ABI and EIP-712 encoding the rail needs, nothing more | browser |
| `pay.html` + `src/chain_pay.js`: connect wallet, deposit, secure, claim, withdraw. Every transaction is a click | browser |
| `swarm/{paid,agent_paid}.rs`: picks the rail at run time, carries the signatures | browser (wasm) |
| VPS | nothing |

## Money rules
1. Unit: 1 millicredit = 1 token base unit (6 decimals), so 1 credit = 0.001 token.
2. The browser key only signs vouchers and totals. It holds no funds and cannot withdraw. A stolen key can spend at most
   the deposit, until the owner revokes it. Open tabs keep the key they were opened with, so revoking cannot cancel a debt.
3. A provider is certain of payment only once its tab is open on-chain. Before that it risks at most `UNSECURED_MC`.
4. Totals only rise. The contract pays the difference between the new total and what it already paid.
5. Only the provider can claim. After `expiry + CLAIM_WINDOW` the buyer can take back what was not claimed.
6. Chat text, prompts, models and swarm ids never go on-chain. Addresses, amounts and times do, permanently.

## Design choices
| Need | Answer |
|---|---|
| Buyers pay up front | `deposit` + `openTab` lock funds per provider |
| ed25519 swarm keys, secp256k1 wallets | The buyer's browser key is secp256k1. The provider's payout address travels in its bid, inside the ed25519-signed envelope; the buyer's voucher rail data is inside the ed25519-signed voucher |
| A payee that can't be confused | Payment names a 20-byte address, never the 8-byte peer id |
| Bounded payouts | Paid from locked deposits, capped by the tab, and there is no owner |
| Real settlement | Direct ERC-20 transfer from the contract |

## Limits
- One origin, one browser key: two tabs of the same site share the tab ledger in localStorage, without a lock.
- `test/e2e/chain_pay.spec.cjs` (real browsers) needs a machine with a working browser and `npm ci` in `contracts/`.
- Signatures prove what the buyer agreed to pay, not that an answer is good. Existing spot checks and reputation cover
  that; a buyer who stops signing risks about one receipt window.
- `RPC` endpoints see the page's IP address and the addresses it asks about.
- Real networks are refused by an allowlist in code (31337, 84532, 80002). Removing it needs a contract audit and legal
  and tax advice first.
