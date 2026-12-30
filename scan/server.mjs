// LatchScan: indexes every Latch coin on Elysium (all launchers: v1, Snowball, pairing, v3, v4, v5, v6) and serves
// scan.latchedpad.com/api: coins, trades (curve and Uniswap pool), candles, holders, wallets, creator-signed profiles,
// and holder-drop snapshots for v4 and v5 launches. One process, SQLite (node:sqlite), reads only: it holds no keys.
//   node server.mjs                 index + serve on 127.0.0.1:18700
// Env: RPC, PORT, DB, START (first block), V4 (v4 pad), V5 (v5 pad), V6 (v6 pad), PADS_EXTRA (JSON [{address,kind}]), HYPE_USD (fixed, tests),
//      PQ_FACTORY, PQ_CANARY, PQ_START (post-quantum vaults, see vaults.mjs; off while PQ_FACTORY is unset),
//      PQ2_FACTORY, PQ2_START (vault v2, see vaults2.mjs; off while PQ2_FACTORY is unset), HUB2 (Hub v2: its contracts
//      are labelled in holder lists, and its locks count for their owners in holder-drop snapshots),
//      SCAN_KEYS (dir with LatchScan's own signing seeds, see pqscan.mjs: drop lists and findings are served signed),
//      SPINE (the findings service, default http://127.0.0.1:18702)
import http from "node:http";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createPublicClient, http as vhttp, parseAbi, parseAbiItem, decodeEventLog, getAddress, zeroAddress, keccak256, toHex } from "viem";
import { PAD_ABI, SNOW_PAD_ABI, PAIR_PAD_ABI } from "./abi/abi.js";
import { V3_PAD_ABI } from "./abi/v3-abi.js";
import { V4_PAD_ABI } from "./abi/v4-abi.js";
import { V5_PAD_ABI } from "./abi/v5-abi.js";
import { V6_PAD_ABI } from "./abi/v6-abi.js";
import { LOCKS_ABI } from "./abi/hub-abi.js";
import { LOCKS2_ABI } from "./abi/hub2-abi.js";
import { tree } from "./abi/merkle.js";
import { dropWallets } from "./dropwallets.mjs";
import { initVaults } from "./vaults.mjs";
import { initVaults2 } from "./vaults2.mjs";
import { initCommits, initExposure, loadKeys, signDoc, checkProfileSig, PROFILE_DOMAIN, DOMAINS } from "./pqscan.mjs";
import { initWorlds } from "./worlds.mjs";
import { initAlerts } from "./alerts/api.mjs";

const RPC = process.env.RPC || "https://rpc.elysium.kinetiq.xyz";
const PORT = Number(process.env.PORT || 18700);
const DIR = process.env.DATA || new URL("./data/", import.meta.url).pathname;
fs.mkdirSync(`${DIR}/drops`, { recursive: true });
const START = BigInt(process.env.START || 14138940);
const WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const LATCH = "0x6940e31950470d61731a79bd0C9aA556b4Aa8EF4";
const FACTORY = "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f";
const HUB = { hub: "0x96ae84bF9f559260C11B6d00Fd1B85DC1c63C76b", locks: "0x55322952f89652732DcE7E11cb6146e36Fcb376c", lend: "0x41bf3438D408398bcAE9789F87fCC9df6e21B086", alliances: "0x22C40949c24175D955f2c3d99f5dd164BC144464" };
const POOL_MANAGER = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1";
const HUB2_ADDR = /^0x[0-9a-fA-F]{40}$/.test(process.env.HUB2 || "") ? process.env.HUB2 : null;
const DEAD = "0x000000000000000000000000000000000000dEaD";
const PADS = [
  { address: "0x587Fdf18E66eC6249270217a8d887bd4c83D38F9", kind: "v1", abi: PAD_ABI },
  { address: "0xe509b40f366593E8B94c1273BF5A496E5337f9AA", kind: "snowball", abi: SNOW_PAD_ABI },
  { address: "0x0670905cdeEbc82670b167115f9A2c5d0339BE67", kind: "pair", abi: PAIR_PAD_ABI },
  { address: "0x217C04C8CfFEBd4621d62B882Bac2F2354F9e736", kind: "v3", abi: V3_PAD_ABI },
  { address: "0x0595bB44C6f545AB371b475093303DB2377c2711", kind: "v3", abi: V3_PAD_ABI },
  ...(process.env.V4 ? [{ address: getAddress(process.env.V4), kind: "v4", abi: V4_PAD_ABI }] : []),
  ...(process.env.V5 ? [{ address: getAddress(process.env.V5), kind: "v5", abi: V5_PAD_ABI }] : []),
  ...(process.env.V6 ? [{ address: getAddress(process.env.V6), kind: "v6", abi: V6_PAD_ABI }] : []),
];
const ABI_OF = { v1: PAD_ABI, snowball: SNOW_PAD_ABI, pair: PAIR_PAD_ABI, v3: V3_PAD_ABI, v4: V4_PAD_ABI, v5: V5_PAD_ABI, v6: V6_PAD_ABI };
for (const p of JSON.parse(process.env.PADS_EXTRA || "[]")) PADS.push({ address: getAddress(p.address), kind: p.kind, abi: ABI_OF[p.kind] });
const PAD_SET = new Set(PADS.map((p) => p.address.toLowerCase()));

