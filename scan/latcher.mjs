// Latchers: one AI agent per Latch coin. This service is the part that runs on a server: for every coin on the v4,
// v5 and v6 launchers it watches the chain, writes signed reports, and runs the coin's routines from the coin's own
// gas wallet (v5 and v6 coins; Latch's runner keeps doing v4's). The part that explains a coin runs in the visitor's
// browser (app/js/latcher.js). PLAN-LATCHERS.md has the design.
//
// A Latcher holds none of its coin's value. Its routines (rolls, holder payouts, stage moves, buy-and-burns, and on
// Hub v2: connecting the coin, hourly price snapshots, buybacks, ending finished locks, alliance runs) are calls
// anyone can make; it pays their gas from a wallet only it uses, and rolls, payouts and burns tip that wallet 0.5% of what
// they move (in HYPE: for a coin paired with the new LATCH, which only vaults hold, it runs them through the v6 zap,
// which sells the LATCH tip for HYPE). Reports
// are signed with Ed25519 and ML-DSA-65 under the domain latchedpad/latcher/v1, with the coin's address in the signed
// body, so anyone can check them against release/latcher-pubkeys.json:
//   node release/release.mjs verify-doc <report.json> release/latcher-pubkeys.json
//
//   node latcher.mjs keys <dir>        make the Latcher keys (three fresh random seeds; refuses to overwrite); prints
//                                       the report public keys for release/latcher-pubkeys.json
//   node latcher.mjs pubkeys           print the report public keys (from LATCHER_KEYS)
//   node latcher.mjs gas <coin>        print the coin's Latcher gas wallet
//   node latcher.mjs --once [--dry]    one pass (--dry sends nothing and signs nothing new)
//   node latcher.mjs                   run forever (the latch-latchers service)
// Env: RPC, LATCHER_KEYS (key dir), OUT (reports and status, served by LatchScan at /api/latcher/<coin>), V4, V5, V6
//      (launchers), HUB (default: Latch's first Hub), HUB2 (Hub v2; its routines run only when set), POLL_MS (60000), PUSH_BPS (500), BIG_BPS (100), DAILY_GAS_HYPE (0.01,
//      per coin), RESERVE_HYPE (0.0005), MIN_ROLL_HYPE (0.0005), START_BLOCKS (2000: how far back a new coin's watch starts)
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createPublicClient, createWalletClient, http, parseAbi, parseAbiItem, parseEther, formatEther, getAddress, keccak256, concat, toBytes, zeroAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { V4_PAD_ABI } from "./abi/v4-abi.js";
import { V5_PAD_ABI } from "./abi/v5-abi.js";
import { V6_PAD_ABI, V6_ZAP_ABI } from "./abi/v6-abi.js";
import { HUB_ABI } from "./abi/hub-abi.js";
import { HUB2_ABI, LOCKS2_ABI, ALLIANCES2_ABI } from "./abi/hub2-abi.js";

export const DOMAIN = "latchedpad/latcher/v1";
const env = process.env;
const RPC = env.RPC || "https://rpc.elysium.kinetiq.xyz";
const KEYS = env.LATCHER_KEYS || "/srv/latch-latcher-keys";
const OUT = env.OUT || "/srv/latch-latcher/out";
const HUB = env.HUB || "0x96ae84bF9f559260C11B6d00Fd1B85DC1c63C76b";
const HUB2 = env.HUB2 ? getAddress(env.HUB2) : null;
const RETRY_CONNECT_MS = 24 * 3600_000;
const WHYPE = (env.WHYPE || "0xbA876237B0F021A6c6D852d6c26E107997cC5E81").toLowerCase();
const POLL_MS = Number(env.POLL_MS || 60_000);
const PUSH_BPS = BigInt(env.PUSH_BPS || 500);
const BIG_BPS = BigInt(env.BIG_BPS || 100);
const DAILY_GAS = parseEther(env.DAILY_GAS_HYPE || "0.01");
const RESERVE = parseEther(env.RESERVE_HYPE || "0.0005");
const MIN_ROLL = parseEther(env.MIN_ROLL_HYPE || "0.0005");
const START_BLOCKS = BigInt(env.START_BLOCKS || 2000);
const OTHER_ROLL_MS = 4 * 3600_000;
const GAS_FIRST_ROLL = 7_000_000n, GAS_ROLL = 3_500_000n; // the pad needs 1M gas left before its Uniswap step
const DEAD = "0x000000000000000000000000000000000000dead";
const MAX_REPORTS = 50;
const [cmd, arg] = process.argv.slice(2);
const DRY = process.argv.includes("--dry"), ONCE = process.argv.includes("--once");

