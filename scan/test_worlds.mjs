// Checks for coin worlds against a TEST COPY of LatchScan (never the live one): it writes test rows into that copy's
// database. Run from the copy's folder:   API=http://127.0.0.1:18799/api DATA=/tmp/lsw/data node test_worlds.mjs
import crypto from "node:crypto";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { getAddress, toHex } from "viem";
import * as L from "./lms.mjs";
import { passMessage, passDigest, keyIdOf, HSS_LEAVES, WORLD_RESERVE, settingsMessage, builderMessage, VAULT_KEY_PASSES } from "./worlds.mjs";

const API = process.env.API || "http://127.0.0.1:18799/api", DATA = process.env.DATA || "/tmp/lsw/data";
if (!/127\.0\.0\.1:18799/.test(API)) { console.log("refusing: this test writes to the database; point it at the test copy"); process.exit(1); }
const db = new DatabaseSync(`${DATA}/scan.db`);
const SECRET = fs.readFileSync(`${DATA}/world-secret`, "utf8").trim();
let pass = 0, fail = 0;
const ok = (c, m, extra = "") => { if (c) pass++; else { fail++; console.log("FAIL", m, extra); } };
const get = (p, h = {}) => fetch(API + p, { headers: h }).then(async (r) => ({ status: r.status, j: await r.json() }));
// passes are limited to 10 a minute per address: on 429 the test waits out the minute and sends again
const post = async (p, b) => {
  for (let i = 0; ; i++) {
    const r = await fetch(API + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then(async (r) => ({ status: r.status, j: await r.json() }));
    if (r.status !== 429 || i) return r;
    console.log("  (rate limit reached as it should be; waiting a minute)");
    await new Promise((res) => setTimeout(res, 61_000));
  }
};
const sha = (b) => new Uint8Array(crypto.createHash("sha256").update(b).digest());
const cat = (...a) => { const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const u32 = (x) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, x); return b; };

const coins = db.prepare("SELECT * FROM coins").all();
const C = coins.find((c) => c.symbol === "SNOWBALL") || coins[0];
console.log("coin", C.symbol, C.addr);

// ── world state ──
for (const c of coins) {
  const { status, j } = await get(`/world/state/${c.addr}`);
  ok(status === 200 && j.coin === c.addr && j.history.length === 48 && Array.isArray(j.rules) && j.holders.every((h) => /^[0-9a-f]{16}$/.test(h.id) && !("holder" in h)), `state ${c.symbol}`, JSON.stringify(j).slice(0, 200));
  console.log(`  ${c.symbol}: rules ${j.rules.map((r) => r.id).join(",") || "none"} · holders ${j.holderCount} (${j.holders.length} plotted) · prices ${j.prices.length} · trades 48h ${j.history.reduce((a, h) => a + h.buys + h.sells, 0)}`);
}
ok(!JSON.stringify((await get(`/world/state/${C.addr}`)).j).match(/0x[0-9a-fA-F]{40}"(?!,"symbol)/g)?.some((a) => a !== `0x${"0".repeat(40)}` && !a.startsWith(`${C.addr}"`)), "state lists no holder addresses");
ok((await get(`/world/state/0x${"1".repeat(40)}`)).status === 404, "unknown coin 404");