const chain = { id: 99901, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } }, contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } } };
const pub = createPublicClient({ chain, batch: { multicall: { wait: 10 } }, transport: vhttp(RPC, { retryCount: 5, retryDelay: 600, timeout: 60_000 }) });
const ERC20 = parseAbi(["function name() view returns (string)", "function symbol() view returns (string)", "function totalSupply() view returns (uint256)", "function balanceOf(address) view returns (uint256)", "function pool() view returns (address)", "function launched() view returns (uint64)", "function metadataURI() view returns (string)"]);
const GETPOOL = parseAbi(["function getPool(address,address,uint24) view returns (address)"]);
const POOLV = parseAbi(["function token0() view returns (address)"]);
const HUBV = parseAbi(["function liqPrice(address) view returns (uint256)"]);
// Hub v2 (with v6): its Locks and Alliances, read from the Hub once
const HUB2 = HUB2_ADDR ? await Promise.all(["locks", "alliances"].map((fn) => pub.readContract({ address: HUB2_ADDR, abi: parseAbi([`function ${fn}() view returns (address)`]), functionName: fn })))
  .then(([locks, alliances]) => ({ hub: HUB2_ADDR, locks, alliances })) : null;
const TRADE = parseAbiItem("event Trade(address indexed token, address indexed trader, bool isBuy, uint256 tokens, uint256 quote, uint256 fee, uint256 priceAfterE18)");
const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const SWAP = parseAbiItem("event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)");
const lc = (a) => a.toLowerCase();