const enc = new TextEncoder();
const hex = (b) => Buffer.from(b).toString("hex"), unhex = (h) => new Uint8Array(Buffer.from(h, "hex"));
const b64 = (b) => Buffer.from(b).toString("base64");
// canonical JSON, the same as release/release.mjs and app/js/preflight.js (sorted keys, no spaces)
export const canon = (v) => Array.isArray(v) ? `[${v.map(canon).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}` : JSON.stringify(v);
const lc = (a) => String(a).toLowerCase();
const log = (...a) => console.log(new Date().toISOString(), ...a);

// ── keys ────────────────────────────────────────────────────────────────────
const seed = (f) => unhex(fs.readFileSync(path.join(KEYS, f), "utf8").trim());
function reportKeys() {
  const ed = seed("ed25519.seed"), pq = ml_dsa65.keygen(seed("mldsa65.seed"));
  return { ed, pq, pub: { domain: DOMAIN, ed25519: hex(ed25519.getPublicKey(ed)), mldsa65: b64(pq.publicKey) } };
}
// A coin's gas key: keccak256(gas seed ‖ "latchedpad/latcher/gas" ‖ coin). One seed backs up every Latcher's wallet,
// and each coin's wallet address can be shown without the seed being anywhere but here.
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
function gasAccount(coin) {
  const k = keccak256(concat([seed("gas.seed"), toBytes("latchedpad/latcher/gas"), toBytes(getAddress(coin))]));
  if (BigInt(k) === 0n || BigInt(k) >= N) throw new Error("gas key out of range"); // never happens in practice
  return privateKeyToAccount(k);
}

if (cmd === "keys") {
  const dir = arg || KEYS;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const f of ["ed25519.seed", "mldsa65.seed", "gas.seed"]) {
    const p = path.join(dir, f);
    if (fs.existsSync(p)) throw new Error(`${p} exists; refusing to overwrite a Latcher key`);
    fs.writeFileSync(p, hex(crypto.getRandomValues(new Uint8Array(32))) + "\n", { mode: 0o600 });
  }
  const ed = unhex(fs.readFileSync(path.join(dir, "ed25519.seed"), "utf8").trim()), pq = ml_dsa65.keygen(unhex(fs.readFileSync(path.join(dir, "mldsa65.seed"), "utf8").trim()));
  console.log(JSON.stringify({ domain: DOMAIN, ed25519: hex(ed25519.getPublicKey(ed)), mldsa65: b64(pq.publicKey) }, null, 1));
  process.exit(0);
}
if (cmd === "pubkeys") { console.log(JSON.stringify(reportKeys().pub, null, 1)); process.exit(0); }
if (cmd === "gas") { console.log(gasAccount(arg).address); process.exit(0); }

// ── chain ───────────────────────────────────────────────────────────────────
const chain = { id: Number(env.CHAIN_ID || 99901), name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } }, contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } } };
const pub = createPublicClient({ chain, ...(chain.id === 99901 ? { batch: { multicall: { wait: 10 } } } : {}), transport: http(RPC, { retryCount: 4, retryDelay: 800, timeout: 60_000 }) });
const ERC20 = parseAbi(["function symbol() view returns (string)", "function totalSupply() view returns (uint256)"]);
const POOL = parseAbi(["function token0() view returns (address)", "function observe(uint32[]) view returns (int56[], uint160[])"]);
const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const SNAPSHOT = HUB_ABI.find((x) => x.type === "event" && x.name === "Snapshot");
const LOCKED2 = LOCKS2_ABI.find((x) => x.type === "event" && x.name === "Locked");
const VAULT_EVENTS = [
  parseAbiItem("event Requested(uint256 indexed id, uint8 kind, bytes32 actionHash, uint64 readyAt, bool pq, bytes payload)"),
  parseAbiItem("event Frozen(bytes32 indexed hash, address indexed payee, uint256 indexed claim, uint256 amount)"),
  parseAbiItem("event Rotated(uint8 alg, bytes16 I, bytes32 root)"),
  parseAbiItem("event HotSet(uint8 alg, bytes16 I, bytes32 root, uint128 dailyHype, uint16 sellBps)"),
  parseAbiItem("event Locked()"),
  parseAbiItem("event Sealed()"),
];
// vault v2 actions worth a report when queued: the ones that move value out or trade, and key changes
const KIND_WORDS = { 0: "send HYPE", 1: "send tokens", 2: "send an NFT", 3: "exit (send everything)", 4: "withdraw a lock", 6: "borrow against a lock", 8: "lend", 9: "withdraw a loan deposit", 11: "launch a coin", 19: "buy on a curve", 20: "sell on a curve", 21: "swap on Uniswap", 22: "rotate its signing key", 23: "set a hot key" };

