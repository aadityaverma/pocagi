// Ordered shard sources for peer model sharing (backlog 2.9b).
//
//   Cache API hit  (handled by prefetchViaPeers: cached shards are skipped)
//   -> lane I2's WebRTC data-channel peers (src/model_share.js)
//   -> Helia, by CID looked up from the sha256 the HF tree API publishes (capped, room-only)
//   -> null  (WebLLM then downloads from Hugging Face)
//
// Every byte from every non-HF source goes through verifyShard() against the
// HF-published sha256 + size: that hash is the only trust anchor. After a shard
// is verified (from a peer, or from HF and found in the Cache API) it is handed to
// Helia (`provide`) so other browsers can fetch it by CID.
import { verifyShard } from "./model_share.js";

export class ShardSource {
  /**
   * @param {object} o
   * @param {() => Promise<{fetch,provide}|null>} o.helia lazy getter; null/throw = unavailable
   * @param {{getShard:Function}|null} o.peers the I2 ModelShare hub
   * @param {number} [o.heliaTimeoutMs] hard cap on one Helia attempt (stall timeout lives inside fetch)
   */
  constructor({ helia, peers, heliaTimeoutMs = 8_000 }) {
    this.getHelia = helia;
    this.peers = peers;
    this.heliaTimeoutMs = heliaTimeoutMs;
    this.stats = { helia: 0, heliaRejected: 0, heliaMiss: 0, peers: 0, fallbacks: 0, provided: 0 };
  }

  async fromHelia(url, expected) {
    let h = null;
    try {
      h = await this.getHelia?.();
    } catch {
      h = null;
    }
    if (!h) return null;
    let bytes = null;
    let timer;
    try {
      bytes = await Promise.race([
        h.fetch(expected.sha256, expected.size),
        new Promise((r) => {
          timer = setTimeout(() => r(null), this.heliaTimeoutMs);
        }),
      ]);
    } catch {
      bytes = null;
    } finally {
      clearTimeout(timer);
    }
    if (!bytes) {
      this.stats.heliaMiss++;
      return null;
    }
    if (!(await verifyShard(bytes, expected))) {
      this.stats.heliaRejected++;
      return null;
    }
    this.stats.helia++;
    return bytes;
  }

  /** Verified bytes or null. `expected` = {sha256,size} from the HF tree API. */
  async get(url, expected) {
    if (!expected?.sha256) return null;
    // Mesh peers first: they answer in milliseconds (no candidates -> null at once), while
    // Helia has to find providers. Helia is capped at heliaTimeoutMs per shard.
    const viaPeers = this.peers ? await this.peers.getShard(url, expected).catch(() => null) : null;
    if (viaPeers) {
      this.stats.peers++;
      this.provide(expected, viaPeers);
      return viaPeers;
    }
    const viaHelia = await this.fromHelia(url, expected);
    if (viaHelia) {
      this.provide(expected, viaHelia); // already in Helia's store if fetched, but keep the index/announce in step
      return viaHelia;
    }
    this.stats.fallbacks++;
    console.info(`Model share: ${url.split("/").pop()} from neither peers nor Helia (${JSON.stringify(this.stats)})`);
    return null;
  }

  /** Re-verify against the HF hash, then add to Helia. Best effort, never throws. */
  async provide(expected, bytes) {
    try {
      if (!(await verifyShard(bytes, expected))) return false;
      const h = await this.getHelia?.();
      if (!h) return false;
      await h.provide(expected.sha256, bytes);
      this.stats.provided++;
      return true;
    } catch {
      return false;
    }
  }
}
