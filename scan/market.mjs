// LatchScan markets: every DEX pool on Elysium, read from the chain, and the active pools on Solana, Ethereum and
// Robinhood Chain (Pons included), read from public market feeds (GeckoTerminal finds pools, DexScreener refreshes them).
// Serves 127.0.0.1:18701 under /api/m. Holds no keys.
//
// Storage is tiered so the box stays small:
//   swaps      Elysium, every swap for 7 days (integer pool ids, binary hashes)
//   archive/   older Elysium swaps, one zstd-compressed column file per day, under a size cap
//   candles    1m kept 7 days, 5m 30 days, 1h 400 days, 1d for good
//   pools      live stats per pool; feed pools that go quiet are dropped
// Env: RPC, PORT (18701), DATA (./data), BACKFILL_DAYS (7), CAP_GB (8), HYPE_USD (fixed, tests), NO_FEEDS, NO_CHAIN
import http from "node:http";
import fs from "node:fs";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createPublicClient, custom, parseAbi, parseAbiItem, decodeEventLog, toEventSelector, getAddress, zeroAddress } from "viem";

const RPC = process.env.RPC || "https://rpc.elysium.kinetiq.xyz";
const PORT = Number(process.env.PORT || 18701);
const DIR = process.env.DATA || new URL("./data/", import.meta.url).pathname;
const ARCH = `${DIR}/archive/elysium`;
fs.mkdirSync(ARCH, { recursive: true });
const BACKFILL_DAYS = Number(process.env.BACKFILL_DAYS || 7);
const CAP = Number(process.env.CAP_GB || 8) * 2 ** 30;
const DAY = 86400, now = () => Math.floor(Date.now() / 1000);
const lc = (a) => a.toLowerCase();
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// Elysium
const NATIVE = zeroAddress, WHYPE = lc("0xbA876237B0F021A6c6D852d6c26E107997cC5E81"), USDC = lc("0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65");
const LATCH = lc("0x6940e31950470d61731a79bd0C9aA556b4Aa8EF4"), PM = lc("0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1");
const FACTORIES = { [lc("0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f")]: "Uniswap v3" };
const QUOTE_RANK = { [NATIVE]: 0, [WHYPE]: 1, [USDC]: 2, [LATCH]: 3 };
const chain = { id: 99901, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } }, contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } } };
const RPS = Number(process.env.RPS || 8); // calls a second to the public RPC; the node allows ~30 and the Latch index needs ~3
let nextSlot = 0, rateHits = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pub = createPublicClient({ chain, transport: custom({ request: async ({ method, params }) => (await rpc([{ method, params }]))[0] }) });
const SW3 = parseAbiItem("event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)");
const SW4 = parseAbiItem("event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)");
const INIT = parseAbiItem("event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)");
const POOLCREATED = parseAbiItem("event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)");
const T_PC = toEventSelector(POOLCREATED);
const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
// Review 24b L-1: a swap that pays its coins to the v6 pad without the pad sending it is a push on a pool only the pad
// may trade (a vaults-only coin's, or one quoted in the new LATCH), never a trade; it is left out of prices and charts.
const PAD_ONLY = new Set((process.env.V6 || "").split(",").filter((a) => /^0x[0-9a-fA-F]{40}$/.test(a)).map((a) => a.toLowerCase()));
const T_SW3 = toEventSelector(SW3), T_SW4 = toEventSelector(SW4), T_INIT = toEventSelector(INIT), T_TR = toEventSelector(TRANSFER);
const ERC20 = parseAbi(["function name() view returns (string)", "function symbol() view returns (string)", "function decimals() view returns (uint8)", "function totalSupply() view returns (uint256)", "function balanceOf(address) view returns (uint256)"]);
const V3POOL = parseAbi(["function token0() view returns (address)", "function token1() view returns (address)", "function fee() view returns (uint24)", "function factory() view returns (address)"]);

// feeds
const NETS = { solana: { gt: "solana", ds: "solana", name: "Solana" }, ethereum: { gt: "eth", ds: "ethereum", name: "Ethereum" }, robinhood: { gt: "robinhood", ds: "robinhood", name: "Robinhood Chain" } };
const PONS_DEXES = ["pons-dot-family", "pons-v2", "pons-v2-dex"];
const MAX_FEED_POOLS = 2500; // per chain
const MAX_SWAP_USD = 25e6; // no single Elysium swap is worth this; a quote priced from a thin pool can make one look like it

