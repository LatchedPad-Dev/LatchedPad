// Everything that touches Elysium: wallet, launch, trading, reading coins.
import { createPublicClient, createWalletClient, http, fallback, custom, parseEther, formatEther, formatUnits, getAddress, decodeEventLog, BaseError, ContractFunctionRevertedError, UserRejectedRequestError, toHex, zeroAddress } from "viem";
import { PAD_ABI, TOKEN_ABI, SNOW_PAD_ABI, PAIR_PAD_ABI, PAIR_TOKEN_ABI } from "./abi.js";
import { V3_PAD_ABI, V3_ZAP_ABI, V3_TOKEN_ABI, RULE_NAMES } from "./v3-abi.js";
import { V4_PAD_ABI, V4_TOKEN_ABI, V4_DROP_ABI } from "./v4-abi.js";
import { V5_PAD_ABI, V5_DROP_ABI } from "./v5-abi.js";
import { V6_PAD_ABI, V6_DROP_ABI, V6_TOKEN_ABI, V6_ZAP_ABI, VAULT2_FACTORY_ABI } from "./v6-abi.js";
import { CHAIN, PAD_ADDRESS, FROM_BLOCK, IMPL, EXPECT, TEST, SNOW_PAD, PAIR_PAD, V3_PAD, V3_ZAP, V3_EARLIER, V4_PAD, V4_ZAP, V4_DROP, V4_BLOCK, V5_PAD, V5_ZAP, V5_DROP, V5_BLOCK, V6_PAD, V6_ZAP, V6_DROP, V6_BLOCK, WHYPE_ADDR, LATCH_ADDR, RPC, PUBLIC_RPC, ADD_RPC } from "./config.js";

export { parseEther, formatEther, formatUnits, getAddress, zeroAddress };
// Elysium's public RPC rate-limits JSON-RPC batches, so parallel reads are folded into one Multicall3
// eth_call instead, with retries for a busy moment.
// Latch's /rpc route falls back to the public RPC if it can't answer, so the site keeps working (PLAN-PRIVACY P1)
export const transport = RPC.kind === "latch"
  ? fallback([http(RPC.url, { retryCount: 2, retryDelay: 400 }), http(PUBLIC_RPC, { retryCount: 4, retryDelay: 400 })])
  : http(CHAIN.rpcUrls.default.http[0], { retryCount: 4, retryDelay: 400 });
export const pub = createPublicClient({ chain: CHAIN, batch: { multicall: { wait: 16 } }, transport });
export const FLAGS = { MAX_TX: 1, WALLET_CAP: 2, OPEN_AT: 4, HOURS: 8, WEEKDAYS: 16, LOCKUP: 32, LOTS: 64 };
export const RULES = [
  { flag: 1, key: "max", name: "Max per transfer", short: "max" },
  { flag: 2, key: "cap", name: "Wallet cap", short: "cap" },
  { flag: 4, key: "open", name: "Opens at", short: "open" },
  { flag: 8, key: "hours", name: "Trading hours", short: "hrs" },
  { flag: 16, key: "days", name: "Trading days", short: "days" },
  { flag: 32, key: "lock", name: "Lock-up", short: "lock" },
  { flag: 64, key: "lots", name: "Whole lots", short: "lot" },
];
export const REFUSALS = {
  OverMaxTx: "it's larger than this coin's max per transfer",
  OverWalletCap: "the receiving wallet would go over this coin's wallet cap",
  NotOpenYet: "this coin hasn't opened yet",
  OutsideHours: "this coin is outside its trading hours",
  ClosedToday: "this coin doesn't trade today",
  LockedUp: "holders are still locked up",
  NotWholeLot: "the amount isn't a whole number of lots",
  RuleRefused: "one of this coin's rules refuses it right now (see its rules below)",
  BadRules: "a coin can have at most six rules from the library, each once",
  BadParams: "one of the rules' settings is out of range",
  BadClaims: "those rules don't fit together",
  BadAmount: "that amount or setting isn't allowed",
  Slippage: "the price moved; try again",
  UnknownToken: "that isn't a Latch coin",
  PayFailed: "your wallet can't receive HYPE directly; use a different receiving address",
  TooSoon: "this coin's pot runs at most once an hour, and never in the same second as a trade",
  NothingToBuyBack: "this coin's buyback pool is empty",
  NothingToRoll: "this coin's locked-pool pot is empty",
  NotPool: "that isn't this coin's pool",
  BadPair: "that can't be a pair: pick HYPE, LATCH, or a Latch coin without a wallet cap, lock-up or whole lots",
  BadSplit: "the fee must be 0.1% to 3%, and the shares can't add up to more than 100%",
  NothingToPay: "there's nothing to pay yet",
  NothingToSettle: "this half hour's rewards were already paid; the next payout opens when it ends",
  Expired: "it took too long to confirm; try again",
  ZeroAddress: "that receiving address is empty",
  BadText: "the name, symbol or link is too long or empty",
  // the Hub (Connect)
  NotImported: "that token isn't connected to the Hub yet",
  AlreadyImported: "that token is already connected",
  BadPool: "that isn't a HYPE pool for this token on Uniswap",
  NotSteward: "only this token's steward (its recorded creator) can do that",
  NotAllowed: "only this token's steward can do that",
  NothingToDo: "there's nothing to do yet",
  StillLocked: "this lock hasn't ended yet",
  InAuction: "this position is being auctioned",
  TooMuch: "that's more than this position can borrow from the floor right now",
  NotOwner: "that position isn't yours",
  NotListed: "that position isn't for sale",
  Healthy: "that loan is healthy, so it can't be liquidated",
  BadDuration: "a lock lasts 7 days to a year",
  BadMembers: "an alliance needs 2 to 5 different connected tokens",
  NotMember: "that token isn't in this alliance",
  AlreadyIn: "that token already signed or is already in an alliance",
  NotActive: "that alliance isn't active",
  NoCash: "the lender pool doesn't have that much free right now",
  OverCap: "this token has reached its share of the lender pool",
};
// wouldRefuse() returns the rule number that refuses (1..7); same order as RULES
export const CODE_TO_RULE = { 1: 0, 2: 1, 3: 2, 4: 3, 5: 4, 6: 5, 7: 6 };
export const ruleWords = ["over the max per transfer", "over the wallet cap", "not open yet", "outside trading hours", "closed today", "locked up", "not a whole lot"];

