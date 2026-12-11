// Latch release manifests: the SHA-256 of every file latchedpad.com serves, signed twice, with Ed25519 and with
// ML-DSA-65 (FIPS 204), over one domain-separated message. Either signature failing fails the check.
//   node release/release.mjs keygen <dir>                 new random seeds (mode 600) + prints release/pubkeys.json
//   node release/release.mjs hash <site-dir> > m.json      unsigned manifest of a built or live site directory
//   node release/release.mjs sign <keydir> < m.json > s.json
//   node release/release.mjs verify <signed.json> <site-dir-or-https-url> [pubkeys.json]
//   node release/release.mjs sign-doc <keydir> <domain> < body.json > signed.json    (domains in DOC_DOMAINS only)
//   node release/release.mjs verify-doc <signed.json> [pubkeys.json]
// Keys come from fresh random seeds (crypto.getRandomValues), never derived from another signature.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";

const DOMAIN = "latchedpad/release/v1";
const enc = new TextEncoder();
const hex = (b) => Buffer.from(b).toString("hex"), unhex = (h) => new Uint8Array(Buffer.from(h, "hex"));
const b64 = (b) => Buffer.from(b).toString("base64"), unb64 = (s) => new Uint8Array(Buffer.from(s, "base64"));
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
// canonical JSON: sorted keys, no spaces (strings, integers, objects, arrays only)
const canon = (v) => Array.isArray(v) ? `[${v.map(canon).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}` : JSON.stringify(v);
const message = (body, domain = DOMAIN) => enc.encode(`${domain}\n${canon(body)}`);
// other signed documents use the same keys under their own domain, never the release domain
const DOC_DOMAINS = ["latchedpad/preflight/v1"];
// verify-doc also checks Latcher reports (scan/latcher.mjs signs them with the Latcher keys, never the release keys)
const VERIFY_DOMAINS = [...DOC_DOMAINS, "latchedpad/latcher/v1"];
const PUBKEYS = new URL("./pubkeys.json", import.meta.url);

function walk(dir, base = dir, out = {}) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const p = path.join(dir, e.name), rel = path.relative(base, p).split(path.sep).join("/");
    if (e.isDirectory()) { if (rel !== "release") walk(p, base, out); } else if (e.isFile()) out[rel] = sha(fs.readFileSync(p));
  }
  return out;
}

const [cmd, a, b, c] = process.argv.slice(2);
if (cmd === "keygen") {
  fs.mkdirSync(a, { recursive: true, mode: 0o700 });
  const edSeed = crypto.getRandomValues(new Uint8Array(32)), pqSeed = crypto.getRandomValues(new Uint8Array(32));
  for (const [f, s] of [["ed25519.seed", edSeed], ["mldsa65.seed", pqSeed]]) {
    const p = path.join(a, f);
    if (fs.existsSync(p)) throw new Error(`${p} exists; refusing to overwrite a release key`);
    fs.writeFileSync(p, hex(s) + "\n", { mode: 0o600 });
  }
  const pub = { domain: DOMAIN, ed25519: hex(ed25519.getPublicKey(edSeed)), mldsa65: b64(ml_dsa65.keygen(pqSeed).publicKey) };
  console.log(JSON.stringify(pub, null, 1));
} else if (cmd === "hash") {
  console.log(JSON.stringify({ v: 1, site: "latchedpad.com", created: new Date().toISOString().slice(0, 19) + "Z", files: walk(a) }, null, 1));
} else if (cmd === "sign") {
  const body = JSON.parse(fs.readFileSync(0, "utf8"));
  const edSeed = unhex(fs.readFileSync(path.join(a, "ed25519.seed"), "utf8").trim()), pq = ml_dsa65.keygen(unhex(fs.readFileSync(path.join(a, "mldsa65.seed"), "utf8").trim()));
  const m = message(body);
  console.log(JSON.stringify({ ...body, signatures: { domain: DOMAIN, ed25519: b64(ed25519.sign(m, edSeed)), mldsa65: b64(ml_dsa65.sign(m, pq.secretKey)) } }, null, 1));
} else if (cmd === "verify") {
  const signed = JSON.parse(fs.readFileSync(a, "utf8"));
  const keys = JSON.parse(fs.readFileSync(c || PUBKEYS, "utf8"));
  const { signatures, ...body } = signed;
  const m = message(body);
  const ed = (() => { try { return ed25519.verify(unb64(signatures.ed25519), m, unhex(keys.ed25519)); } catch { return false; } })();
  const pq = (() => { try { return ml_dsa65.verify(unb64(signatures.mldsa65), m, unb64(keys.mldsa65)); } catch { return false; } })();
  console.log(`Ed25519 signature: ${ed ? "valid" : "INVALID"}\nML-DSA-65 signature: ${pq ? "valid" : "INVALID"}`);
  let bad = 0, n = 0;
  for (const [f, want] of Object.entries(body.files)) {
    n++;
    let bytes;
    if (/^https?:\/\//.test(b)) { const r = await fetch(new URL(f, b.endsWith("/") ? b : b + "/")); bytes = r.ok ? Buffer.from(await r.arrayBuffer()) : null; }
    else bytes = fs.existsSync(path.join(b, f)) ? fs.readFileSync(path.join(b, f)) : null;
    if (!bytes || sha(bytes) !== want) { bad++; console.log(`  changed or missing: ${f}`); }
  }
  console.log(`${n - bad}/${n} files match`);
  const ok = ed && pq && !bad;
  console.log(ok ? "PASS" : "FAIL");
  process.exit(ok ? 0 : 1);
} else if (cmd === "sign-doc") {
  if (!DOC_DOMAINS.includes(b)) throw new Error(`sign-doc signs only under ${DOC_DOMAINS.join(", ")}`);
  const body = JSON.parse(fs.readFileSync(0, "utf8"));
  if (body.signatures) throw new Error("the body already carries signatures");
  const edSeed = unhex(fs.readFileSync(path.join(a, "ed25519.seed"), "utf8").trim()), pq = ml_dsa65.keygen(unhex(fs.readFileSync(path.join(a, "mldsa65.seed"), "utf8").trim()));
  const m = message(body, b);
  console.log(JSON.stringify({ ...body, signatures: { domain: b, ed25519: b64(ed25519.sign(m, edSeed)), mldsa65: b64(ml_dsa65.sign(m, pq.secretKey)) } }, null, 1));
} else if (cmd === "verify-doc") {
  const { signatures, ...body } = JSON.parse(fs.readFileSync(a, "utf8"));
  const keys = JSON.parse(fs.readFileSync(b || PUBKEYS, "utf8"));
  if (!VERIFY_DOMAINS.includes(signatures?.domain)) { console.log("FAIL: unknown domain"); process.exit(1); }
  const m = message(body, signatures.domain);
  const ed = (() => { try { return ed25519.verify(unb64(signatures.ed25519), m, unhex(keys.ed25519)); } catch { return false; } })();
  const pq = (() => { try { return ml_dsa65.verify(unb64(signatures.mldsa65), m, unb64(keys.mldsa65)); } catch { return false; } })();
  console.log(`domain ${signatures.domain}\nEd25519 signature: ${ed ? "valid" : "INVALID"}\nML-DSA-65 signature: ${pq ? "valid" : "INVALID"}\n${ed && pq ? "PASS" : "FAIL"}`);
  process.exit(ed && pq ? 0 : 1);
} else { console.error("usage: keygen <dir> | hash <site-dir> | sign <keydir> | verify <signed.json> <site-dir-or-url> [pubkeys.json] | sign-doc <keydir> <domain> | verify-doc <signed.json> [pubkeys.json]"); process.exit(2); }