// ── storage ─────────────────────────────────────────────────────────────────
const db = new DatabaseSync(process.env.DB || `${DIR}/market.db`);
db.exec("PRAGMA auto_vacuum=INCREMENTAL"); // takes effect on a new file
db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-65536;
CREATE TABLE IF NOT EXISTS tokens(chain TEXT, addr TEXT, name TEXT, symbol TEXT, decimals INTEGER, supply REAL, image TEXT, PRIMARY KEY(chain, addr)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS pools(pid INTEGER PRIMARY KEY, chain TEXT, id TEXT, dex TEXT, tag TEXT, t0 TEXT, t1 TEXT, base TEXT, quote TEXT, fee INTEGER, created INTEGER, src TEXT,
  price REAL, price_usd REAL, liq_usd REAL, vol24 REAL, tx24 INTEGER, chg24 REAL, mcap REAL, last_ts INTEGER, seen INTEGER, url TEXT, UNIQUE(chain, id));
CREATE INDEX IF NOT EXISTS pools_list ON pools(chain, vol24);
CREATE INDEX IF NOT EXISTS pools_base ON pools(chain, base);
CREATE TABLE IF NOT EXISTS v3created(pool TEXT PRIMARY KEY, block INTEGER) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS v4init(id TEXT PRIMARY KEY, c0 TEXT, c1 TEXT, fee INTEGER, spacing INTEGER, hooks TEXT, block INTEGER) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS swaps(pid INTEGER, ts INTEGER, block INTEGER, tx BLOB, logi INTEGER, trader BLOB, buy INTEGER, base REAL, quote REAL, usd REAL, price REAL, PRIMARY KEY(block, logi)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS swaps_pool ON swaps(pid, block);
CREATE INDEX IF NOT EXISTS swaps_trader ON swaps(trader, block);
CREATE TABLE IF NOT EXISTS candles(pid INTEGER, tf INTEGER, t INTEGER, o REAL, h REAL, l REAL, c REAL, v REAL, vu REAL, n INTEGER, PRIMARY KEY(pid, tf, t)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);`);
const getMeta = (k) => db.prepare("SELECT v FROM meta WHERE k=?").get(k)?.v;
const setMeta = (k, v) => db.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, String(v));
const tx = (fn) => { db.exec("BEGIN"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } };
const hexBuf = (h) => (h ? Buffer.from(h.slice(2), "hex") : null);
const bufHex = (b) => (b ? "0x" + Buffer.from(b).toString("hex") : null);

// ── prices ──────────────────────────────────────────────────────────────────
let hype = { v: Number(process.env.HYPE_USD || 0), at: 0 };
async function refreshHype() {
  if (process.env.HYPE_USD) return;
  try {
    const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=hyperliquid&vs_currencies=usd", { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    if (j?.hyperliquid?.usd) hype = { v: j.hyperliquid.usd, at: Date.now() };
  } catch {}
}
/** USD per one Elysium quote token: HYPE from CoinGecko, USDC at 1, anything else from its own busiest pool. */
const quoteUsdCache = new Map();
function quoteUsd(addr) {
  if (addr === NATIVE || addr === WHYPE) return hype.v;
  if (addr === USDC) return 1;
  const c = quoteUsdCache.get(addr);
  if (c && Date.now() - c.at < 60_000) return c.v;
  // one hop only, to a pool quoted in HYPE or USDC: pricing through other tokens can loop back on itself and blow up
  const r = db.prepare("SELECT price_usd FROM pools WHERE chain='elysium' AND base=? AND quote IN (?,?,?) AND price_usd>0 ORDER BY vol24 DESC LIMIT 1").get(addr, NATIVE, WHYPE, USDC);
  quoteUsdCache.set(addr, { v: r?.price_usd || 0, at: Date.now() });
  return r?.price_usd || 0;
}

// ── Elysium: pool and token metadata ────────────────────────────────────────
const poolByKey = new Map(); // id -> { pid, base, quote, base_is0, d0, d1 } | null (unusable)
const tokenMeta = new Map(); // addr -> { decimals, symbol } | null
function loadPool(id) {
  const r = db.prepare("SELECT pid, t0, t1, base FROM pools WHERE chain='elysium' AND id=?").get(id);
  if (!r) return undefined;
  const d0 = tokDec(r.t0), d1 = tokDec(r.t1);
  const p = { pid: r.pid, t0: r.t0, t1: r.t1, base: r.base, quote: r.base === r.t0 ? r.t1 : r.t0, base_is0: r.base === r.t0, d0, d1 };
  poolByKey.set(id, p);
  return p;
}
const tokDec = (a) => (a === NATIVE ? 18 : tokenMeta.get(a)?.decimals ?? db.prepare("SELECT decimals FROM tokens WHERE chain='elysium' AND addr=?").get(a)?.decimals);
const pickBase = (t0, t1) => ((QUOTE_RANK[t0] ?? 9) < (QUOTE_RANK[t1] ?? 9) ? t1 : t0); // the side that is not the better quote

async function resolveTokens(addrs) {
  const need = [...new Set(addrs)].filter((a) => a !== NATIVE && !tokenMeta.has(a) && !db.prepare("SELECT 1 FROM tokens WHERE chain='elysium' AND addr=?").get(a));
  for (let i = 0; i < need.length; i += 300) {
    const part = need.slice(i, i + 300);
    const res = await pub.multicall({ allowFailure: true, contracts: part.flatMap((a) => ["name", "symbol", "decimals", "totalSupply"].map((fn) => ({ address: a, abi: ERC20, functionName: fn }))) });
    tx(() => part.forEach((a, j) => {
      const [n, s, d, ts] = res.slice(j * 4, j * 4 + 4);
      if (d.status !== "success") { tokenMeta.set(a, null); return; }
      const dec = Number(d.result), clean = (x, m) => (x.status === "success" && typeof x.result === "string" ? x.result.replace(/[\u0000-\u001f<>]/g, "").slice(0, m) : "");
      const supply = ts.status === "success" ? Number(ts.result) / 10 ** dec : null;
      db.prepare("INSERT OR REPLACE INTO tokens VALUES('elysium',?,?,?,?,?,NULL)").run(a, clean(n, 64) || "?", clean(s, 24) || "?", dec, supply);
      tokenMeta.set(a, { decimals: dec });
    }));
  }
}

const insPool = db.prepare("INSERT OR IGNORE INTO pools(chain,id,dex,tag,t0,t1,base,quote,fee,created,src,seen) VALUES('elysium',?,?,?,?,?,?,?,?,?,'chain',?)");
/** When a v3-style factory made each of its pools, read once per factory from its PoolCreated events. */
async function factoryPools(f) {
  if (getMeta(`pc:${f}`)) return;
  const head = Number(await pub.getBlockNumber());
  try {
    for (let from = 0; from <= head;) {
      const { logs, end } = await getLogs(from, head, { address: f, topics: [T_PC] }, "created", 500000);
      tx(() => { for (const l of logs) { try { const { args } = decodeEventLog({ abi: [POOLCREATED], data: l.data, topics: l.topics }); db.prepare("INSERT OR IGNORE INTO v3created VALUES(?,?)").run(lc(args.pool), Number(l.blockNumber)); } catch {} } });
      from = end + 1;
    }
  } catch (e) { log("factory", f, e.message); }
  setMeta(`pc:${f}`, 1);
}
const clock = { b: 0, t: 0, bt: 0.104 }; // the last range read: its end block, that block's time, seconds a block
const blockTime = (b) => (clock.t ? Math.round(clock.t - (clock.b - b) * clock.bt) : null);
async function resolvePools(v3ids, v4ids) {
  v3ids = [...new Set(v3ids)].filter((id) => !poolByKey.has(id) && loadPool(id) === undefined);
  v4ids = [...new Set(v4ids)].filter((id) => !poolByKey.has(id) && loadPool(id) === undefined);
  const found = [];
  for (let i = 0; i < v3ids.length; i += 200) {
    const part = v3ids.slice(i, i + 200);
    const res = await pub.multicall({ allowFailure: true, contracts: part.flatMap((a) => ["token0", "token1", "fee", "factory"].map((fn) => ({ address: a, abi: V3POOL, functionName: fn }))) });
    part.forEach((a, j) => {
      const [t0, t1, fee, fac] = res.slice(j * 4, j * 4 + 4);
      if (t0.status !== "success" || t1.status !== "success") return poolByKey.set(a, null);
      const f = fac.status === "success" ? lc(fac.result) : "";
      found.push({ id: a, t0: lc(t0.result), t1: lc(t1.result), fee: fee.status === "success" ? Number(fee.result) : null, dex: FACTORIES[f] || (f ? `v3:${f}` : "v3"), factory: f });
    });
  }
  for (const f of new Set(found.map((p) => p.factory).filter(Boolean))) await factoryPools(f);
  for (const p of found) p.block = db.prepare("SELECT block FROM v3created WHERE pool=?").get(p.id)?.block;
  for (const id of v4ids) {
    const r = db.prepare("SELECT * FROM v4init WHERE id=?").get(id);
    if (!r) { poolByKey.set(id, null); continue; }
    found.push({ id, t0: r.c0, t1: r.c1, fee: r.fee, dex: r.hooks === zeroAddress ? "Uniswap v4" : `v4:${r.hooks}`, block: r.block });
  }
  await resolveTokens(found.flatMap((p) => [p.t0, p.t1]));
  tx(() => { for (const p of found) {
    if (tokDec(p.t0) == null || tokDec(p.t1) == null) { poolByKey.set(p.id, null); continue; }
    const base = pickBase(p.t0, p.t1);
    insPool.run(p.id, p.dex, null, p.t0, p.t1, base, base === p.t0 ? p.t1 : p.t0, p.fee, p.block ? blockTime(p.block) : null, now());
  } });
  for (const p of found) if (!poolByKey.has(p.id)) loadPool(p.id);
}

// ── Elysium: logs ───────────────────────────────────────────────────────────
/** The public RPC counts every call, batched or not, and the Latch index shares it: calls are paced to RPS. */
async function rpc(calls) {
  for (let attempt = 0; ; attempt++) {
    const at = Math.max(Date.now(), nextSlot);
    nextSlot = at + (calls.length * 1000) / RPS;
    if (at > Date.now()) await sleep(at - Date.now());
    let j;
    try {
      const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(calls.map((c, i) => ({ jsonrpc: "2.0", id: i, ...c }))), signal: AbortSignal.timeout(60_000) });
      j = await r.json();
    } catch (e) { if (attempt < 6) { await sleep(2000 * (attempt + 1)); continue; } throw e; }
    const arr = Array.isArray(j) ? j : [j];
    if (arr.some((x) => x.error && (x.error.code === -32017 || /rate limit/i.test(x.error.message || ""))) && attempt < 8) { rateHits++; await sleep(Math.min(30_000, 1500 * 2 ** attempt)); continue; }
    const out = [];
    for (const x of arr) { if (x.error) throw new Error(x.error.message); out[x.id] = x.result; }
    return out;
  }
}
const hex = (n) => "0x" + BigInt(n).toString(16);
const spans = {}; // blocks per getLogs, kept per kind of query; grows and shrinks with the node's limits
async function getLogs(from, to, filter, key = "swaps", max = 40000) {
  for (;;) {
    let span = spans[key] || 2000;
    const end = Math.min(to, from + span - 1);
    try {
      const [logs] = await rpc([{ method: "eth_getLogs", params: [{ fromBlock: hex(from), toBlock: hex(end), ...filter }] }]);
      if (logs.length < 4000 && span < max) spans[key] = Math.min(max, Math.ceil(span * 1.25));
      return { logs, end };
    } catch (e) {
      if (/rate limit/i.test(e.message) || !/limit|too many|range|exceed/i.test(e.message) || span <= 20) throw e;
      spans[key] = Math.max(20, Math.floor(span / 2));
    }
  }
}

/** Every v4 pool ever made on Elysium (its currencies, fee and hooks), so a v4 swap can be read. */
async function syncV4Init(head) {
  let from = Number(getMeta("v4init") || 0) + 1;
  while (from <= head) {
    const { logs, end } = await getLogs(from, head, { address: PM, topics: [T_INIT] }, "init", 500000);
    tx(() => { for (const l of logs) {
      const { args } = decodeEventLog({ abi: [INIT], data: l.data, topics: l.topics });
      db.prepare("INSERT OR IGNORE INTO v4init VALUES(?,?,?,?,?,?,?)").run(lc(args.id), lc(args.currency0), lc(args.currency1), Number(args.fee), Number(args.tickSpacing), lc(args.hooks), Number(l.blockNumber));
    } setMeta("v4init", end); });
    if (end - from > 100000) log(`v4 pools to ${end} (${logs.length})`);
    from = end + 1;
  }
}

const insSwap = db.prepare("INSERT OR IGNORE INTO swaps VALUES(?,?,?,?,?,?,?,?,?,?,?)");
const upCandle = db.prepare(`INSERT INTO candles VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(pid,tf,t) DO UPDATE SET
  h=max(h,excluded.h), l=min(l,excluded.l), c=excluded.c, v=v+excluded.v, vu=vu+excluded.vu, n=n+excluded.n`);
const TFS = [60, 300, 3600, 86400];
const live = new Map(); // pid -> { price, ts } (last trade), written to pools every minute

/** Reads one block range of swaps. ts(block) gives a timestamp. The wallet behind a swap is read off the coin's own
 *  transfers in the same transaction: where the coins finally went on a buy, where they first came from on a sell. */
async function ingest(logs, ts) {
  const sw = [], moves = new Map();
  for (const l of logs) {
    const t0 = l.topics[0];
    if (t0 === T_TR) {
      if (l.topics.length !== 3) continue; // ERC-721 transfers index the id too
      const m = moves.get(l.transactionHash) || [];
      m.push({ token: lc(l.address), from: "0x" + l.topics[1].slice(26), to: "0x" + l.topics[2].slice(26) });
      moves.set(l.transactionHash, m);
    } else if (t0 === T_INIT && lc(l.address) === PM) {
      const { args } = decodeEventLog({ abi: [INIT], data: l.data, topics: l.topics });
      db.prepare("INSERT OR IGNORE INTO v4init VALUES(?,?,?,?,?,?,?)").run(lc(args.id), lc(args.currency0), lc(args.currency1), Number(args.fee), Number(args.tickSpacing), lc(args.hooks), Number(l.blockNumber));
    } else if (t0 === T_SW4 && lc(l.address) === PM) {
      try { sw.push({ v: 4, l, a: decodeEventLog({ abi: [SW4], data: l.data, topics: l.topics }).args }); } catch {}
    } else if (t0 === T_SW3) {
      try { sw.push({ v: 3, l, a: decodeEventLog({ abi: [SW3], data: l.data, topics: l.topics }).args }); } catch {}
    }
  }
  await resolvePools(sw.filter((s) => s.v === 3).map((s) => lc(s.l.address)), sw.filter((s) => s.v === 4).map((s) => lc(s.a.id)));
  const agg = new Map();
  let n = 0;
  tx(() => { for (const s of sw) {
    const p = poolByKey.get(s.v === 3 ? lc(s.l.address) : lc(s.a.id));
    if (!p) continue;
    if (s.v === 3 && PAD_ONLY.has(lc(s.a.recipient)) && !PAD_ONLY.has(lc(s.a.sender))) continue;
    const blk = Number(s.l.blockNumber), t = ts(blk);
    const a0 = Number(s.a.amount0) / 10 ** p.d0, a1 = Number(s.a.amount1) / 10 ** p.d1;
    const sp = Number(s.a.sqrtPriceX96) / 2 ** 96, p10 = sp * sp * 10 ** (p.d0 - p.d1); // token1 per token0
    const price = p.base_is0 ? p10 : p10 ? 1 / p10 : 0;
    const baseD = p.base_is0 ? a0 : a1, quoteD = p.base_is0 ? a1 : a0;
    // v3 reports the pool's side (+ = the pool took it in), v4 the swapper's side (+ = the swapper got it)
    const buy = s.v === 3 ? baseD < 0 : baseD > 0;
    const qa = Math.abs(quoteD), u = qa * quoteUsd(p.quote), usd = u < MAX_SWAP_USD ? u : 0;
    if (!Number.isFinite(price) || !Number.isFinite(qa) || price <= 0) continue;
    const mv = (moves.get(s.l.transactionHash) || []).filter((m) => m.token === p.base);
    let who = mv.length ? (buy ? mv.at(-1).to : mv[0].from) : null;
    if (who && (who === lc(s.l.address) || who === PM || who === zeroAddress)) who = null;
    const r = insSwap.run(p.pid, t, blk, hexBuf(s.l.transactionHash), Number(s.l.logIndex), hexBuf(who), buy ? 1 : 0, Math.abs(baseD), qa, usd, price);
    if (!r.changes) continue;
    n++;
    if (!(live.get(p.pid)?.ts > t)) live.set(p.pid, { price, ts: t });
    for (const tf of TFS) {
      const k = `${p.pid}:${tf}:${Math.floor(t / tf) * tf}`, c = agg.get(k);
      if (c) { c.h = Math.max(c.h, price); c.l = Math.min(c.l, price); c.c = price; c.v += qa; c.vu += usd; c.n++; }
      else agg.set(k, { pid: p.pid, tf, t: Math.floor(t / tf) * tf, o: price, h: price, l: price, c: price, v: qa, vu: usd, n: 1 });
    }
  }
  for (const c of agg.values()) upCandle.run(c.pid, c.tf, c.t, c.o, c.h, c.l, c.c, c.v, c.vu, c.n);
  });
  return n;
}

const filter = { topics: [[T_SW3, T_SW4, T_INIT, T_TR]] };
let elysium = { busy: false, head: 0, block: 0, backfill: null };
let history = null; // the running backfill
/** One range: its logs, then times read off the range's two ends (blocks come steadily, about ten a second). */
async function range(from, to, live = true) {
  const { logs, end } = await getLogs(from, to, filter, live ? "swaps" : "history");
  const [h0, h1] = await rpc([{ method: "eth_getBlockByNumber", params: [hex(from), false] }, { method: "eth_getBlockByNumber", params: [hex(end), false] }]);
  const t0 = Number(h0.timestamp), t1 = Number(h1.timestamp);
  if (live) { if (end - from > 200 && t1 > t0) clock.bt = (t1 - t0) / (end - from); clock.b = end; clock.t = t1; }
  const n = await ingest(logs, (b) => (end === from ? t0 : Math.round(t0 + ((b - from) * (t1 - t0)) / (end - from))));
  return { end, n };
}
/** Backfill: the last BACKFILL_DAYS of swaps. */
async function backfill(head) {
  if (getMeta("bf.done")) return;
  const b1 = await pub.getBlock({ blockNumber: BigInt(head) }), b0 = await pub.getBlock({ blockNumber: BigInt(head - 200000) });
  const bt = Number(b1.timestamp - b0.timestamp) / 200000;
  let from = Number(getMeta("bf.from") || head - Math.round((BACKFILL_DAYS * DAY) / bt));
  const stop = Number(getMeta("bf.stop") || head);
  setMeta("bf.stop", stop);
  if (!getMeta("bf.start")) setMeta("bf.start", from);
  elysium.backfill = { at: from - 1, stop, pct: 100 - ((stop - from) / (stop - Number(getMeta("bf.start") || from))) * 100 };
  log(`backfill ${from} → ${stop} (${((stop - from) * bt / 3600).toFixed(1)} h at ${bt.toFixed(3)} s a block)`);
  while (from <= stop) {
    const { end, n } = await range(from, stop, false);
    setMeta("bf.from", end + 1);
    elysium.backfill = { at: end, stop, pct: 100 - ((stop - end) / (stop - Number(getMeta("bf.start") || from))) * 100 };
    if (Math.random() < 0.05) log(`backfill at ${end} (${n} swaps, span ${spans.history})`);
    from = end + 1;
  }
  setMeta("bf.done", 1);
  elysium.backfill = null;
  log("backfill done");
}
/** Live: from the last block read to the head. */
async function follow(head) {
  let from = Number(getMeta("block")) + 1;
  while (from <= head) {
    const { end } = await range(from, head);
    setMeta("block", end);
    elysium.block = end;
    from = end + 1;
  }
}
async function syncElysium() {
  if (elysium.busy) return;
  elysium.busy = true;
  try {
    const head = Number(await pub.getBlockNumber());
    elysium.head = head;
    await syncV4Init(head);
    // live first: start at the backfill's end (or the head), and let history fill in behind
    if (!getMeta("block")) setMeta("block", Number(getMeta("bf.stop") || head));
    if (!getMeta("bf.stop")) setMeta("bf.stop", Number(getMeta("block")));
    if (!history) history = backfill(head).catch((e) => log("backfill:", e.shortMessage || e.message)).finally(() => { history = null; });
    await follow(head);
    elysium.block = Number(getMeta("block"));
    setMeta("synced", now());
  } catch (e) { log("elysium:", e.shortMessage || e.message); }
  finally { elysium.busy = false; }
}

/** Pool stats from the candles: price, 24h volume, trades and move, market cap from the supply. */
function statsElysium() {
  const t = now(), since = t - DAY;
  const rows = db.prepare("SELECT pid, SUM(vu) vu, SUM(n) n FROM candles WHERE tf=3600 AND t>=? GROUP BY pid").all(Math.floor(since / 3600) * 3600);
  const act = new Map(rows.map((r) => [r.pid, r]));
  tx(() => {
    db.prepare("UPDATE pools SET vol24=0, tx24=0 WHERE chain='elysium' AND vol24>0").run();
    for (const [pid, r] of act) {
      const p = db.prepare("SELECT base, quote FROM pools WHERE pid=?").get(pid);
      if (!p) continue;
      const lv = live.get(pid) || db.prepare("SELECT c price, t ts FROM candles WHERE pid=? AND tf=60 ORDER BY t DESC LIMIT 1").get(pid);
      const open = db.prepare("SELECT o FROM candles WHERE pid=? AND tf=3600 AND t>=? ORDER BY t LIMIT 1").get(pid, Math.floor(since / 3600) * 3600)?.o;
      const pu = (lv?.price || 0) * quoteUsd(p.quote);
      const sup = db.prepare("SELECT supply FROM tokens WHERE chain='elysium' AND addr=?").get(p.base)?.supply;
      db.prepare("UPDATE pools SET price=?, price_usd=?, vol24=?, tx24=?, chg24=?, mcap=?, last_ts=? WHERE pid=?").run(lv?.price || 0, pu, r.vu, r.n, open && lv ? ((lv.price / open) - 1) * 100 : 0, sup ? sup * pu : null, lv?.ts || null, pid);
    }
  });
  quoteUsdCache.clear();
}

/** Supply of active coins (mints and burns move it) and the v3 pools' reserves, every 10 minutes. */
async function supplyAndReserves() {
  const toks = db.prepare("SELECT DISTINCT base FROM pools WHERE chain='elysium' AND vol24>0").all().map((r) => r.base).filter((a) => a !== NATIVE);
  for (let i = 0; i < toks.length; i += 400) {
    const part = toks.slice(i, i + 400);
    const res = await pub.multicall({ allowFailure: true, contracts: part.map((a) => ({ address: a, abi: ERC20, functionName: "totalSupply" })) }).catch(() => []);
    tx(() => part.forEach((a, j) => { if (res[j]?.status === "success") db.prepare("UPDATE tokens SET supply=? WHERE chain='elysium' AND addr=?").run(Number(res[j].result) / 10 ** tokDec(a), a); }));
  }
  const v3 = db.prepare("SELECT pid, id, t0, t1, base, quote, price_usd FROM pools WHERE chain='elysium' AND vol24>0 AND length(id)=42 AND t0!=? AND t1!=?").all(NATIVE, NATIVE);
  for (let i = 0; i < v3.length; i += 200) {
    const part = v3.slice(i, i + 200);
    const res = await pub.multicall({ allowFailure: true, contracts: part.flatMap((p) => [p.t0, p.t1].map((t) => ({ address: t, abi: ERC20, functionName: "balanceOf", args: [p.id] }))) }).catch(() => []);
    tx(() => part.forEach((p, j) => {
      const [r0, r1] = [res[j * 2], res[j * 2 + 1]];
      if (r0?.status !== "success" || r1?.status !== "success") return;
      const val = (t, r) => (Number(r.result) / 10 ** tokDec(t)) * (t === p.base ? p.price_usd || 0 : quoteUsd(t));
      db.prepare("UPDATE pools SET liq_usd=? WHERE pid=?").run(val(p.t0, r0) + val(p.t1, r1), p.pid);
    }));
  }
}

// ── feeds ───────────────────────────────────────────────────────────────────
/** One queue per feed, spaced to stay inside its free limit; asks a person is waiting on go first. */
function limiter(perMin) {
  const q = [[], []];
  let busy = false;
  const gap = 60_000 / perMin;
  async function pump() {
    if (busy) return; busy = true;
    while (q[0].length || q[1].length) {
      const job = q[0].shift() || q[1].shift();
      try { job.ok(await Promise.race([job.fn(), new Promise((_, no) => setTimeout(() => no(new Error("timed out")), 60_000))])); } catch (e) { job.no(e); } // one stuck call must not stop the queue
      await new Promise((r) => setTimeout(r, gap));
    }
    busy = false;
  }
  return (fn, urgent = false) => new Promise((ok, no) => { q[urgent ? 0 : 1].push({ fn, ok, no }); pump(); });
}
const gtQ = limiter(9), dsQ = limiter(200); // GeckoTerminal's free tier answers about ten a minute from one address
async function getJSON(url) {
  const r = await fetch(url, { headers: { accept: "application/json", "user-agent": "LatchScan/1.0" }, signal: AbortSignal.timeout(20_000) });
  if (r.status === 429) throw new Error("rate limited");
  if (!r.ok) throw new Error(`${r.status}`);
  return r.json();
}
const gt = (path, urgent) => gtQ(async () => { try { return await getJSON(`https://api.geckoterminal.com/api/v2${path}`); } catch (e) { if (!/rate/.test(e.message)) throw e; await new Promise((r) => setTimeout(r, 30_000)); return getJSON(`https://api.geckoterminal.com/api/v2${path}`); } }, urgent);
const ds = (path, urgent) => dsQ(() => getJSON(`https://api.dexscreener.com${path}`), urgent);

const upFeedPool = db.prepare(`INSERT INTO pools(chain,id,dex,tag,t0,t1,base,quote,fee,created,src,price,price_usd,liq_usd,vol24,tx24,chg24,mcap,last_ts,seen,url)
  VALUES(?,?,?,?,?,?,?,?,NULL,?,'feed',?,?,?,?,?,?,?,?,?,?) ON CONFLICT(chain,id) DO UPDATE SET dex=coalesce(pools.dex,excluded.dex), tag=coalesce(excluded.tag,pools.tag),
  price=excluded.price, price_usd=excluded.price_usd, liq_usd=excluded.liq_usd, vol24=excluded.vol24, tx24=excluded.tx24, chg24=excluded.chg24, mcap=excluded.mcap, last_ts=excluded.last_ts, seen=excluded.seen, url=coalesce(excluded.url,pools.url)`);
const upFeedTok = db.prepare("INSERT INTO tokens(chain,addr,name,symbol,decimals,supply,image) VALUES(?,?,?,?,NULL,NULL,?) ON CONFLICT(chain,addr) DO UPDATE SET name=excluded.name, symbol=excluded.symbol, image=coalesce(excluded.image,tokens.image)");
const strip = (s) => String(s || "").replace(/[\u0000-\u001f<>]/g, "").slice(0, 64);
const imgOk = (u) => (typeof u === "string" && /^https:\/\/[\w.-]+\/[^\s"'<>]{1,300}$/.test(u) && !/missing/.test(u) ? u : null);
const addrKey = (chainName, a) => (chainName === "solana" ? String(a) : lc(String(a)));
const pid = (chainName, id) => db.prepare("SELECT pid FROM pools WHERE chain=? AND id=?").get(chainName, id)?.pid;

/** GeckoTerminal pool list → pools. */
function takeGt(chainName, j) {
  const inc = new Map((j.included || []).map((x) => [x.id, x.attributes]));
  tx(() => { for (const p of j.data || []) {
    const a = p.attributes, rel = p.relationships || {};
    const bid = rel.base_token?.data?.id || "", qid = rel.quote_token?.data?.id || "", dex = rel.dex?.data?.id || null;
    const base = addrKey(chainName, bid.slice(bid.indexOf("_") + 1)), quote = addrKey(chainName, qid.slice(qid.indexOf("_") + 1));
    const bt = inc.get(bid) || {}, qt = inc.get(qid) || {};
    upFeedTok.run(chainName, base, strip(bt.name || a.name?.split(" / ")[0]), strip(bt.symbol || "?"), imgOk(bt.image_url));
    if (qt.symbol) upFeedTok.run(chainName, quote, strip(qt.name), strip(qt.symbol), imgOk(qt.image_url));
    const pr = Number(a.base_token_price_usd) || 0, q = Number(a.base_token_price_quote_token) || 0;
    const id = addrKey(chainName, a.address);
    const tx24 = (a.transactions?.h24?.buys || 0) + (a.transactions?.h24?.sells || 0);
    upFeedPool.run(chainName, id, dex, PONS_DEXES.includes(dex) ? "pons" : null, base, quote, base, quote, a.pool_created_at ? Math.floor(Date.parse(a.pool_created_at) / 1000) : null,
      q, pr, Number(a.reserve_in_usd) || 0, Number(a.volume_usd?.h24) || 0, tx24, Number(a.price_change_percentage?.h24) || 0, Number(a.market_cap_usd) || Number(a.fdv_usd) || null, now(), now(), null);
    const k = pid(chainName, id);
    if (k && pr) hourPoint(k, pr, Number(a.volume_usd?.h1) || 0);
  } });
}
/** An hourly candle in USD for a feed pool, built from the refreshes (the feeds' own charts serve detail on demand). */
const hourPoint = (k, pr, volH1) => { const t = Math.floor(now() / 3600) * 3600; db.prepare(`INSERT INTO candles VALUES(?,3600,?,?,?,?,?,0,?,1) ON CONFLICT(pid,tf,t) DO UPDATE SET h=max(h,excluded.h), l=min(l,excluded.l), c=excluded.c, vu=max(vu,excluded.vu), n=n+1`).run(k, t, pr, pr, pr, pr, volH1); };

async function discover() {
  for (const [name, n] of Object.entries(NETS)) {
    const paths = [`/networks/${n.gt}/trending_pools?include=base_token,quote_token&page=1`, `/networks/${n.gt}/new_pools?include=base_token,quote_token&page=1`,
      ...[1, 2, 3].map((pg) => `/networks/${n.gt}/pools?include=base_token,quote_token&sort=h24_volume_usd_desc&page=${pg}`)];
    if (name === "robinhood") for (const d of PONS_DEXES) for (const pg of [1, 2, 3]) paths.push(`/networks/${n.gt}/dexes/${d}/pools?include=base_token,quote_token&sort=h24_volume_usd_desc&page=${pg}`);
    for (const p of paths) { try { takeGt(name, await gt(p)); } catch (e) { if (!/404/.test(e.message)) log("discover", name, p.split("?")[0], e.message); } }
  }
  setMeta("discovered", now());
}

/** DexScreener pairs → live stats for every tracked feed pool (30 a call). */
let feedsBusy = false;
async function refreshFeeds() {
  if (feedsBusy) return; feedsBusy = true;
  try {
  for (const [name, n] of Object.entries(NETS)) {
    const ids = db.prepare("SELECT id FROM pools WHERE chain=? AND src='feed' ORDER BY vol24 DESC LIMIT ?").all(name, MAX_FEED_POOLS).map((r) => r.id);
    for (let i = 0; i < ids.length; i += 30) {
      let j;
      try { j = await ds(`/latest/dex/pairs/${n.ds}/${ids.slice(i, i + 30).join(",")}`); } catch (e) { log("refresh", name, e.message); continue; }
      takeDs(name, Array.isArray(j?.pairs) ? j.pairs : Array.isArray(j) ? j : []);
    }
  }
  setMeta("refreshed", now());
  } finally { feedsBusy = false; }
}
function takeDs(chainName, pairs) {
  tx(() => { for (const p of pairs) {
    if (!p || p.chainId !== NETS[chainName]?.ds) continue;
    const id = addrKey(chainName, p.pairAddress), base = addrKey(chainName, p.baseToken.address), quote = addrKey(chainName, p.quoteToken.address);
    upFeedTok.run(chainName, base, strip(p.baseToken.name), strip(p.baseToken.symbol), imgOk(p.info?.imageUrl));
    upFeedTok.run(chainName, quote, strip(p.quoteToken.name), strip(p.quoteToken.symbol), null);
    const pr = Number(p.priceUsd) || 0, tx24 = (p.txns?.h24?.buys || 0) + (p.txns?.h24?.sells || 0);
    upFeedPool.run(chainName, id, p.dexId, null, base, quote, base, quote, p.pairCreatedAt ? Math.floor(p.pairCreatedAt / 1000) : null, Number(p.priceNative) || 0, pr,
      Number(p.liquidity?.usd) || 0, Number(p.volume?.h24) || 0, tx24, Number(p.priceChange?.h24) || 0, Number(p.marketCap) || Number(p.fdv) || null, now(), now(), typeof p.url === "string" && p.url.startsWith("https://dexscreener.com/") ? p.url : null);
    const k = pid(chainName, id);
    if (k && pr) hourPoint(k, pr, Number(p.volume?.h1) || 0);
  } });
}

/** Elysium pools get DexScreener's pictures and links too (liquidity for v4 pools, which share one contract). */
async function enrichElysium() {
  const top = db.prepare("SELECT id FROM pools WHERE chain='elysium' AND vol24>0 ORDER BY vol24 DESC LIMIT 300").all().map((r) => r.id);
  for (let i = 0; i < top.length; i += 30) {
    let j; try { j = await ds(`/latest/dex/pairs/elysium/${top.slice(i, i + 30).join(",")}`); } catch { continue; }
    tx(() => { for (const p of j.pairs || []) {
      const id = lc(p.pairAddress);
      if (p.info?.imageUrl) db.prepare("UPDATE tokens SET image=? WHERE chain='elysium' AND addr=?").run(imgOk(p.info.imageUrl), lc(p.baseToken.address));
      db.prepare("UPDATE pools SET url=?, liq_usd=CASE WHEN length(id)=66 OR liq_usd IS NULL THEN ? ELSE liq_usd END, dex=CASE WHEN dex LIKE 'v3:%' OR dex LIKE 'v4:%' THEN ? ELSE dex END WHERE chain='elysium' AND id=?")
        .run(p.url?.startsWith("https://dexscreener.com/") ? p.url : null, Number(p.liquidity?.usd) || null, dexName(p.dexId, p.labels), id);
    } });
  }
}
const dexName = (d, labels) => { const n = { uniswap: "Uniswap", ramses: "Ramses", elyspump: "ElysPump" }[d] || (/^0x/.test(d) ? null : d); return n ? `${n}${labels?.[0] ? " " + labels[0] : ""}` : null; };

// ── tiers ───────────────────────────────────────────────────────────────────
const dirSize = (d) => fs.readdirSync(d, { withFileTypes: true }).reduce((s, e) => s + (e.isDirectory() ? dirSize(`${d}/${e.name}`) : fs.statSync(`${d}/${e.name}`).size), 0);
/** Swaps older than 7 days leave the database for a compressed file per day: one column after another, zstd 19. */
function archiveDay(day) {
  const rows = db.prepare("SELECT s.*, p.id pool FROM swaps s JOIN pools p ON p.pid=s.pid WHERE s.ts>=? AND s.ts<? ORDER BY s.block, s.logi").all(day, day + DAY);
  if (!rows.length) return 0;
  const pools = [...new Set(rows.map((r) => r.pool))], pIx = new Map(pools.map((p, i) => [p, i]));
  const traders = [...new Set(rows.map((r) => bufHex(r.trader) || ""))], tIx = new Map(traders.map((t, i) => [t, i]));
  const n = rows.length, u32 = (f) => Uint32Array.from(rows, f), f64 = (f) => Float64Array.from(rows, f);
  const cols = { pool: u32((r) => pIx.get(r.pool)), ts: u32((r) => r.ts - day), block: u32((r, i) => (i ? r.block - rows[i - 1].block : r.block)), logi: u32((r) => r.logi), trader: u32((r) => tIx.get(bufHex(r.trader) || "")),
    buy: Uint8Array.from(rows, (r) => r.buy), base: f64((r) => r.base), quote: f64((r) => r.quote), usd: Float32Array.from(rows, (r) => r.usd), price: f64((r) => r.price) };
  const txs = Buffer.concat(rows.map((r) => Buffer.from(r.tx)));
  const head = Buffer.from(JSON.stringify({ v: 1, day, n, pools, traders, cols: Object.fromEntries(Object.entries(cols).map(([k, a]) => [k, a.constructor.name])) }));
  const body = Buffer.concat([Buffer.from(Uint32Array.of(head.length).buffer), head, ...Object.values(cols).map((a) => Buffer.from(a.buffer)), txs]);
  const z = zlib.zstdCompressSync(body, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 19 } });
  fs.writeFileSync(`${ARCH}/${new Date(day * 1000).toISOString().slice(0, 10)}.zst`, z);
  db.prepare("DELETE FROM swaps WHERE ts>=? AND ts<?").run(day, day + DAY);
  log(`archived ${new Date(day * 1000).toISOString().slice(0, 10)}: ${n} swaps, ${(z.length / 1024).toFixed(0)} KB (${(z.length / n).toFixed(1)} B a swap)`);
  return n;
}
function tiers() {
  const t = now();
  const oldest = db.prepare("SELECT MIN(ts) m FROM swaps").get().m;
  const cutoff = Math.floor((t - 7 * DAY) / DAY) * DAY;
  if (oldest) for (let d = Math.floor(oldest / DAY) * DAY; d < cutoff; d += DAY) archiveDay(d);
  db.prepare("DELETE FROM candles WHERE tf=60 AND t<?").run(t - 7 * DAY);
  db.prepare("DELETE FROM candles WHERE tf=300 AND t<?").run(t - 30 * DAY);
  db.prepare("DELETE FROM candles WHERE tf=3600 AND t<?").run(t - 400 * DAY);
  // feed pools that went quiet, and the weakest past the cap
  const gone = db.prepare("SELECT pid FROM pools WHERE src='feed' AND (seen<? OR (vol24<50 AND seen<?))").all(t - 3 * DAY, t - DAY).map((r) => r.pid);
  for (const [name] of Object.entries(NETS)) gone.push(...db.prepare("SELECT pid FROM pools WHERE chain=? AND src='feed' ORDER BY vol24 DESC LIMIT -1 OFFSET ?").all(name, MAX_FEED_POOLS).map((r) => r.pid));
  tx(() => { for (const k of new Set(gone)) { db.prepare("DELETE FROM candles WHERE pid=? AND tf<86400").run(k); db.prepare("DELETE FROM pools WHERE pid=?").run(k); } });
  // daily candles for feed pools, from the hourly ones
  db.prepare(`INSERT INTO candles SELECT pid, 86400, (t/86400)*86400, (SELECT o FROM candles c2 WHERE c2.pid=c.pid AND c2.tf=3600 AND c2.t>=(c.t/86400)*86400 ORDER BY t LIMIT 1), MAX(h), MIN(l),
    (SELECT c FROM candles c3 WHERE c3.pid=c.pid AND c3.tf=3600 AND c3.t<(c.t/86400)*86400+86400 ORDER BY t DESC LIMIT 1), 0, SUM(vu), SUM(n) FROM candles c
    WHERE tf=3600 AND pid IN (SELECT pid FROM pools WHERE src='feed') AND t>=? GROUP BY pid, t/86400 ON CONFLICT(pid,tf,t) DO UPDATE SET h=excluded.h, l=excluded.l, c=excluded.c, n=excluded.n`).run(Math.floor(t / DAY) * DAY - DAY);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA incremental_vacuum;");
  const imgs = fs.readdirSync(IMG_DIR).map((f) => [f, fs.statSync(`${IMG_DIR}/${f}`).mtimeMs]).sort((a, b) => a[1] - b[1]);
  for (const [f] of imgs.slice(0, Math.max(0, imgs.length - 20000))) fs.unlinkSync(`${IMG_DIR}/${f}`);
  // the cap: oldest archive days go first
  const files = fs.readdirSync(ARCH).filter((f) => f.endsWith(".zst")).sort();
  while (files.length && dirSize(DIR) > CAP) { const f = files.shift(); fs.unlinkSync(`${ARCH}/${f}`); log(`cap: dropped ${f}`); }
}

// ── http ────────────────────────────────────────────────────────────────────
const TF = { "1m": 60, "5m": 300, "15m": 900, "1h": 3600, "4h": 14400, "1d": 86400 };
const GT_TF = { "1m": ["minute", 1], "5m": ["minute", 5], "15m": ["minute", 15], "1h": ["hour", 1], "4h": ["hour", 4], "1d": ["day", 1] };
const CHAINS = ["elysium", ...Object.keys(NETS)];
const cache = new Map();
const cached = async (k, ms, fn) => { const c = cache.get(k); if (c && Date.now() - c.at < ms) return c.v; const v = await fn(); cache.set(k, { v, at: Date.now() }); if (cache.size > 2000) cache.delete(cache.keys().next().value); return v; };
const tokOf = (chainName, a) => (a === NATIVE && chainName === "elysium" ? { name: "HYPE", symbol: "HYPE" } : db.prepare("SELECT name, symbol, image, supply FROM tokens WHERE chain=? AND addr=?").get(chainName, a) || { name: "?", symbol: "?" });
function poolOut(p) {
  const b = tokOf(p.chain, p.base), q = tokOf(p.chain, p.quote);
  return { chain: p.chain, id: p.id, dex: p.dex, tag: p.tag, base: p.base, quote: p.quote, name: b.name, symbol: b.symbol, quoteSymbol: q.symbol, image: b.image || null,
    price: p.price, priceUsd: p.price_usd, liquidityUsd: p.liq_usd, vol24Usd: p.vol24, trades24: p.tx24, change24: p.chg24, mcapUsd: p.mcap, created: p.created, lastTrade: p.last_ts, src: p.src, url: p.url };
}
const isEvm = (a) => /^0x[0-9a-fA-F]{40}$/.test(a || ""), isSol = (a) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a || ""), isV4 = (a) => /^0x[0-9a-fA-F]{64}$/.test(a || "");

async function route(req, url) {
  const p = url.pathname.replace(/^\/api\/m/, "").replace(/\/+$/, "") || "/";
  const sp = url.searchParams;
  let m;
  if (PQ2 && p === "/vaults") return [...PQ2.list(), ...(PQ ? PQ.route(p) : [])];
  if (PQ2) { const v = PQ2.route(p); if (v !== undefined) return v; } // undefined unless it is a vault v2
  if (PQ) { const v = PQ.route(p); if (v !== undefined) return v; }
  if (p === "/status") {
    const by = Object.fromEntries(CHAINS.map((c) => [c, db.prepare("SELECT COUNT(*) pools, COALESCE(SUM(vol24),0) vol24, SUM(vol24>0) active, SUM(tag='pons') pons, COALESCE(SUM(CASE WHEN tag='pons' THEN vol24 END),0) ponsVol FROM pools WHERE chain=?").get(c)]));
    const archive = fs.readdirSync(ARCH).filter((f) => f.endsWith(".zst"));
    return { chains: by, elysium: { block: elysium.block, head: elysium.head, backfill: elysium.backfill, swaps7d: db.prepare("SELECT COUNT(*) n FROM swaps").get().n, synced: Number(getMeta("synced") || 0), rps: RPS, rateHits },
      feeds: { discovered: Number(getMeta("discovered") || 0), refreshed: Number(getMeta("refreshed") || 0) }, hypeUsd: hype.v,
      storage: { bytes: dirSize(DIR), capBytes: CAP, archiveDays: archive.length, archiveBytes: archive.reduce((s, f) => s + fs.statSync(`${ARCH}/${f}`).size, 0) } };
  }
  if (p === "/coins") {
    const ch = CHAINS.includes(sp.get("chain")) ? sp.get("chain") : "elysium";
    const sort = { vol24: "vol24", mcap: "mcap", change: "chg24", new: "created", liq: "liq_usd", trades: "tx24" }[sp.get("sort")] || "vol24";
    const n = Math.min(200, Number(sp.get("n") || 100)), off = Math.max(0, Number(sp.get("o") || 0));
    const pons = sp.get("tag") === "pons" ? "AND tag='pons'" : "";
    // one row per coin: its busiest pool
    const rows = db.prepare(`SELECT * FROM pools WHERE pid IN (SELECT pid FROM (SELECT pid, base, MAX(vol24) FROM pools WHERE chain=? AND vol24>0 ${pons} GROUP BY base))
      AND (? = 'created' OR ${sort} IS NOT NULL) ORDER BY ${sort} DESC NULLS LAST LIMIT ? OFFSET ?`).all(ch, sort, n, off);
    return rows.map(poolOut);
  }
  if ((m = p.match(/^\/pool\/(\w+)\/([0-9A-Za-z]{32,66})(\/(candles|trades))?$/))) {
    const ch = m[1], id = ch === "solana" ? m[2] : lc(m[2]);
    if (!CHAINS.includes(ch)) return [404, { error: "unknown chain" }];
    let row = db.prepare("SELECT * FROM pools WHERE chain=? AND id=?").get(ch, id);
    if (!row && ch !== "elysium") { await lookup(ch, id, true); row = db.prepare("SELECT * FROM pools WHERE chain=? AND id=?").get(ch, id); }
    if (!row) return [404, { error: "LatchScan has no pool there" }];
    if (!m[4]) {
      const out = poolOut(row);
      out.others = db.prepare("SELECT * FROM pools WHERE chain=? AND base=? AND pid!=? ORDER BY vol24 DESC LIMIT 12").all(ch, row.base, row.pid).map(poolOut);
      const tk = tokOf(ch, row.base); out.supply = tk.supply ?? null;
      return out;
    }
    const tf = TF[sp.get("tf")] ? sp.get("tf") : "15m";
    if (m[4] === "candles") {
      if (ch === "elysium") {
        const s = TF[tf], src = s >= 86400 ? 86400 : s >= 3600 ? 3600 : s >= 300 ? 300 : 60;
        const rows = db.prepare("SELECT t, o, h, l, c, v FROM candles WHERE pid=? AND tf=? ORDER BY t DESC LIMIT ?").all(row.pid, src, 1500 * (s / src)).reverse();
        if (s === src) return { unit: "quote", candles: rows };
        const out = [];
        for (const r of rows) { const t = Math.floor(r.t / s) * s, l = out.at(-1); if (l && l.t === t) { l.h = Math.max(l.h, r.h); l.l = Math.min(l.l, r.l); l.c = r.c; l.v += r.v; } else out.push({ ...r, t }); }
        return { unit: "quote", candles: out };
      }
      return cached(`c:${ch}:${id}:${tf}`, 90_000, async () => {
        const [g, agg] = GT_TF[tf];
        try {
          const j = await gt(`/networks/${NETS[ch].gt}/pools/${id}/ohlcv/${g}?aggregate=${agg}&limit=500&currency=usd`, true);
          return { unit: "usd", candles: (j.data?.attributes?.ohlcv_list || []).map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v })).reverse() };
        } catch { return { unit: "usd", candles: db.prepare("SELECT t, o, h, l, c, vu v FROM candles WHERE pid=? AND tf=3600 ORDER BY t").all(row.pid) }; }
      });
    }
    if (m[4] === "trades") {
      if (ch === "elysium") {
        const before = Number(sp.get("before") || 9e15), n = Math.min(200, Number(sp.get("n") || 50));
        return db.prepare("SELECT tx, block, ts, trader, buy, base tokens, quote, usd, price FROM swaps WHERE pid=? AND block<? ORDER BY block DESC, logi DESC LIMIT ?").all(row.pid, before, n).map((r) => ({ ...r, tx: bufHex(r.tx), trader: bufHex(r.trader) }));
      }
      return cached(`t:${ch}:${id}`, 60_000, async () => {
        const j = await gt(`/networks/${NETS[ch].gt}/pools/${id}/trades`, true).catch(() => ({ data: [] }));
        return (j.data || []).slice(0, 100).map(({ attributes: a }) => {
          const buy = a.kind === "buy";
          return { tx: a.tx_hash, block: a.block_number, ts: Math.floor(Date.parse(a.block_timestamp) / 1000), trader: a.tx_from_address, buy: buy ? 1 : 0,
            tokens: Number(buy ? a.to_token_amount : a.from_token_amount), quote: Number(buy ? a.from_token_amount : a.to_token_amount), usd: Number(a.volume_in_usd), price: Number(buy ? a.price_to_in_usd : a.price_from_in_usd) };
        });
      });
    }
  }
  if ((m = p.match(/^\/wallet\/elysium\/(0x[0-9a-fA-F]{40})$/))) {
    const rows = db.prepare("SELECT s.tx, s.ts, s.buy, s.base tokens, s.quote, s.usd, p.id pool, p.base, p.quote q FROM swaps s JOIN pools p ON p.pid=s.pid WHERE s.trader=? ORDER BY s.block DESC LIMIT 100").all(hexBuf(lc(m[1])));
    return rows.map((r) => ({ tx: bufHex(r.tx), ts: r.ts, buy: r.buy, tokens: r.tokens, quote: r.quote, usd: r.usd, pool: r.pool, token: r.base, symbol: tokOf("elysium", r.base).symbol, quoteSymbol: tokOf("elysium", r.q).symbol }));
  }
  if (p === "/search") {
    const q = (sp.get("q") || "").trim().slice(0, 80);
    if (!q) return [];
    const k = /^0x/i.test(q) ? lc(q) : q;
    let rows = db.prepare(`SELECT p.* FROM pools p WHERE p.id=? OR p.base=? ORDER BY vol24 DESC LIMIT 20`).all(k, k);
    if (!rows.length && (isEvm(q) || isSol(q) || isV4(q))) {
      for (const ch of Object.keys(NETS)) if (isSol(q) ? ch === "solana" : ch !== "solana") await lookup(ch, k, true);
      rows = db.prepare(`SELECT p.* FROM pools p WHERE p.id=? OR p.base=? ORDER BY vol24 DESC LIMIT 20`).all(k, k);
    }
    if (!rows.length) {
      const like = `%${q.replace(/[%_]/g, "")}%`;
      rows = db.prepare(`SELECT p.* FROM pools p JOIN tokens t ON t.chain=p.chain AND t.addr=p.base WHERE (t.symbol LIKE ? OR t.name LIKE ?) AND p.vol24>0 ORDER BY p.vol24 DESC LIMIT 30`).all(like, like);
    }
    return rows.map(poolOut);
  }
  return [404, { error: "not found" }];
}
/** A pool or coin someone asked for that the feeds hadn't surfaced: DexScreener knows it by pair or by token. */
async function lookup(ch, id, urgent) {
  const n = NETS[ch];
  if (!n) return;
  await cached(`l:${ch}:${id}`, 300_000, async () => {
    try { const j = await ds(`/latest/dex/pairs/${n.ds}/${id}`, urgent); if ((j.pairs || []).length) return takeDs(ch, j.pairs); } catch {}
    try { const j = await ds(`/token-pairs/v1/${n.ds}/${id}`, urgent); takeDs(ch, (Array.isArray(j) ? j : []).slice(0, 10)); } catch {}
  });
}