// Is Latch deployed? Checked once per page load: the pad's code must exist and report the expected
// implementation and settings. Until then every page shows pre-launch; after the deploy it goes live
// by itself, with no site update.
let DEPLOYED = false, detecting = null;
export function detect() {
  detecting ||= (async () => {
    try {
      const code = await pub.getCode({ address: PAD_ADDRESS });
      if (!code || code === "0x") return (DEPLOYED = false);
      const [impl, fee, share] = await Promise.all([
        pub.readContract({ address: PAD_ADDRESS, abi: PAD_ABI, functionName: "tokenImplementation" }),
        pub.readContract({ address: PAD_ADDRESS, abi: PAD_ABI, functionName: "feeBps" }),
        pub.readContract({ address: PAD_ADDRESS, abi: PAD_ABI, functionName: "maxCreatorShareBps" }),
      ]);
      const expectImpl = TEST ? impl : IMPL; // forks may deploy elsewhere; mainnet must match exactly
      return (DEPLOYED = impl.toLowerCase() === expectImpl.toLowerCase() && Number(fee) === EXPECT.feeBps && Number(share) === EXPECT.maxCreatorShareBps);
    } catch { return (DEPLOYED = false); }
  })();
  return detecting;
}
export const live = () => DEPLOYED;
export const padAddress = () => PAD_ADDRESS;
// The Snowball pad (v2 step 1) and the pair pad (v2 step 2) sit beside v1. New launches go to the newest one deployed.
let SNOW = false, PAIR = false, V3 = false, V4 = false, V5 = false, V6 = false, snowDetecting = null;
const hasCode = (a) => pub.getCode({ address: a }).then((c) => !!c && c !== "0x").catch(() => false);
export function detectSnowball() {
  snowDetecting ||= (async () => {
    [SNOW, PAIR, V3, V4, V5, V6] = await Promise.all([SNOW_PAD ? hasCode(SNOW_PAD) : false, PAIR_PAD ? hasCode(PAIR_PAD) : false, V3_PAD ? hasCode(V3_PAD) : false, V4_PAD ? hasCode(V4_PAD) : false, V5_PAD ? hasCode(V5_PAD) : false, V6_PAD ? hasCode(V6_PAD) : false]);
    return SNOW;
  })();
  return snowDetecting;
}
export const snowballLive = () => SNOW;
export const pairLive = () => PAIR;
const V1 = { address: PAD_ADDRESS, abi: PAD_ABI, snow: false };
const SB = SNOW_PAD ? { address: SNOW_PAD, abi: SNOW_PAD_ABI, snow: true } : null;
const PR = PAIR_PAD ? { address: PAIR_PAD, abi: PAIR_PAD_ABI, snow: true, pair: true } : null;
const P3 = V3_PAD ? { address: V3_PAD, abi: V3_PAD_ABI, snow: true, pair: true, v3: true, zap: V3_ZAP } : null;
// earlier v3 launchers: their coins keep trading on them, each with its own zap
const P3_EARLIER = V3_EARLIER.map((o) => ({ address: o.pad, abi: V3_PAD_ABI, snow: true, pair: true, v3: true, zap: o.zap || null }));
// the v4 launcher: stages, rules by stage, payees, referrals, loyalty fee, holder drops
const P4 = V4_PAD ? { address: V4_PAD, abi: V4_PAD_ABI, snow: true, pair: true, v3: true, v4: true, zap: V4_ZAP, drop: V4_DROP, block: V4_BLOCK } : null;
// the v5 launcher: v4's features, a Latch vault counted as a wallet, Latch's 0.1% to Latch's vault; its own zap and drop
const P5 = V5_PAD ? { address: V5_PAD, abi: V5_PAD_ABI, snow: true, pair: true, v3: true, v4: true, v5: true, zap: V5_ZAP, drop: V5_DROP, block: V5_BLOCK } : null;
// the v6 launcher: v5's features, vaults-only coins, vault v2 fee seats, a chosen migration window, pairs with the new
// LATCH; its own drop and zap (LatchZapV6, a different interface from the v3 to v5 zaps)
const P6 = V6_PAD ? { address: V6_PAD, abi: V6_PAD_ABI, snow: true, pair: true, v3: true, v4: true, v5: true, v6: true, zap: V6_ZAP, drop: V6_DROP, block: V6_BLOCK } : null;
const livePads = () => [V1, ...(SB && SNOW ? [SB] : []), ...(PR && PAIR ? [PR] : []), ...P3_EARLIER, ...(P3 && V3 ? [P3] : []), ...(P4 && V4 ? [P4] : []), ...(P5 && V5 ? [P5] : []), ...(P6 && V6 ? [P6] : [])];
const newestPad = () => (P5 && V5 ? P5 : P4 && V4 ? P4 : P3 && V3 ? P3 : PR && PAIR ? PR : SB && SNOW ? SB : V1);
export const v3Live = () => V3;
export const v4Live = () => V4;
export const v5Live = () => V5;
export const v6Live = () => V6;
/** The v6 pad, for vaults-only launches (null until it is live). */
export const v6Pad = () => (P6 && V6 ? P6 : null);
const pads = new Map(); // coin -> the pad it was launched on
/** Which pad a coin belongs to (v1 or Snowball); refuses anything neither launched. */
async function padFor(token) {
  const k = token.toLowerCase();
  if (pads.has(k)) return pads.get(k);
  await detectSnowball();
  const tries = livePads();
  const found = await Promise.all(tries.map((pd) => pub.readContract({ address: pd.address, abi: pd.abi, functionName: "curves", args: [token] }).then((c) => (c[0] !== zeroAddress ? { pd, c } : null)).catch(() => null)));
  const hit = found.find(Boolean);
  if (!hit) throw new Error("That address isn't a Latch coin.");
  pads.set(k, hit.pd);
  return { ...hit.pd, curve: hit.c };
}

/** Turn any failure into one sentence. */
export function explain(e) {
  if (e instanceof BaseError) {
    if (e.walk((x) => x instanceof UserRejectedRequestError) || /rejected|denied/i.test(e.shortMessage)) return "You cancelled it in your wallet.";
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    const name = r?.data?.errorName;
    if (name && REFUSALS[name]) return `Refused: ${REFUSALS[name]}.`;
    if (/insufficient funds/i.test(e.message)) return "Not enough HYPE in this wallet for that, plus gas.";
    return e.shortMessage || e.message;
  }
  return String(e?.message || e);
}

// ── wallet ──────────────────────────────────────────────────────────────────
const providers = new Map(); // EIP-6963
addEventListener("eip6963:announceProvider", (ev) => providers.set(ev.detail.info.uuid, ev.detail));
dispatchEvent(new Event("eip6963:requestProvider"));
const listeners = new Set();
export const wallet = {
  account: null, provider: null, name: "",
  on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  list() { const l = [...providers.values()].map((p) => ({ name: p.info.name, icon: p.info.icon, provider: p.provider })); if (!l.length && globalThis.ethereum) l.push({ name: "Browser wallet", provider: globalThis.ethereum }); return l; },
  async connect(choice) {
    const opt = choice || this.list()[0];
    if (!opt) throw new Error("No wallet found. Install Rabby or MetaMask, then reload.");
    const [acct] = await opt.provider.request({ method: "eth_requestAccounts" });
    this.provider = opt.provider; this.name = opt.name; this.account = getAddress(acct);
    opt.provider.on?.("accountsChanged", (a) => { this.account = a[0] ? getAddress(a[0]) : null; emit(); });
    try { localStorage.setItem("latch.wallet", opt.name); } catch {}
    emit();
    return this.account;
  },
  async disconnect() { this.account = null; this.provider = null; try { localStorage.removeItem("latch.wallet"); } catch {} emit(); },
};
function emit() { for (const f of listeners) f(wallet); }
export async function restoreWallet() {
  let n; try { n = localStorage.getItem("latch.wallet"); } catch {}
  if (!n) return;
  await new Promise((r) => setTimeout(r, 150));
  const opt = wallet.list().find((x) => x.name === n) || wallet.list()[0];
  if (!opt) return;
  const accts = await opt.provider.request({ method: "eth_accounts" }).catch(() => []);
  if (accts[0]) { wallet.provider = opt.provider; wallet.name = opt.name; wallet.account = getAddress(accts[0]); emit(); }
}
async function ensureChain() {
  const p = wallet.provider;
  const want = toHex(CHAIN.id);
  if ((await p.request({ method: "eth_chainId" })) === want) return;
  try { await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId: want }] }); }
  catch (e) {
    if (e?.code !== 4902 && !/unrecognized|not added|unknown chain/i.test(e?.message || "")) throw e;
    await p.request({ method: "wallet_addEthereumChain", params: [{ chainId: want, chainName: CHAIN.name, nativeCurrency: CHAIN.nativeCurrency, rpcUrls: [ADD_RPC], blockExplorerUrls: [CHAIN.blockExplorers.default.url] }] });
  }
}
async function writer() {
  if (!wallet.account) await wallet.connect();
  await ensureChain();
  return createWalletClient({ account: wallet.account, chain: CHAIN, transport: custom(wallet.provider) });
}
/** A plain HYPE payment from the connected wallet (a Latcher gas top-up). */
export async function sendHype(to, value) {
  const w = await writer();
  const hash = await w.sendTransaction({ account: wallet.account, to: getAddress(to), value });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error("The transaction reverted.");
  return receipt;
}
/** Simulate first (so refusals come back as words, before any signature), then send and wait. */
export async function send(address, abi, functionName, args, value, { gasMargin = false } = {}) {
  const w = await writer();
  const { request } = await pub.simulateContract({ account: wallet.account, address, abi, functionName, args, value });
  // v3 launches open the coin's pool in the same transaction: give the wallet's gas estimate a 25% margin
  if (gasMargin) request.gas = ((await pub.estimateContractGas({ account: wallet.account, address, abi, functionName, args, value })) * 125n) / 100n;
  const hash = await w.writeContract(request);
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error("The transaction reverted.");
  return receipt;
}