const PADS = [
  ...(env.V4 ? [{ address: getAddress(env.V4), v: 4, abi: V4_PAD_ABI, routines: false }] : []),
  ...(env.V5 ? [{ address: getAddress(env.V5), v: 5, abi: V5_PAD_ABI, routines: true }] : []),
  ...(env.V6 ? [{ address: getAddress(env.V6), v: 6, abi: V6_PAD_ABI, routines: true }] : []),
];
const R = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });

// ── state and output ────────────────────────────────────────────────────────
fs.mkdirSync(OUT, { recursive: true });
const STATE_F = path.join(OUT, "state.json");
const state = fs.existsSync(STATE_F) ? JSON.parse(fs.readFileSync(STATE_F, "utf8")) : { coins: {} };
const saveState = () => { if (DRY) return; fs.writeFileSync(STATE_F + ".tmp", JSON.stringify(state)); fs.renameSync(STATE_F + ".tmp", STATE_F); };
const fileOf = (coin) => path.join(OUT, `${lc(coin)}.json`);
function readOut(coin) { try { return JSON.parse(fs.readFileSync(fileOf(coin), "utf8")); } catch { return { status: {}, reports: [] }; } }
function writeOut(coin, o) { const f = fileOf(coin); fs.writeFileSync(f + ".tmp", JSON.stringify(o)); fs.renameSync(f + ".tmp", f); }

let KP = null;
export function signReport(body, keys) {
  const m = enc.encode(`${DOMAIN}\n${canon(body)}`);
  return { ...body, signatures: { domain: DOMAIN, ed25519: b64(ed25519.sign(m, keys.ed)), mldsa65: b64(ml_dsa65.sign(m, keys.pq.secretKey)) } };
}
/** Adds a signed report to the coin's file (newest first, the last MAX_REPORTS kept). */
function report(c, block, type, title, detail, tx = null) {
  const body = { kind: "latchedpad-latcher-report", v: 1, chainId: chain.id, coin: getAddress(c.address), symbol: c.symbol, block: Number(block), at: new Date().toISOString().slice(0, 19) + "Z", type, title, detail, ...(tx ? { tx } : {}) };
  log(`${c.symbol}: ${title}`);
  if (DRY) return;
  const o = readOut(c.address);
  o.reports = [signReport(body, KP), ...(o.reports || [])].slice(0, MAX_REPORTS);
  writeOut(c.address, o);
}

// ── routines ────────────────────────────────────────────────────────────────
const wallets = new Map();
function walletOf(coin) {
  if (!wallets.has(lc(coin))) { const account = gasAccount(coin); wallets.set(lc(coin), { account, client: createWalletClient({ account, chain, transport: http(RPC, { retryCount: 2, timeout: 60_000 }) }) }); }
  return wallets.get(lc(coin));
}
const today = () => new Date().toISOString().slice(0, 10);
/** Simulates, then sends from the coin's gas wallet within its daily budget. Returns "sent", "skipped" or "failed".
 *  `pd` is the contract called ({ address, abi }); its one argument is the coin unless `args` says otherwise. */
