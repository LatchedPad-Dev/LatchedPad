// The Latch Hub on Elysium (Connect): importing tokens, vault deposits, the Rising Floor, locks, the lock marketplace,
// loans, the lender pool and alliances. Reads go through chain.js's Multicall3 client; writes simulate first.
import { pub, send, wallet, ERC20_ABI, zeroAddress, getAddress, WHYPE } from "./chain.js";
import { HUB_ADDR, MONTRA, UNI_ADDR as UNI } from "./config.js";
import { HUB_ABI, LOCKS_ABI, LEND_ABI, ALLIANCES_ABI } from "./hub-abi.js";
import { keccak256, encodeAbiParameters, parseAbiItem } from "viem";

export const H = HUB_ADDR;
const R = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const hub = (fn, args) => R(H.hub, HUB_ABI, fn, args);
const lk = (fn, args) => R(H.locks, LOCKS_ABI, fn, args);
const ln = (fn, args) => R(H.lend, LEND_ABI, fn, args);
const al = (fn, args) => R(H.alliances, ALLIANCES_ABI, fn, args);
export const DAY = 86400;

let LIVE = null;
export async function hubLive() {
  if (!H) return false;
  LIVE ??= pub.getCode({ address: H.hub }).then((c) => !!c && c !== "0x").catch(() => false);
  return LIVE;
}

// ── token metadata ──────────────────────────────────────────────────────────
const META_ABI = [
  ...ERC20_ABI,
  { type: "function", name: "name", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
];
const metas = new Map();
export async function meta(token) {
  const k = token.toLowerCase();
  if (!metas.has(k)) metas.set(k, Promise.all([
    R(token, META_ABI, "name").catch(() => "Unknown token"),
    R(token, META_ABI, "symbol").catch(() => "?"),
    R(token, META_ABI, "decimals").then(Number).catch(() => 18),
    R(token, META_ABI, "totalSupply").catch(() => 0n),
  ]).then(([name, symbol, decimals, supply]) => ({ address: getAddress(token), name, symbol, decimals, supply })));
  return metas.get(k);
}
export const tokenBalance = (token, who) => R(token, ERC20_ABI, "balanceOf", [who]);

// ── finding a token's HYPE pool ─────────────────────────────────────────────
const FACTORY_ABI = [{ type: "function", name: "getPool", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }, { type: "uint24" }], outputs: [{ type: "address" }] }];
const PM_ABI = [{ type: "function", name: "extsload", stateMutability: "view", inputs: [{ type: "bytes32" }], outputs: [{ type: "bytes32" }] }];
/** Every HYPE pool the Hub could use for `token`: Uniswap v3 token/WHYPE at each fee tier, and a Montra v4 pool. */
export async function findPools(token) {
  const out = [];
  const v3 = await Promise.all([10000, 3000, 500, 100].map(async (fee) => {
    const pool = await R(UNI.factory, FACTORY_ABI, "getPool", [token, WHYPE, fee]).catch(() => zeroAddress);
    if (pool === zeroAddress) return null;
    const depth = await R(WHYPE, ERC20_ABI, "balanceOf", [pool]).catch(() => 0n);
    return { kind: "v3", pool, fee, depth, label: `Uniswap v3 · ${fee / 10000}% · ${pool.slice(0, 8)}…` };
  }));
  out.push(...v3.filter(Boolean));
  const id = keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }], [zeroAddress, token, MONTRA.fee, MONTRA.tickSpacing, MONTRA.hooks]));
  const slot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [id, 6n]));
  const sp = await R(MONTRA.manager, PM_ABI, "extsload", [slot]).then(BigInt).catch(() => 0n);
  if (sp & ((1n << 160n) - 1n)) out.push({ kind: "v4", pool: MONTRA.manager, ...MONTRA, depth: null, label: "Montra · Uniswap v4" });
  // deepest v3 first, then Montra
  return out.sort((a, b) => (a.kind !== b.kind ? (a.kind === "v3" ? -1 : 1) : Number((b.depth ?? 0n) - (a.depth ?? 0n))));
}
/** The token's recorded creator (Latch and Montra coins) or owner, which becomes its steward. */
export async function recordedCreator(token) {
  for (const fn of ["creator", "owner"]) {
    const a = await R(token, [{ type: "function", name: fn, stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }], fn).catch(() => zeroAddress);
    if (a !== zeroAddress) return a;
  }
  return zeroAddress;
}
export const importToken = (token, p) => (p.kind === "v3" ? send(H.hub, HUB_ABI, "importV3", [token, p.pool]) : send(H.hub, HUB_ABI, "importV4", [token, p.fee, p.tickSpacing, p.hooks]));