// ── pad reads ───────────────────────────────────────────────────────────────
const P = (functionName, args = []) => pub.readContract({ address: PAD_ADDRESS, abi: PAD_ABI, functionName, args });
const PX = (pd, functionName, args = []) => pub.readContract({ address: pd.address, abi: pd.abi, functionName, args });
const PT = async (token, functionName, args) => PX(await padFor(token), functionName, args);
/** A read on the pad that launched `token` (Latchers use it). */
export const padRead = (token, functionName, args = []) => PT(token, functionName, args);
const T = (address, functionName, args = []) => pub.readContract({ address, abi: TOKEN_ABI, functionName, args });

/** Settings of the pad new coins launch on (Snowball once it's live, else v1). */
export async function padInfo() {
  await detectSnowball();
  const pd = newestPad();
  if (pd.pair) {
    const [launchFee, count] = await Promise.all(["launchFee", "tokenCount"].map((f) => PX(pd, f)));
    return { pair: true, v3: !!pd.v3, v4: !!pd.v4, v5: !!pd.v5, v6: !!v6Pad(), snowball: true, launchFee, count: Number(count), feeBps: 100, maxCreatorShareBps: 10000 };
  }
  const [feeBps, maxCreatorShareBps, launchFee, minVirtual, maxVirtual, count] = await Promise.all(
    ["feeBps", "maxCreatorShareBps", "launchFee", "minVirtualHype", "maxVirtualHype", "tokenCount"].map((f) => PX(pd, f)));
  return { feeBps: Number(feeBps), maxCreatorShareBps: Number(maxCreatorShareBps), launchFee, minVirtual, maxVirtual, count: Number(count), snowball: pd.snow };
}
export const WHYPE = WHYPE_ADDR, LATCH = LATCH_ADDR;
export const ERC20_ABI = [
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "name", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { type: "function", name: "totalSupply", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
];
const symbols = new Map();
/** A pair token's display name: HYPE for WHYPE. */
export async function pairSymbol(q) {
  if (q.toLowerCase() === WHYPE.toLowerCase()) return "HYPE";
  const k = q.toLowerCase();
  if (!symbols.has(k)) symbols.set(k, await pub.readContract({ address: q, abi: ERC20_ABI, functionName: "symbol" }).catch(() => "tokens"));
  return symbols.get(k);
}
export const pairSupply = (q) => pub.readContract({ address: q, abi: ERC20_ABI, functionName: "totalSupply" });
export const pairBalance = (q, who) => (q.toLowerCase() === WHYPE.toLowerCase() ? pub.getBalance({ address: who }) : pub.readContract({ address: q, abi: ERC20_ABI, functionName: "balanceOf", args: [who] }));
/** Whether the pair pad accepts `q` as a pair. */
export const pairable = async (q, onV6 = false) => { await detectSnowball(); const pd = onV6 && P6 && V6 ? P6 : P5 && V5 ? P5 : P4 && V4 ? P4 : P3 && V3 ? P3 : PR; return pd ? PX(pd, "pairable", [q]) : false; };

// buybackPool / lastBuybackTime hold the coin's pot and its last run on either pad (a v1 buyback, a Snowball roll)
function curveOf(c, snow, pair) {
  if (pair) return { creator: c[0], quote: c[1], virtualHype: c[2], hypeReserve: c[3], tokenReserve: c[4], created: Number(c[5]), trades: Number(c[6]), lastTradeTime: Number(c[7]), lastBuybackTime: Number(c[8]), feeBps: Number(c[9]), creatorBps: Number(c[10]), rewardsBps: Number(c[11]), volume: c[12], buybackPool: c[13], rewardPot: c[14], rewardsPaid: c[15], burned: c[16], rolledHype: c[17], spareTokens: c[18], spareWhype: c[19], positionId: c[20], burnBps: Number(c[21] ?? 0), lastBurnTime: Number(c[22] ?? 0), burnPot: c[23] ?? 0n, sniperBps: Number(c[24] ?? 0), sniperSecs: Number(c[25] ?? 0), creatorShareBps: Number(c[10]) };
  const base = { creator: c[0], virtualHype: c[1], hypeReserve: c[2], tokenReserve: c[3], created: Number(c[4]), trades: Number(c[5]), volume: c[6], creatorShareBps: Number(c[7]), buybackPool: c[8], lastTradeTime: Number(c[9]), lastBuybackTime: Number(c[10]), burned: c[11] };
  return snow ? { ...base, rolledHype: c[12], spareTokens: c[13], spareWhype: c[14], positionId: c[15] } : base;
}
// v4 coins: the whole curve struct (curves() only returns its first five fields), in the shape curveOf gives
function curveOfV4(c, st) {
  const s = st[c.stage] || st[0] || {};
  return { creator: c.creator, quote: c.quote, virtualHype: c.virtualQuote, hypeReserve: c.quoteReserve, tokenReserve: c.tokenReserve, created: Number(c.created), trades: Number(c.trades), lastTradeTime: Number(c.lastTradeTime), lastBuybackTime: Number(c.lastRollTime), feeBps: Number(s.feeBps ?? 0), creatorBps: Number(s.creatorBps ?? 0), rewardsBps: Number(s.rewardsBps ?? 0), burnBps: Number(s.burnBps ?? 0), volume: c.volume, buybackPool: c.snowballPot, rewardPot: c.rewardPot, rewardsPaid: c.rewardsPaid, burned: c.burned, rolledHype: c.rolled, spareTokens: c.spareTokens, spareWhype: c.spareQuote, positionId: c.positionId, lastBurnTime: Number(c.lastBurnTime), burnPot: c.burnPot, sniperBps: Number(c.sniperBps), sniperSecs: Number(c.sniperSecs), creatorShareBps: Number(s.creatorBps ?? 0), stage: Number(c.stage), stageCount: Number(c.stageCount), crossedAt: Number(c.crossedAt), minted: c.supply };
}
/** A v4 coin's stages, payees, referral and loyalty settings, holder drop and its rules' stage windows. */
async function v4Extras(pd, address) {
  const [stages, payees, extra, windows, hold, drop, mig] = await Promise.all([
    PX(pd, "stagesOf", [address]), PX(pd, "payeesOf", [address]), PX(pd, "extras", [address]),
    pub.readContract({ address, abi: V4_TOKEN_ABI, functionName: "ruleWindows" }).catch(() => []), PX(pd, "STAGE_HOLD").then(Number).catch(() => 600),
    pd.drop ? pub.readContract({ address: pd.drop, abi: V4_DROP_ABI, functionName: "drops", args: [address] }).catch(() => null) : null,
    pd.v5 && pd.drop ? pub.readContract({ address: pd.drop, abi: pd.v6 ? V6_DROP_ABI : V5_DROP_ABI, functionName: "migrations", args: [address] }).catch(() => null) : null,
  ]);
  const [refBps, loyaltyBps, loyaltySecs] = Array.isArray(extra) ? extra : [extra.refBps, extra.loyaltyBps, extra.loyaltySecs];
  const d = drop && drop[0] !== "0x" + "00".repeat(32) ? { root: drop[0], amount: drop[1], claimed: drop[2], deadline: Number(drop[3]), swept: drop[4] } : null;
  const m = mig && mig[0] !== zeroAddress ? { from: mig[0], amount: mig[1], oldSupply: mig[2], paid: mig[3], taken: mig[4], deadline: Number(mig[5]), swept: mig[6], creatorHeld: mig[7] } : null;
  return {
    stages: stages.map((s) => ({ mcap: s.mcap, feeBps: Number(s.feeBps), creatorBps: Number(s.creatorBps), rewardsBps: Number(s.rewardsBps), burnBps: Number(s.burnBps) })),
    payees: payees.map((p) => ({ to: p.to, bps: Number(p.bps) })),
    refBps: Number(refBps), loyaltyBps: Number(loyaltyBps), loyaltySecs: Number(loyaltySecs),
    windows: windows.map((w) => ({ from: Number(w) >> 8, until: Number(w) & 255 })), stageHold: hold, drop: d, migration: m,
  };
}
const POOL_ABI = [{ type: "function", name: "pool", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }];
const GETPOOL_ABI = [{ type: "function", name: "getPool", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }, { type: "uint24" }], outputs: [{ type: "address" }] }];
/** The coin's Uniswap v3 pool (coin/WHYPE 1%), or null if there isn't one yet. */
export async function poolOf(coin) {
  const p = coin.snowball ? await pub.readContract({ address: coin.address, abi: POOL_ABI, functionName: "pool" })
    : await pub.readContract({ address: "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f", abi: GETPOOL_ABI, functionName: "getPool", args: [coin.address, "0xbA876237B0F021A6c6D852d6c26E107997cC5E81", 10000] });
  if (!p || p === zeroAddress) return null;
  const code = await pub.getCode({ address: p }).catch(() => null);
  return code && code !== "0x" ? p : null;
}
export async function loadCoin(address) {
  address = getAddress(address);
  // only coins launched by a Latch pad: anything else is refused before it's read, so the site never presents a look-alike token
  const pd = await padFor(address);
  const x4 = pd.v4 ? await v4Extras(pd, address) : null;
  const cv = pd.v4 ? curveOfV4(await PX(pd, "curve", [address]), x4.stages) : curveOf(pd.curve || (await PX(pd, "curves", [address])), pd.snow, pd.pair);
  if (cv.creator === zeroAddress) throw new Error("That address isn't a Latch coin.");
  const [name, symbol, supply, claims, venues, creator, launched, uri, price, modules] = await Promise.all([
    T(address, "name"), T(address, "symbol"), T(address, "totalSupply"), T(address, "claims"), T(address, "venues"), T(address, "creator"), T(address, "launched"), T(address, "metadataURI"),
    PX(pd, "priceE18", [address]),
    pd.v3 ? pub.readContract({ address, abi: V3_TOKEN_ABI, functionName: "ruleCount" }).then(Number).catch(() => 0) : 0,
  ]);
  // supply shrinks as buybacks burn; "sold" is what holders have, of everything ever minted
  const minted = supply + cv.burned;
  const unit = pd.pair ? await pairSymbol(cv.quote) : "HYPE";
  const vaultsOnly = pd.v6 ? (Number(claims.flags ?? claims[0] ?? 0) & VAULTS_ONLY) !== 0 : false;
  return { pad: pd.address, snowball: pd.snow, pair: !!pd.pair, v3: !!pd.v3, v4: !!pd.v4, v5: !!pd.v5, v6: !!pd.v6, vaultsOnly, drop: pd.drop || null, ...(x4 ? { v4x: x4 } : {}), zap: pd.zap || null, modules, quote: cv.quote || null, unit, address, name, symbol, supply, claims, venues, creator, launched: Number(launched), uri, curve: cv, priceE18: price, mcapE18: (price * supply) / 10n ** 18n, sold: Number(((supply - cv.tokenReserve - (x4?.migration?.amount ?? 0n)) * 10000n) / minted) / 100, burnedPct: Number((cv.burned * 10000n) / minted) / 100 };
}
/** Coins launched on every Latch pad (v1, Snowball, pairing, each v3 launcher). */
export async function coinCount() {
  await detectSnowball();
  const counts = await Promise.all(livePads().map((pd) => PX(pd, "tokenCount").catch(() => 0n)));
  return counts.reduce((a, b) => a + Number(b), 0);
}
export async function listCoins(n = 24) {
  if (!live()) return [];
  await detectSnowball();
  const lists = await Promise.all(livePads().map((pd) => PX(pd, "tokensPage", [0n, BigInt(n)]).then((a) => { a.forEach((t) => pads.set(t.toLowerCase(), pd)); return a; })));
  const coins = await Promise.all(lists.flat().map(loadCoin));
  return coins.sort((a, b) => b.launched - a.launched).slice(0, n);
}
export async function recentTrades(token, blocks = 40_000n) {
  const latest = await pub.getBlockNumber();
  const fromBlock = latest > blocks ? (latest - blocks > FROM_BLOCK ? latest - blocks : FROM_BLOCK) : FROM_BLOCK;
  await detectSnowball();
  const logs = await pub.getContractEvents({ address: livePads().map((p) => p.address), abi: PAD_ABI, eventName: "Trade", args: token ? { token } : undefined, fromBlock, toBlock: latest });
  return logs.reverse().map((l) => ({ ...l.args, block: l.blockNumber, tx: l.transactionHash }));
}
/** The coin's price over its life, straight from its curve: launch, every trade and buyback-burn (each event logs the
 *  price after it), and now. Prices are in the coin's pair token, 1e18-scaled; times are unix seconds. */