// ── wallet passes ──
const acct = privateKeyToAccount(generatePrivateKey());
const nonce = async () => (await get("/world/nonce")).j;
const walletPass = async (a = acct, coin = C, over = {}) => {
  const n = await nonce();
  const msg = passMessage({ symbol: coin.symbol, coin: coin.addr, address: a.address, nonce: n.nonce, expires: n.expires });
  return post("/world/pass", { coin: coin.addr, address: a.address, nonce: n.nonce, expires: n.expires, signature: await a.signMessage({ message: msg }), ...over });
};
let r = await walletPass();
ok(r.status === 403 && /doesn't hold/.test(r.j.error), "no coin, no pass", JSON.stringify(r.j));
// give the test address a balance in the test copy only
const sup = Number(BigInt(C.supply)) / 1e18;
db.prepare("INSERT OR REPLACE INTO balances(token, holder, bal, balf) VALUES(?,?,?,?)").run(C.addr, acct.address.toLowerCase(), "1", sup * 0.00005);
r = await walletPass();
ok(r.status === 403 && /at least/.test(r.j.error), "below the 0.01% default minimum", JSON.stringify(r.j));
db.prepare("UPDATE balances SET balf=? WHERE token=? AND holder=?").run(sup * 0.0002, C.addr, acct.address.toLowerCase());
r = await walletPass();
ok(r.status === 200 && /^[0-9a-f]{64}$/.test(r.j.pass) && r.j.url.includes(`world=${getAddress(C.addr)}`) && r.j.url.includes(r.j.pass), "holder gets a pass", JSON.stringify(r.j));
const P1 = r.j.pass;

// a signature over another address, another coin, a reused nonce, an expired message
const other = privateKeyToAccount(generatePrivateKey());
let n = await nonce();
r = await post("/world/pass", { coin: C.addr, address: acct.address, nonce: n.nonce, expires: n.expires, signature: await other.signMessage({ message: passMessage({ symbol: C.symbol, coin: C.addr, address: acct.address, nonce: n.nonce, expires: n.expires }) }) });
ok(r.status === 403, "someone else's signature refused");
r = await post("/world/pass", { coin: C.addr, address: acct.address, nonce: n.nonce, expires: n.expires, signature: await acct.signMessage({ message: passMessage({ symbol: C.symbol, coin: C.addr, address: acct.address, nonce: n.nonce, expires: n.expires }) }) });
ok(r.status === 400 && /nonce/.test(r.j.error), "a nonce is good for one try");
const D2 = coins.find((c) => c.addr !== C.addr);
n = await nonce();
r = await post("/world/pass", { coin: D2.addr, address: acct.address, nonce: n.nonce, expires: n.expires, signature: await acct.signMessage({ message: passMessage({ symbol: C.symbol, coin: C.addr, address: acct.address, nonce: n.nonce, expires: n.expires }) }) });
ok(r.status === 403, "a message for one coin doesn't open another");
n = await nonce();
r = await post("/world/pass", { coin: C.addr, address: acct.address, nonce: n.nonce, expires: Math.floor(Date.now() / 1000) - 5, signature: "0x" });
ok(r.status === 400 && /expired/.test(r.j.error), "expired message refused");
r = await post("/world/pass", { coin: C.addr, address: acct.address, nonce: "0x" + "ab".repeat(16), expires: n.expires, signature: "0x" });
ok(r.status === 400, "made-up nonce refused");

// ── redeem: loopback with the secret only, once ──
ok((await get(`/world/redeem/${P1}`)).status === 404, "redeem without the secret: 404");
ok((await get(`/world/redeem/${P1}`, { "x-world-secret": SECRET, "x-real-ip": "203.0.113.9" })).status === 404, "redeem forwarded by nginx: 404");
r = await get(`/world/redeem/${P1}`, { "x-world-secret": SECRET });
ok(r.status === 200 && r.j.address === acct.address && r.j.coin === getAddress(C.addr) && r.j.kind === "wallet" && !r.j.creator, "redeem once", JSON.stringify(r.j));
ok((await get(`/world/redeem/${P1}`, { "x-world-secret": SECRET })).status === 404, "a pass works once");

// ── holding recheck ──
r = await get(`/world/holding/${C.addr}/${acct.address}`, { "x-world-secret": SECRET });
ok(r.status === 200 && r.j.holds === true, "holding: holds", JSON.stringify(r.j));
db.prepare("UPDATE balances SET balf=? WHERE token=? AND holder=?").run(sup * 0.00001, C.addr, acct.address.toLowerCase());
r = await get(`/world/holding/${C.addr}/${acct.address}`, { "x-world-secret": SECRET });
ok(r.status === 200 && r.j.holds === false, "holding: sold below the minimum");
ok((await get(`/world/holding/${C.addr}/${acct.address}`)).status === 404, "holding without the secret: 404");
r = await get(`/world/holding/${C.addr}/${C.creator}`, { "x-world-secret": SECRET });
ok(r.j.creator === true && r.j.holds === true, "the creator is always let in");

// ── settings: only the creator ──
const ts = Math.floor(Date.now() / 1000);
r = await post("/world/settings", { coin: C.addr, minBps: 50, ts, signature: await acct.signMessage({ message: settingsMessage({ coin: C.addr, minBps: 50, ts }) }) });
ok(r.status === 403, "a non-creator can't set the minimum");
r = await post("/world/settings", { coin: C.addr, minBps: 500, ts, signature: "0x" });
ok(r.status === 400, "minimum above 1% refused");
ok((await get(`/world/settings/${C.addr}`)).j.minBps === 1, "default minimum 0.01%");

// ── builders: only the creator chooses; Wander reads the choice from the holding check ──
{
  const maker = privateKeyToAccount(generatePrivateKey()), realCreator = C.creator, b1 = privateKeyToAccount(generatePrivateKey()).address;
  const bset = async (who, address, allowed, t = Math.floor(Date.now() / 1000)) =>
    post("/world/builders", { coin: C.addr, address, allowed, ts: t, signature: await who.signMessage({ message: builderMessage({ coin: C.addr, address, allowed, ts: t }) }) });
  r = await bset(acct, b1, true);
  ok(r.status === 403, "a non-creator can't add builders", JSON.stringify(r.j));
  db.prepare("UPDATE coins SET creator=? WHERE addr=?").run(maker.address.toLowerCase(), C.addr);
  try {
    const t0 = Math.floor(Date.now() / 1000);
    r = await bset(maker, b1, true, t0);
    ok(r.status === 200 && r.j.builders.includes(getAddress(b1)), "the creator adds a builder", JSON.stringify(r.j));
    ok((await get(`/world/builders/${C.addr}`)).j.builders.includes(getAddress(b1)), "builders are listed");
    r = await get(`/world/holding/${C.addr}/${b1}`, { "x-world-secret": SECRET });
    ok(r.j.builder === true, "holding check says builder", JSON.stringify(r.j));
    r = await get(`/world/holding/${C.addr}/${acct.address}`, { "x-world-secret": SECRET });
    ok(r.j.builder === false, "an ordinary holder isn't a builder");
    r = await bset(maker, b1, false, t0);
    ok(r.status === 400, "a change no newer than the saved one is refused");
    r = await bset(maker, b1, false, t0 + 1);
    ok(r.status === 200 && !r.j.builders.includes(getAddress(b1)), "the creator removes a builder");
    r = await bset(maker, maker.address, true, t0 + 2);
    ok(r.status === 400, "the creator needn't add themself");
  } finally {
    db.prepare("UPDATE coins SET creator=? WHERE addr=?").run(realCreator, C.addr);
    db.prepare("DELETE FROM world_builders WHERE token=?").run(C.addr);
  }
}

// ── state: recent trades carry no trader; open worlds come from data/open-worlds.json ──
r = await get(`/world/state/${C.addr}`);
ok(Array.isArray(r.j.recent) && r.j.recent.every((t) => Object.keys(t).sort().join() === "buy,size,t"), "recent trades: side, size and time only", JSON.stringify(r.j.recent?.[0]));
ok(r.j.open === false, "not open unless listed");
fs.writeFileSync(`${DATA}/open-worlds.json`, JSON.stringify([C.addr]));
ok((await get(`/world/state/${C.addr}`)).j.open === true && (await get(`/world/settings/${C.addr}`)).j.open === true, "listed: open");
fs.unlinkSync(`${DATA}/open-worlds.json`);
ok((await get(`/world/state/${C.addr}`)).j.open === false, "taken off the list: closed");

// ── vault v2 passes signed with the vault's own HSS key ──
const rnd = (n) => new Uint8Array(crypto.randomBytes(n));
const I = rnd(16), SEED = rnd(32), cI = rnd(16), cSEED = rnd(32), Cc = rnd(32);
console.log("  making a test HSS key (two LMS trees, a few seconds)…");
const top = L.keygen(sha, I, SEED), kid = keyIdOf({ alg: 2, I: toHex(I), root: toHex(top.root) });
const child = L.keygen(sha, cI, cSEED);
const q0 = 1023;                                    // top leaf 1023 holds indexes 1,047,552 … 1,048,575
const hssSign = (idx, m) => cat(u32(1), L.sign(sha, top, SEED, idx >>> 10, child.pub, Cc), child.pub, L.sign(sha, child, cSEED, idx & 1023, m, rnd(32)));
const vault = getAddress("0x" + crypto.randomBytes(20).toString("hex"));
db.prepare("INSERT INTO vaults2(addr,key,owner,alg,lmsI,lmsRoot,delay,startLocked,lockOnCanary,committed,bounty,freezeHashes,block,ts,tx) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
  .run(vault.toLowerCase(), kid, "0x0000000000000000000000000000000000000000", 2, toHex(I), toHex(top.root), 0, 1, 0, 1, "0", "[]", 1, 1, "0x");
db.prepare("INSERT OR REPLACE INTO balances(token, holder, bal, balf) VALUES(?,?,?,?)").run(C.addr, vault.toLowerCase(), "1", sup * 0.01);
const vaultPass = async (idx, over = {}, digestOver = {}) => {
  const n = await nonce();
  const m = passDigest({ vault, coin: C.addr, nonce: n.nonce, expires: n.expires, ...digestOver });
  return post("/world/pass", { coin: C.addr, vault, nonce: n.nonce, expires: n.expires, pq: { role: "cold", alg: 2, I: toHex(I), root: toHex(top.root), index: idx, sig: toHex(hssSign(idx, m)), ...over } });
};
r = await vaultPass(HSS_LEAVES - 1);
if (!VAULT_KEY_PASSES) {
  ok(r.status === 403 && /aren't open/.test(r.j.error), "vault-key passes are off", JSON.stringify(r.j));
  ok(!(await get(`/world/leaves/${kid}`)).j.used.length, "no leaf recorded while off");
} else {
ok(r.status === 200 && r.j.pass, "vault pass with the 24-words key", JSON.stringify(r.j));
const vr = await get(`/world/redeem/${r.j.pass}`, { "x-world-secret": SECRET });
ok(vr.j.kind === "vault" && vr.j.address === vault && /24 words/.test(vr.j.via), "vault pass redeems as the vault", JSON.stringify(vr.j));
r = await vaultPass(HSS_LEAVES - 1);
ok(r.status === 403 && /used before/.test(r.j.error), "a world-pass leaf is never taken twice", JSON.stringify(r.j));
r = await vaultPass(HSS_LEAVES - WORLD_RESERVE - 1);
ok(r.status === 403 && /kept for vault actions/.test(r.j.error), "leaves below the reserve are refused", JSON.stringify(r.j));
r = await vaultPass(HSS_LEAVES - 2, {}, { coin: D2.addr });
ok(r.status === 403 && /doesn't check/.test(r.j.error), "a signature over another coin doesn't check");
r = await vaultPass(HSS_LEAVES - 3, { root: toHex(rnd(32)) });
ok(r.status === 403 && /current key/.test(r.j.error), "another key refused");
r = await vaultPass(HSS_LEAVES - 4, { role: "hot" });
ok(r.status === 403 && /hot key/.test(r.j.error), "no hot key set: hot pass refused");
r = await get(`/world/leaves/${kid}`);
ok(r.j.used.length === 1 && r.j.lowest === HSS_LEAVES - 1, "leaves used are listed for the signer", JSON.stringify(r.j));
}
// a LOCKED vault's owner wallet can't speak for it
n = await nonce();
r = await post("/world/pass", { coin: C.addr, vault, nonce: n.nonce, expires: n.expires, signature: await acct.signMessage({ message: passMessage({ symbol: C.symbol, coin: C.addr, address: vault, nonce: n.nonce, expires: n.expires }) }) });
ok(r.status === 403 && /owner wallet/.test(r.j.error), "LOCKED vault: owner path refused");

// clean the test rows out of the copy
db.prepare("DELETE FROM balances WHERE holder IN (?,?)").run(acct.address.toLowerCase(), vault.toLowerCase());
db.prepare("DELETE FROM vaults2 WHERE addr=?").run(vault.toLowerCase());
db.prepare("DELETE FROM world_leaves WHERE key=?").run(kid);
console.log(`${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
