// Everything that touches Elysium: wallet, launch, trading, reading coins.
import { createPublicClient, createWalletClient, http, custom, parseEther, formatEther, formatUnits, getAddress, decodeEventLog, BaseError, ContractFunctionRevertedError, UserRejectedRequestError, toHex, zeroAddress } from "viem";
import { PAD_ABI, TOKEN_ABI, SNOW_PAD_ABI, PAIR_PAD_ABI, PAIR_TOKEN_ABI } from "./abi.js";
import { V3_PAD_ABI, V3_ZAP_ABI, V3_TOKEN_ABI, RULE_NAMES } from "./v3-abi.js";
import { V4_PAD_ABI, V4_TOKEN_ABI, V4_DROP_ABI } from "./v4-abi.js";
import { V5_PAD_ABI } from "./v5-abi.js";
import { CHAIN, PAD_ADDRESS, FROM_BLOCK, IMPL, EXPECT, TEST, SNOW_PAD, PAIR_PAD, V3_PAD, V3_ZAP, V3_EARLIER, V4_PAD, V4_ZAP, V4_DROP, V4_BLOCK, V5_PAD, V5_ZAP, V5_DROP, V5_BLOCK, WHYPE_ADDR, LATCH_ADDR } from "./config.js";

export { parseEther, formatEther, formatUnits, getAddress, zeroAddress };
// Elysium's public RPC rate-limits JSON-RPC batches, so parallel reads are folded into one Multicall3
// eth_call instead, with retries for a busy moment.
export const pub = createPublicClient({ chain: CHAIN, batch: { multicall: { wait: 16 } }, transport: http(CHAIN.rpcUrls.default.http[0], { retryCount: 4, retryDelay: 400 }) });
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
  NothingToRoll: "this coin's Snowball pot is empty",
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
  TooMuch: "that's more than this position can borrow right now, or a lender loan is still open",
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
let SNOW = false, PAIR = false, V3 = false, V4 = false, V5 = false, snowDetecting = null;
const hasCode = (a) => pub.getCode({ address: a }).then((c) => !!c && c !== "0x").catch(() => false);
export function detectSnowball() {
  snowDetecting ||= (async () => {
    [SNOW, PAIR, V3, V4, V5] = await Promise.all([SNOW_PAD ? hasCode(SNOW_PAD) : false, PAIR_PAD ? hasCode(PAIR_PAD) : false, V3_PAD ? hasCode(V3_PAD) : false, V4_PAD ? hasCode(V4_PAD) : false, V5_PAD ? hasCode(V5_PAD) : false]);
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
const livePads = () => [V1, ...(SB && SNOW ? [SB] : []), ...(PR && PAIR ? [PR] : []), ...P3_EARLIER, ...(P3 && V3 ? [P3] : []), ...(P4 && V4 ? [P4] : []), ...(P5 && V5 ? [P5] : [])];
const newestPad = () => (P5 && V5 ? P5 : P4 && V4 ? P4 : P3 && V3 ? P3 : PR && PAIR ? PR : SB && SNOW ? SB : V1);
export const v3Live = () => V3;
export const v4Live = () => V4;
export const v5Live = () => V5;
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
    await p.request({ method: "wallet_addEthereumChain", params: [{ chainId: want, chainName: CHAIN.name, nativeCurrency: CHAIN.nativeCurrency, rpcUrls: CHAIN.rpcUrls.default.http, blockExplorerUrls: [CHAIN.blockExplorers.default.url] }] });
  }
}
async function writer() {
  if (!wallet.account) await wallet.connect();
  await ensureChain();
  return createWalletClient({ account: wallet.account, chain: CHAIN, transport: custom(wallet.provider) });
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
const T = (address, functionName, args = []) => pub.readContract({ address, abi: TOKEN_ABI, functionName, args });

/** Settings of the pad new coins launch on (Snowball once it's live, else v1). */
export async function padInfo() {
  await detectSnowball();
  const pd = newestPad();
  if (pd.pair) {
    const [launchFee, count] = await Promise.all(["launchFee", "tokenCount"].map((f) => PX(pd, f)));
    return { pair: true, v3: !!pd.v3, v4: !!pd.v4, v5: !!pd.v5, snowball: true, launchFee, count: Number(count), feeBps: 100, maxCreatorShareBps: 10000 };
  }
  const [feeBps, maxCreatorShareBps, launchFee, minVirtual, maxVirtual, count] = await Promise.all(
    ["feeBps", "maxCreatorShareBps", "launchFee", "minVirtualHype", "maxVirtualHype", "tokenCount"].map((f) => PX(pd, f)));
  return { feeBps: Number(feeBps), maxCreatorShareBps: Number(maxCreatorShareBps), launchFee, minVirtual, maxVirtual, count: Number(count), snowball: pd.snow };
}
export const WHYPE = WHYPE_ADDR, LATCH = LATCH_ADDR;
export const ERC20_ABI = [
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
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
export const pairable = async (q) => { await detectSnowball(); const pd = P5 && V5 ? P5 : P4 && V4 ? P4 : P3 && V3 ? P3 : PR; return pd ? PX(pd, "pairable", [q]) : false; };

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
  const [stages, payees, extra, windows, hold, drop] = await Promise.all([
    PX(pd, "stagesOf", [address]), PX(pd, "payeesOf", [address]), PX(pd, "extras", [address]),
    pub.readContract({ address, abi: V4_TOKEN_ABI, functionName: "ruleWindows" }).catch(() => []), PX(pd, "STAGE_HOLD").then(Number).catch(() => 600),
    pd.drop ? pub.readContract({ address: pd.drop, abi: V4_DROP_ABI, functionName: "drops", args: [address] }).catch(() => null) : null,
  ]);
  const [refBps, loyaltyBps, loyaltySecs] = Array.isArray(extra) ? extra : [extra.refBps, extra.loyaltyBps, extra.loyaltySecs];
  const d = drop && drop[0] !== "0x" + "00".repeat(32) ? { root: drop[0], amount: drop[1], claimed: drop[2], deadline: Number(drop[3]), swept: drop[4] } : null;
  return {
    stages: stages.map((s) => ({ mcap: s.mcap, feeBps: Number(s.feeBps), creatorBps: Number(s.creatorBps), rewardsBps: Number(s.rewardsBps), burnBps: Number(s.burnBps) })),
    payees: payees.map((p) => ({ to: p.to, bps: Number(p.bps) })),
    refBps: Number(refBps), loyaltyBps: Number(loyaltyBps), loyaltySecs: Number(loyaltySecs),
    windows: windows.map((w) => ({ from: Number(w) >> 8, until: Number(w) & 255 })), stageHold: hold, drop: d,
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
  return { pad: pd.address, snowball: pd.snow, pair: !!pd.pair, v3: !!pd.v3, v4: !!pd.v4, v5: !!pd.v5, drop: pd.drop || null, ...(x4 ? { v4x: x4 } : {}), zap: pd.zap || null, modules, quote: cv.quote || null, unit, address, name, symbol, supply, claims, venues, creator, launched: Number(launched), uri, curve: cv, priceE18: price, mcapE18: (price * supply) / 10n ** 18n, sold: Number(((supply - cv.tokenReserve) * 10000n) / minted) / 100, burnedPct: Number((cv.burned * 10000n) / minted) / 100 };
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
export async function launch({ name, symbol, uri, supply, claims, virtualHype, creatorShareBps, launchFee, quote, virtualQuote, feeBps, creatorBps, rewardsBps, burnBps = 0, sniperBps = 0, sniperSecs = 0, rules = [], stages, payees, extra, dropCfg, pqCommit = null }) {
  await detectSnowball();
  const pd = newestPad();
  const r = pd.v4
    ? await send(pd.address, pd.abi, "launch", [{ name, symbol, uri: uri || "", supply, claims, quote, virtualQuote, sniperBps, sniperSecs, rules, stages, payees, extra, dropCfg, ...(pd.v5 ? { pqCommit: pqCommit || "0x" + "00".repeat(32) } : {}) }], launchFee, { gasMargin: true })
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
export const zapReady = (coin) => !!coin?.zap && !!coin?.v3 && coin.quote?.toLowerCase() === LATCH_ADDR.toLowerCase();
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
