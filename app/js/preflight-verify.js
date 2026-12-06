// Verifies a signed preflight report: Ed25519 and ML-DSA-65 over `${DOMAIN}\n${canonical JSON of the body}`, the
// same message release/release.mjs sign-doc signs. Used by preflight.html, and by preflight-verify.test.mjs in Node.
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { canon, DOMAIN } from "./preflight.js";

const unhex = (h) => Uint8Array.from(String(h).match(/../g) || [], (b) => parseInt(b, 16));
const unb64 = (s) => Uint8Array.from(atob(String(s)), (c) => c.charCodeAt(0));

export function verifyDoc(doc, keys) {
  const { signatures: s, ...body } = doc || {};
  if (!s) return { signed: false, domain: false, ed: false, pq: false };
  if (s.domain !== DOMAIN) return { signed: true, domain: false, ed: false, pq: false };
  const m = new TextEncoder().encode(`${DOMAIN}\n${canon(body)}`);
  const ed = (() => { try { return ed25519.verify(unb64(s.ed25519), m, unhex(keys.ed25519)); } catch { return false; } })();
  const pq = (() => { try { return ml_dsa65.verify(unb64(s.mldsa65), m, unb64(keys.mldsa65)); } catch { return false; } })();
  return { signed: true, domain: true, ed, pq };
}