export async function priceHistory(coin, maxPoints = 300) {
  const latest = await pub.getBlockNumber();
  const ev = PAD_ABI.filter((x) => x.type === "event" && (x.name === "Trade" || x.name === "BoughtBack"));
  const logs = await pub.getLogs({ address: coin.pad, events: ev, args: { token: coin.address }, fromBlock: FROM_BLOCK, toBlock: latest });
  const recent = logs.slice(-maxPoints);
  const blocks = [...new Set(recent.map((l) => l.blockNumber))];
  const times = new Map(await Promise.all(blocks.map((b) => pub.getBlock({ blockNumber: b }).then((x) => [b, Number(x.timestamp)]))));
  const minted = coin.supply + coin.curve.burned;
  const start = minted > 0n ? (coin.curve.virtualHype * 10n ** 18n) / minted : 0n;
  const pts = recent.length === logs.length ? [{ t: coin.launched, p: start, kind: "launch" }] : [];
  for (const l of recent) pts.push({ t: times.get(l.blockNumber), p: l.args.priceAfterE18, kind: l.eventName === "Trade" ? (l.args.isBuy ? "buy" : "sell") : "burn", tx: l.transactionHash });
  pts.push({ t: Math.floor(Date.now() / 1000), p: coin.priceE18, kind: "now" });
  return pts;
}
export const balanceOf = (token, who) => T(token, "balanceOf", [who]);
export const wouldRefuse = (token, from, to, amount) => T(token, "wouldRefuse", [from, to, amount]).then(Number);
/** v3 coins: which rule module (1-based, in the coin's order) would refuse this transfer right now, or 0. */
export const wouldRefuseModule = (token, from, to, amount) =>
  pub.readContract({ address: token, abi: V3_TOKEN_ABI, functionName: "wouldRefuseRule", args: [from, to, amount] }).then(Number).catch(() => 0);
/** FOMO-only buys: whether buying is open now and when that changes (unix seconds; 0 = no countdown yet). */
export async function fomoStatus(rule, token) {
  const [open, until] = await pub.readContract({ address: rule, abi: [{ type: "function", name: "status", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }, { type: "uint256" }] }], functionName: "status", args: [token] });
  return { open, until: Number(until) };
}
export const quoteBuy = (token, out) => PT(token, "quoteBuy", [token, out]);
export const quoteSell = (token, amt) => PT(token, "quoteSell", [token, amt]);
export const tokensForHype = async (token, amt) => { const pd = await padFor(token); return PX(pd, pd.pair ? "tokensForQuote" : "tokensForHype", [token, amt]); };
/** Creator fees owed to `who` on the pad `token` was launched on. */
export const creatorFeesOwed = async (who, token) => {
  if (!token) return P("creatorFeesOwed", [who]);
  const pd = await padFor(token);
  if (!pd.pair) return PX(pd, "creatorFeesOwed", [who]);
  const c = await PX(pd, "curves", [token]);
  return PX(pd, "creatorOwed", [who, c[1]]);
};
/** [hype, ready] for the coin's next pot run: a buyback (v1) or a Snowball roll. */
export const buybackQuote = async (token) => { const pd = await padFor(token); return PX(pd, pd.snow ? "rollQuote" : "buybackQuote", [token]); };

