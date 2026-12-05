// Airdrops the deploy key's $LATCHED to the biggest LATCH holders, as Latch locks.
// $LATCHED's Venue lock rule refuses wallet-to-wallet sends, so a plain airdrop reverts. Latch's lock contract is
// exempt in every v3 coin: the deploy key locks its $LATCHED there in equal lots (7 days, the shortest lock), then
// sends each lock (an NFT) to a holder. After 7 days each holder withdraws their $LATCHED from the lock contract.
//   1. connects $LATCHED to the Latch Hub if it isn't yet (locks need it). The Hub needs a $LATCHED/HYPE Uniswap
//      pool to read a price from: the script opens one at the curve's price. Its Latch-only rule means nobody can
//      trade there, and with no liquidity in it nobody can borrow against $LATCHED either (borrowing is capped by depth).
//   2. picks the top LATCH holders (plain wallets only), as many as the balance allows at the 0.01%-of-supply lot minimum
//   3. locks one lot per holder and sends it to them
//   node scripts/airdrop-latched.mjs                simulate: shows the list, sends nothing
//   node scripts/airdrop-latched.mjs --send         does it (RPC=… to point at a fork)
//   env: HOLDERS=n (at most n holders), MIN_LATCH=100000 (only holders of at least this much LATCH)
import { readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http, parseAbi, parseAbiItem, parseEther, formatEther, defineChain, decodeEventLog } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const RPC = process.env.RPC || "https://rpc.elysium.kinetiq.xyz", SEND = process.argv.includes("--send");
const COIN = "0x28999833e0fD10A6961a1143FF0eD8E84c788f52", PAD = "0x217C04C8CfFEBd4621d62B882Bac2F2354F9e736";
const LATCH = "0x6940e31950470d61731a79bd0C9aA556b4Aa8EF4", WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const FACTORY = "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f", HUB = "0x96ae84bF9f559260C11B6d00Fd1B85DC1c63C76b", LOCKS = "0x55322952f89652732DcE7E11cb6146e36Fcb376c";
const LATCH_FROM_BLOCK = 14887700n, WEEK = 7n * 86400n, FEE = 10000;
const MIN_LATCH = parseEther(process.env.MIN_LATCH || "100000"), MAX_HOLDERS = Number(process.env.HOLDERS || 1000);

const ERC = parseAbi(["function balanceOf(address) view returns (uint256)", "function totalSupply() view returns (uint256)", "function approve(address,uint256) returns (bool)", "function allowance(address,address) view returns (uint256)", "function exempt(address) view returns (bool)"]);
const FAC = parseAbi(["function getPool(address,address,uint24) view returns (address)", "function createPool(address,address,uint24) returns (address)"]);
const POOL = parseAbi(["function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)", "function initialize(uint160)"]);
const HUBA = parseAbi(["function isImported(address) view returns (bool)", "function importV3(address,address)", "function slowPrice(address) view returns (uint256)", "function liqPrice(address) view returns (uint256)"]);
const LOCKA = parseAbi(["function lock(address,uint256,uint256) returns (uint256)", "function transferFrom(address,address,uint256)", "function ownerOf(uint256) view returns (address)", "function MIN_LOCK_BPS() view returns (uint256)"]);
const LOCKED = parseAbiItem("event Locked(uint256 indexed id, address indexed token, address indexed owner, uint256 amount, uint64 end, uint256 weight)");
const PADA = parseAbi(["function priceE18(address) view returns (uint256)"]);
const TRANSFER = parseAbiItem("event Transfer(address indexed from,address indexed to,uint256 value)");