/** Coin pictures from the feeds, fetched once and served from here: the site loads only its own images. */
const IMG_HOSTS = /^(coin-images\.coingecko\.com|assets\.coingecko\.com|assets\.geckoterminal\.com|cdn\.dexscreener\.com|dd\.dexscreener\.com)$/;
const IMG_DIR = `${DIR}/img`; fs.mkdirSync(IMG_DIR, { recursive: true });
const IMG_TYPES = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
async function image(u, res) {
  let url; try { url = new URL(u); } catch { url = null; }
  if (!url || url.protocol !== "https:" || !IMG_HOSTS.test(url.hostname)) { res.writeHead(404); return res.end(); }
  const key = crypto.createHash("sha256").update(url.href).digest("hex").slice(0, 32);
  const hit = fs.readdirSync(IMG_DIR).find((f) => f.startsWith(key));
  const send = (buf, type) => { res.writeHead(200, { "content-type": type, "cache-control": "public, max-age=604800, immutable", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'" }); res.end(buf); };
  if (hit) return send(fs.readFileSync(`${IMG_DIR}/${hit}`), Object.keys(IMG_TYPES).find((t) => hit.endsWith(IMG_TYPES[t])));
  try {
    const r = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10_000) });
    const type = (r.headers.get("content-type") || "").split(";")[0].trim();
    const buf = Buffer.from(await r.arrayBuffer());
    if (!r.ok || !IMG_TYPES[type] || buf.length > 400_000) throw new Error("not an image");
    fs.writeFileSync(`${IMG_DIR}/${key}.${IMG_TYPES[type]}`, buf);
    send(buf, type);
  } catch { res.writeHead(404); res.end(); }
}