// ── writes ──────────────────────────────────────────────────────────────────
export async function launch({ name, symbol, uri, supply, claims, virtualHype, creatorShareBps, launchFee, quote, virtualQuote, feeBps, creatorBps, rewardsBps, burnBps = 0, sniperBps = 0, sniperSecs = 0, rules = [], stages, payees, extra, dropCfg, pqCommit = null, migrate = null, vaultsOnly = false, windowDays = 90 }) {
  await detectSnowball();
  // vaults-only coins and pairs with the new LATCH launch on v6; everything else on the newest pad below it
  const l6 = quote ? await latchV6() : null;
  const onV6 = vaultsOnly || (!!l6 && quote.toLowerCase() === l6.toLowerCase());
  const pd = onV6 ? v6Pad() : newestPad();
  if (!pd) throw new Error("Vaults-only launches open once the v6 launcher is live.");
  if (vaultsOnly) claims = { ...claims, flags: Number(claims.flags) | VAULTS_ONLY };
  const mig = migrate || { from: zeroAddress, bps: 0 };
  const r = pd.v4
    ? await send(pd.address, pd.abi, "launch", [{ name, symbol, uri: uri || "", supply, claims, quote, virtualQuote, sniperBps, sniperSecs, rules, stages, payees, extra, dropCfg, ...(pd.v5 ? { pqCommit: pqCommit || "0x" + "00".repeat(32), migrate: pd.v6 ? { from: mig.from, bps: mig.bps, windowDays: mig.bps ? windowDays : 0 } : mig } : {}) }], launchFee, { gasMargin: true })
    : pd.v3
    ? await send(pd.address, pd.abi, "launch", [{ name, symbol, uri: uri || "", supply, claims, quote, virtualQuote, feeBps, creatorBps, rewardsBps, burnBps, sniperBps, sniperSecs, rules }], launchFee, { gasMargin: true })
    : pd.pair
    ? await send(pd.address, pd.abi, "launch", [name, symbol, uri || "", supply, claims, quote, virtualQuote, feeBps, creatorBps, rewardsBps, burnBps], launchFee)
    : await send(pd.address, pd.abi, "launch", [name, symbol, uri || "", supply, claims, virtualHype, creatorShareBps], launchFee);
  for (const l of r.logs) { try { const d = decodeEventLog({ abi: pd.abi, ...l }); if (d.eventName === "Launched") return { token: d.args.token, tx: r.transactionHash }; } catch {} }
  throw new Error("Launched, but the receipt had no Launched event.");
}
/** Buy with up to `hypeIn` HYPE (fee included), respecting lots and the per-transfer max. */
export async function planBuy(coin, hypeIn) {
  let out = await tokensForHype(coin.address, hypeIn);
  const c = coin.claims;
  let capped = "";
  if (c.flags & FLAGS.MAX_TX && out > c.maxTx) { out = c.maxTx; capped = "max per transfer"; }
  if (c.flags & FLAGS.LOTS && out % c.lot) { out -= out % c.lot; capped ||= "whole lots"; }
  if (out <= 0n) return null;
  const [cost, fee] = await quoteBuy(coin.address, out);
  return { out, cost, fee, total: cost + fee, capped };
}
// every trade carries a deadline: if it hasn't confirmed within 10 minutes it reverts instead of filling late
// measured from the chain's own clock, so a device clock that's off doesn't make trades look expired
let clockSkew = null;
async function deadline() {
  if (clockSkew === null) clockSkew = await pub.getBlock().then((b) => Number(b.timestamp) - Math.floor(Date.now() / 1000)).catch(() => 0);
  return BigInt(Math.floor(Date.now() / 1000) + clockSkew + 600);
}
export const buy = async (token, out, maxTotal, onStep = () => {}) => {
  const pd = await padFor(token);
  if (!pd.pair) return send(pd.address, pd.abi, "buy", [token, out, await deadline()], maxTotal);
  const q = (await PX(pd, "curves", [token]))[1];
  const ref = pd.v4 ? referrerFor(token) : null;
  const go = async (value) => (ref ? send(pd.address, pd.abi, "buyRef", [token, out, maxTotal, await deadline(), ref], value) : send(pd.address, pd.abi, "buy", [token, out, maxTotal, await deadline()], value));
  if (q.toLowerCase() === WHYPE.toLowerCase()) return go(maxTotal);
  // other pairs: the pad takes the pair token, so it needs an allowance first
  if (!wallet.account) await wallet.connect();
  const have = await pub.readContract({ address: q, abi: ERC20_ABI, functionName: "allowance", args: [wallet.account, pd.address] });
  if (have < maxTotal) { onStep("approve"); await send(q, ERC20_ABI, "approve", [pd.address, maxTotal]); }
  onStep("buy");
  return go(undefined);
};
// Buy a LATCH-paired v3 coin with plain HYPE: LatchZap swaps the HYPE for LATCH on LATCH's Montra pool and buys the
// coin on its curve for the signer, in one transaction. Every rule of the coin still applies.
// Each v3 launcher has its own zap (coin.zap).
export const zapReady = (coin) => !!coin?.zap && !!coin?.v3 && !coin.v6 && coin.quote?.toLowerCase() === LATCH_ADDR.toLowerCase();

// ── v6: coins paired with the new LATCH (vaults-only) ──────────────────────
// Vaults trade them directly. Wallets can't hold the new LATCH, so they buy and sell through LatchZapV6: HYPE buys exactly
// the LATCH the coin's price needs, which buys the coin; a sale is the wallet's own (its loyalty fee) and pays HYPE.
let _latch6;
/** Whether `a` is a vault v2 made by the factory v6 uses (the only fee seats a vaults-only coin accepts). */
let _vf2;
export async function isVaultV2(a) {
  if (!V6_DROP) return false;
  _vf2 ||= await pub.readContract({ address: V6_DROP, abi: V6_DROP_ABI, functionName: "vaultFactory" });
  return pub.readContract({ address: _vf2, abi: VAULT2_FACTORY_ABI, functionName: "isVault", args: [a] });
}
/** The new LATCH on the v6 pad (its latchV6), or null before it launches. */
export async function latchV6() {
  if (!V6_PAD) return null;
  if (_latch6) return _latch6;
  const a = await pub.readContract({ address: V6_PAD, abi: V6_PAD_ABI, functionName: "latchV6" });
  return a === zeroAddress ? null : (_latch6 = a);
}
export const zap6Ready = async (coin) => !!coin?.v6 && !!coin.zap && !!coin.quote && coin.quote.toLowerCase() === ((await latchV6()) || "").toLowerCase();
/** The HYPE `tokensOut` coins cost through the v6 zap right now: the LATCH they need, bought on LATCH's curve. */
export async function zap6Cost(coin, tokensOut) {
  const L6 = await latchV6();
  const [cost, fee] = await pub.readContract({ address: V6_PAD, abi: V6_PAD_ABI, functionName: "quoteBuy", args: [coin.address, tokensOut] });
  const [lc, lf] = await pub.readContract({ address: V6_PAD, abi: V6_PAD_ABI, functionName: "quoteBuy", args: [L6, cost + fee] });
  return lc + lf;
}
/** Buy exactly `tokensOut` coins through the v6 zap, paying at most `maxHype` (the rest comes back). */
export const zap6Buy = async (token, tokensOut, maxHype) => send(V6_ZAP, V6_ZAP_ABI, "buy", [token, tokensOut, await deadline(), referrerFor(token) || zeroAddress], maxHype);
/** Sell `amt` coins through the v6 zap for at least `minHype` HYPE, paid to this wallet. No approval needed. */
export const zap6Sell = async (token, amt, minHype) => send(V6_ZAP, V6_ZAP_ABI, "sell", [token, amt, minHype, await deadline(), referrerFor(token) || zeroAddress]);
/** About how many coins `hypeIn` HYPE buys through the v6 zap: the LATCH the HYPE buys, then the coins that LATCH buys, fees included. */
export async function zap6Out(coin, hypeIn) {
  const L6 = await latchV6();
  const latch = await pub.readContract({ address: V6_PAD, abi: V6_PAD_ABI, functionName: "tokensForQuote", args: [L6, hypeIn] });
  return latch ? pub.readContract({ address: V6_PAD, abi: V6_PAD_ABI, functionName: "tokensForQuote", args: [coin.address, latch] }) : 0n;
}
/** The HYPE `amt` coins sell for through the v6 zap: the coin sold for LATCH, the LATCH sold for HYPE, fees included. */
export async function zap6SellOut(coin, amt) {
  const L6 = await latchV6();
  const [g, f] = await pub.readContract({ address: V6_PAD, abi: V6_PAD_ABI, functionName: "quoteSell", args: [coin.address, amt] });
  const loy = wallet.account ? await loyaltyFeeOf(coin.address, wallet.account, g).catch(() => 0n) : 0n;
  if (g <= f + loy) return 0n;
  const [g2, f2] = await pub.readContract({ address: V6_PAD, abi: V6_PAD_ABI, functionName: "quoteSell", args: [L6, g - f - loy] });
  return g2 - f2;
}
/** What `hypeIn` HYPE buys through the zap right now (a dry run of the real transaction from this wallet). */
export async function zapQuote(coin, hypeIn) {
  const account = wallet.account || "0x000000000000000000000000000000000000bEEF";
  const opts = { account, address: coin.zap, abi: V3_ZAP_ABI, functionName: "buy", args: [coin.address, 0n, 1n, await deadline()], value: hypeIn };
  if (!wallet.account) opts.stateOverride = [{ address: account, balance: hypeIn * 2n + 10n ** 18n }];
  const { result } = await pub.simulateContract(opts);
  return result;
}
export const zapBuy = async (token, hypeIn, minOut) => {
  const pd = await padFor(token);
  if (!pd.zap) throw new Error("This coin can't be bought with HYPE directly.");
  return send(pd.zap, V3_ZAP_ABI, "buy", [token, 0n, minOut, await deadline()], hypeIn);
};
export const sell = async (token, amt, minOut, to) => {
  const pd = await padFor(token);
  if (pd.pair) {
    if (!wallet.account) await wallet.connect();
    const ref = pd.v4 ? referrerFor(token) : null;
    return ref ? send(pd.address, pd.abi, "sellRef", [token, amt, minOut, to || wallet.account, await deadline(), ref]) : send(pd.address, pd.abi, "sell", [token, amt, minOut, to || wallet.account, await deadline()]);
  }
  return to ? send(pd.address, pd.abi, "sellTo", [token, amt, minOut, to, await deadline()]) : send(pd.address, pd.abi, "sell", [token, amt, minOut, await deadline()]);
};
export const claimFees = async (to, token) => {
  const pd = token ? await padFor(token) : V1;
  if (!wallet.account) await wallet.connect();
  if (pd.pair) { const q = (await PX(pd, "curves", [token]))[1]; return send(pd.address, pd.abi, "claimCreatorFees", [q, to || wallet.account]); }
  return send(pd.address, pd.abi, "claimCreatorFees", [to || wallet.account]);
};

