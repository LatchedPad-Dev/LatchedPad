// Puts a first Swap into the TEST2 and $LATCHED Uniswap pools, so DexScreener has a price to chart.
//   TEST2   : swaps 0.03 HYPE (~$2) for TEST2 through Uniswap's SwapRouter02, straight into its pool.
//   LATCHED : its Latch-only rule refuses every pool trade except the pad's own, so the pad has to make the swap.
//             The deploy key sells 12M of its $LATCHED to the curve (~$2 of LATCH back). That moves the curve
//             price ~1.2%, past the pool's 1% band, and the next Snowball roll trades the pool back to the curve:
//             that roll's swap is the pool's first Swap. The script waits for the roll window (once an hour) and rolls.
//   node scripts/chart-swaps.mjs           simulate both steps, send nothing
//   node scripts/chart-swaps.mjs --send    do it
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http, parseAbi, parseAbiItem, parseEther, formatEther, defineChain, decodeEventLog } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const RPC = "https://rpc.elysium.kinetiq.xyz", SEND = process.argv.includes("--send");
const WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81", FACTORY = "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f";
const ROUTER = "0x2d01411773c8C24805306E89A41F7855C3c4Fe65"; // Uniswap SwapRouter02 on Elysium (checked below)
const TEST2 = "0x97BC3602E7cC5962f5C1887fcAF87630F2B264F7", TEST2_POOL = "0xAE7dba60278f0163617E50B16b75f9C656bB76De";
const LATCHED = "0x28999833e0fD10A6961a1143FF0eD8E84c788f52", LATCHED_POOL = "0x97216fc474CB3BDaa186B6D0d7FC86a80E853066";
const V3PAD = "0x217C04C8CfFEBd4621d62B882Bac2F2354F9e736";
const HYPE_IN = parseEther(process.env.HYPE_IN || "0.03"), SELL = parseEther(process.env.SELL || "12000000");

