// LatchScan's signed documents (drop lists, findings): Ed25519 and ML-DSA-65 over `${domain}\n${canonical JSON}`,
// with the keys pinned in config.js (LATCHSCAN_KEYS), which ships in the signed site release. A document checked
// against keys fetched from LatchScan itself would prove nothing, so those are never used here.
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { LATCHSCAN_KEYS } from "./config.js";
import { canon } from "./preflight.js";

const DOMAINS = new Set(["latchedpad/scan-drop/v1", "latchedpad/scan-findings/v1"]);
const unhex = (h) => Uint8Array.from(String(h).match(/../g) || [], (b) => parseInt(b, 16));
const unb64 = (s) => Uint8Array.from(atob(String(s)), (c) => c.charCodeAt(0));

/** { ok: true } or { ok: false, why } — never throws. */
export function verifyScanDoc(doc, keys = LATCHSCAN_KEYS) {
  const { signatures: s, ...body } = doc || {};
  if (!keys) return { ok: false, why: "LatchScan's signing keys aren't published yet" };
  if (!s) return { ok: false, why: "not signed" };
  if (!DOMAINS.has(s.domain)) return { ok: false, why: "signed for something else" };
  const m = new TextEncoder().encode(`${s.domain}\n${canon(body)}`);
  const ed = (() => { try { return ed25519.verify(unb64(s.ed25519), m, unhex(keys.ed25519)); } catch { return false; } })();
  const pq = (() => { try { return ml_dsa65.verify(unb64(s.mldsa65), m, unb64(keys.mldsa65)); } catch { return false; } })();
  return ed && pq ? { ok: true } : { ok: false, why: ed ? "the ML-DSA-65 signature fails" : pq ? "the Ed25519 signature fails" : "both signatures fail" };
}