// ── holder rewards (paired coins) ───────────────────────────────────────────
const PTK = (token, functionName, args = []) => pub.readContract({ address: token, abi: PAIR_TOKEN_ABI, functionName, args });
/** The coin's reward pot and payout timing, and (with `who`) whether that wallet is earning. */
export async function rewardsInfo(token, who) {
  const pd = await padFor(token);
  if (!pd.pair) return null;
  const [[pot, ready], threshold, settled, win, members] = await Promise.all([PX(pd, "payoutQuote", [token]), PTK(token, "threshold"), PTK(token, "settledWindow"), PTK(token, "WINDOW"), PTK(token, "members")]);
  const out = { pot, ready, threshold, settled: Number(settled), window: Number(win), holders: members.length, nextAt: (Math.floor(Date.now() / 1000 / Number(win)) + 1) * Number(win) };
  if (who) {
    const [[listed, low], bal] = await Promise.all([PTK(token, "memberInfo", [who]), T(token, "balanceOf", [who])]);
    Object.assign(out, { listed, low, balance: bal, over: bal >= threshold });
  }
  return out;
}
export const payout = async (token) => { const pd = await padFor(token); return send(pd.address, pd.abi, "payout", [token]); };
export const register = async (token, who) => send(token, PAIR_TOKEN_ABI, "register", [who || wallet.account]);
/**
 * Run a coin's buyback. A check against the latest block is refused when that block is the last
 * trade's own (a quiet chain makes no new blocks, so its timestamp stands still), although the
 * transaction itself lands in a new block a second or more later. `afterTrade` skips that check
 * and sends with a fixed gas limit; the caller sets it only when the latest block is the trade's.
 */
export async function runBuyback(token, { afterTrade = false, firstRoll = false } = {}) {
  const pd = await padFor(token), fn = pd.snow ? "roll" : "buyback";
  if (!afterTrade) return send(pd.address, pd.abi, fn, [token]);
  const w = await writer();
  // a Snowball coin's first roll also creates its Uniswap pool (~5.4M gas); later rolls ~0.6M
  const hash = await w.writeContract({ address: pd.address, abi: pd.abi, functionName: fn, args: [token], gas: pd.snow ? (firstRoll ? 7_000_000n : 3_000_000n) : 500_000n });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`The ${pd.snow ? "roll" : "buyback"} reverted: another one may have just run. Nothing was spent but gas.`);
  return receipt;
}
export const transferToken = (token, to, amt) => send(token, TOKEN_ABI, "transfer", [to, amt]);

// ── formatting ──────────────────────────────────────────────────────────────
export function fmtNum(x, d = 2) {
  const n = typeof x === "bigint" ? Number(formatEther(x)) : Number(x);
  if (!isFinite(n)) return "—";
  if (n !== 0 && Math.abs(n) < 0.0001) return n.toFixed(Math.min(18, 2 - Math.floor(Math.log10(Math.abs(n))))); // 0.000000030
  const abs = Math.abs(n);
  if (abs >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (abs >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (abs >= 1e4) return (n / 1e3).toFixed(1) + "K";
  return n.toLocaleString("en-US", { maximumFractionDigits: d });
}
export const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");
export function ago(ts) {
  const s = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (s < 60) return `${s}s ago`; if (s < 3600) return `${Math.floor(s / 60)}m ago`; if (s < 86400) return `${Math.floor(s / 3600)}h ago`; return `${Math.floor(s / 86400)}d ago`;
}
/** Rule lines for a coin, in words. */
export function ruleLines(c) {
  const p = (x) => fmtNum(x);
  const hh = (h) => `${String(h).padStart(2, "0")}:00`;
  const when = (t) => new Date(Number(t) * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
  const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const out = [];
  if (c.flags & 1) out.push(["max", "Max per transfer", `${p(c.maxTx)} per transfer`]);
  if (c.flags & 2) out.push(["cap", "Wallet cap", c.rampSecs && c.capEnd > c.capStart ? `${p(c.capStart)} rising to ${p(c.capEnd)} over ${Math.round(c.rampSecs / 3600)}h` : `${p(c.capEnd > c.capStart ? c.capEnd : c.capStart)} per wallet`]);
  if (c.flags & 4) out.push(["open", "Opens at", when(c.openTs)]);
  if (c.flags & 8) out.push(["hours", "Trading hours", `${hh(c.hoursStart)}–${hh(c.hoursEnd)} UTC`]);
  if (c.flags & 16) out.push(["days", "Trading days", days.filter((_, i) => c.weekdayMask & (1 << i)).join(", ")]);
  if (c.flags & 32) out.push(["lock", "Lock-up", `holders can't send until ${when(c.unlockTs)}`]);
  if (c.flags & 64) out.push(["lots", "Whole lots", `multiples of ${p(c.lot)}`]);
  return out;
}

// ── HYPE on HyperEVM → HYPE on Elysium, through Kinetiq's canonical bridge ───────────────────
// depositEth() on the Elysium Inbox (on HyperEVM) credits the same address on Elysium as native
// HYPE. The wallet signs once on HyperEVM; nothing is sent on Elysium. Regular wallets only: a
// smart-contract wallet's deposit lands at an aliased address.
export const HYPEREVM = { id: 999, name: "HyperEVM", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: ["https://rpc.hyperliquid.xyz/evm"] } }, blockExplorers: { default: { name: "HyperEVM explorer", url: "https://hyperevmscan.io" } } };
const ELYSIUM_INBOX = "0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff";
const INBOX_ABI = [{ type: "function", name: "depositEth", stateMutability: "payable", inputs: [], outputs: [{ type: "uint256" }] }];
export const hyperPub = createPublicClient({ chain: HYPEREVM, transport: http(HYPEREVM.rpcUrls.default.http[0], { retryCount: 3 }) });
export const bridgeAvailable = () => !TEST;
export const hyperBalance = (who) => hyperPub.getBalance({ address: who });
async function switchTo(chain) {
  const p = wallet.provider, want = toHex(chain.id);
  if ((await p.request({ method: "eth_chainId" })) === want) return;
  try { await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId: want }] }); }
  catch (e) {
    if (e?.code !== 4902 && !/unrecognized|not added|unknown chain/i.test(e?.message || "")) throw e;
    await p.request({ method: "wallet_addEthereumChain", params: [{ chainId: want, chainName: chain.name, nativeCurrency: chain.nativeCurrency, rpcUrls: chain.rpcUrls.default.http, blockExplorerUrls: [chain.blockExplorers.default.url] }] });
  }
}
/** Bridges `amount` (wei) of HYPE from HyperEVM to the same wallet on Elysium; onStep reports progress. */
export async function bridgeToElysium(amount, onStep = () => {}) {
  if (!bridgeAvailable()) throw new Error("Bridging isn't available in test mode.");
  if (!wallet.account) await wallet.connect();
  const who = wallet.account;
  const code = await pub.getCode({ address: who }).catch(() => null);
  if (code && code !== "0x" && !code.startsWith("0xef0100")) throw new Error("This wallet is a smart contract; bridge from a regular wallet instead.");
  const before = await pub.getBalance({ address: who });
  onStep("switch");
  await switchTo(HYPEREVM);
  const w = createWalletClient({ account: who, chain: HYPEREVM, transport: custom(wallet.provider) });
  const { request } = await hyperPub.simulateContract({ account: who, address: ELYSIUM_INBOX, abi: INBOX_ABI, functionName: "depositEth", value: amount });
  const hash = await w.writeContract(request);
  onStep("sent", hash);
  const r = await hyperPub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error("The deposit reverted on HyperEVM; your HYPE didn't move.");
  onStep("confirmed", hash);
  await switchTo(CHAIN).catch(() => {});
  for (let i = 0; i < 180; i++) {
    const b = await pub.getBalance({ address: who }).catch(() => before);
    if (b > before) { onStep("arrived", hash); return { hash, arrived: b - before }; }
    await new Promise((s) => setTimeout(s, 5000));
  }
  onStep("slow", hash);
  return { hash, arrived: 0n };
}