// ── the vault ───────────────────────────────────────────────────────────────
export const isImported = (token) => hub("isImported", [token]);
export async function connected() {
  const n = Number(await hub("tokenCount"));
  const list = await Promise.all(Array.from({ length: n }, (_, i) => hub("tokens", [BigInt(i)])));
  return Promise.all(list.map(async (t) => ({ ...(await meta(t)), coin: await hub("coin", [t]), floor: await hub("floorPrice", [t]).catch(() => 0n), spot: await hub("spotPrice", [t]).catch(() => 0n) })));
}
export async function vault(token) {
  const [coin, spot, floor, slow, floorSupply, [buyNext, buyReady], pool, alliance, block] = await Promise.all([
    hub("coin", [token]), hub("spotPrice", [token]).catch(() => 0n), hub("floorPrice", [token]), hub("slowPrice", [token]), hub("floorSupply", [token]),
    hub("buyQuote", [token]), lk("pools", [token]), al("activeOf", [token]), pub.getBlock(),
  ]);
  return { coin, spot, floor, slow, floorSupply, buyNext, buyReady, pool: { totalWeight: pool[0], locked: pool[2], rewarded: pool[3] }, alliance, now: Number(block.timestamp) };
}
export const deposit = (token, split, amount) => send(H.hub, HUB_ABI, "deposit", [token, ...split], amount);
export const runBuyback = (token) => send(H.hub, HUB_ABI, "buyback", [token]);
export const poke = (token) => send(H.hub, HUB_ABI, "poke", [token]);
export const setSteward = (token, to) => send(H.hub, HUB_ABI, "setSteward", [token, to]);
export const movePool = (token, p) => (p.kind === "v3" ? send(H.hub, HUB_ABI, "movePoolV3", [token, p.pool]) : send(H.hub, HUB_ABI, "movePoolV4", [token, p.fee, p.tickSpacing, p.hooks]));

async function approve(token, spender, amount) {
  const have = await R(token, ERC20_ABI, "allowance", [wallet.account, spender]);
  if (have < amount) await send(token, ERC20_ABI, "approve", [spender, amount]);
}
/** Redeem coins for their share of the floor (minOut = 99% of the quote, so a race can't short you). */
export async function redeem(token, amount, onStep = () => {}) {
  onStep("approve");
  await approve(token, H.hub, amount);
  const [floor, lent] = await hub("coin", [token]).then((c) => [c.floor, c.floorLent]);
  const supply = await hub("floorSupply", [token]);
  const quote = ((floor + lent) * amount) / supply;
  onStep("redeem");
  return send(H.hub, HUB_ABI, "redeem", [token, amount, (quote * 99n) / 100n]);
}

