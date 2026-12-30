// Coin worlds (PLAN-COIN-WORLDS.md): LatchScan checks who holds a coin and hands Wander Around a one-time pass,
// and serves each coin's world state, the data every player's copy of the world is computed from.
//
//   GET  /world/nonce                         a nonce for the entry message, good for 5 minutes
//   POST /world/pass                          a signed entry message → a single-use pass (5 minutes) and the world's URL
//                                             wallet:  { coin, address, nonce, expires, signature }
//                                             vault v2, owner wallet (GUARDED):  { coin, vault, nonce, expires, signature }
//                                             vault v2, its own keys:  { coin, vault, nonce, expires, pq: { role, alg, I, root, index, sig } }
//   GET  /world/redeem/<pass>                 loopback only (Wander's server): the pass, once
//   GET  /world/holding/<coin>/<address>      loopback only: does this address still hold enough to be inside
//   GET  /world/state/<coin>                  public: rules, hashed holder ids and shares, hourly activity, daily prices
//   GET  /world/settings/<coin>               public: the entry minimum and who set it
//   POST /world/settings                      the creator sets the entry minimum (wallet or the launch's profile key)
//   GET  /world/builders/<coin>               public: the addresses the creator has let build in the world
//   POST /world/builders                      the creator lets an address build, or stops it (wallet or the launch's profile key)
//   GET  /world/leaves/<keyId>                public: world-pass leaves a vault key has used (signers check before signing)
//
// Open worlds: coins listed in data/open-worlds.json (Latch's own coins, chosen by Latch) can be visited by anyone without a
// pass; only holders join as members, and only the creator and approved builders build.
// A pass proves holding at the time it is made; Wander asks /world/holding again on each entry and every 10 minutes.
// Nothing here lists who entered which world.
import crypto from "node:crypto";
import fs from "node:fs";
import { getAddress, keccak256, encodePacked, toHex, hexToBytes, zeroAddress } from "viem";
import * as L from "./lms.mjs";

export const CHAIN = 99901;
export const PASS_TTL = 300, NONCE_TTL = 300;
export const DEFAULT_MIN_BPS = 1;          // 0.01% of supply
export const MAX_MIN_BPS = 100;            // a creator can ask for up to 1% of supply
export const VAULT_KEY_PASSES = false;  // see makePass: needs a vault version that refuses the reserved leaves
export const HSS_LEAVES = 1024 * 1024, WORLD_RESERVE = 4096;   // the top 4,096 leaves of a vault v2 key are for world passes
export const WORLD_DOMAIN = "LATCH-WORLD-PASS-v1";
const lc = (a) => String(a).toLowerCase();
const sha = (b) => new Uint8Array(crypto.createHash("sha256").update(b).digest());
const te = new TextEncoder();
const u32 = (x) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, x); return b; };
const u64 = (x) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(x)); return b; };
const cat = (...a) => { const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };

/** The message a wallet (or a GUARDED vault's owner) signs to enter. Signing it sends nothing and costs nothing. */
export const passMessage = ({ symbol, coin, address, nonce, expires }) =>
  `Enter the $${symbol} world on Wander Around\nCoin: ${getAddress(coin)}\nAddress: ${getAddress(address)}\nChain: ${CHAIN}\nNonce: ${nonce}\nExpires: ${expires}\n\nThis signature only shows you hold the coin. It sends nothing and costs nothing.`;
/** The 32 bytes a vault v2 key signs for a pass: its prefix differs from every vault action's, so it can never act on the vault. */
export const passDigest = ({ vault, coin, nonce, expires }) =>
  sha(cat(te.encode(WORLD_DOMAIN), u64(CHAIN), hexToBytes(getAddress(vault)), hexToBytes(getAddress(coin)), hexToBytes(nonce), u64(expires)));
