# Test payment contracts

`PocagiTabs.sol` holds deposits and pays providers; `TestCredit.sol` is worthless test money. Design: `specs/P1-chain-rail.md`.
Test networks only: not audited.

    npm ci && npm test     # compiles, starts a throwaway local chain, runs the contract and money-path tests

`node build.mjs` writes ABI and bytecode to `out/`. Nothing here deploys to a network or holds a key.
