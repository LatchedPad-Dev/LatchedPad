// LatchScan's post-quantum parts.
//
//   Exposure. A wallet that has sent a transaction has its public key on chain; one that never has shows only a hash
//   of it. A large enough quantum computer could work a private key out of a public key, so for each coin LatchScan
//   sums how much of the supply sits in vaults, in contracts, in wallets whose public key is on chain, and in wallets
//   whose key isn't yet. Nothing here says such a computer exists today.
//
//   Launch keys. v5 and v6 launches can name an ML-DSA-65 public key (its keccak-256 in a PQCommit event). A profile
//   edit signed with that key is bound to the launch; once a coin's profile has been signed that way, an edit signed
//   only with the creator's wallet key is refused, so a stolen or broken wallet key can't take the profile over.
//
//   Signed documents. With LatchScan's own keys (SCAN_KEYS, made by `node pqscan.mjs keys <dir>`), drop lists and
//   findings are served signed with Ed25519 and ML-DSA-65 over `${domain}\n${canonical JSON}`, the format release
//   manifests, preflight reports and Latcher reports use. Without keys nothing is signed and nothing claims to be.
//
//   node pqscan.mjs keys <dir>     two fresh random seeds (mode 600, refuses to overwrite); prints pub.json
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { keccak256, parseAbiItem, getAddress } from "viem";

const hex = (b) => Buffer.from(b).toString("hex"), unhex = (h) => new Uint8Array(Buffer.from(String(h).trim(), "hex"));
const b64 = (b) => Buffer.from(b).toString("base64"), unb64 = (s) => new Uint8Array(Buffer.from(String(s), "base64"));
const enc = new TextEncoder();
const lc = (a) => String(a).toLowerCase();
// canonical JSON: sorted keys, no spaces; the same rule as release/release.mjs and app/js/preflight.js
export const canon = (v) => Array.isArray(v) ? `[${v.map(canon).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}` : JSON.stringify(v);

export const PROFILE_DOMAIN = "latchedpad/profile/v1";
export const DOMAINS = { drop: "latchedpad/scan-drop/v1", findings: "latchedpad/scan-findings/v1" };

// ── LatchScan's signing keys ────────────────────────────────────────────────
export function loadKeys(dir) {
  if (!dir) return null;
  try {
    const ed = unhex(fs.readFileSync(path.join(dir, "ed25519.seed"), "utf8")), pq = ml_dsa65.keygen(unhex(fs.readFileSync(path.join(dir, "mldsa65.seed"), "utf8")));
    return { ed, pq, pub: { ed25519: hex(ed25519.getPublicKey(ed)), mldsa65: b64(pq.publicKey) } };
  } catch (e) { console.error("scan keys:", e.message, "(nothing will be signed)"); return null; }
}
/** body + signatures, or body unchanged when there are no keys. A body that already carries signatures is re-signed. */
export function signDoc(keys, domain, body) {
  if (!keys) return body;
  const { signatures, ...b } = body;
  const m = enc.encode(`${domain}\n${canon(b)}`);
  return { ...b, signatures: { domain, ed25519: b64(ed25519.sign(m, keys.ed)), mldsa65: b64(ml_dsa65.sign(m, keys.pq.secretKey)) } };
}
export function verifyDoc(doc, pub) {
  const { signatures: s, ...b } = doc || {};
  if (!s || !pub) return false;
  const m = enc.encode(`${s.domain}\n${canon(b)}`);
  try { return ed25519.verify(unb64(s.ed25519), m, unhex(pub.ed25519)) && ml_dsa65.verify(unb64(s.mldsa65), m, unb64(pub.mldsa65)); } catch { return false; }
}

// ── profiles signed with the launch key ─────────────────────────────────────
/** Checks an ML-DSA-65 profile signature: the key hashes to the launch's commit and signs `${PROFILE_DOMAIN}\n${msg}`. */
export function checkProfileSig(commit, pubB64, sigB64, msg) {
  let pk;
  try { pk = unb64(pubB64); } catch { return "the key isn't base64"; }
  if (pk.length !== 1952) return "that isn't an ML-DSA-65 public key";
  if (!commit || lc(keccak256(pk)) !== lc(commit)) return "that key isn't the one named at this coin's launch";
  try { if (ml_dsa65.verify(unb64(sigB64), enc.encode(`${PROFILE_DOMAIN}\n${msg}`), pk)) return null; } catch { /* bad bytes */ }
  return "the ML-DSA-65 signature doesn't check";
}