/** A v3 coin's rule modules, as library ids and names (empty for coins from earlier pads). */
export async function coinModules(token) {
  const pd = await padFor(token).catch(() => null);
  if (!pd?.v3) return [];
  const [mods, lib] = await Promise.all([pub.readContract({ address: token, abi: V3_TOKEN_ABI, functionName: "rules" }), PX(pd, "ruleLibraryList")]);
  return mods.map((m) => { const id = lib.findIndex((x) => x.toLowerCase() === m.toLowerCase()); return { id, address: m, name: RULE_NAMES[id] || "Rule" }; });
}
export const feeNow = async (token) => { const pd = await padFor(token); return pd.v3 ? Number(await PX(pd, "feeNow", [token])) : null; };

// ── v4: referrals, stages, holder drops ─────────────────────────────────────
// A coin page opened with ?ref=0x… remembers that referrer for that coin (in this browser), and v4 buys and sells of
// the coin name it, so it earns the coin's referral share of the creator's part of the fee. Never the wallet itself.
const REF_KEY = (token) => `latch.ref.${token.toLowerCase()}`;
export function rememberReferrer(token, ref) {
  try { if (ref && /^0x[0-9a-fA-F]{40}$/.test(ref)) localStorage.setItem(REF_KEY(token), getAddress(ref)); } catch {}
}
export function referrerFor(token) {
  try {
    const r = localStorage.getItem(REF_KEY(token));
    if (!r || (wallet.account && r.toLowerCase() === wallet.account.toLowerCase())) return null;
    return r;
  } catch { return null; }
}
/** Moves a v4 coin up a stage if its market cap has held the next mark long enough. Anyone can. */
export const advanceStage = async (token) => { const pd = await padFor(token); return send(pd.address, pd.abi, "advanceStage", [token]); };
/** A v4 coin's current market cap (pair token, 1e18-scaled) as the pad measures it for stages. */
export const stageMcap = async (token) => { const pd = await padFor(token); return pd.v4 ? PX(pd, "mcapOf", [token]) : null; };
/** The loyalty fee `who` would pay on a sale worth `gross` right now. */
export const loyaltyFeeOf = async (token, who, gross) => { const pd = await padFor(token); return pd.v4 ? PX(pd, "loyaltyFee", [token, who, gross]) : 0n; };
// ── migrations (v5): an old coin's holders swap it for the new coin at a rate fixed at launch ──
const DEAD_ADDR = "0x000000000000000000000000000000000000dEaD";
const OWN_ABI = [{ type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }, { type: "function", name: "creator", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }];
/** An old coin, for the launch page: its name, symbol, circulating supply (less the burn and zero addresses), what
 *  LatchDropV5 says about migrating it (`why`: 0 ready, 1 not on the Hub, 2 on the Hub under 7 days, 3 fewer than six
 *  hourly snapshots, 4 under 5 HYPE in its pool, 5 no steward, 6 already migrating), its Hub steward, when it was
 *  connected, its snapshots and pool depth, and whether `who` is the steward (the only wallet that can launch it). */
export async function oldCoinInfo(addr, who) {
  addr = getAddress(addr);
  if (!(await pub.getCode({ address: addr }).catch(() => null))) throw new Error("No contract at that address.");
  const R = (fn, args = []) => pub.readContract({ address: addr, abi: ERC20_ABI, functionName: fn, args });
  const [name, symbol, decimals, total, dead, zero] = await Promise.all([R("name").catch(() => "?"), R("symbol").catch(() => "?"), R("decimals").then(Number).catch(() => 18), R("totalSupply"), R("balanceOf", [DEAD_ADDR]), R("balanceOf", [zeroAddress]).catch(() => 0n)]);
  const drop = P5?.drop || null;
  const hub = drop ? await pub.readContract({ address: drop, abi: V5_DROP_ABI, functionName: "hub" }).catch(() => null) : null;
  const HUB_V = [
    { type: "function", name: "coin", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "tuple", components: [["uint8", "kind"], ["address", "pool"], ["uint24", "fee"], ["int24", "tickSpacing"], ["address", "hooks"], ["address", "steward"], ["uint64", "imported"], ["uint64", "lastBuy"], ["uint64", "lastSnap"], ["uint8", "snaps"], ["uint8", "snapIdx"], ["uint64", "lastMove"], ...["supplyCap", "buybackPot", "floor", "floorLent", "deposited", "boughtHype", "boughtTokens", "burned", "held"].map((n) => ["uint256", n]), ["uint256[6]", "prices"], ["uint256[6]", "depths"]].map(([type, name]) => ({ type, name })) }] },
    { type: "function", name: "depthHype", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  ];
  const c = hub ? await pub.readContract({ address: hub, abi: HUB_V, functionName: "coin", args: [addr] }).catch(() => null) : null;
  const steward = c && c.steward !== zeroAddress ? getAddress(c.steward) : null;
  const [why, depth] = await Promise.all([
    drop ? pub.readContract({ address: drop, abi: V5_DROP_ABI, functionName: "canMigrate", args: [addr, steward || zeroAddress] }).then(Number).catch(() => null) : null,
    c?.kind ? pub.readContract({ address: hub, abi: HUB_V, functionName: "depthHype", args: [addr] }).catch(() => null) : null,
  ]);
  const allowed = who && steward ? getAddress(who) === steward : who ? false : null;
  return { address: addr, name, symbol, decimals, circulating: total > dead + zero ? total - dead - zero : 0n, why, connected: why == null ? null : why !== 1, steward, allowed, connectedAt: c?.kind ? Number(c.imported) : null, snaps: c ? Number(c.snaps) : 0, depth };
}
/** The old coin's balance, the new coins `amount` of it would get, and `who`'s swapped coins still on their way
 *  (`waiting`, released linearly until `end`, of which `ready` can be sent now). */