export const settingsMessage = ({ coin, minBps, ts }) => `LatchScan coin world\nCoin: ${getAddress(coin)}\nEntry minimum: ${minBps} basis points of supply\nTime: ${ts}`;
export const builderMessage = ({ coin, address, allowed, ts }) => `LatchScan coin world\nCoin: ${getAddress(coin)}\nBuilder: ${getAddress(address)}\nAllowed: ${allowed ? "yes" : "no"}\nTime: ${ts}`;
export const MAX_BUILDERS = 64;
export const keyIdOf = ({ alg, I, root }) => keccak256(encodePacked(["uint8", "bytes16", "bytes32"], [Number(alg), I, root]));

/** RFC 8554 HSS (L = 2), the same steps as pq/js/signer-v2.mjs verifyHSS and LatchHSS.verify. */
export function verifyHSS(I, root, m, sig) {
  if (sig.length !== 4 + 2 * L.SIG_LEN + 56) return false;
  const top = sig.subarray(4, 4 + L.SIG_LEN), pub = sig.subarray(4 + L.SIG_LEN, 60 + L.SIG_LEN), low = sig.subarray(60 + L.SIG_LEN);
  return L.verify(sha, I, root, pub, top) && L.verify(sha, pub.subarray(8, 24), pub.subarray(24, 56), m, low);
}
/** The leaf index an HSS signature used: top leaf q0 and child leaf q1 → q0·1024 + q1. */
export const hssIndex = (sig) => L.leafOf(sig.subarray(4)) * 1024 + L.leafOf(sig.subarray(60 + L.SIG_LEN));