const R = parseAbi([
  "function factory() view returns (address)", "function WETH9() view returns (address)",
  "struct P { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }",
  "function exactInputSingle(P params) payable returns (uint256 amountOut)",
]);
const PAD = JSON.parse(readFileSync(new URL("../build/LatchPadV3.json", import.meta.url), "utf8")).abi;
const POOL = parseAbi(["function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)"]);
const ERC = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const SWAP = parseAbiItem("event Swap(address indexed sender,address indexed recipient,int256 amount0,int256 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick)");
const chain = defineChain({ id: 99901, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
const account = privateKeyToAccount(readFileSync(new URL("../keys/deployer-mainnet.key", import.meta.url), "utf8").trim());
const wallet = createWalletClient({ account, chain, transport: http(RPC) });
const stop = (m) => { console.error(`STOP: ${m}`); process.exit(1); };
const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 600);
const swapsIn = (r, pool) => r.logs.filter((l) => l.address.toLowerCase() === pool.toLowerCase()).filter((l) => { try { return decodeEventLog({ abi: [SWAP], ...l }).eventName === "Swap"; } catch { return false; } }).length;
const drift = async () => {
  const [sp] = await pub.readContract({ address: LATCHED_POOL, abi: POOL, functionName: "slot0" });
  const t = await pub.readContract({ address: V3PAD, abi: PAD, functionName: "curveSqrtPriceX96", args: [LATCHED] });
  return Number(((sp > t ? sp - t : t - sp) * 1_000_000n) / t) / 10_000;
};

console.log(`wallet ${account.address} · ${formatEther(await pub.getBalance({ address: account.address }))} HYPE · ${SEND ? "SENDING" : "simulation only"}`);

// 1. TEST2: a plain swap in its pool
if ((await pub.readContract({ address: ROUTER, abi: R, functionName: "factory" })).toLowerCase() !== FACTORY.toLowerCase()) stop("the router isn't Uniswap's Elysium v3 router.");
if ((await pub.readContract({ address: ROUTER, abi: R, functionName: "WETH9" })).toLowerCase() !== WHYPE.toLowerCase()) stop("the router doesn't use WHYPE.");
const p = { tokenIn: WHYPE, tokenOut: TEST2, fee: 10000, recipient: account.address, amountIn: HYPE_IN, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n };
const { result: got2 } = await pub.simulateContract({ account, address: ROUTER, abi: R, functionName: "exactInputSingle", args: [p], value: HYPE_IN }).catch((e) => stop(`TEST2 swap doesn't simulate: ${e.shortMessage}`));
p.amountOutMinimum = (got2 * 97n) / 100n;
console.log(`TEST2   swap ${formatEther(HYPE_IN)} HYPE → ~${formatEther(got2)} TEST2 in pool ${TEST2_POOL}`);

// 2. LATCHED: sell to the curve, then roll
await pub.simulateContract({ account, address: V3PAD, abi: PAD, functionName: "sell", args: [LATCHED, SELL, 0n, account.address, deadline()] }).catch((e) => stop(`LATCHED sell doesn't simulate: ${e.shortMessage}`));
const [gross, fee] = await pub.readContract({ address: V3PAD, abi: PAD, functionName: "quoteSell", args: [LATCHED, SELL] });
const back = gross - fee;
console.log(`LATCHED sell ${formatEther(SELL)} $LATCHED → ~${formatEther(back)} LATCH to the curve · pool vs curve now ${(await drift()).toFixed(2)}% apart (a roll swaps past 1%)`);
if (!SEND) { console.log("simulation only: nothing sent. Add --send to do both."); process.exit(0); }

let h = await wallet.writeContract({ address: ROUTER, abi: R, functionName: "exactInputSingle", args: [p], value: HYPE_IN });
let r = await pub.waitForTransactionReceipt({ hash: h });
if (r.status !== "success") stop(`TEST2 swap reverted (${h}).`);
console.log(`TEST2   swapped ✓ ${h} · Swap events in pool: ${swapsIn(r, TEST2_POOL)}`);

h = await wallet.writeContract({ address: V3PAD, abi: PAD, functionName: "sell", args: [LATCHED, SELL, (back * 98n) / 100n, account.address, deadline()] });
r = await pub.waitForTransactionReceipt({ hash: h });
if (r.status !== "success") stop(`LATCHED sell reverted (${h}).`);
console.log(`LATCHED sold ✓ ${h} · pool vs curve now ${(await drift()).toFixed(2)}% apart`);

for (let i = 0; ; i++) {
  const [amt, ready] = await pub.readContract({ address: V3PAD, abi: PAD, functionName: "rollQuote", args: [LATCHED] });
  if (ready) break;
  if (amt === 0n && i > 2) stop("the Snowball pot is empty, so there's nothing to roll.");
  if (i === 0) console.log(`waiting for the roll window (pot ${formatEther(amt)} LATCH; rolls are once an hour)…`);
  if (i > 160) stop("waited 80 minutes for the roll window; run the runner or this script again later.");
  await new Promise((res) => setTimeout(res, 30_000));
}
const before = await drift();
h = await wallet.writeContract({ address: V3PAD, abi: PAD, functionName: "roll", args: [LATCHED], gas: 3_000_000n }).catch((e) => stop(`roll failed: ${e.shortMessage} (the runner may have rolled it first; check DexScreener)`));
r = await pub.waitForTransactionReceipt({ hash: h });
if (r.status !== "success") stop(`roll reverted (${h}).`);
console.log(`LATCHED rolled ✓ ${h} · gap was ${before.toFixed(2)}% · Swap events in pool: ${swapsIn(r, LATCHED_POOL)}`);
console.log(`deploy key now holds ${formatEther(await pub.readContract({ address: LATCHED, abi: ERC, functionName: "balanceOf", args: [account.address] }))} $LATCHED`);
console.log(`DexScreener (allow a few minutes):\n  https://dexscreener.com/elysium/${TEST2_POOL.toLowerCase()}\n  https://dexscreener.com/elysium/${LATCHED_POOL.toLowerCase()}`);