// ── locks ───────────────────────────────────────────────────────────────────
export const weightFor = (amount, days) => amount + (amount * BigInt(Math.max(0, days - 7))) / 358n;
export async function lock(token, amount, days, onStep = () => {}) {
  onStep("approve");
  await approve(token, H.locks, amount);
  onStep("lock");
  return send(H.locks, LOCKS_ABI, "lock", [token, amount, BigInt(days * DAY)]);
}
async function logs(address, event, args, fromBlock) {
  const head = await pub.getBlockNumber();
  const out = [];
  for (let b = fromBlock; b <= head; b += 50_000n) {
    const to = b + 49_999n > head ? head : b + 49_999n;
    out.push(...(await pub.getLogs({ address, event: parseAbiItem(event), args, fromBlock: b, toBlock: to })));
  }
  return out;
}
/** Every position `who` holds right now (from the NFT's transfers into the wallet). */
export async function myLocks(who) {
  const ins = await logs(H.locks, "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)", { to: who }, H.block);
  const ids = [...new Set(ins.map((l) => l.args.tokenId))];
  const mine = await Promise.all(ids.map((id) => lk("ownerOf", [id]).then((o) => (o.toLowerCase() === who.toLowerCase() ? id : null)).catch(() => null)));
  return Promise.all(mine.filter((x) => x != null).map(position));
}
export async function position(id) {
  const [info, earned, [owesLenders, owesFloor], [canFloor, canLenders], listPrice, auction, liquidatable, owner] = await Promise.all([
    lk("lockInfo", [id]), lk("earned", [id]), lk("debts", [id]), lk("maxBorrow", [id]), lk("listPrice", [id]), lk("auctions", [id]), lk("liquidatable", [id]), lk("ownerOf", [id]).catch(() => zeroAddress),
  ]);
  const auctionPrice = auction[1] ? await lk("auctionPrice", [id]) : 0n;
  return { id, ...info, earned, owesLenders, owesFloor, canFloor, canLenders, listPrice, auction: auction[1] ? { borrower: auction[0], start: Number(auction[1]), price: auctionPrice } : null, liquidatable, owner };
}
export const claim = (id) => send(H.locks, LOCKS_ABI, "claim", [id, wallet.account]);
export const borrow = (id, fromFloor, fromLenders) => send(H.locks, LOCKS_ABI, "borrow", [id, fromFloor, fromLenders]);
export const repay = (id, amount) => send(H.locks, LOCKS_ABI, "repay", [id], amount);
export const withdraw = (id) => send(H.locks, LOCKS_ABI, "withdraw", [id, wallet.account]);
export const settleFloor = (id) => send(H.locks, LOCKS_ABI, "settleFloor", [id]);
export const list = (id, start, end, secs) => send(H.locks, LOCKS_ABI, "list", [id, start, end, BigInt(secs)]);
export const unlist = (id) => send(H.locks, LOCKS_ABI, "unlist", [id]);
export const buyPosition = (id, price) => send(H.locks, LOCKS_ABI, "buy", [id, price], price);
export const liquidate = (id) => send(H.locks, LOCKS_ABI, "liquidate", [id]);
export const buyAuction = (id, price) => send(H.locks, LOCKS_ABI, "buyAuction", [id], price);
export const lockCredit = (who) => lk("credit", [who]);
export const withdrawCredit = () => send(H.locks, LOCKS_ABI, "withdrawCredit", [wallet.account]);
/** Positions of `token` for sale right now, and positions in a liquidation auction. */
export async function market(token) {
  const listed = await logs(H.locks, "event Listed(uint256 indexed id, address indexed seller, uint256 startPrice, uint256 endPrice, uint64 duration)", undefined, H.block);
  const started = await logs(H.locks, "event LiquidationStarted(uint256 indexed id, address indexed caller, uint256 startPrice)", undefined, H.block);
  const ids = [...new Set([...listed, ...started].map((l) => l.args.id))];
  const all = await Promise.all(ids.map((id) => position(id).catch(() => null)));
  return all.filter((p) => p && p.token.toLowerCase() === token.toLowerCase() && (p.listPrice > 0n || p.auction));
}

// ── lender pools (one per token) ────────────────────────────────────────────
export async function lendPool(token, who) {
  const [assets, market, rate, mine, shares, depth] = await Promise.all([ln("totalAssets", [token]), ln("markets", [token]), ln("rateBps", [token]), who ? ln("balanceOf", [token, who]) : 0n, who ? ln("sharesOf", [token, who]) : 0n, hub("depthHype", [token]).catch(() => 0n)]);
  return { assets, cash: market[1], rate: Number(rate), mine, shares, depthCap: depth / 10n };
}
export const lendDeposit = (token, amount) => send(H.lend, LEND_ABI, "deposit", [token], amount);
export const lendWithdraw = (token, shares) => send(H.lend, LEND_ABI, "withdraw", [token, shares, 0n, wallet.account]);

// ── alliances ───────────────────────────────────────────────────────────────
export const allianceOf = (token) => al("activeOf", [token]);
export const alliance = async (id) => {
  const [a, [next, ready]] = await Promise.all([al("alliance", [id]), al("runQuote", [id])]);
  const signed = await Promise.all(a.members.map((m) => al("signed", [id, m])));
  const held = await Promise.all(a.members.map((m) => al("held", [id, m])));
  const burned = await Promise.all(a.members.map((m) => al("burned", [id, m])));
  return { id, ...a, signed, held, burned, next, ready };
};
/** Proposals that include `token` (newest first), with who has signed. */
export async function proposals(token) {
  const ev = await logs(H.alliances, "event Proposed(uint256 indexed id, address indexed proposer, address[] members, uint16 burnBps)", undefined, H.block);
  const ids = ev.filter((l) => l.args.members.some((m) => m.toLowerCase() === token.toLowerCase())).map((l) => l.args.id).reverse();
  return Promise.all(ids.map(alliance));
}
export const propose = (members, burnBps) => send(H.alliances, ALLIANCES_ABI, "propose", [members, burnBps]);
export const sign = (id, token) => send(H.alliances, ALLIANCES_ABI, "sign", [id, token]);
export const runAlliance = (id) => send(H.alliances, ALLIANCES_ABI, "run", [id]);
export const leaveAlliance = (id, token) => send(H.alliances, ALLIANCES_ABI, "leave", [id, token]);
export const fundAlliance = (token, amount) => send(H.alliances, ALLIANCES_ABI, "fund", [token], amount);
