// Opens a TEST/WHYPE pool on Uniswap v3 (Elysium) with the deploy key's HYPE, so DEX sites can index TEST.
//   ssh ops-host node /srv/latch/scripts/pool-test.mjs            dry run: shows the plan
//   ssh ops-host node /srv/latch/scripts/pool-test.mjs --send     does it
// Steps: buy TEST on the Latch curve with about half the spendable HYPE; create the 1% TEST/WHYPE pool at
// the curve's price after that buy; add full-range liquidity with the TEST bought and the other half in
// HYPE (Uniswap wraps it to WHYPE); return any unused HYPE. RPC can be overridden with RPC=… for a fork.
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http, parseAbi, formatEther, defineChain, encodeFunctionData } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const RPC = process.env.RPC || "https://rpc.elysium.kinetiq.xyz";
const PAD = "0x587Fdf18E66eC6249270217a8d887bd4c83D38F9", TEST = "0x77429a6c5aD74D8E768F0012F7f96314d06C1036";
const WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const FACTORY = "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f", NPM = "0xF025e0Fe9E331A0eF05c2ad3C4E9C64b625cda6f"; // Uniswap v3 on Elysium (NPM.factory() and WETH9() checked on chain)
const FEE = 10000, TICK = 887200; // 1% tier, spacing 200; full range
const GAS_RESERVE = 6n * 10n ** 15n; // 0.006 HYPE kept for gas
const send = process.argv.includes("--send");
const stop = (m) => { console.error(`STOP: ${m}${send ? "" : " (dry run)"}`); process.exit(1); };

const PAD_ABI = JSON.parse(readFileSync(new URL("../build/LatchPad.json", import.meta.url), "utf8")).abi;
const ERC20 = parseAbi(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)"]);
const FAC = parseAbi(["function getPool(address,address,uint24) view returns (address)"]);
const POOL = parseAbi(["function liquidity() view returns (uint128)", "function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)"]);
const NPM_ABI = parseAbi([
  "function createAndInitializePoolIfNecessary(address token0, address token1, uint24 fee, uint160 sqrtPriceX96) payable returns (address pool)",
  "struct MintParams { address token0; address token1; uint24 fee; int24 tickLower; int24 tickUpper; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; address recipient; uint256 deadline; }",
  "function mint(MintParams params) payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function refundETH() payable",
  "function multicall(bytes[] data) payable returns (bytes[] results)",
]);

const account = privateKeyToAccount(readFileSync(new URL("../keys/deployer-mainnet.key", import.meta.url), "utf8").trim());
const pub = createPublicClient({ transport: http(RPC) });
const chain = defineChain({ id: await pub.getChainId(), name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const wallet = createWalletClient({ account, chain, transport: http(RPC) });
const wait = async (hash, what) => { const r = await pub.waitForTransactionReceipt({ hash }); if (r.status !== "success") stop(`${what} reverted (${hash}).`); console.log(`  ${what}: ${hash}`); return r; };

const existing = await pub.readContract({ address: FACTORY, abi: FAC, functionName: "getPool", args: [TEST, WHYPE, FEE] });
if (existing !== "0x0000000000000000000000000000000000000000") {
  const liq = await pub.readContract({ address: existing, abi: POOL, functionName: "liquidity" });
  if (liq > 0n) { console.log(`A TEST/WHYPE 1% pool already exists with liquidity: ${existing}. Nothing to do.`); process.exit(0); }
}
const bal = await pub.getBalance({ address: account.address });
const spend = bal - GAS_RESERVE;
if (spend < 10n ** 15n * 4n) stop(`the deploy key holds ${formatEther(bal)} HYPE; that leaves too little after gas.`);
const buyHype = spend / 2n, poolHype = spend - buyHype;
const out = await pub.readContract({ address: PAD, abi: PAD_ABI, functionName: "tokensForHype", args: [TEST, buyHype] });
const [cost, fee] = await pub.readContract({ address: PAD, abi: PAD_ABI, functionName: "quoteBuy", args: [TEST, out] });
console.log(`deploy key ${account.address} · ${formatEther(bal)} HYPE (keeps ${formatEther(GAS_RESERVE)} for gas)`);
console.log(`1. buy    ${formatEther(out)} TEST on the Latch curve for ${formatEther(cost + fee)} HYPE`);
console.log(`2. pool   TEST/WHYPE, Uniswap v3, 1% fee, priced from the curve`);
console.log(`3. add    full-range liquidity: those TEST + up to ${formatEther(poolHype)} HYPE (as WHYPE); unused HYPE comes back`);
if (!send) { console.log("dry run: nothing sent. Add --send to do it."); process.exit(0); }

// 1. buy on the curve
const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
await wait(await wallet.writeContract({ address: PAD, abi: PAD_ABI, functionName: "buy", args: [TEST, out, deadline], value: ((cost + fee) * 101n) / 100n }), "bought TEST");
const testBal = await pub.readContract({ address: TEST, abi: ERC20, functionName: "balanceOf", args: [account.address] });
// price after the buy, in WHYPE per TEST; TEST sorts first, so price = token1/token0
const priceE18 = await pub.readContract({ address: PAD, abi: PAD_ABI, functionName: "priceE18", args: [TEST] });
const [token0, token1] = BigInt(TEST) < BigInt(WHYPE) ? [TEST, WHYPE] : [WHYPE, TEST];
const ratioE18 = token0 === TEST ? priceE18 : (10n ** 36n) / priceE18;
const sqrt = (n) => { if (n < 2n) return n; let x = n, y = (x + 1n) / 2n; while (y < x) { x = y; y = (x + n / x) / 2n; } return x; };
const sqrtPriceX96 = (sqrt(ratioE18 * 2n ** 192n / 10n ** 18n));
console.log(`  curve price ${formatEther(priceE18)} HYPE per TEST · ${formatEther(testBal)} TEST to deposit`);
// 2 + 3. approve TEST, then create the pool and add liquidity in one call
await wait(await wallet.writeContract({ address: TEST, abi: ERC20, functionName: "approve", args: [NPM, testBal] }), "approved TEST");
const amt0 = token0 === TEST ? testBal : poolHype, amt1 = token0 === TEST ? poolHype : testBal;
const calls = [
  encodeFunctionData({ abi: NPM_ABI, functionName: "createAndInitializePoolIfNecessary", args: [token0, token1, FEE, sqrtPriceX96] }),
  encodeFunctionData({ abi: NPM_ABI, functionName: "mint", args: [{ token0, token1, fee: FEE, tickLower: -TICK, tickUpper: TICK, amount0Desired: amt0, amount1Desired: amt1, amount0Min: 0n, amount1Min: 0n, recipient: account.address, deadline }] }),
  encodeFunctionData({ abi: NPM_ABI, functionName: "refundETH" }),
];
await wait(await wallet.writeContract({ address: NPM, abi: NPM_ABI, functionName: "multicall", args: [calls], value: poolHype }), "pool created and liquidity added");
const pool = await pub.readContract({ address: FACTORY, abi: FAC, functionName: "getPool", args: [TEST, WHYPE, FEE] });
const liq = await pub.readContract({ address: pool, abi: POOL, functionName: "liquidity" });
const left = await pub.getBalance({ address: account.address });
console.log(`pool:      ${pool}`);
console.log(`liquidity: ${liq} · deploy key now ${formatEther(left)} HYPE`);
console.log(`DexScreener: https://dexscreener.com/elysium/${pool.toLowerCase()} (shows after the first swap)`);
