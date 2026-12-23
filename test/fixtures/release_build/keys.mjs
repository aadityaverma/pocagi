// TEST ONLY keys for the release build tests. The seeds are public on purpose and must never be pinned in a release:
// scripts/release_manifest.mjs refuses these key ids. `fresh()` makes per-run keys that are not on that list.
import { createHash } from "node:crypto";
import { publicKeyHex, peerId, newSeedHex } from "../../../src/share/sign.js";

export const FIXTURE_LABELS = { release: "pocagi TEST ONLY release fixture key 1", rotation: "pocagi TEST ONLY rotation fixture key 1" };
const seedOf = (label) => createHash("sha256").update(label).digest("hex");

async function entry(seed, role) {
  const pk = await publicKeyHex(seed);
  return { seed, keyId: await peerId(pk), pk, role };
}
export const fixture = async () => ({ release: await entry(seedOf(FIXTURE_LABELS.release), "release"), rotation: await entry(seedOf(FIXTURE_LABELS.rotation), "rotation") });
export const fresh = async () => ({ release: await entry(newSeedHex(), "release"), rotation: await entry(newSeedHex(), "rotation") });
export const keysJson = (...entries) => JSON.stringify({ keys: entries.map(({ keyId, pk, role }) => ({ keyId, pk, role })), minBuild: "20261223000000" }, null, 2);
