// node alerts/test.mjs   (needs viem beside it; makes its own databases in a temp folder and removes them)
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts"; import { verifyMessage } from "viem";
import { encrypt, vapid, newKeys, cleanSub } from "./push.mjs";
import { initEngine, pushText } from "./engine.mjs"; import { initAlerts, signInMessage, cleanSettings } from "./api.mjs";
let bad = 0, n = 0; const ok = (c, m, x = "") => { n++; if (!c) { bad++; console.log("FAIL", m, x); } };
const un = (s) => Buffer.from(s, "base64url");

// ── push: RFC 8291 appendix A, byte for byte; the VAPID token checks against its own key ──
const sub = { endpoint: "https://fcm.googleapis.com/x", keys: { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" } };
ok(encrypt(sub, "When I grow up, I want to be a watermelon", { salt: un("DGv6ra1nlYgDCS1FRnbzlw"), priv: un("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw") }).toString("base64url")
  === "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN", "RFC 8291 example");
{ const k = newKeys(), t = vapid(k, sub.endpoint).match(/^vapid t=(.+)\.(.+)\.(.+), k=(.+)$/), P = un(k.publicKey);
  ok(t && crypto.verify("sha256", Buffer.from(`${t[1]}.${t[2]}`), { key: crypto.createPublicKey({ key: { kty: "EC", crv: "P-256", x: P.subarray(1, 33).toString("base64url"), y: P.subarray(33).toString("base64url") }, format: "jwk" }), dsaEncoding: "ieee-p1363" }, un(t[3])), "VAPID signature");
  ok(JSON.parse(un(t[2])).aud === "https://fcm.googleapis.com", "VAPID audience"); }
ok(cleanSub(sub), "a real push host is taken");
for (const e of ["http://fcm.googleapis.com/x", "https://127.0.0.1/x", "https://fcm.googleapis.com.evil.com/x", "https://fcm.googleapis.com:8080/x", "https://a@fcm.googleapis.com/x", "https://evil.notify.windows.com.evil.io/"]) ok(!cleanSub({ ...sub, endpoint: e }), "refused endpoint", e);

// ── a small market with known trades ──
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alerts-")), T = Math.floor(Date.now() / 1000), mf = path.join(dir, "market.db");
const m = new DatabaseSync(mf);
m.exec(`PRAGMA journal_mode=WAL; CREATE TABLE tokens(chain TEXT, addr TEXT, name TEXT, symbol TEXT, decimals INTEGER, supply REAL, image TEXT, PRIMARY KEY(chain, addr)) WITHOUT ROWID;
CREATE TABLE pools(pid INTEGER PRIMARY KEY, chain TEXT, id TEXT, base TEXT, quote TEXT, created INTEGER, vol24 REAL);
CREATE TABLE swaps(pid INTEGER, ts INTEGER, block INTEGER, tx BLOB, logi INTEGER, trader BLOB, buy INTEGER, base REAL, quote REAL, usd REAL, price REAL, PRIMARY KEY(block, logi)) WITHOUT ROWID;
CREATE INDEX swaps_pool ON swaps(pid, block); CREATE INDEX swaps_trader ON swaps(trader, block);
CREATE TABLE candles(pid INTEGER, tf INTEGER, t INTEGER, o REAL, h REAL, l REAL, c REAL, v REAL, vu REAL, n INTEGER, PRIMARY KEY(pid, tf, t)) WITHOUT ROWID;`);
const A = (i) => "0x" + i.toString(16).padStart(40, "0"), H = "0x" + "0".repeat(40), U = "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65";
const OLD = A(0xa1), NEW = A(0xa2), W1 = A(0x51), BOT = A(0x99);
for (const [a, s] of [[OLD, "OLD"], [NEW, "NEW"], [U, "USDC"]]) m.prepare("INSERT INTO tokens VALUES('elysium',?,?,?,18,1,NULL)").run(a, s, s);
m.prepare("INSERT INTO pools VALUES(1,'elysium','0xp1',?,?,?,1000)").run(OLD, H, T - 30 * 86400);
m.prepare("INSERT INTO pools VALUES(2,'elysium','0xp2',?,?,?,10)").run(NEW, H, T - 3600);
m.prepare("INSERT INTO pools VALUES(3,'elysium','0xp3',?,?,?,10)").run(U, H, T - 3600);
m.prepare("INSERT INTO pools VALUES(4,'elysium','0xp4',?,?,?,10)").run(A(0xa4), H, T - 3 * 86400);
let blk = 100;
const sw = (pid, w, buy, usd, price, { ts = T - 30, tx = crypto.randomBytes(32), same = false } = {}) => { if (!same) blk++; m.prepare("INSERT INTO swaps VALUES(?,?,?,?,?,?,?,1,1,?,?)").run(pid, ts, blk, tx, m.prepare("SELECT COUNT(*) n FROM swaps WHERE block=?").get(blk).n, w ? Buffer.from(w.slice(2), "hex") : null, buy, usd, price); };
sw(1, A(0x44), 1, 5, 1, { ts: T - 4 * 86400 });
// pool 4 is a past new coin: 25 buyers at price 2, 1 a day later
for (let i = 0; i < 25; i++) sw(4, A(0x700 + i), 1, 60, 2, { ts: T - 3 * 86400 + 60 + i });
m.prepare("INSERT INTO candles VALUES(4,60,?,1,1,1,1,1,1,1)").run(T - 2 * 86400);
for (let i = 0; i < 160; i++) sw(1, BOT, i % 2, 5, 1, { ts: T - 7200 });
m.prepare("INSERT INTO candles VALUES(1,60,?,1,1,1,1,1,1,1)").run(T - 900);

const sent = []; let status = 201;
const e = initEngine({ marketFile: mf, dir, push: async (k, s, p) => { sent.push([s, p]); return status; } });
e.hourly(T); await e.tick(T);
ok(e.findBots(T).has(BOT), "a wallet with 160 trades a day counts as a bot");
{ const r = e.db.prepare("SELECT * FROM newcoins").all(); ok(r.length === 1 && r[0].price === 2 && r[0].p24 === 1, "the record starts with last week's new coins", JSON.stringify(r)); }

// ── the web half ──
const latchBal = new Map(), held = new Map();
const pub = { verifyMessage: (x) => verifyMessage(x), readContract: async ({ args }) => latchBal.get(args[0].toLowerCase()) || 0n };
const api = initAlerts({ dir, marketFile: mf, pub, latch: A(1), holding: async (c, a) => held.get(a) || 0, worker: false });
const call = async (p, { b, token, q = "" } = {}) => { const r = await api.route({ method: b ? "POST" : "GET", headers: token ? { authorization: `Bearer ${token}` } : {} }, `/alerts/${p}`, { body: async () => b, limited: () => false, clientIp: () => "1", url: new URL(`http://x/?${q}`) }); return Array.isArray(r) && typeof r[0] === "number" ? { status: r[0], ...r[1] } : { status: 200, ...r }; };
const mode = (c) => fs.writeFileSync(`${dir}/alerts.json`, JSON.stringify(c));
const inn = async (acct, over = {}) => { const { nonce, expires } = await call("nonce"); const msg = { address: acct.address, nonce, expires }; return call("in", { b: { ...msg, signature: await acct.signMessage({ message: signInMessage(msg) }), ...over } }); };
const mk = () => privateKeyToAccount(generatePrivateKey()), u1 = mk(), u2 = mk(), u3 = mk();
ok((await call("info")).mode === "off" && (await inn(u1)).status === 403, "closed when there is no settings file");
mode({ mode: "trial", seats: 2 });
ok((await inn(u1)).status === 403, "trial: a wallet with no trades and no LATCH is refused");
for (const d of [0, 1, 2]) sw(1, u1.address.toLowerCase(), 1, 1, 1, { ts: T - d * 86400 - 40 });
await e.tick(T);
const s1 = await inn(u1); ok(s1.status === 200 && s1.token, "trial: a wallet that traded on 3 days gets in", JSON.stringify(s1));
ok((await inn(u2)).status === 403, "…and one that didn't, doesn't");
latchBal.set(u2.address.toLowerCase(), 5n); const s2 = await inn(u2); ok(s2.status === 200, "trial: a LATCH holder gets in");
latchBal.set(u3.address.toLowerCase(), 5n); ok((await inn(u3)).error?.includes("places are taken"), "seats run out"); ok((await inn(u1)).status === 200, "someone with a seat can sign in again");
ok((await inn(u3, { address: u1.address })).status === 403, "another wallet's signature is refused");
{ const { nonce, expires } = await call("nonce"), msg = { address: u1.address, nonce, expires }, b = { ...msg, signature: await u1.signMessage({ message: signInMessage(msg) }) }; await call("in", { b }); ok((await call("in", { b })).status === 400, "a sign-in message works once"); }
ok((await call("me")).status === 401 && (await call("me", { token: "x".repeat(43) })).status === 401, "no token, no lists");
ok(!e.db.prepare("SELECT 1 FROM sessions WHERE hash=?").get(s1.token), "the token itself isn't stored");

const t1 = s1.token, t2 = s2.token;
let r = await call("save", { token: t1, b: { wallets: [{ a: W1.toUpperCase().replace("0X", "0x"), name: "whale<b>\u202e" }, { a: "nope" }, { a: W1 }], coins: [{ a: OLD, min: 500, move: 20 }, { a: U }], push: true, walletMin: 50, addr: u2.address } });
ok(r.settings.wallets.length === 1 && r.settings.wallets[0].name === "whaleb" && r.settings.coins.length === 1 && r.settings.coins[0].symbol === "OLD", "lists are cleaned", JSON.stringify(r.settings));
ok((await call("me", { token: t2 })).settings.wallets.length === 0, "saving changes only your own lists");
ok(cleanSettings({ wallets: Array.from({ length: 50 }, (_, i) => ({ a: A(i + 1) })) }).wallets.length === 20, "20 of each at most");
await call("save", { token: t2, b: { wallets: [], coins: [], fresh: true } });
ok((await call("push", { token: t1, b: { subscription: sub } })).status === 200 && (await call("push", { token: t1, b: { subscription: { ...sub, endpoint: "https://10.0.0.1/" } } })).status === 400, "push takes known services only");
fs.writeFileSync(`${dir}/alerts-push.json`, JSON.stringify(newKeys()));

const feed = async (t, rev = 0) => call("feed", { token: t, q: `rev=${rev}` });
sw(1, W1, 1, 40, 1); await e.tick(T); ok((await feed(t1)).alerts.length === 0, "under the wallet minimum: nothing");
sw(1, W1, 1, 600, 1); await e.tick(T); r = await feed(t1);
ok(r.alerts.length === 1 && r.alerts[0].kind === "wallet" && r.alerts[0].usd === 600, "a followed wallet's trade: one alert, not a second for the coin", JSON.stringify(r.alerts));
ok(sent.length === 1 && sent[0][1].title === "whaleb bought $600 of OLD", "…and one push", JSON.stringify(sent));
const rev = r.rev; sw(1, W1, 1, 100, 1); await e.tick(T); r = await feed(t1, rev);
ok(r.alerts.length === 1 && r.alerts[0].usd === 700 && r.alerts[0].n === 2 && sent.length === 1, "a second trade adds to the alert and isn't pushed", JSON.stringify(r.alerts));
sw(1, W1, 0, 300, 1); await e.tick(T); ok((await feed(t1, r.rev)).alerts[0]?.buy === 0, "a sell is its own alert");
let last = (await feed(t1)).rev;
const tx = crypto.randomBytes(32); sw(1, A(0x60), 1, 900, 1, { tx }); sw(1, A(0x60), 0, 900, 1, { tx, same: true }); await e.tick(T); ok((await feed(t1, last)).alerts.length === 0, "both sides in one transaction: nothing");
sw(1, BOT, 1, 5000, 1); await e.tick(T); ok((await feed(t1, last)).alerts.length === 0, "bots don't set off coin alerts");
{ const tx = crypto.randomBytes(32); sw(1, A(0x61), 1, 300, 1, { tx }); sw(1, A(0x61), 1, 300, 1, { tx, same: true }); await e.tick(T); r = await feed(t1, last); ok(r.alerts.length === 1 && r.alerts[0].kind === "trade" && r.alerts[0].usd === 600, "one trade in two parts counts as its total", JSON.stringify(r.alerts)); last = r.rev; }
sw(1, A(0x62), 0, 20, 0.7); await e.tick(T); r = await feed(t1, last); ok(r.alerts.length === 1 && r.alerts[0].kind === "move" && Math.round(r.alerts[0].move) === -30, "down 30% in 10 minutes", JSON.stringify(r.alerts)); last = r.rev;
sw(1, A(0x62), 0, 20, 0.6); await e.tick(T); ok((await feed(t1, last)).alerts.length === 0, "one price alert an hour");
for (let i = 0; i < 19; i++) sw(2, A(0x800 + i), 1, 60, 3); for (let i = 0; i < 30; i++) sw(2, BOT, 1, 60, 3); await e.tick(T); ok((await feed(t2)).alerts.length === 0, "19 buyers and a bot: not yet");
sw(2, A(0x850), 1, 60, 3); await e.tick(T); r = await feed(t2); ok(r.alerts.length === 1 && r.alerts[0].kind === "new" && r.alerts[0].symbol === "NEW", "20 buyers and $1,000: a new-coin alert", JSON.stringify(r.alerts)); ok((await feed(t1, last)).alerts.length === 0, "…only for those who asked");
sw(2, A(0x851), 1, 60, 3); await e.tick(T); ok((await feed(t2, r.rev)).alerts.length === 0, "…once");
sw(1, W1, 1, 800, 0.6, { ts: T - 4000 }); { const k = sent.length; await e.tick(T); ok(sent.length === k, "old trades found after a restart aren't pushed"); }
status = 410; sw(1, W1, 1, 800, 0.6, { ts: T + 700 }); await e.tick(T + 700); ok(!e.db.prepare("SELECT 1 FROM subs").get(), "a push address the service calls gone is removed");
r = (await call("info")).record; ok(r.coins === 1 && r.up === 0 && r.median === -0.5, "the public record", JSON.stringify(r));
r = await call("ideas", { token: t1 }); ok(r.coins[0]?.symbol === "OLD" && r.wallets.some((x) => x.a === W1) && !r.wallets.some((x) => x.a === u1.address.toLowerCase()), "ideas: your coins and their biggest buyers", JSON.stringify(r));

mode({ mode: "trial", seats: 0, coins: [{ a: OLD, min: 100 }, { a: NEW, min: 5 }] });
{ const h = mk(), H = h.address.toLowerCase(); ok((await inn(h)).status === 403, "trial full: refused without a coin"); held.set(H, 6); const x = await inn(h); ok(x.status === 200, "trial full: a holder of any listed coin still gets in");
  ok(e.db.prepare("SELECT why FROM users WHERE addr=?").get(H).why === "holder" && (await call("info")).coins.length === 2, "…as a holder, taking no trial place");
  held.set(H, 0); e.db.prepare("UPDATE users SET checked=0").run(); ok((await call("me", { token: x.token })).status === 403 && (await call("me", { token: t2 })).status === 200, "…and stops when they sell, while trial places stay"); ok((await inn(h)).status === 403, "…and can't sign back in without it"); }
mode({ mode: "holders", coins: [{ a: OLD, min: 100 }] });
ok((await inn(u3)).status === 403, "holders: refused without the coin"); held.set(u3.address.toLowerCase(), 100); const s3 = await inn(u3); ok(s3.status === 200, "holders: let in with enough");
held.set(u3.address.toLowerCase(), 99); e.db.prepare("UPDATE users SET checked=0").run(); ok((await call("me", { token: s3.token })).status === 403 && !e.db.prepare("SELECT active FROM users WHERE addr=?").get(u3.address.toLowerCase()).active, "holders: stops when they sell");
ok((await call("leave", { token: s3.token, b: {} })).status === 200, "someone shut out can still delete their data");
mode({ mode: "trial", seats: 20 }); ok((await call("leave", { token: t1, b: {} })).ok, "leave"); const left = ["users", "sessions", "days", "subs", "alerts"].map((t) => e.db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE addr=?`).get(u1.address.toLowerCase()).n); ok(left.every((x) => x === 0) && (await call("me", { token: t1 })).status === 401, "everything about the address is gone", left.join());
mode({ mode: "off" }); ok((await call("me", { token: t2 })).status === 403, "turned off: closed to everyone");
ok(pushText({ a: { kind: "wallet", wallet: W1, buy: 0, usd: 1234.5, symbol: "X" } }) === "0x0000…0051 sold $1,235 of X", "push wording");
console.log(`${n - bad}/${n} checks passed`);
for (const d of [e.db, api.db, m]) d.close(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} process.exit(bad ? 1 : 0);