// Post-quantum vaults (vaults.mjs): on once PQ_FACTORY is set; PQ_CANARY adds the canary, PQ_START is the factory's deploy block.
const PQ = isEvm(process.env.PQ_FACTORY) ? (await import("./vaults.mjs")).initVaults({ db, pub, factory: getAddress(process.env.PQ_FACTORY), canary: isEvm(process.env.PQ_CANARY) ? getAddress(process.env.PQ_CANARY) : null, start: BigInt(process.env.PQ_START || 0) }) : null;
// Vault v2 (vaults2.mjs): on once PQ2_FACTORY is set; PQ2_START is the v2 factory's deploy block.
const PQ2 = isEvm(process.env.PQ2_FACTORY) ? (await import("./vaults2.mjs")).initVaults2({ db, pub, factory: getAddress(process.env.PQ2_FACTORY), canary: isEvm(process.env.PQ_CANARY) ? getAddress(process.env.PQ_CANARY) : null, start: BigInt(process.env.PQ2_START || 0) }) : null;

const ORIGINS = /^(https:\/\/(scan\.)?latchedpad\.com|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/;
http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/api/m/img") return image(url.searchParams.get("u") || "", res);
  const origin = req.headers.origin || "";
  const h = { "content-type": "application/json", "cache-control": "public, max-age=10", "x-content-type-options": "nosniff" };
  if (ORIGINS.test(origin)) Object.assign(h, { "access-control-allow-origin": origin, vary: "origin" });
  if (req.method !== "GET") { res.writeHead(405, h); return res.end('{"error":"read only"}'); }
  try {
    let out = await route(req, url), code = 200;
    if (Array.isArray(out) && typeof out[0] === "number") [code, out] = out;
    if (out && typeof out.raw === "string") { res.writeHead(code, { ...h, "content-type": out.type }); return res.end(out.raw); }
    res.writeHead(code, h);
    res.end(JSON.stringify(out));
  } catch (e) { res.writeHead(500, h); res.end('{"error":"server error"}'); log(req.url, e.message); }
}).listen(PORT, "127.0.0.1", () => log(`LatchScan markets on 127.0.0.1:${PORT}`));

