// RFC 8554 Appendix F, Test Case 2, top-level tree (H10/W4): keygen, sign and verify must reproduce the RFC bytes.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as L from "./lms.mjs";
const sha256 = (b) => new Uint8Array(createHash("sha256").update(b).digest());
const txt = readFileSync(process.argv[2] || "rfc8554.txt", "utf8").split("\n");
// collect hex for lines [a, b), skipping page furniture and labels
const grab = (a, b) => txt.slice(a - 1, b - 1).filter(l => !/^(McGrew|RFC 8554)/.test(l.trim()))
  .map(l => l.replace(/\|.*$/, "").replace(/#.*$/, "").trim().split(/\s+/).filter(t => /^[0-9a-f]{8,}$/.test(t)).join("")).join("");
const line = (re, from) => txt.findIndex((l, i) => i >= from && re.test(l)) + 1;
const tc2 = line(/Test Case 2 Private Key/, 0);
const sl = line(/^\s+SEED\s/, tc2), il = line(/^\s+I\s/, tc2);
const SEED = L.unhex(grab(sl, sl + 2));
const I = L.unhex(grab(il, il + 1));
const pk = line(/Test Case 2 Public Key/, tc2);
const K = L.unhex(grab(line(/^   K /, pk), line(/^   K /, pk) + 2));
const s0 = line(/Test Case 2 Signature/, pk);
const sigEnd = line(/LMS public key/, s0);       // pub[1] follows sig[0]
const sig = L.unhex(grab(s0 + 7, sigEnd));
const msg = L.unhex(grab(sigEnd, sigEnd + 6));   // pub[1]: type || otstype || I || K
let fail = 0;
const check = (name, ok) => { console.log((ok ? "pass " : "FAIL ") + name); if (!ok) fail++; };
check(`parsed sig length ${sig.length} == 2508`, sig.length === L.SIG_LEN);
check(`parsed pub[1] length ${msg.length} == 56`, msg.length === 56);
check("sig[0] leaf q == 3", L.leafOf(sig) === 3);
check("verify RFC signature under RFC root", L.verify(sha256, I, K, msg, sig));
const t = Date.now();
const key = L.keygen(sha256, I, SEED);
console.log(`keygen ${Date.now() - t} ms`);
check("keygen root == RFC K", L.hex(key.root) === L.hex(K));
const mine = L.sign(sha256, key, SEED, 3, msg, sig.subarray(8, 40));
check("sign(q=3, RFC C) == RFC signature bytes", L.hex(mine) === L.hex(sig));
process.exitCode = fail ? 1 : 0;
