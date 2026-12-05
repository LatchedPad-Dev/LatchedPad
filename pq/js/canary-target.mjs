// The canary's target: the address of Q = hash_to_curve("LATCH-CANARY-v1") on secp256k1, RFC 9380 suite
// secp256k1_XMD:SHA-256_SSWU_RO_. Nobody knows log_G(Q). Run: node js/canary-target.mjs
import { hashToCurve } from "@noble/curves/secp256k1";
import { keccak256, getAddress } from "viem";
export const MSG = "LATCH-CANARY-v1";
export const DST = "LATCH-CANARY-V01-CS01-with-secp256k1_XMD:SHA-256_SSWU_RO_";
const enc = (s) => new TextEncoder().encode(s);
export function pointAddress(P) {
  const raw = P.toRawBytes(false).subarray(1); // x || y
  return getAddress("0x" + keccak256(raw).slice(-40));
}
export function canaryTarget() {
  // the suite itself, checked against RFC 9380 Appendix J.8.1 (msg = "")
  const kat = hashToCurve(enc(""), { DST: "QUUX-V01-CS02-with-secp256k1_XMD:SHA-256_SSWU_RO_" }).toAffine();
  if (kat.x.toString(16) !== "c1cae290e291aee617ebaef1be6d73861479c48b841eaba9b7b5852ddfeb1346") throw new Error("hash_to_curve suite mismatch");
  const Q = hashToCurve(enc(MSG), { DST });
  return { x: Q.toAffine().x, y: Q.toAffine().y, address: pointAddress(Q) };
}
if (import.meta.url === `file://${process.argv[1]}`) {
  const t = canaryTarget();
  console.log(`Q.x ${t.x.toString(16)}\nQ.y ${t.y.toString(16)}\ntarget ${t.address}`);
}