const PQCOMMIT = parseAbiItem("event PQCommit(address indexed token, bytes32 commit)");
/** The PQCommit of a v5 or v6 coin, read once from its launch block and kept; null when it named no key. */
export function initCommits({ db, pub }) {
  db.exec("CREATE TABLE IF NOT EXISTS pqcommits(token TEXT PRIMARY KEY, cmt TEXT)");
  const get = db.prepare("SELECT cmt FROM pqcommits WHERE token=?"), put = db.prepare("INSERT OR REPLACE INTO pqcommits VALUES(?,?)");
  const busy = new Map();
  async function launchBlock(ts) {
    let lo = 0n, hi = await pub.getBlockNumber();
    while (lo < hi) { const mid = (lo + hi) / 2n; const t = Number((await pub.getBlock({ blockNumber: mid })).timestamp); if (t < ts) lo = mid + 1n; else hi = mid; }
    return lo;
  }
  async function read(c) {
    const b = await launchBlock(c.created);
    const logs = await pub.getLogs({ address: getAddress(c.pad), event: PQCOMMIT, args: { token: getAddress(c.addr) }, fromBlock: b > 20n ? b - 20n : 0n, toBlock: b + 20n });
    const v = logs.length ? lc(logs[0].args.commit) : "";
    put.run(c.addr, v);
    return v || null;
  }
  return {
    /** cached only; null when unknown or none */
    cached(c) { const r = get.get(c.addr); return r ? r.cmt || null : undefined; },
    async of(c) {
      if (c.kind !== "v5" && c.kind !== "v6") return null;
      const r = get.get(c.addr);
      if (r) return r.cmt || null;
      if (!busy.has(c.addr)) busy.set(c.addr, read(c).finally(() => busy.delete(c.addr)));
      return busy.get(c.addr);
    },
  };
}

// ── exposure ────────────────────────────────────────────────────────────────
const KIND_ORDER = ["vault", "contract", "fresh", "exposed"];
export function initExposure({ db, pub, tags = () => ({}) }) {
  const cache = new Map(); // address -> { kind, at }
  const vaultSets = () => {
    const s = new Set();
    for (const t of ["vaults", "vaults2"]) { try { for (const r of db.prepare(`SELECT addr FROM ${t}`).all()) s.add(lc(r.addr)); } catch { /* no vaults table */ } }
    return s;
  };
  /** "vault" | "contract" | "exposed" (has sent a transaction) | "fresh" (never has) */
  async function kindOf(a, vaults) {
    a = lc(a);
    if (vaults.has(a)) return "vault";
    const hit = cache.get(a);
    if (hit && (hit.kind !== "fresh" || Date.now() - hit.at < 600_000)) return hit.kind; // only "fresh" can change
    const FAIL = Symbol("fail");
    const [code, n] = await Promise.all([pub.getCode({ address: getAddress(a) }).catch(() => FAIL), pub.getTransactionCount({ address: getAddress(a) }).catch(() => FAIL)]);
    if (code === FAIL || n === FAIL) throw new Error("the chain didn't answer"); // viem gives undefined for no code
    // EIP-7702 delegated wallets carry code 0xef0100…: still a key-held wallet, and it has signed
    const kind = code && code !== "0x" && !/^0xef0100/i.test(code) ? "contract" : n > 0 ? "exposed" : "fresh";
    if (cache.size > 50_000) cache.clear();
    cache.set(a, { kind, at: Date.now() });
    return kind;
  }
  async function pool(items, k, fn) { const out = []; let i = 0; await Promise.all(Array.from({ length: k }, async () => { while (i < items.length) { const j = i++; out[j] = await fn(items[j]); } })); return out; }
  const memo = new Map();
  return {
    kindOf: async (a) => kindOf(a, vaultSets()),
    /** Shares of a coin's supply by kind, over its largest `max` holders (the rest are counted as unchecked). */
    async coin(c, supplyF, max = 300) {
      const key = c.addr, m = memo.get(key);
      if (m && Date.now() - m.at < 120_000) return m.v;
      const rows = db.prepare("SELECT holder, balf FROM balances WHERE token=? AND balf>0 ORDER BY balf DESC").all(c.addr);
      const vaults = vaultSets(), named = tags(c);
      const top = rows.slice(0, max);
      const kinds = await pool(top, 6, (r) => (named[r.holder] ? Promise.resolve("contract") : kindOf(r.holder, vaults)));
      const share = { vault: 0, contract: 0, exposed: 0, fresh: 0, unchecked: 0 }, count = { vault: 0, contract: 0, exposed: 0, fresh: 0 };
      top.forEach((r, i) => { share[kinds[i]] += r.balf; count[kinds[i]]++; });
      for (const r of rows.slice(max)) share.unchecked += r.balf;
      const pct = (v) => (supplyF ? Math.round((v / supplyF) * 10000) / 100 : 0);
      const v = { holders: rows.length, checked: top.length, pct: Object.fromEntries(Object.entries(share).map(([k, x]) => [k, pct(x)])), count, at: Math.floor(Date.now() / 1000) };
      memo.set(key, { at: Date.now(), v });
      return v;
    },
  };
}
export { KIND_ORDER };

// ── keys CLI ────────────────────────────────────────────────────────────────
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === "keys") {
  const dir = process.argv[3];
  if (!dir) { console.error("usage: node pqscan.mjs keys <dir>"); process.exit(2); }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const f of ["ed25519.seed", "mldsa65.seed"]) if (fs.existsSync(path.join(dir, f))) { console.error(`${f} already exists in ${dir}; not overwriting`); process.exit(1); }
  const ed = crypto.getRandomValues(new Uint8Array(32)), pq = crypto.getRandomValues(new Uint8Array(32));
  fs.writeFileSync(path.join(dir, "ed25519.seed"), hex(ed) + "\n", { mode: 0o600 });
  fs.writeFileSync(path.join(dir, "mldsa65.seed"), hex(pq) + "\n", { mode: 0o600 });
  console.log(JSON.stringify({ domains: Object.values(DOMAINS), ed25519: hex(ed25519.getPublicKey(ed)), mldsa65: b64(ml_dsa65.keygen(pq).publicKey) }));
}