async function act(c, st, what, pd, fn, gas, args = [c.address], key = pd.hub2 ? `hub2.${fn}` : fn) {
  const w = walletOf(c.address);
  if (st.gasDay !== today()) { st.gasDay = today(); st.gasSpent = "0"; }
  const price = await pub.getGasPrice();
  const worst = gas * price;
  const bal = await pub.getBalance({ address: w.account.address });
  if (bal < worst + RESERVE) {
    if (st.lowGasDay !== today()) { st.lowGasDay = today(); report(c, st.block, "gas", "The Latcher's gas wallet is low", `${what} needs up to ${formatEther(worst)} HYPE of gas and the wallet holds ${formatEther(bal)}. Anyone can top it up: ${w.account.address}.`); }
    return "skipped";
  }
  if (BigInt(st.gasSpent) + worst > DAILY_GAS) return "skipped";
  if (DRY) { log(`${c.symbol}: would ${what}`); return "skipped"; }
  try {
    const { request } = await pub.simulateContract({ account: w.account, address: pd.address, abi: pd.abi, functionName: fn, args, gas });
    const hash = await w.client.writeContract({ ...request, gas, gasPrice: price });
    const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    st.gasSpent = String(BigInt(st.gasSpent) + r.gasUsed * (r.effectiveGasPrice || price));
    st.routines[key] = { at: Math.floor(Date.now() / 1000), tx: hash, ok: r.status === "success" };
    log(`${c.symbol}: ${what} · ${r.status} · ${hash}`);
    if (r.status !== "success") report(c, r.blockNumber, "routine", `A routine failed: ${what}`, "The transaction reverted. The Latcher tries again on its next pass.", hash);
    return r.status === "success" ? "sent" : "failed";
  } catch (e) {
    log(`${c.symbol}: ${what} not sent: ${e.shortMessage || e.message}`);
    return "failed";
  }
}
// A coin paired with the new LATCH tips its keeper in new LATCH, which only vaults can hold: the v6 zap's keep() runs
// the same routine and pays the tip as HYPE, so the gas wallet (a plain wallet) goes through it.
// The pad's new LATCH is set once LATCH moves (after the deploy), so only a set answer is kept; a zero or a failed read is
// asked again on the next pass.
const zaps = new Map();
async function zapFor(pd, quote) {
  if (pd.v !== 6) return null;
  if (!zaps.has(pd.address)) {
    const got = await Promise.all([R(pd.address, pd.abi, "latchV6"), R(pd.address, pd.abi, "zap")]).catch(() => null);
    if (!got || got[0] === zeroAddress) return null;
    zaps.set(pd.address, got);
  }
  const [latch, zap] = zaps.get(pd.address);
  return lc(latch) === lc(quote) ? { address: getAddress(zap), abi: V6_ZAP_ABI } : null;
}
const JOB = { roll: 0, buyBurn: 1, payout: 2 };
async function routines(c, pd, st) {
  const cv = await R(pd.address, pd.abi, "curve", [c.address]);
  const zap = await zapFor(pd, cv.quote);
  const run = (what, fn, gas) => (zap ? act(c, st, what, zap, "keep", gas + 600_000n, [c.address, JOB[fn]], fn) : act(c, st, what, pd, fn, gas));
  // a stage move once the next mark has held for the hold time (trades do this too; this covers a quiet coin)
  const chainNow = (await pub.getBlock()).timestamp;
  if (cv.crossedAt > 0n && chainNow >= cv.crossedAt + (await R(pd.address, pd.abi, "STAGE_HOLD").catch(() => 600n)))
    await act(c, st, `move up to stage ${Number(cv.stage) + 2}`, pd, "advanceStage", 300_000n);
  const q = lc(cv.quote);
  const [pot, due] = await R(pd.address, pd.abi, "payoutQuote", [c.address]);
  if (due && pot > 0n && (q !== WHYPE || pot >= MIN_ROLL))
    await run(`pay out holder rewards (${formatEther(pot)})`, "payout", 2_500_000n);
  const [amount, ready] = await R(pd.address, pd.abi, "rollQuote", [c.address]);
  const rolledAgo = Date.now() - (st.rolledAt || 0);
  if (ready && amount > 0n && (q === WHYPE ? amount >= MIN_ROLL : rolledAgo >= OTHER_ROLL_MS))
    if ((await run(`roll the Snowball (${formatEther(amount)})`, "roll", cv.positionId === 0n ? GAS_FIRST_ROLL : GAS_ROLL)) === "sent") st.rolledAt = Date.now();
  const [burn, burnReady] = await R(pd.address, pd.abi, "burnQuote", [c.address]);
  if (burnReady && burn > 0n && (q === WHYPE ? burn >= MIN_ROLL : Date.now() - (st.burnedAt || 0) >= OTHER_ROLL_MS))
    if ((await run(`buy back and burn (${formatEther(burn)})`, "buyBurn", 600_000n)) === "sent") st.burnedAt = Date.now();
}