// ── storage ─────────────────────────────────────────────────────────────────
const db = new DatabaseSync(process.env.DB || `${DIR}/scan.db`);
db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
CREATE TABLE IF NOT EXISTS coins(addr TEXT PRIMARY KEY, pad TEXT, kind TEXT, quote TEXT, name TEXT, symbol TEXT, supply TEXT, creator TEXT, created INTEGER, pool TEXT, coin0 INTEGER, uri TEXT, idx INTEGER);
CREATE TABLE IF NOT EXISTS trades(tx TEXT, logi INTEGER, token TEXT, block INTEGER, ts INTEGER, trader TEXT, buy INTEGER, tokens TEXT, quote TEXT, tokensf REAL, quotef REAL, price REAL, venue TEXT, PRIMARY KEY(tx, logi));
CREATE INDEX IF NOT EXISTS trades_tok ON trades(token, ts);
CREATE INDEX IF NOT EXISTS trades_trader ON trades(trader, ts);
CREATE TABLE IF NOT EXISTS balances(token TEXT, holder TEXT, bal TEXT, balf REAL, PRIMARY KEY(token, holder));
CREATE INDEX IF NOT EXISTS bal_holder ON balances(holder);
CREATE INDEX IF NOT EXISTS bal_tok ON balances(token, balf);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS profiles(token TEXT PRIMARY KEY, json TEXT, signer TEXT, ts INTEGER);
CREATE TABLE IF NOT EXISTS blocks(n INTEGER PRIMARY KEY, ts INTEGER);`);
// a profile keeps the creator's signature and the exact message signed, so anyone can check it again
for (const col of ["sig TEXT", "msg TEXT", "pqpub TEXT", "pqsig TEXT"]) try { db.exec(`ALTER TABLE profiles ADD COLUMN ${col}`); } catch {}
const vaults = process.env.PQ_FACTORY ? initVaults({ db, pub, factory: process.env.PQ_FACTORY, canary: process.env.PQ_CANARY || null, start: BigInt(process.env.PQ_START || 0) }) : null;
const vaults2 = process.env.PQ2_FACTORY ? initVaults2({ db, pub, factory: process.env.PQ2_FACTORY, canary: process.env.PQ_CANARY || null, start: BigInt(process.env.PQ2_START || 0) }) : null;
const getMeta = (k) => db.prepare("SELECT v FROM meta WHERE k=?").get(k)?.v;
const SPINE = process.env.SPINE || "http://127.0.0.1:18702";
const SCAN_KEYS = loadKeys(process.env.SCAN_KEYS);
const commits = initCommits({ db, pub });
const setMeta = (k, v) => db.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, String(v));
const f18 = (x) => Number(x) / 1e18;

// ── coins ───────────────────────────────────────────────────────────────────
async function refreshCoins() {
  for (const pd of PADS) {
    const n = Number(await pub.readContract({ address: pd.address, abi: pd.abi, functionName: "tokenCount" }).catch(() => 0n));
    const have = db.prepare("SELECT COUNT(*) c FROM coins WHERE pad=?").get(lc(pd.address)).c;
    for (let i = have; i < n; i++) {
      const addr = getAddress(await pub.readContract({ address: pd.address, abi: pd.abi, functionName: "tokens", args: [BigInt(i)] }));
      const [name, symbol, supply, cv, launched, uri] = await Promise.all([
        pub.readContract({ address: addr, abi: ERC20, functionName: "name" }), pub.readContract({ address: addr, abi: ERC20, functionName: "symbol" }),
        pub.readContract({ address: addr, abi: ERC20, functionName: "totalSupply" }), pub.readContract({ address: pd.address, abi: pd.abi, functionName: "curves", args: [addr] }),
        pub.readContract({ address: addr, abi: ERC20, functionName: "launched" }).catch(() => 0n), pub.readContract({ address: addr, abi: ERC20, functionName: "metadataURI" }).catch(() => ""),
      ]);
      const quote = pd.kind === "v1" || pd.kind === "snowball" ? WHYPE : getAddress(cv[1]);
      const pool = pd.kind === "v1" ? await pub.readContract({ address: FACTORY, abi: GETPOOL, functionName: "getPool", args: [addr, WHYPE, 10000] }).catch(() => zeroAddress)
        : await pub.readContract({ address: addr, abi: ERC20, functionName: "pool" }).catch(() => zeroAddress);
      db.prepare("INSERT OR REPLACE INTO coins VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(lc(addr), lc(pd.address), pd.kind, lc(quote), name, symbol, supply.toString(), lc(cv[0]), Number(launched), lc(pool), lc(addr) < lc(quote) ? 1 : 0, uri, i);
      console.log(`coin ${symbol} ${addr} (${pd.kind})`);
    }
  }
}

// ── logs ────────────────────────────────────────────────────────────────────
const tsCache = new Map();
async function blockTs(n) {
  if (tsCache.has(n)) return tsCache.get(n);
  const row = db.prepare("SELECT ts FROM blocks WHERE n=?").get(n);
  if (row) { tsCache.set(n, row.ts); return row.ts; }
  const b = await pub.getBlock({ blockNumber: BigInt(n) });
  const ts = Number(b.timestamp);
  db.prepare("INSERT OR IGNORE INTO blocks VALUES(?,?)").run(n, ts);
  tsCache.set(n, ts);
  return ts;
}
async function pool(items, k, fn) { const out = []; let i = 0; await Promise.all(Array.from({ length: k }, async () => { while (i < items.length) { const j = i++; out[j] = await fn(items[j]); } })); return out; }
const chunk = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
async function logsOf(addresses, event, fromBlock, toBlock) {
  const out = [];
  for (const part of chunk(addresses, 80)) out.push(...(await pub.getLogs({ address: part, event, fromBlock, toBlock })));
  return out;
}
const upBal = db.prepare("INSERT INTO balances(token,holder,bal,balf) VALUES(?,?,?,?) ON CONFLICT(token,holder) DO UPDATE SET bal=excluded.bal, balf=excluded.balf");
const getBal = db.prepare("SELECT bal FROM balances WHERE token=? AND holder=?");
const insTrade = db.prepare("INSERT OR IGNORE INTO trades VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)");
function moveBal(token, who, delta) {
  if (who === zeroAddress) return;
  const b = BigInt(getBal.get(token, who)?.bal || "0") + delta;
  upBal.run(token, who, b.toString(), f18(b));
}
let syncing = false;
async function sync() {
  if (syncing) return;
  syncing = true;
  try {
    const head = await pub.getBlockNumber();
    await refreshCoins();
    const coins = db.prepare("SELECT * FROM coins").all();
    const byAddr = new Map(coins.map((c) => [c.addr, c]));
    const byPool = new Map(coins.filter((c) => c.pool && c.pool !== lc(zeroAddress)).map((c) => [c.pool, c]));
    let from = BigInt(getMeta("block") || String(START - 1n)) + 1n;
    while (from <= head) {
      const to = from + 20_000n > head ? head : from + 19_999n;
      const [trades, transfers, swaps] = await Promise.all([
        logsOf(PADS.map((p) => p.address), TRADE, from, to),
        logsOf([...coins.map((c) => c.addr), lc(LATCH)], TRANSFER, from, to),
        byPool.size ? logsOf([...byPool.keys()], SWAP, from, to) : [],
      ]);
      const blocks = [...new Set([...trades, ...swaps].map((l) => Number(l.blockNumber)))];
      await pool(blocks, 8, blockTs);
      db.exec("BEGIN");
      try {
        for (const l of trades) {
          const tok = lc(l.args.token);
          if (!byAddr.has(tok)) continue;
          const p = f18(l.args.priceAfterE18);
          insTrade.run(l.transactionHash, l.logIndex, tok, Number(l.blockNumber), tsCache.get(Number(l.blockNumber)), lc(l.args.trader), l.args.isBuy ? 1 : 0, l.args.tokens.toString(), l.args.quote.toString(), f18(l.args.tokens), f18(l.args.quote), p, "curve");
        }
        for (const l of swaps) {
          const c = byPool.get(lc(l.address));
          if (!c) continue;
          // Review 24b L-1: on a vaults-only coin's pool (or one quoted in the new LATCH) the only swap anyone but the pad
          // can make pays the coins to the pad, which pushes the price for almost nothing. Such a swap is never a trade.
          if (PAD_SET.has(lc(l.args.recipient)) && !PAD_SET.has(lc(l.args.sender))) continue;
          const a0 = l.args.amount0, a1 = l.args.amount1;
          const [ca, qa] = c.coin0 ? [a0, a1] : [a1, a0]; // coin amount, quote amount (pool's view: + in, − out)
          const sp = Number(l.args.sqrtPriceX96) / 2 ** 96, raw = sp * sp, price = c.coin0 ? raw : raw ? 1 / raw : 0;
          const venue = PAD_SET.has(lc(l.args.sender)) ? "roll" : "pool";
          const buy = ca < 0n; // coins left the pool
          const tokens = buy ? -ca : ca, quote = buy ? qa : -qa;
          insTrade.run(l.transactionHash, l.logIndex, c.addr, Number(l.blockNumber), tsCache.get(Number(l.blockNumber)), lc(l.args.recipient), buy ? 1 : 0, tokens.toString(), (quote < 0n ? -quote : quote).toString(), f18(tokens), f18(quote < 0n ? -quote : quote), price, venue);
        }
        for (const l of transfers) {
          const tok = lc(l.address), v = l.args.value;
          moveBal(tok, lc(l.args.from), -v);
          moveBal(tok, lc(l.args.to), v);
        }
        setMeta("block", to);
        db.exec("COMMIT");
      } catch (e) { db.exec("ROLLBACK"); throw e; }
      if (to - from > 1000n) console.log(`indexed to ${to} (${trades.length} trades, ${swaps.length} swaps, ${transfers.length} transfers)`);
      from = to + 1n;
    }
    setMeta("head", head);
    setMeta("synced", Math.floor(Date.now() / 1000));
  } catch (e) {
    console.error("sync:", e.shortMessage || e.message);
  } finally { syncing = false; }
}

// ── prices ──────────────────────────────────────────────────────────────────
let hypeUsd = { v: Number(process.env.HYPE_USD || 0), at: 0 };
async function hypeUSD() {
  if (process.env.HYPE_USD) return hypeUsd.v;
  if (Date.now() - hypeUsd.at < 300_000) return hypeUsd.v;
  try {
    const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=hyperliquid&vs_currencies=usd", { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    if (j?.hyperliquid?.usd) hypeUsd = { v: j.hyperliquid.usd, at: Date.now() };
  } catch {}
  return hypeUsd.v;
}
let latchHype = { v: 0, at: 0 };
async function quoteInHype(quote, depth = 0) {
  if (quote === lc(WHYPE)) return 1;
  if (quote === lc(LATCH)) {
    if (Date.now() - latchHype.at > 120_000) {
      const p = await pub.readContract({ address: HUB.hub, abi: HUBV, functionName: "liqPrice", args: [LATCH] }).catch(() => 0n);
      latchHype = { v: f18(p), at: Date.now() };
    }
    return latchHype.v;
  }
  if (depth > 2) return 0;
  const c = db.prepare("SELECT quote FROM coins WHERE addr=?").get(quote);
  if (!c) return 0;
  return lastPrice(quote) * (await quoteInHype(c.quote, depth + 1));
}
const lastPrice = (tok) => db.prepare("SELECT price FROM trades WHERE token=? AND venue='curve' ORDER BY block DESC, logi DESC LIMIT 1").get(tok)?.price
  ?? db.prepare("SELECT price FROM trades WHERE token=? ORDER BY block DESC, logi DESC LIMIT 1").get(tok)?.price ?? 0;

async function coinSummary(c, usd) {
  const now = Math.floor(Date.now() / 1000);
  const price = lastPrice(c.addr);
  const d24 = db.prepare("SELECT COALESCE(SUM(quotef),0) vol, COUNT(*) n FROM trades WHERE token=? AND ts>=? AND venue!='roll'").get(c.addr, now - 86400);
  const open = db.prepare("SELECT price FROM trades WHERE token=? AND ts<? ORDER BY block DESC, logi DESC LIMIT 1").get(c.addr, now - 86400)?.price
    ?? db.prepare("SELECT price FROM trades WHERE token=? ORDER BY block ASC, logi ASC LIMIT 1").get(c.addr)?.price ?? price;
  const holders = db.prepare("SELECT COUNT(*) n FROM balances WHERE token=? AND balf>0 AND holder NOT IN (?,?,?)").get(c.addr, c.pad, c.pool || "", lc(DEAD)).n;
  const supply = f18(BigInt(c.supply));
  const qh = await quoteInHype(c.quote);
  const prof = db.prepare("SELECT json, pqsig FROM profiles WHERE token=?").get(c.addr);
  const pqCommit = c.kind === "v5" || c.kind === "v6" ? (commits.cached(c) ?? (await Promise.race([commits.of(c), new Promise((r) => setTimeout(() => r(null), 1500))]).catch(() => null))) : null;
  return {
    address: getAddress(c.addr), name: c.name, symbol: c.symbol, kind: c.kind, pad: getAddress(c.pad), quote: getAddress(c.quote), quoteSymbol: c.quote === lc(WHYPE) ? "HYPE" : c.quote === lc(LATCH) ? "LATCH" : db.prepare("SELECT symbol FROM coins WHERE addr=?").get(c.quote)?.symbol || "?",
    pool: c.pool && c.pool !== lc(zeroAddress) ? getAddress(c.pool) : null, creator: getAddress(c.creator), created: c.created, uri: c.uri,
    price, priceUsd: price * qh * usd, mcap: price * supply, mcapUsd: price * supply * qh * usd, change24: open ? (price / open - 1) * 100 : 0,
    vol24: d24.vol, vol24Usd: d24.vol * qh * usd, trades24: d24.n, holders, supply: c.supply, profile: prof ? { ...JSON.parse(prof.json), signedWith: prof.pqsig ? "ml-dsa-65" : "wallet" } : null,
    pqCommit: pqCommit || null,
  };
}

// ── holder-drop snapshots (v4 and v5 launches) ──────────────────────────────
const MIN_LATCH = 1000;
async function snapshot(amount, { v5 = false } = {}) {
  const head = BigInt(getMeta("head") || "0"), at = BigInt(getMeta("block") || "0");
  if (!at || head - at > 30n || Date.now() / 1000 - Number(getMeta("synced") || 0) > 120) throw new Error("index is catching up");
  const block = at;
  const bal = new Map();
  for (const r of db.prepare("SELECT holder, bal FROM balances WHERE token=?").all(lc(LATCH))) { const b = BigInt(r.bal); if (b > 0n) bal.set(r.holder, b); }
  // locked LATCH counts for the lock's owner (read at the snapshot block), on the first Hub's Locks and on Locks v2
  // (lockInfo's token and amount read the same on both)
  for (const locks of [HUB.locks, ...(HUB2 ? [HUB2.locks] : [])]) {
    const next = Number(await pub.readContract({ address: locks, abi: LOCKS_ABI, functionName: "nextId", blockNumber: block }).catch(() => 0n));
    const ids = Array.from({ length: Math.max(0, next - 1) }, (_, i) => BigInt(i + 1));
    await pool(ids, 6, async (id) => {
      const [info, owner] = await Promise.all([
        pub.readContract({ address: locks, abi: locks === HUB.locks ? LOCKS_ABI : LOCKS2_ABI, functionName: "lockInfo", args: [id], blockNumber: block }).catch(() => null),
        pub.readContract({ address: locks, abi: LOCKS_ABI, functionName: "ownerOf", args: [id], blockNumber: block }).catch(() => null),
      ]);
      if (!info || !owner || lc(info.token || "") !== lc(LATCH)) return;
      const left = BigInt(info.amount ?? 0n); // a withdrawn lock's NFT is gone (ownerOf reverts), so it never gets here
      if (left > 0n) bal.set(lc(owner), (bal.get(lc(owner)) || 0n) + left);
    });
  }
  const skip = new Set([zeroAddress, DEAD, ...Object.values(HUB), ...Object.values(HUB2 || {}), POOL_MANAGER, ...PADS.map((p) => p.address)].map(lc));
  for (const c of db.prepare("SELECT addr, pool FROM coins").all()) { skip.add(c.addr); if (c.pool) skip.add(c.pool); }
  const cands = [...bal].filter(([w, b]) => !skip.has(w) && b >= BigInt(MIN_LATCH) * 10n ** 18n);
  // a failed code read fails the whole snapshot (503): read as "0x" it would list a contract as a wallet (review 19, N-2)
  const codes = await pool(cands, 10, ([w]) => pub.getCode({ address: w, blockNumber: block }).then((c) => c ?? "0x"));
  // pad "v5": vaults from PQ_FACTORY count as wallets too (scan/dropwallets.mjs); v4 lists never include them
  const { wallets, vaults: vault } = await dropWallets(cands, codes, { v5, factory: process.env.PQ_FACTORY, client: pub, blockNumber: block, pool });
  const sum = wallets.reduce((s, [, b]) => s + b, 0n);
  if (!sum) throw new Error("no holders");
  const list = wallets.map(([w, b]) => [getAddress(w), (amount * b) / sum]).filter(([, a]) => a > 0n).sort((x, y) => (y[1] > x[1] ? 1 : y[1] < x[1] ? -1 : x[0] < y[0] ? -1 : 1));
  const t = tree(list);
  const out = { holdersOf: getAddress(LATCH), snapshotBlock: block.toString(), amount: amount.toString(), root: t.root, count: list.length, pad: v5 ? "v5" : "v4", ...(v5 ? { vaults: list.filter(([w]) => vault.has(lc(w))).length } : {}), list: list.map(([w, a]) => [w, a.toString()]) };
  await pruneDrops().catch((e) => console.error("pruneDrops", e.shortMessage || e.message)); // a failed read of LatchDrop deletes nothing
  fs.writeFileSync(`${DIR}/drops/${t.root}.json`, JSON.stringify(out));
  return out;
}

// Drop lists: a list a launch opened on LatchDrop is kept for good (holders need it to claim). A list no launch
// used is only needed between the snapshot and the launch, so it goes after DROP_TTL, and at most DROP_MAX are kept.
const DROP = process.env.DROP || "0x1d49cc8757DF09D83f2Bfcc953E10F9E7290B2F8";
const DROP_FROM = BigInt(process.env.DROP_FROM || 15897731);
const DROP_TTL = Number(process.env.DROP_TTL || 86400) * 1000, DROP_MAX = Number(process.env.DROP_MAX || 300);
const OPENED = parseAbiItem("event Opened(address indexed token, bytes32 root, uint256 amount, uint64 deadline)");
let opened = { roots: new Set(), to: DROP_FROM - 1n };
async function openedRoots() {
  const head = BigInt(getMeta("block") || "0");
  for (let from = opened.to + 1n; from <= head;) {
    const to = from + 400_000n > head ? head : from + 400_000n;
    const logs = await pub.getLogs({ address: DROP, event: OPENED, fromBlock: from, toBlock: to });
    for (const l of logs) opened.roots.add(lc(l.args.root));
    opened.to = to; from = to + 1n;
  }
  return opened.roots;
}
async function pruneDrops() {
  const keep = await openedRoots();
  const now = Date.now();
  const files = fs.readdirSync(`${DIR}/drops`).filter((f) => /^0x[0-9a-f]{64}\.json$/.test(f))
    .map((f) => ({ f, root: f.slice(0, 66), t: fs.statSync(`${DIR}/drops/${f}`).mtimeMs }))
    .filter((x) => !keep.has(x.root)).sort((a, b) => b.t - a.t);
  files.forEach((x, i) => { if (i >= DROP_MAX - 1 || now - x.t > DROP_TTL) fs.rmSync(`${DIR}/drops/${x.f}`, { force: true }); });
}

// ── profiles (signed by the coin's creator) ─────────────────────────────────
const cleanProfile = (p) => {
  const s = (v, n) => (typeof v === "string" ? v.trim().slice(0, n) : "");
  const url = (v) => (/^https:\/\/[^\s<>"']{3,200}$/.test(s(v, 200)) ? s(v, 200) : "");
  return {
    description: s(p.description, 600).replace(/[<>]/g, ""),
    website: url(p.website),
    x: /^[A-Za-z0-9_]{1,15}$/.test(s(p.x, 15).replace(/^@/, "")) ? s(p.x, 16).replace(/^@/, "") : "",
    telegram: /^[A-Za-z0-9_]{4,32}$/.test(s(p.telegram, 33).replace(/^@/, "")) ? s(p.telegram, 33).replace(/^@/, "") : "",
    image: /^https:\/\/latchedpad\.com\/meta\/[\w.-]+\.(png|jpg|webp)$/.test(s(p.image, 200)) ? s(p.image, 200) : "",
  };
};
export const profileMessage = (token, p, ts) => `LatchScan profile\nCoin: ${getAddress(token)}\nTime: ${ts}\n${JSON.stringify(p)}`;

// ── http ────────────────────────────────────────────────────────────────────
const ORIGINS = /^(https:\/\/(scan\.)?latchedpad\.com|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/;
const hits = new Map();
const limited = (ip, key, n, ms) => { const k = `${ip}:${key}`, now = Date.now(), a = (hits.get(k) || []).filter((t) => now - t < ms); a.push(now); hits.set(k, a); return a.length > n; };
setInterval(() => { const now = Date.now(); for (const [k, a] of hits) if (!a.length || now - a.at(-1) > 3_600_000) hits.delete(k); }, 600_000).unref();
// The server listens on loopback behind nginx, which sets X-Real-IP to the client's address. That header is
// believed only when the connection comes from loopback; anything else is limited by its own socket address.
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const clientIp = (req) => {
  const peer = req.socket.remoteAddress || "";
  const real = String(req.headers["x-real-ip"] || "").trim();
  return LOOPBACK.has(peer) && /^[0-9a-fA-F.:]{3,45}$/.test(real) ? real : peer;
};
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(a || "");
function body(req) { return new Promise((res, rej) => { let b = ""; req.on("data", (d) => { b += d; if (b.length > 20_000) { rej(new Error("too big")); req.destroy(); } }); req.on("end", () => { try { res(JSON.parse(b || "{}")); } catch (e) { rej(e); } }); }); }
const TF = { "1m": 60, "5m": 300, "15m": 900, "1h": 3600, "4h": 14400, "1d": 86400 };

const tagsOf = (c) => ({ [c.pad]: "Latch curve", [c.pool || "-"]: "Uniswap pool", [lc(DEAD)]: "Burned", [lc(HUB.locks)]: "Latch locks", [lc(HUB.hub)]: "Latch Hub", ...(HUB2 ? { [lc(HUB2.locks)]: "Latch locks v2", [lc(HUB2.hub)]: "Latch Hub v2", [lc(HUB2.alliances)]: "Latch alliances v2" } : {}) });
let exposure = null;
const exposureOf = () => (exposure ||= initExposure({ db, pub, tags: tagsOf }));
// coin worlds on Wander Around (worlds.mjs): holder passes and each coin's world state
const worlds = initWorlds({ db, pub, dir: DIR, f18, tagsOf, dead: DEAD, vaults2, commits, checkProfileSig,
  locks: [{ address: HUB.locks, abi: LOCKS_ABI, abiInfo: LOCKS_ABI }, ...(HUB2 ? [{ address: HUB2.locks, abi: LOCKS_ABI, abiInfo: LOCKS2_ABI }] : [])],
  wanderUrl: process.env.WANDER_WORLD_URL || "https://wanderaround.io/multiplayer/" });

// alerts on wallets and coins people pick (alerts/): closed until data/alerts.json says otherwise. LatchScan runs without them.
let alerts = null;
try {
  if (process.env.ALERTS !== "0") alerts = initAlerts({ dir: DIR, pub, latch: LATCH, holding: async (coin, a) => { const c = db.prepare("SELECT * FROM coins WHERE addr=?").get(coin); return c ? (await worlds.holding(c, a)).amount : 0; } });
} catch (e) { console.error("alerts:", e.message); }

async function route(req, url) {
  const p = url.pathname.replace(/^\/api/, "").replace(/\/+$/, "") || "/";
  if ((vaults || vaults2) && (p === "/vaults" || p.startsWith("/vault/"))) {
    if (p === "/vaults") return [...(vaults2 ? vaults2.list() : []), ...(vaults ? vaults.route(p) : [])];
    const v1 = vaults ? vaults.route(p) : undefined;
    if (v1 !== undefined && !(Array.isArray(v1) && v1[0] === 404)) return v1;
    return (vaults2 ? vaults2.route(p) : undefined) ?? v1 ?? [404, { error: "not found" }];
  }
  // Latchers (latcher.mjs) write each coin's status and signed reports here; LatchScan only serves them
  if (p === "/latchers" || p.startsWith("/latcher/")) {
    const dir = process.env.LATCHER_OUT || "/srv/latch-latcher/out";
    const m0 = p.match(/^\/latcher\/(0x[0-9a-fA-F]{40})$/);
    const f = p === "/latchers" ? `${dir}/index.json` : m0 ? `${dir}/${lc(m0[1])}.json` : null;
    if (!f) return [404, { error: "not found" }];
    try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return [404, { error: p === "/latchers" ? "no Latchers yet" : "this coin has no Latcher reports yet" }]; }
  }
  const w = await worlds.route(req, p, { body, limited, clientIp });
  if (w !== undefined) return w;
  const al = await alerts?.route(req, p, { body, limited, clientIp, url });
  if (al !== undefined) return al;
  const usd = await hypeUSD();
  let m0;
  // LatchScan's public keys (null until they are made): what drop lists and findings are signed with
  if (p === "/keys") return SCAN_KEYS ? { domains: Object.values(DOMAINS), ...SCAN_KEYS.pub } : { domains: Object.values(DOMAINS), ed25519: null, mldsa65: null };
  // whether a wallet's public key is on chain: "vault" | "contract" | "exposed" | "fresh"
  if ((m0 = p.match(/^\/key\/(0x[0-9a-fA-F]{40})$/))) {
    try { return { address: getAddress(m0[1]), kind: await exposureOf().kindOf(m0[1]) }; } catch (e) { return [503, { error: e.message }]; }
  }
  // findings from the spine, signed when LatchScan has keys
  if ((m0 = p.match(/^\/findings\/(\w{2,12})\/(coin|pool|wallet)\/([0-9A-Za-z]{32,66})$/))) {
    const r = await fetch(`${SPINE}/api/s/${m0[2]}/${m0[1]}/${m0[3]}`, { signal: AbortSignal.timeout(8000) }).catch(() => null);
    if (!r?.ok) return [r?.status === 404 ? 404 : 503, { error: "findings unavailable" }];
    const list = await r.json();
    return signDoc(SCAN_KEYS, DOMAINS.findings, { chain: m0[1], subject: m0[2], id: m0[1] === "solana" ? m0[3] : lc(m0[3]), at: Math.floor(Date.now() / 60000) * 60, findings: list });
  }
  if (p === "/status") return { block: Number(getMeta("block") || 0), head: Number(getMeta("head") || 0), synced: Number(getMeta("synced") || 0), coins: db.prepare("SELECT COUNT(*) n FROM coins").get().n, hypeUsd: usd };
  if (p === "/coins") {
    const all = db.prepare("SELECT * FROM coins").all();
    const out = await Promise.all(all.map((c) => coinSummary(c, usd)));
    const sort = url.searchParams.get("sort") || "vol24";
    const key = { vol24: (c) => c.vol24Usd || c.vol24, mcap: (c) => c.mcapUsd || c.mcap, new: (c) => c.created, holders: (c) => c.holders, change: (c) => c.change24 }[sort] || ((c) => c.vol24Usd);
    return out.sort((a, b) => key(b) - key(a));
  }
  let m;
  if ((m = p.match(/^\/coin\/(0x[0-9a-fA-F]{40})\/exposure$/))) {
    const c = db.prepare("SELECT * FROM coins WHERE addr=?").get(lc(m[1]));
    if (!c) return [404, { error: "not a Latch coin" }];
    try { return await exposureOf().coin(c, f18(BigInt(c.supply))); } catch (e) { return [503, { error: e.message }]; }
  }
  if ((m = p.match(/^\/coin\/(0x[0-9a-fA-F]{40})(\/(trades|candles|holders))?$/))) {
    const c = db.prepare("SELECT * FROM coins WHERE addr=?").get(lc(m[1]));
    if (!c) return [404, { error: "not a Latch coin" }];
    if (!m[3]) return coinSummary(c, usd);
    if (m[3] === "trades") {
      const before = Number(url.searchParams.get("before") || 9e15), n = Math.min(200, Number(url.searchParams.get("n") || 50));
      return db.prepare("SELECT tx, block, ts, trader, buy, tokensf tokens, quotef quote, price, venue FROM trades WHERE token=? AND block<? AND venue!='roll' ORDER BY block DESC, logi DESC LIMIT ?").all(c.addr, before, n);
    }
    if (m[3] === "candles") {
      const s = TF[url.searchParams.get("tf")] || 900;
      const rows = db.prepare(`SELECT (ts/${s})*${s} t, price, quotef q FROM trades WHERE token=? ORDER BY block, logi`).all(c.addr);
      const out = [];
      for (const r of rows) {
        const last = out.at(-1);
        if (last && last.t === r.t) { last.h = Math.max(last.h, r.price); last.l = Math.min(last.l, r.price); last.c = r.price; last.v += r.q; }
        else out.push({ t: r.t, o: last ? last.c : r.price, h: Math.max(r.price, last ? last.c : r.price), l: Math.min(r.price, last ? last.c : r.price), c: r.price, v: r.q });
      }
      return out.slice(-1500);
    }
    if (m[3] === "holders") {
      const supply = f18(BigInt(c.supply));
      const tags = tagsOf(c);
      return db.prepare("SELECT holder, balf FROM balances WHERE token=? AND balf>0 ORDER BY balf DESC LIMIT 100").all(c.addr)
        .map((r) => ({ holder: getAddress(r.holder), balance: r.balf, pct: supply ? (r.balf / supply) * 100 : 0, tag: tags[r.holder] || null }));
    }
  }
  if ((m = p.match(/^\/wallet\/(0x[0-9a-fA-F]{40})$/))) {
    const w = lc(m[1]);
    const hold = db.prepare("SELECT b.token, b.balf, c.symbol, c.name, c.quote FROM balances b JOIN coins c ON c.addr=b.token WHERE b.holder=? AND b.balf>0 ORDER BY b.balf DESC").all(w);
    const holdings = await Promise.all(hold.map(async (h) => { const pr = lastPrice(h.token), qh = await quoteInHype(h.quote); return { token: getAddress(h.token), symbol: h.symbol, name: h.name, balance: h.balf, valueHype: h.balf * pr * qh, valueUsd: h.balf * pr * qh * usd }; }));
    const trades = db.prepare("SELECT t.tx, t.ts, t.token, c.symbol, t.buy, t.tokensf tokens, t.quotef quote, t.venue FROM trades t JOIN coins c ON c.addr=t.token WHERE t.trader=? ORDER BY t.block DESC, t.logi DESC LIMIT 100").all(w);
    const created = db.prepare("SELECT addr, symbol, name FROM coins WHERE creator=?").all(w).map((c) => ({ token: getAddress(c.addr), symbol: c.symbol, name: c.name }));
    return { address: getAddress(m[1]), holdings, trades: trades.map((t) => ({ ...t, token: getAddress(t.token) })), created };
  }
  if (p === "/drop/snapshot" && req.method === "POST") {
    const ip = clientIp(req);
    if (limited(ip, "snap", 6, 60_000) || limited(ip, "snaph", 30, 3_600_000)) return [429, { error: "too many snapshots; wait a minute" }];
    const b = await body(req);
    if (lc(b.holdersOf || "") !== lc(LATCH)) return [400, { error: "drops are for LATCH holders" }];
    let amount;
    try { amount = BigInt(b.amount); } catch { return [400, { error: "bad amount" }]; }
    if (amount <= 0n || amount > 10n ** 35n) return [400, { error: "bad amount" }];
    if (b.pad !== undefined && b.pad !== "v4" && b.pad !== "v5") return [400, { error: "pad is v4 or v5" }];
    try { const s = await snapshot(amount, { v5: b.pad === "v5" }); return { root: s.root, snapshotBlock: s.snapshotBlock, count: s.count, pad: s.pad, ...(s.pad === "v5" ? { vaults: s.vaults } : {}) }; }
    catch (e) { return [503, { error: e.message }]; }
  }
  if ((m = p.match(/^\/drop\/(0x[0-9a-fA-F]{64})$/))) {
    const f = `${DIR}/drops/${lc(m[1])}.json`;
    return fs.existsSync(f) ? signDoc(SCAN_KEYS, DOMAINS.drop, JSON.parse(fs.readFileSync(f, "utf8"))) : [404, { error: "no such drop list" }];
  }
  if ((m = p.match(/^\/profile\/(0x[0-9a-fA-F]{40})$/))) {
    const r = db.prepare("SELECT json, signer, ts, sig, msg, pqpub, pqsig FROM profiles WHERE token=?").get(lc(m[1]));
    const c = db.prepare("SELECT * FROM coins WHERE addr=?").get(lc(m[1]));
    const pqCommit = c ? await commits.of(c).catch(() => null) : null;
    // everything needed to check the edit again: the wallet signature, or the ML-DSA-65 key and signature over
    // `${PROFILE_DOMAIN}\n${message}` with the key's keccak-256 matching the launch's PQCommit
    return r ? { ...JSON.parse(r.json), signer: getAddress(r.signer), ts: r.ts, signature: r.sig || null, message: r.msg || null, signedWith: r.pqsig ? "ml-dsa-65" : "wallet",
      ...(r.pqsig ? { pq: { domain: PROFILE_DOMAIN, publicKey: r.pqpub, signature: r.pqsig } } : {}), pqCommit } : [404, { error: "no profile", pqCommit }];
  }
  if (p === "/profile" && req.method === "POST") {
    if (limited(clientIp(req), "prof", 10, 60_000)) return [429, { error: "slow down" }];
    const b = await body(req);
    const pq = b.pq && typeof b.pq === "object" && typeof b.pq.publicKey === "string" && typeof b.pq.signature === "string" ? b.pq : null;
    if (!isAddr(b.token) || (!pq && typeof b.signature !== "string") || !Number.isFinite(b.ts)) return [400, { error: "bad request" }];
    if (pq && (pq.publicKey.length > 4000 || pq.signature.length > 6000)) return [400, { error: "bad request" }];
    const c = db.prepare("SELECT * FROM coins WHERE addr=?").get(lc(b.token));
    if (!c) return [404, { error: "not a Latch coin" }];
    if (Math.abs(Date.now() / 1000 - b.ts) > 600) return [400, { error: "signature too old" }];
    const prior = db.prepare("SELECT ts, pqsig FROM profiles WHERE token=?").get(lc(b.token));
    if (prior && b.ts <= prior.ts) return [400, { error: "an older edit than the one saved" }];
    const prof = cleanProfile(b.profile || {});
    const msg = profileMessage(b.token, prof, b.ts);
    if (pq) {
      // signed with the ML-DSA-65 key named at launch: no wallet signature needed
      const commit = await commits.of(c).catch(() => null);
      if (!commit) return [403, { error: "this coin's launch named no post-quantum key" }];
      const why = checkProfileSig(commit, pq.publicKey, pq.signature, msg);
      if (why) return [403, { error: why }];
      db.prepare("INSERT INTO profiles(token,json,signer,ts,sig,msg,pqpub,pqsig) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(token) DO UPDATE SET json=excluded.json, signer=excluded.signer, ts=excluded.ts, sig=excluded.sig, msg=excluded.msg, pqpub=excluded.pqpub, pqsig=excluded.pqsig").run(lc(b.token), JSON.stringify(prof), c.creator, b.ts, null, msg, pq.publicKey, pq.signature);
      return { ok: true, profile: { ...prof, signedWith: "ml-dsa-65" } };
    }
    // once a profile was signed with the launch key, a wallet signature alone can't change it
    if (prior?.pqsig) return [403, { error: "this profile is locked to the post-quantum key named at launch; sign the edit with it" }];
    const ok = await pub.verifyMessage({ address: getAddress(c.creator), message: msg, signature: b.signature }).catch(() => false);
    if (!ok) return [403, { error: "only the coin's creator can edit its profile" }];
    db.prepare("INSERT INTO profiles(token,json,signer,ts,sig,msg,pqpub,pqsig) VALUES(?,?,?,?,?,?,NULL,NULL) ON CONFLICT(token) DO UPDATE SET json=excluded.json, signer=excluded.signer, ts=excluded.ts, sig=excluded.sig, msg=excluded.msg, pqpub=NULL, pqsig=NULL").run(lc(b.token), JSON.stringify(prof), c.creator, b.ts, b.signature, msg);
    return { ok: true, profile: { ...prof, signedWith: "wallet" } };
  }
  return [404, { error: "not found" }];
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const origin = req.headers.origin || "";
  const h = { "content-type": "application/json", "cache-control": req.method === "GET" && !url.pathname.startsWith("/api/alerts/") ? "public, max-age=5" : "no-store", "x-content-type-options": "nosniff" };
  if (ORIGINS.test(origin)) Object.assign(h, { "access-control-allow-origin": origin, "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type", vary: "origin" });
  if (req.method === "OPTIONS") { res.writeHead(204, h); return res.end(); }
  try {
    let out = await route(req, url), code = 200;
    if (Array.isArray(out) && typeof out[0] === "number") [code, out] = out;
    if (out && typeof out.raw === "string") { res.writeHead(code, { ...h, "content-type": out.type }); return res.end(out.raw); }
    res.writeHead(code, h);
    res.end(JSON.stringify(out, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
  } catch (e) {
    res.writeHead(500, h);
    res.end(JSON.stringify({ error: "server error" }));
    console.error(req.url, e.message);
  }
}).listen(PORT, "127.0.0.1", () => console.log(`LatchScan API on 127.0.0.1:${PORT} · ${RPC}`));

await sync();
setInterval(sync, 4000);
if (vaults) { await vaults.sync(); setInterval(vaults.sync, 4000); }
if (vaults2) { await vaults2.sync(); setInterval(vaults2.sync, 4000); }