const pub = createPublicClient({ transport: http(RPC) });
const chain = defineChain({ id: await pub.getChainId(), name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const account = privateKeyToAccount(readFileSync(new URL("../keys/deployer-mainnet.key", import.meta.url), "utf8").trim());
const wallet = createWalletClient({ account, chain, transport: http(RPC) });
const me = account.address.toLowerCase();
const stop = (m) => { console.error(`STOP: ${m}`); process.exit(1); };
const R = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
async function tx(label, address, abi, functionName, args, gas) {
  await pub.simulateContract({ account, address, abi, functionName, args }).catch((e) => stop(`${label} doesn't simulate: ${e.shortMessage}`));
  const hash = await wallet.writeContract({ address, abi, functionName, args, ...(gas ? { gas } : {}) });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") stop(`${label} reverted (${hash}).`);
  return r;
}

// checks: the lock contract is exempt in $LATCHED, and the key's balance
if (!(await R(COIN, ERC, "exempt", [LOCKS]))) stop("the lock contract isn't exempt in $LATCHED, so locks would be refused.");
const bal = await R(COIN, ERC, "balanceOf", [account.address]), supply = await R(COIN, ERC, "totalSupply");
const minLot = (supply * (await R(LOCKS, LOCKA, "MIN_LOCK_BPS"))) / 10_000n + parseEther("1");
console.log(`chain ${chain.id} · deploy key holds ${formatEther(bal)} $LATCHED · smallest lock ${formatEther(minLot)}`);

// LATCH holders, from LATCH's Transfer events (plain wallets and EIP-7702 wallets only; not the deploy key)
const head = await pub.getBlockNumber(), hb = new Map();
for (let f = LATCH_FROM_BLOCK; f <= head; f += 50_000n) {
  const to = f + 49_999n > head ? head : f + 49_999n;
  for (const l of await pub.getLogs({ address: LATCH, event: TRANSFER, fromBlock: f, toBlock: to })) {
    const a = l.args.from.toLowerCase(), b = l.args.to.toLowerCase();
    hb.set(a, (hb.get(a) || 0n) - l.args.value); hb.set(b, (hb.get(b) || 0n) + l.args.value);
  }
}
const SKIP = new Set([me, "0x000000000000000000000000000000000000dead", "0x0000000000000000000000000000000000000000"]);
const ranked = [...hb].filter(([a, b]) => b >= MIN_LATCH && !SKIP.has(a)).sort((x, y) => (y[1] > x[1] ? 1 : -1));
const holders = [];
for (const [a, b] of ranked) {
  const code = (await pub.getCode({ address: a })) || "0x";
  if (code === "0x" || (code.length === 48 && code.startsWith("0xef0100"))) holders.push([a, b]);
}
const n = Math.min(holders.length, MAX_HOLDERS, Number(bal / minLot));
if (n === 0) stop("not enough $LATCHED for even one lock.");
const lot = ((bal / BigInt(n)) / 10n ** 18n) * 10n ** 18n; // equal whole-token lots
const picked = holders.slice(0, n);
console.log(`${holders.length} wallets hold ${formatEther(MIN_LATCH)}+ LATCH · airdropping to the top ${n}: ${formatEther(lot)} $LATCHED each, locked 7 days`);
picked.forEach(([a, b], i) => console.log(`  ${String(i + 1).padStart(2)}. ${a}  holds ${Math.round(Number(formatEther(b))).toLocaleString("en-US")} LATCH`));

// the $LATCHED/HYPE pool the Hub reads its price from
const imported = await R(HUB, HUBA, "isImported", [COIN]);
const [t0, t1] = COIN.toLowerCase() < WHYPE.toLowerCase() ? [COIN, WHYPE] : [WHYPE, COIN];
let pool = await R(FACTORY, FAC, "getPool", [t0, t1, FEE]);
const latchHype = await R(HUB, HUBA, "liqPrice", [LATCH]); // HYPE per LATCH (1e18), the Hub's median
const coinLatch = await R(PAD, PADA, "priceE18", [COIN]);   // LATCH per $LATCHED (1e18), the curve
const coinHype = (coinLatch * latchHype) / 10n ** 18n;      // HYPE per $LATCHED
if (coinHype === 0n) stop("couldn't price $LATCHED in HYPE.");
const ratio = t0 === COIN ? Number(coinHype) / 1e18 : 1e18 / Number(coinHype); // token1 per token0
const sqrtP = BigInt(Math.floor(Math.sqrt(ratio) * 2 ** 96));
console.log(`Hub: ${imported ? "already connected" : `connect via the $LATCHED/HYPE 1% pool ${pool === "0x0000000000000000000000000000000000000000" ? "(to open)" : pool}, priced at ${formatEther(coinHype)} HYPE per $LATCHED`}`);
console.log(`steps: ${imported ? "" : "open pool + price it + connect, "}approve, ${n} locks, ${n} sends`);
if (!SEND) { console.log("simulation only: nothing sent. Add --send to do it."); process.exit(0); }

if (!imported) {
  if (pool === "0x0000000000000000000000000000000000000000") {
    await tx("open pool", FACTORY, FAC, "createPool", [t0, t1, FEE], 6_000_000n);
    pool = await R(FACTORY, FAC, "getPool", [t0, t1, FEE]);
  }
  if ((await R(pool, POOL, "slot0"))[0] === 0n) await tx("price pool", pool, POOL, "initialize", [sqrtP]);
  await tx("connect to the Hub", HUB, HUBA, "importV3", [COIN, pool], 1_500_000n);
  console.log(`connected ✓ (pool ${pool})`);
}
const total = lot * BigInt(n);
if ((await R(COIN, ERC, "allowance", [account.address, LOCKS])) < total) await tx("approve", COIN, ERC, "approve", [LOCKS, total]);
const done = [];
for (const [i, [to]] of picked.entries()) {
  const r = await tx(`lock ${i + 1}`, LOCKS, LOCKA, "lock", [COIN, lot, WEEK], 900_000n);
  const ev = r.logs.filter((l) => l.address.toLowerCase() === LOCKS.toLowerCase()).map((l) => { try { return decodeEventLog({ abi: [LOCKED], ...l }); } catch { return null; } }).find(Boolean);
  if (!ev) stop(`lock ${i + 1}: no Locked event`);
  const id = ev.args.id;
  const s = await tx(`send lock ${id}`, LOCKS, LOCKA, "transferFrom", [account.address, to, id]);
  done.push({ to, id: String(id), amount: formatEther(lot), unlocks: new Date(Number(ev.args.end) * 1000).toISOString(), tx: s.transactionHash });
  console.log(`  ${i + 1}/${n} lock #${id} → ${to} ✓`);
  writeFileSync(new URL(`../deployments/airdrop-latched-${chain.id}.json`, import.meta.url), JSON.stringify(done, null, 2));
}
console.log(`done: ${n} holders each got a lock of ${formatEther(lot)} $LATCHED (withdrawable from ${done[0].unlocks}). List saved to deployments/airdrop-latched-${chain.id}.json`);