// Hub v2: connect the coin (with its own launch pool, or its curve if only vaults can hold it), take the hourly price
// snapshot, run the buyback when it's ready, end finished locks, and run the coin's alliance when it's due.
// Only v6 coins: v4 and v5 coins exempt the first Hub's contracts, not Hub v2's, and stay on the first Hub.
let H2 = null; // { hub, locks, alliances } as { address, abi }
const EXEMPT_ABI = [parseAbiItem("function exempt(address) view returns (bool)")];
async function hub2(c, st) {
  if (!H2 || c.pd.v !== 6) return;
  const h = (st.hub2 ||= { locks: {} });
  if (!(await R(H2.hub.address, HUB2_ABI, "isImported", [c.address]))) {
    if (Date.now() - (h.triedConnect || 0) < RETRY_CONNECT_MS) return;
    h.triedConnect = Date.now();
    if (!(await R(c.address, EXEMPT_ABI, "exempt", [H2.hub.address]).catch(() => false))) return;
    if ((await act(c, st, "connect it to Hub v2", H2.hub, "connect", 2_500_000n)) === "sent") {
      const k = Number((await R(H2.hub.address, HUB2_ABI, "coin", [c.address])).kind);
      report(c, st.block, "hub", "Connected to Hub v2", k === 3 ? "With its curve: the coin can only be held by vaults, so Hub v2 reads its price and buys it back on the curve." : "With its own launch pool. Hub v2 records the pool's 30-minute average price every hour.");
    }
    return;
  }
  const hc = await R(H2.hub.address, HUB2_ABI, "coin", [c.address]);
  const chainNow = (await pub.getBlock()).timestamp;
  if (chainNow >= hc.lastSnap + 3600n && (await R(H2.hub.address, HUB2_ABI, "snapPrice", [c.address])) > 0n)
    await act(c, st, "take Hub v2's hourly price snapshot", H2.hub, "poke", 400_000n);
  const [amt, ready] = await R(H2.hub.address, HUB2_ABI, "buyQuote", [c.address]);
  if (ready && amt >= MIN_ROLL) await act(c, st, `run the Hub v2 buyback (${formatEther(amt)})`, H2.hub, "buyback", 1_500_000n);
  for (const [id, end] of Object.entries(h.locks)) {
    if (chainNow < BigInt(end)) continue;
    const l = await R(H2.locks.address, LOCKS2_ABI, "lockInfo", [BigInt(id)]);
    if (l.token === zeroAddress || l.expired) { delete h.locks[id]; continue; }
    if ((await act(c, st, `end finished lock #${id}`, H2.locks, "expire", 200_000n, [BigInt(id)])) === "sent") delete h.locks[id];
  }
  const aid = await R(H2.alliances.address, ALLIANCES2_ABI, "activeOf", [c.address]);
  if (aid > 0n) {
    const [ra, rr] = await R(H2.alliances.address, ALLIANCES2_ABI, "runQuote", [aid]);
    const members = (await R(H2.alliances.address, ALLIANCES2_ABI, "alliance", [aid])).members;
    if (rr && ra > 0n) await act(c, st, `run alliance #${aid}`, H2.alliances, "run", 1_600_000n * BigInt(members.length) + 400_000n, [aid]);
  }
}

// ── watching ────────────────────────────────────────────────────────────────
const pct = (bps) => `${(Number(bps) / 100).toFixed(2)}%`;
const shortA = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
/** HYPE per coin from a Uniswap v3 tick, both sides 18 decimals. */
const tickPrice = (tick, coinIs0) => (coinIs0 ? Math.pow(1.0001, tick) : Math.pow(1.0001, -tick));

