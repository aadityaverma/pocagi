# Test payment contracts

`PocagiTabs.sol` holds deposits and pays providers; `TestCredit.sol` is worthless test money. Design: `specs/P1-chain-rail.md`.
Test networks only: not audited.

    npm ci && npm test     # compiles, starts a throwaway local chain, runs the contract and money-path tests

`node build.mjs` writes ABI and bytecode to `out/`.

## Deploying to a test network
Needs `npm ci` in the repo root (for esbuild) and here.

    node deploy/serve.mjs            # http://127.0.0.1:8790, this computer only; Ctrl+C to stop

Open the page in the browser that has your wallet. It asks the wallet to sign two transactions, TestCredit and then
PocagiTabs, checks the code on the chain against this build byte for byte, and shows what to enter on `pay.html`.
The wallet is the only signer: the tool never asks for, reads or stores a private key or recovery phrase. It refuses
every network except the test networks in `src/chain_rail.js`. If you stop half way, open the page and press Deploy
again: a transaction already sent is picked up, not sent twice.
