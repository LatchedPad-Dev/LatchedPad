// The whole signed-report path with throwaway keys: preflight.mjs body -> release.mjs sign-doc -> verifyDoc (the
// browser's code) and release.mjs verify-doc, plus tampering. Run by tools/test-preflight-sign.sh on the build host.
//   node preflight-verify.test.mjs <signed.json> <pubkeys.json>
import fs from "node:fs";
import { verifyDoc } from "./js/preflight-verify.js";
import { checks, canon, configHash } from "./js/preflight.js";

const doc = JSON.parse(fs.readFileSync(process.argv[2], "utf8")), keys = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
let pass = 0, fail = 0;
const ok = (n, c) => { c ? pass++ : fail++; console.log(`${c ? "ok  " : "FAIL"} ${n}`); };
const v = verifyDoc(doc, keys);
ok("both signatures valid in the browser's code", v.signed && v.domain && v.ed && v.pq);
ok("config hash recomputes", (await configHash(doc.config)) === doc.configHash);
ok("checks recompute", canon(checks(doc.config)) === canon(doc.checks));
const t1 = structuredClone(doc); t1.checks = t1.checks.filter((c) => c.status !== "fail");
ok("dropping a failed check breaks both signatures", (() => { const r = verifyDoc(t1, keys); return !r.ed && !r.pq; })());
const t2 = structuredClone(doc); t2.review.note = "safe to launch";
ok("changing the note breaks both signatures", (() => { const r = verifyDoc(t2, keys); return !r.ed && !r.pq; })());
const t3 = structuredClone(doc); t3.signatures.domain = "latchedpad/release/v1";
ok("another domain is refused", !verifyDoc(t3, keys).domain);
const t4 = structuredClone(doc); t4.signatures.mldsa65 = t4.signatures.mldsa65.slice(0, -8) + "AAAAAAA=";
ok("a damaged ML-DSA-65 signature alone fails", (() => { const r = verifyDoc(t4, keys); return r.ed && !r.pq; })());
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