async function watch(c, pd, st, from, to) {
  // stage changes
  const cv = await R(pd.address, pd.abi, "curve", [c.address]);
  const stage = Number(cv.stage);
  if (st.stage != null && stage !== st.stage) {
    const s = (await R(pd.address, pd.abi, "stagesOf", [c.address]))[stage];
    report(c, to, "stage", `Moved to stage ${stage + 1}`, s ? `The fee is now ${pct(s.feeBps)}: creator ${pct(s.creatorBps)}, holders ${pct(s.rewardsBps)}, burns ${pct(s.burnBps)}, the rest to the Snowball.` : "");
  }
  st.stage = stage;
  // large moves: one transfer of at least BIG_BPS of the supply, between wallets other than Latch's own contracts
  const supply = await R(c.address, ERC20, "totalSupply");
  const skip = new Set([lc(pd.address), lc(c.pool || zeroAddress), DEAD, zeroAddress]);
  for (const l of c.transfers || []) {
    if (l.args.value * 10_000n < supply * BIG_BPS || skip.has(lc(l.args.from)) && skip.has(lc(l.args.to))) continue;
    const share = Number((l.args.value * 10_000n) / supply) / 100;
    const what = skip.has(lc(l.args.from)) ? `${shortA(l.args.to)} received ${share}% of the supply` : skip.has(lc(l.args.to)) ? `${shortA(l.args.from)} sold or sent ${share}% of the supply` : `${shortA(l.args.from)} sent ${share}% of the supply to ${shortA(l.args.to)}`;
    report(c, l.blockNumber, "move", "A large move", what, l.transactionHash);
  }
  // the coin's vault v2 payees: queued value-moving actions, freezes, key changes
  for (const l of c.vaultLogs || []) {
    const n = l.eventName, v = shortA(l.address);
    if (n === "Requested" && KIND_WORDS[Number(l.args.kind)]) report(c, l.blockNumber, "vault", `Payee vault ${v} queued: ${KIND_WORDS[Number(l.args.kind)]}`, `Request #${l.args.id} can run from ${new Date(Number(l.args.readyAt) * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC unless it is cancelled or the vault is frozen.`, l.transactionHash);
    if (n === "Frozen") report(c, l.blockNumber, "vault", `Payee vault ${v} was frozen`, "Someone holding one of its freeze secrets froze it: every queued request is void.", l.transactionHash);
    if (n === "Rotated") report(c, l.blockNumber, "vault", `Payee vault ${v} changed its signing key`, "The cold key was rotated.", l.transactionHash);
    if (n === "HotSet") report(c, l.blockNumber, "vault", `Payee vault ${v} set a hot key`, `It may trade up to ${formatEther(l.args.dailyHype)} HYPE a day and sell up to ${pct(l.args.sellBps)} of a holding.`, l.transactionHash);
    if (n === "Locked" || n === "Sealed") report(c, l.blockNumber, "vault", `Payee vault ${v} ${n === "Locked" ? "moved to LOCKED" : "was sealed"}`, "", l.transactionHash);
  }
  // Hub price snapshots pushed away from the pool's 30-minute average (review 25)
  for (const l of c.snapLogs || []) {
    try {
      const hc = await R(HUB, HUB_ABI, "coin", [c.address]);
      if (Number(hc.kind) !== 1) break; // Montra's pool keeps no price history
      const [ticks] = await pub.readContract({ address: hc.pool, abi: POOL, functionName: "observe", args: [[1800, 0]], blockNumber: l.blockNumber });
      const avgTick = Number(ticks[1] - ticks[0]) / 1800;
      const coinIs0 = lc(await R(hc.pool, POOL, "token0")) === lc(c.address);
      const twap = tickPrice(avgTick, coinIs0), snap = Number(l.args.priceE18) / 1e18;
      if (twap > 0 && Math.abs(snap - twap) / twap * 10_000 > Number(PUSH_BPS))
        report(c, l.blockNumber, "price", "A first-Hub price snapshot is far from the 30-minute average", `The snapshot recorded ${snap.toPrecision(4)} HYPE per coin; the pool's 30-minute average was ${twap.toPrecision(4)}. The first Hub's lender pool is phased out and not offered on latchedpad.com; Hub v2 records the average itself and has no lender pool.`, l.transactionHash);
    } catch { /* the pool keeps too little history for a 30-minute average: nothing to compare */ }
  }
}