export async function migrationQuote(token, from, who, amount, vestOf = who) {
  const drop = await dropAddress(token);
  const [have, out, vest, ready] = await Promise.all([
    who ? pub.readContract({ address: from, abi: ERC20_ABI, functionName: "balanceOf", args: [who] }) : 0n,
    amount ? pub.readContract({ address: drop, abi: V5_DROP_ABI, functionName: "quoteMigrate", args: [token, amount] }) : 0n,
    vestOf ? pub.readContract({ address: drop, abi: V5_DROP_ABI, functionName: "vests", args: [token, vestOf] }) : null,
    vestOf ? pub.readContract({ address: drop, abi: V5_DROP_ABI, functionName: "releasable", args: [token, vestOf] }) : 0n,
  ]);
  return { have, out, waiting: vest ? vest[0] : 0n, end: vest ? Number(vest[2]) : 0, ready };
}
/** Sends `who` the swapped coins released to it so far. */
export const releaseMigrated = async (token, who) => send(await dropAddress(token), V5_DROP_ABI, "release", [token, who]);
// ── v6: vaults-only coins ──
export const VAULTS_ONLY = 1 << 7;
/** Whether `who` may receive the v6 coin `token` (for a vaults-only coin: a Latch vault, its curve or pool, Latch's contracts). */
export const canHold = (token, who) => pub.readContract({ address: token, abi: V6_TOKEN_ABI, functionName: "canHold", args: [getAddress(who)] });
async function approveFor(from, spender, amount, onStep) {
  const have = await pub.readContract({ address: from, abi: ERC20_ABI, functionName: "allowance", args: [wallet.account, spender] });
  if (have < amount) { onStep("approve"); await send(from, ERC20_ABI, "approve", [spender, amount]); }
}
/** Swaps `amount` of the old coin for the v6 coin, sent (over 30 days) to `to`, a vault the coin lets hold it. */
export async function migrateInto(token, from, amount, minOut, to, onStep = () => {}) {
  const drop = await dropAddress(token);
  if (!(await canHold(token, to))) throw new Error("That address can't hold this coin: it is vaults-only. Use a Latch vault's address, or make a new vault below.");
  await approveFor(from, drop, amount, onStep);
  onStep("swap");
  return send(drop, V6_DROP_ABI, "migrate", [token, amount, minOut, getAddress(to)]);
}
/** The vault v2 address the factory gives policy P (the vault migrateIntoNewVault makes). */
export async function vaultV2For(P) {
  _vf2 ||= await pub.readContract({ address: V6_DROP, abi: V6_DROP_ABI, functionName: "vaultFactory" });
  return pub.readContract({ address: _vf2, abi: VAULT2_FACTORY_ABI, functionName: "vaultAddress", args: [P] });
}
/** The key id a vault v2 signs with (the factory's keyOf), shortened as the signer v2 shows it; null if the factory didn't make it. */
export async function vaultV2Key(a) {
  _vf2 ||= await pub.readContract({ address: V6_DROP, abi: V6_DROP_ABI, functionName: "vaultFactory" });
  const k = await pub.readContract({ address: _vf2, abi: VAULT2_FACTORY_ABI, functionName: "keyOf", args: [getAddress(a)] });
  return /^0x0+$/.test(k) ? null : `${k.slice(0, 10)}…${k.slice(-8)}`;
}
/** A vault v2 policy in words, in the signer v2's terms, to read before coins go to the vault it makes (review 24b N-5). */
export function policyWords(P) {
  const w = [P.startLocked || P.owner === zeroAddress
    ? "LOCKED: only the vault's 24 words can move funds."
    : `GUARDED: the wallet ${P.owner} can also move funds, after a ${+(P.delay / 3600).toFixed(2)}-hour delay that the words can veto.${P.lockOnCanary ? " That wallet is locked out if the Latch canary fires." : " That wallet is NOT locked out if the Latch canary fires."}`];
  if (P.committed) w.push("COMMITTED: every withdrawal and trade waits 30 days, whatever signs it.");
  if (P.freezeHashes.length) w.push(`${P.freezeHashes.length} watcher${P.freezeHashes.length > 1 ? "s" : ""}, with a bounty of ${formatEther(P.bounty)} HYPE per confirmed freeze.`);
  return w.join(" ");
}
/** A PolicyV2 from the signer v2's Policy box (JSON), checked for shape. */
export function policyV2(text) {
  let p;
  try { p = JSON.parse(text); } catch { throw new Error("Paste the Policy box from the vault v2 signer, unchanged."); }
  if (!/^0x[0-9a-fA-F]{32}$/.test(p?.lmsI || "") || !/^0x[0-9a-fA-F]{64}$/.test(p?.lmsRoot || "") || !Array.isArray(p.freezeHashes)) throw new Error("That isn't a vault v2 policy. Paste the Policy box from the vault v2 signer, unchanged.");
  return { alg: Number(p.alg), lmsI: p.lmsI, lmsRoot: p.lmsRoot, owner: getAddress(p.owner), delay: Number(p.delay), startLocked: !!p.startLocked, lockOnCanary: !!p.lockOnCanary, committed: !!p.committed, bounty: BigInt(p.bounty), freezeHashes: p.freezeHashes };
}
/** Makes the vault v2 for policy P (from the signer v2) and swaps `amount` of the old coin into it, in one transaction. */
export async function migrateIntoNewVault(token, from, amount, minOut, P, onStep = () => {}) {
  const drop = await dropAddress(token);
  await approveFor(from, drop, amount, onStep);
  onStep("swap");
  return send(drop, V6_DROP_ABI, "migrateIntoNewVault", [token, amount, minOut, P]);
}
/** Claims the connected wallet's share of a v6 coin's holder drop into `to` (a vault, for a vaults-only coin). */
export const claimDropTo = async (token, amount, proof, to) => send(await dropAddress(token), V6_DROP_ABI, "claimTo", [token, amount, proof, getAddress(to)]);
/** Swaps `amount` of the old coin for the new one (approving the drop contract first if needed). */
export async function migrateIn(token, from, amount, minOut, onStep = () => {}) {
  const drop = await dropAddress(token);
  const have = await pub.readContract({ address: from, abi: ERC20_ABI, functionName: "allowance", args: [wallet.account, drop] });
  if (have < amount) { onStep("approve"); await send(from, ERC20_ABI, "approve", [drop, amount]); }
  onStep("swap");
  return send(drop, V5_DROP_ABI, "migrate", [token, amount, minOut, wallet.account]);
}
/** The drop contract of the pad that launched `token` (v4 and v5 each have their own). */
export const dropAddress = async (token) => (await padFor(token)).drop || null;
/** Whether `wallet` can claim `amount` of the coin's holder drop with `proof` right now, and whether it already has. */
export async function dropStatus(token, who, amount, proof) {
  const drop = await dropAddress(token);
  if (!drop) return null;
  const [claimed, can] = await Promise.all([
    pub.readContract({ address: drop, abi: V4_DROP_ABI, functionName: "claimed", args: [token, who] }),
    amount ? pub.readContract({ address: drop, abi: V4_DROP_ABI, functionName: "canClaim", args: [token, who, amount, proof] }) : false,
  ]);
  return { claimed, can };
}
export const claimDrop = async (token, who, amount, proof) => send(await dropAddress(token), V4_DROP_ABI, "claim", [token, who, amount, proof]);
/** The coin's DropOpened event: who the drop is for (holdersOf), the snapshot block, the root and the amount. */
export async function dropOpened(coin) {
  const pd = await padFor(coin.address);
  if (!pd.v4) return null;
  const ev = pd.abi.find((x) => x.type === "event" && x.name === "DropOpened");
  const latest = await pub.getBlockNumber();
  const logs = await pub.getLogs({ address: pd.address, event: ev, args: { token: coin.address }, fromBlock: pd.block || 0n, toBlock: latest }).catch(() => []);
  return logs[0]?.args || null;
}
