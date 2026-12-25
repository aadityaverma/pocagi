// Hands the on-chain rail to billing_bridge.js. web/index.html loads this first, and only in a browser that was set up
// on pay.html, so nobody else downloads the signing code.
import { railFromStore } from "./chain_rail.js";
globalThis.pocagiChainRail = railFromStore;