// ── one pass ────────────────────────────────────────────────────────────────
async function coinsOf(pd) {
  const n = await R(pd.address, pd.abi, "tokenCount");
  const out = [];
  for (let i = 0n; i < n; i += 200n) out.push(...(await R(pd.address, pd.abi, "tokensPage", [i, n - i > 200n ? 200n : n - i])));
  return out;
}
async function pass() {
  const head = await pub.getBlockNumber();
  const coins = [];
  for (const pd of PADS) for (const a of await coinsOf(pd)) coins.push({ address: getAddress(a), pd });
  if (!coins.length) return;
  for (const c of coins) {
    const st = (state.coins[lc(c.address)] ||= { block: Number(head - START_BLOCKS > 0n ? head - START_BLOCKS : 0n), routines: {}, gasSpent: "0" });
    c.symbol = st.symbol ||= await R(c.address, ERC20, "symbol").catch(() => "?");
    c.pool = st.pool ||= (await R(c.address, parseAbi(["function venues() view returns (address[])"]), "venues").catch(() => [zeroAddress, zeroAddress]))[1];
    if (!st.payees) st.payees = (await R(c.pd.address, c.pd.abi, "payeesOf", [c.address]).catch(() => [])).map((p) => p.to);
  }
  // logs in chunks, for every coin at once
  const from = BigInt(Math.min(...coins.map((c) => state.coins[lc(c.address)].block))) + 1n;
  for (let b = from; b <= head; b += 2000n) {
    const to = b + 1999n > head ? head : b + 1999n;
    const [tr, sn, vl, lk] = await Promise.all([
      pub.getLogs({ address: coins.map((c) => c.address), event: TRANSFER, fromBlock: b, toBlock: to }),
      pub.getLogs({ address: HUB, event: SNAPSHOT, fromBlock: b, toBlock: to }),
      (() => { const ps = [...new Set(coins.flatMap((c) => state.coins[lc(c.address)].payees))]; return ps.length ? pub.getLogs({ address: ps, events: VAULT_EVENTS, fromBlock: b, toBlock: to }) : []; })(),
      H2 ? pub.getLogs({ address: H2.locks.address, event: LOCKED2, fromBlock: b, toBlock: to }) : [],
    ]);
    for (const c of coins) {
      const st = state.coins[lc(c.address)];
      if (BigInt(st.block) >= to) continue;
      const fresh = (l) => l.blockNumber > BigInt(st.block);
      c.transfers = tr.filter((l) => lc(l.address) === lc(c.address) && fresh(l));
      c.snapLogs = sn.filter((l) => lc(l.args.token) === lc(c.address) && fresh(l));
      c.vaultLogs = vl.filter((l) => st.payees.some((p) => lc(p) === lc(l.address)) && fresh(l));
      for (const l of lk) if (lc(l.args.token) === lc(c.address) && fresh(l)) ((st.hub2 ||= { locks: {} }).locks[String(l.args.id)] = String(l.args.end));
      try { await watch(c, c.pd, st, b, to); st.block = Number(to); } catch (e) { log(`${c.symbol}: watch stopped at ${st.block}: ${e.shortMessage || e.message}`); }
    }
    saveState();
  }
  for (const c of coins) {
    const st = state.coins[lc(c.address)];
    if (c.pd.routines) await routines(c, c.pd, st).catch((e) => log(`${c.symbol}: routines: ${e.shortMessage || e.message}`));
    if (c.pd.routines) await hub2(c, st).catch((e) => log(`${c.symbol}: hub v2: ${e.shortMessage || e.message}`));
    const w = gasAccount(c.address).address;
    const o = readOut(c.address);
    o.status = {
      coin: c.address, symbol: c.symbol, launcher: `v${c.pd.v}`, gasWallet: w, gasBalance: formatEther(await pub.getBalance({ address: w })),
      runsRoutines: c.pd.routines, routines: st.routines, watchedTo: st.block, updated: Math.floor(Date.now() / 1000),
    };
    if (!DRY) writeOut(c.address, o);
    saveState();
  }
  if (!DRY) fs.writeFileSync(path.join(OUT, "index.json"), JSON.stringify(coins.map((c) => ({ coin: c.address, symbol: c.symbol, launcher: `v${c.pd.v}` }))));
}

KP = reportKeys();
if (HUB2) {
  const [locks, alliances] = await Promise.all([R(HUB2, HUB2_ABI, "locks"), R(HUB2, HUB2_ABI, "alliances")]);
  H2 = { hub: { address: HUB2, abi: HUB2_ABI, hub2: true }, locks: { address: getAddress(locks), abi: LOCKS2_ABI, hub2: true }, alliances: { address: getAddress(alliances), abi: ALLIANCES2_ABI, hub2: true } };
}
if (!PADS.length) { console.error("no launchers: set V4, V5 and/or V6"); process.exit(1); }
log(`Latchers: ${PADS.map((p) => `v${p.v} ${p.address}`).join(", ")}${H2 ? ` · Hub v2 ${HUB2}` : ""} · reports signed by ${KP.pub.ed25519.slice(0, 16)}… · ${DRY ? "dry run" : "live"}`);
do {
  try { await pass(); } catch (e) { log(`pass failed: ${e.shortMessage || e.message}`); }
  if (!ONCE) await new Promise((r) => setTimeout(r, POLL_MS));
} while (!ONCE);