// ── rules, from the token's claims() ─────────────────────────────────────────
const CLAIMS_SEL = keccak256(toHex("claims()")).slice(0, 10);
const VAULTS_ONLY = 1 << 7;
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
export function ruleLinesFrom(words, supply, kind) {
  const W = (i) => BigInt("0x" + words.slice(2 + i * 64, 2 + (i + 1) * 64));
  const flags = Number(W(0)), sup = Number(supply) || 1;
  const pct = (v) => `${+(Number(v) / sup * 100).toPrecision(3)}% of supply`;
  const when = (t) => new Date(Number(t) * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
  const hh = (h) => `${String(Number(h)).padStart(2, "0")}:00`;
  const out = [];
  if (flags & 1) out.push({ id: "max", line: `Max per transfer: ${pct(W(1))}` });
  if (flags & 2) out.push({ id: "cap", line: Number(W(4)) && W(3) > W(2) ? `Wallet cap: ${pct(W(2))} rising to ${pct(W(3))}` : `Wallet cap: ${pct(W(3) > W(2) ? W(3) : W(2))}` });
  if (flags & 4) out.push({ id: "open", line: `Opens at ${when(W(5))}` });
  if (flags & 8) out.push({ id: "hours", line: `Trading hours: ${hh(W(7))}-${hh(W(8))} UTC` });
  if (flags & 16) out.push({ id: "days", line: `Trading days: ${DAYS.filter((_, i) => Number(W(9)) & (1 << i)).join(", ")}` });
  if (flags & 32) out.push({ id: "lock", line: `Holders can't send until ${when(W(6))}` });
  if (flags & 64) out.push({ id: "lots", line: `Whole lots of ${pct(W(10))}` });
  if (kind === "v6" && flags & VAULTS_ONLY) out.push({ id: "vaults", line: "Held only in Latch vaults" });
  return out;
}

export function initWorlds({ db, pub, dir, f18, tagsOf, dead, locks, vaults2, commits, checkProfileSig, wanderUrl = "https://wanderaround.io/multiplayer/" }) {
  db.exec(`CREATE TABLE IF NOT EXISTS world_settings(token TEXT PRIMARY KEY, min_bps INTEGER, ts INTEGER, signer TEXT, sig TEXT, msg TEXT, pqpub TEXT, pqsig TEXT);
CREATE TABLE IF NOT EXISTS world_history(token TEXT, h INTEGER, holders INTEGER, PRIMARY KEY(token, h));
CREATE TABLE IF NOT EXISTS world_leaves(key TEXT, idx INTEGER, vault TEXT, ts INTEGER, PRIMARY KEY(key, idx));
CREATE TABLE IF NOT EXISTS world_builders(token TEXT, address TEXT, allowed INTEGER, ts INTEGER, sig TEXT, msg TEXT, pqpub TEXT, pqsig TEXT, PRIMARY KEY(token, address));`);
  // the secret Wander's server sends with loopback calls: made once, readable only by LatchScan's user (and copied to Wander's env by the operator)
  const secretFile = `${dir}/world-secret`;
  if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(32).toString("hex"), { mode: 0o600 });
  const SECRET = fs.readFileSync(secretFile, "utf8").trim();

  const nonces = new Map(), passes = new Map();
  setInterval(() => {
    const now = Date.now() / 1000;
    for (const [k, v] of nonces) if (v < now) nonces.delete(k);
    for (const [k, v] of passes) if (v.expires < now) passes.delete(k);
  }, 60_000).unref();

  const coinOf = (a) => db.prepare("SELECT * FROM coins WHERE addr=?").get(lc(a));
  const minBps = (c) => db.prepare("SELECT min_bps FROM world_settings WHERE token=?").get(c.addr)?.min_bps ?? DEFAULT_MIN_BPS;
  const minimum = (c) => (f18(BigInt(c.supply)) * minBps(c)) / 10_000;
  // Latch's showcase list, read again when the file changes
  const openFile = `${dir}/open-worlds.json`;
  let openSet = { at: -1, set: new Set() };
  const isOpen = (c) => {
    try {
      const t = fs.statSync(openFile).mtimeMs;
      if (t !== openSet.at) openSet = { at: t, set: new Set(JSON.parse(fs.readFileSync(openFile, "utf8")).map((a) => String(a).toLowerCase())) };
    } catch { openSet = { at: -1, set: new Set() }; }
    return openSet.set.has(c.addr);
  };
  const isBuilder = (c, a) => lc(a) === c.creator || !!db.prepare("SELECT allowed FROM world_builders WHERE token=? AND address=?").get(c.addr, lc(a))?.allowed;
  const builders = (c) => db.prepare("SELECT address FROM world_builders WHERE token=? AND allowed=1 ORDER BY ts").all(c.addr).map((r) => getAddress(r.address));
  // once the creator has signed a world change with the launch's profile key, only that key can change the world
  const pqLocked = (c) => !!db.prepare("SELECT 1 FROM world_settings WHERE token=? AND pqsig IS NOT NULL UNION SELECT 1 FROM world_builders WHERE token=? AND pqsig IS NOT NULL").get(c.addr, c.addr);

  // ── locked coins count for the lock's owner (a vault's locks count for the vault) ──
  let lockIdx = { at: 0, by: new Map() }, lockBusy = null;
  async function lockIndex() {
    if (Date.now() - lockIdx.at < 600_000) return lockIdx.by;
    if (lockBusy) return lockBusy;
    lockBusy = (async () => {
      const by = new Map();
      for (const { address, abi, abiInfo } of locks) {
        const next = Number(await pub.readContract({ address, abi, functionName: "nextId" }).catch(() => 0n));
        for (let id = 1; id < next; id++) {
          const [info, owner] = await Promise.all([
            pub.readContract({ address, abi: abiInfo, functionName: "lockInfo", args: [BigInt(id)] }).catch(() => null),
            pub.readContract({ address, abi, functionName: "ownerOf", args: [BigInt(id)] }).catch(() => null),
          ]);
          const left = info ? BigInt(info.amount ?? 0n) : 0n;
          if (!info || !owner || left <= 0n) continue;
          const k = `${lc(owner)}:${lc(info.token)}`;
          by.set(k, (by.get(k) || 0) + f18(left));
        }
      }
      lockIdx = { at: Date.now(), by };
      return by;
    })().finally(() => { lockBusy = null; });
    return lockBusy;
  }
  async function holding(c, address) {
    const wallet = db.prepare("SELECT balf FROM balances WHERE token=? AND holder=?").get(c.addr, lc(address))?.balf || 0;
    const locked = (await lockIndex().catch(() => new Map())).get(`${lc(address)}:${c.addr}`) || 0;
    return { wallet, locked, amount: wallet + locked };
  }

  // ── the coin's world state ──
  const claimsCache = new Map();
  async function rules(c) {
    const hit = claimsCache.get(c.addr);
    if (hit && Date.now() - hit.at < 3_600_000) return hit.v;
    const words = await pub.call({ to: getAddress(c.addr), data: CLAIMS_SEL }).then((r) => r.data).catch(() => null);
    const v = words && words.length >= 2 + 64 * 11 ? ruleLinesFrom(words, Number(BigInt(c.supply)), c.kind) : (hit?.v || []);
    claimsCache.set(c.addr, { at: Date.now(), v });
    return v;
  }
  const holderCount = (c) => db.prepare("SELECT COUNT(*) n FROM balances WHERE token=? AND balf>0 AND holder NOT IN (?,?,?)").get(c.addr, c.pad, c.pool || "", lc(dead)).n;
  function recordHour() {
    const h = Math.floor(Date.now() / 3_600_000) * 3600;
    const ins = db.prepare("INSERT OR IGNORE INTO world_history VALUES(?,?,?)");
    for (const c of db.prepare("SELECT * FROM coins").all()) ins.run(c.addr, h, holderCount(c));
    db.prepare("DELETE FROM world_history WHERE h<?").run(h - 7 * 86400);
  }
  recordHour();
  setInterval(recordHour, 600_000).unref();

  async function state(c) {
    const now = Math.floor(Date.now() / 1000), h0 = Math.floor(now / 3600) * 3600 - 47 * 3600;
    const act = new Map(db.prepare("SELECT (ts/3600)*3600 h, SUM(CASE WHEN buy THEN 1 ELSE 0 END) buys, SUM(CASE WHEN buy THEN 0 ELSE 1 END) sells, COALESCE(SUM(quotef),0) vol FROM trades WHERE token=? AND ts>=? AND venue!='roll' GROUP BY h").all(c.addr, h0).map((r) => [r.h, r]));
    const held = new Map(db.prepare("SELECT h, holders FROM world_history WHERE token=? AND h>=?").all(c.addr, h0).map((r) => [r.h, r.holders]));
    const nowHolders = holderCount(c);
    let last = null;
    const history = Array.from({ length: 48 }, (_, i) => {
      const h = h0 + i * 3600, a = act.get(h);
      // hours before LatchScan began recording holder counts read as the first recorded count (or today's)
      last = held.get(h) ?? last;
      return { t: h, holders: last ?? nowHolders, buys: a?.buys || 0, sells: a?.sells || 0, volume: a?.vol || 0 };
    });
    const daily = db.prepare("SELECT ts/86400 d, price FROM trades WHERE token=? AND ts>=? ORDER BY block, logi").all(c.addr, now - 30 * 86400);
    const closes = new Map(); for (const r of daily) closes.set(r.d, r.price);
    const supply = f18(BigInt(c.supply)), tags = tagsOf(c);
    const holders = db.prepare("SELECT holder, balf FROM balances WHERE token=? AND balf>0 ORDER BY balf DESC LIMIT 96").all(c.addr)
      .filter((r) => !tags[r.holder] && r.holder !== lc(dead) && r.holder !== lc(zeroAddress)).slice(0, 64)
      .map((r) => ({ id: keccak256(r.holder).slice(2, 18), share: supply ? r.balf / supply : 0 }));
    // the latest trades with no trader and no transaction: side, a size bucket against the day's usual trade, and when
    const day = db.prepare("SELECT ts, buy, quotef FROM trades WHERE token=? AND ts>=? AND venue!='roll' ORDER BY block DESC, logi DESC LIMIT 24").all(c.addr, now - 86400).reverse();
    const sizes = day.map((r) => r.quotef || 0).sort((a, b) => a - b), mid = sizes.length ? sizes[Math.floor(sizes.length / 2)] : 0;
    const recent = day.map((r) => ({ t: r.ts, buy: !!r.buy, size: !mid || r.quotef <= mid * 0.5 ? 1 : r.quotef <= mid * 2 ? 2 : 3 }));
    let website;
    try { const w = JSON.parse(db.prepare("SELECT json FROM profiles WHERE token=?").get(c.addr)?.json || "{}").website; if (typeof w === "string" && /^https:\/\/[^\s]{4,200}$/.test(w)) website = w; } catch { /* no profile */ }
    return { version: 1, coin: c.addr, symbol: c.symbol, name: c.name, kind: c.kind, rules: await rules(c), holders, history, prices: [...closes.values()], now, minBps: minBps(c), holderCount: nowHolders, open: isOpen(c), recent, ...(website ? { website } : {}) };
  }

  // ── loopback calls from Wander's server: the socket is loopback, nothing was forwarded by nginx, and the secret matches ──
  const LOOP = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
  const local = (req) => LOOP.has(req.socket.remoteAddress || "") && !req.headers["x-real-ip"] && !req.headers["x-forwarded-for"]
    && typeof req.headers["x-world-secret"] === "string" && req.headers["x-world-secret"].length === SECRET.length
    && crypto.timingSafeEqual(Buffer.from(req.headers["x-world-secret"]), Buffer.from(SECRET));

  async function makePass(b) {
    const c = b && typeof b.coin === "string" && /^0x[0-9a-fA-F]{40}$/.test(b.coin) ? coinOf(b.coin) : null;
    if (!c) return [404, { error: "not a Latch coin" }];
    const now = Math.floor(Date.now() / 1000), expires = Number(b.expires);
    if (typeof b.nonce !== "string" || !nonces.has(b.nonce)) return [400, { error: "that nonce is unknown or used; ask for a new one" }];
    if (!Number.isInteger(expires) || expires < now || expires > now + NONCE_TTL) return [400, { error: "the message has expired; sign a new one" }];
    nonces.delete(b.nonce);                         // one try per nonce
    let address, via;
    if (b.vault !== undefined) {
      if (!/^0x[0-9a-fA-F]{40}$/.test(String(b.vault))) return [400, { error: "bad vault address" }];
      const row = vaults2 ? db.prepare("SELECT * FROM vaults2 WHERE addr=?").get(lc(b.vault)) : null;
      if (!row) return [404, { error: "coin worlds take Latch vault v2 passes; this address isn't one" }];
      const st = vaults2.state(row);
      address = getAddress(b.vault);
      if (b.pq) {
        // Off (12-18): the vault v2 factory takes any signature number at or above its counter, so a world-pass leaf
        // signed twice (say after a restore on an offline signer) could be turned into a forged vault action that the
        // chain would run. Vault keys stay for vault actions only until a vault version refuses the reserved range.
        if (!VAULT_KEY_PASSES) return [403, { error: "passes signed with a vault's own keys aren't open; a vault with an active owner wallet can sign with that wallet" }];
        const q = b.pq;
        if (!["cold", "hot"].includes(q.role) || Number(q.alg) !== 2 || !/^0x[0-9a-fA-F]{32}$/.test(q.I || "") || !/^0x[0-9a-fA-F]{64}$/.test(q.root || "") || typeof q.sig !== "string" || q.sig.length > 12_000)
          return [400, { error: "bad vault signature" }];
        const kid = keyIdOf(q);
        if (q.role === "cold" && kid !== st.key) return [403, { error: "that isn't this vault's current key" }];
        if (q.role === "hot") {
          if (!st.hot || !st.hot.I || keyIdOf({ alg: st.hot.alg, I: st.hot.I, root: st.hot.root }) !== kid) return [403, { error: "that isn't this vault's hot key" }];
          if (st.frozen) return [403, { error: "this vault is frozen, so its hot key can't speak for it; sign with the 24 words" }];
        }
        let sig;
        try { sig = hexToBytes(q.sig); } catch { return [400, { error: "bad vault signature" }]; }
        const idx = hssIndex(sig);
        if (idx < HSS_LEAVES - WORLD_RESERVE) return [403, { error: "world passes use the key's top 4,096 signatures; this one is from the range kept for vault actions" }];
        if (db.prepare("SELECT 1 FROM world_leaves WHERE key=? AND idx=?").get(kid, idx)) return [403, { error: "that signature number was used before; a signer never signs twice with one" }];
        if (!verifyHSS(hexToBytes(q.I), hexToBytes(q.root), passDigest({ vault: address, coin: c.addr, nonce: b.nonce, expires }), sig)) return [403, { error: "the vault signature doesn't check" }];
        db.prepare("INSERT INTO world_leaves VALUES(?,?,?,?)").run(kid, idx, lc(address), now);
        via = q.role === "hot" ? "the vault's hot key" : "the vault's 24 words";
      } else {
        if (!st.ownerActive || !st.owner) return [403, { error: "this vault has no active owner wallet, so it can't get a world pass yet" }];
        const ok = typeof b.signature === "string" && (await pub.verifyMessage({ address: getAddress(st.owner), message: passMessage({ symbol: c.symbol, coin: c.addr, address, nonce: b.nonce, expires }), signature: b.signature }).catch(() => false));
        if (!ok) return [403, { error: "only the vault's owner wallet can sign this" }];
        via = "the vault's owner wallet";
      }
    } else {
      if (!/^0x[0-9a-fA-F]{40}$/.test(String(b.address)) || typeof b.signature !== "string") return [400, { error: "bad request" }];
      address = getAddress(b.address);
      const ok = await pub.verifyMessage({ address, message: passMessage({ symbol: c.symbol, coin: c.addr, address, nonce: b.nonce, expires }), signature: b.signature }).catch(() => false);
      if (!ok) return [403, { error: "the signature doesn't match that address" }];
      via = "wallet";
    }
    const creator = lc(address) === c.creator;
    const h = await holding(c, address), min = minimum(c);
    if (!creator && !(h.amount > 0 && h.amount >= min)) return [403, { error: h.amount > 0 ? `this world asks for at least ${+min.toPrecision(4)} ${c.symbol}; this address has ${+h.amount.toPrecision(4)}` : `this address doesn't hold ${c.symbol}` }];
    const id = crypto.randomBytes(32).toString("hex");
    passes.set(id, { coin: c.addr, symbol: c.symbol, name: c.name, address: lc(address), kind: b.vault !== undefined ? "vault" : "wallet", via, creator, builder: isBuilder(c, address), amount: h.amount, minimum: min, expires: now + PASS_TTL });
    return { pass: id, expires: now + PASS_TTL, url: `${wanderUrl}?world=${getAddress(c.addr)}&pass=${id}` };
  }

  async function setSettings(b) {
    const c = b && /^0x[0-9a-fA-F]{40}$/.test(String(b.coin)) ? coinOf(b.coin) : null;
    if (!c) return [404, { error: "not a Latch coin" }];
    const mb = Number(b.minBps), ts = Number(b.ts);
    if (!Number.isInteger(mb) || mb < 0 || mb > MAX_MIN_BPS) return [400, { error: `the minimum is 0 to ${MAX_MIN_BPS} basis points (0 to 1% of supply)` }];
    if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 600) return [400, { error: "signature too old" }];
    const prior = db.prepare("SELECT ts, pqsig FROM world_settings WHERE token=?").get(c.addr);
    if (prior && ts <= prior.ts) return [400, { error: "an older change than the one saved" }];
    const msg = settingsMessage({ coin: c.addr, minBps: mb, ts });
    const pq = b.pq && typeof b.pq.publicKey === "string" && typeof b.pq.signature === "string" && b.pq.publicKey.length < 4000 && b.pq.signature.length < 6000 ? b.pq : null;
    if (pq) {
      const commit = await commits.of(c).catch(() => null);
      if (!commit) return [403, { error: "this coin's launch named no post-quantum key" }];
      const why = checkProfileSig(commit, pq.publicKey, pq.signature, msg);
      if (why) return [403, { error: why }];
      db.prepare("INSERT INTO world_settings VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(token) DO UPDATE SET min_bps=excluded.min_bps, ts=excluded.ts, signer=excluded.signer, sig=NULL, msg=excluded.msg, pqpub=excluded.pqpub, pqsig=excluded.pqsig").run(c.addr, mb, ts, c.creator, null, msg, pq.publicKey, pq.signature);
      return { ok: true, minBps: mb, signedWith: "ml-dsa-65" };
    }
    if (pqLocked(c)) return [403, { error: "this coin's world settings are locked to the post-quantum key named at launch; sign with it" }];
    const ok = typeof b.signature === "string" && (await pub.verifyMessage({ address: getAddress(c.creator), message: msg, signature: b.signature }).catch(() => false));
    if (!ok) return [403, { error: "only the coin's creator can set its world's minimum" }];
    db.prepare("INSERT INTO world_settings VALUES(?,?,?,?,?,?,NULL,NULL) ON CONFLICT(token) DO UPDATE SET min_bps=excluded.min_bps, ts=excluded.ts, signer=excluded.signer, sig=excluded.sig, msg=excluded.msg, pqpub=NULL, pqsig=NULL").run(c.addr, mb, ts, c.creator, b.signature, msg);
    return { ok: true, minBps: mb, signedWith: "wallet" };
  }

  async function setBuilder(b) {
    const c = b && /^0x[0-9a-fA-F]{40}$/.test(String(b.coin)) ? coinOf(b.coin) : null;
    if (!c) return [404, { error: "not a Latch coin" }];
    if (!/^0x[0-9a-fA-F]{40}$/.test(String(b.address))) return [400, { error: "that isn't an address" }];
    const addr = lc(b.address), allowed = b.allowed === true, ts = Number(b.ts);
    if (addr === c.creator) return [400, { error: "the creator can always build" }];
    if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 600) return [400, { error: "signature too old" }];
    const prior = db.prepare("SELECT ts FROM world_builders WHERE token=? AND address=?").get(c.addr, addr);
    if (prior && ts <= prior.ts) return [400, { error: "an older change than the one saved" }];
    if (allowed && !db.prepare("SELECT allowed FROM world_builders WHERE token=? AND address=?").get(c.addr, addr)?.allowed
      && db.prepare("SELECT COUNT(*) n FROM world_builders WHERE token=? AND allowed=1").get(c.addr).n >= MAX_BUILDERS) return [400, { error: `a world can have ${MAX_BUILDERS} builders; remove one first` }];
    const msg = builderMessage({ coin: c.addr, address: addr, allowed, ts });
    const pq = b.pq && typeof b.pq.publicKey === "string" && typeof b.pq.signature === "string" && b.pq.publicKey.length < 4000 && b.pq.signature.length < 6000 ? b.pq : null;
    if (pq) {
      const commit = await commits.of(c).catch(() => null);
      if (!commit) return [403, { error: "this coin's launch named no post-quantum key" }];
      const why = checkProfileSig(commit, pq.publicKey, pq.signature, msg);
      if (why) return [403, { error: why }];
    } else {
      if (pqLocked(c)) return [403, { error: "this coin's world settings are locked to the post-quantum key named at launch; sign with it" }];
      const ok = typeof b.signature === "string" && (await pub.verifyMessage({ address: getAddress(c.creator), message: msg, signature: b.signature }).catch(() => false));
      if (!ok) return [403, { error: "only the coin's creator can choose who builds in its world" }];
    }
    db.prepare("INSERT INTO world_builders VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(token, address) DO UPDATE SET allowed=excluded.allowed, ts=excluded.ts, sig=excluded.sig, msg=excluded.msg, pqpub=excluded.pqpub, pqsig=excluded.pqsig")
      .run(c.addr, addr, allowed ? 1 : 0, ts, pq ? null : b.signature, msg, pq ? pq.publicKey : null, pq ? pq.signature : null);
    return { ok: true, address: getAddress(addr), allowed, builders: builders(c), signedWith: pq ? "ml-dsa-65" : "wallet" };
  }

  /** p: the path after /api. Returns undefined when it isn't a /world path. */
  async function route(req, p, { body, limited, clientIp }) {
    if (!p.startsWith("/world/")) return undefined;
    let m;
    if (p === "/world/nonce") {
      if (limited(clientIp(req), "wnonce", 20, 60_000)) return [429, { error: "slow down" }];
      const nonce = "0x" + crypto.randomBytes(16).toString("hex"), expires = Math.floor(Date.now() / 1000) + NONCE_TTL;
      if (nonces.size > 50_000) return [503, { error: "busy; try again in a minute" }];
      nonces.set(nonce, expires);
      return { nonce, expires, chainId: CHAIN };
    }
    if (p === "/world/pass" && req.method === "POST") {
      if (limited(clientIp(req), "wpass", 10, 60_000)) return [429, { error: "slow down" }];
      return makePass(await body(req));
    }
    if ((m = p.match(/^\/world\/redeem\/([0-9a-f]{64})$/))) {
      if (!local(req)) return [404, { error: "not found" }];
      const v = passes.get(m[1]);
      passes.delete(m[1]);
      if (!v || v.expires < Date.now() / 1000) return [404, { error: "no such pass, or it was used or expired" }];
      return { ...v, address: getAddress(v.address), coin: getAddress(v.coin) };
    }
    if ((m = p.match(/^\/world\/holding\/(0x[0-9a-fA-F]{40})\/(0x[0-9a-fA-F]{40})$/))) {
      if (!local(req)) return [404, { error: "not found" }];
      const c = coinOf(m[1]);
      if (!c) return [404, { error: "not a Latch coin" }];
      const h = await holding(c, m[2]), min = minimum(c), creator = lc(m[2]) === c.creator;
      return { coin: getAddress(c.addr), address: getAddress(m[2]), ...h, minimum: min, creator, builder: isBuilder(c, m[2]), holds: creator || (h.amount > 0 && h.amount >= min) };
    }
    if ((m = p.match(/^\/world\/state\/(0x[0-9a-fA-F]{40})$/))) {
      const c = coinOf(m[1]);
      return c ? state(c) : [404, { error: "not a Latch coin" }];
    }
    if ((m = p.match(/^\/world\/settings\/(0x[0-9a-fA-F]{40})$/))) {
      const c = coinOf(m[1]);
      if (!c) return [404, { error: "not a Latch coin" }];
      const r = db.prepare("SELECT min_bps, ts, pqsig FROM world_settings WHERE token=?").get(c.addr);
      return { coin: getAddress(c.addr), open: isOpen(c), minBps: r?.min_bps ?? DEFAULT_MIN_BPS, minimum: minimum(c), setBy: r ? (r.pqsig ? "the launch's profile key" : "the creator's wallet") : "default", ts: r?.ts || null };
    }
    if (p === "/world/settings" && req.method === "POST") {
      if (limited(clientIp(req), "wset", 10, 60_000)) return [429, { error: "slow down" }];
      return setSettings(await body(req));
    }
    if ((m = p.match(/^\/world\/builders\/(0x[0-9a-fA-F]{40})$/))) {
      const c = coinOf(m[1]);
      return c ? { coin: getAddress(c.addr), builders: builders(c), max: MAX_BUILDERS } : [404, { error: "not a Latch coin" }];
    }
    if (p === "/world/builders" && req.method === "POST") {
      if (limited(clientIp(req), "wbuild", 20, 60_000)) return [429, { error: "slow down" }];
      return setBuilder(await body(req));
    }
    if ((m = p.match(/^\/world\/leaves\/(0x[0-9a-fA-F]{64})$/))) {
      const rows = db.prepare("SELECT idx FROM world_leaves WHERE key=? ORDER BY idx").all(lc(m[1])).map((r) => r.idx);
      return { key: lc(m[1]), used: rows, lowest: rows.length ? rows[0] : null, reserve: [HSS_LEAVES - WORLD_RESERVE, HSS_LEAVES - 1] };
    }
    return [404, { error: "not found" }];
  }
  return { route, state, holding, makePass, passes, nonces };
}