// swaps and candles counted before MAX_SWAP_USD and the one-hop quote price: drop their USD so the 24h totals heal at once
db.prepare("UPDATE swaps SET usd=0 WHERE usd>=? AND pid IN (SELECT pid FROM pools WHERE chain='elysium')").run(MAX_SWAP_USD);
db.prepare("UPDATE candles SET vu=0 WHERE vu>=1e9 AND pid IN (SELECT pid FROM pools WHERE chain='elysium')").run();
// ── loops ───────────────────────────────────────────────────────────────────
const every = (ms, fn, first = true) => { const run = async () => { try { await fn(); } catch (e) { log(fn.name, e.message); } }; if (first) run(); setInterval(run, ms); };
await refreshHype();
every(300_000, refreshHype, false);
if (!process.env.NO_CHAIN) {
  every(3000, syncElysium);
  every(60_000, statsElysium);
  every(600_000, supplyAndReserves);
  every(300_000, enrichElysium);
}
if (!process.env.NO_FEEDS) {
  every(900_000, discover);
  setTimeout(() => every(180_000, refreshFeeds), 120_000);
}
if (PQ && !process.env.NO_CHAIN) every(15_000, async function vaults() { await PQ.sync(); });
if (PQ2 && !process.env.NO_CHAIN) every(15_000, async function vaults2() { await PQ2.sync(); });
every(3600_000, tiers, false);
