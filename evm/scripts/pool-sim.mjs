// Read-only rehearsal of pool-test.mjs against live mainnet state: simulates the curve buy, then gives the
// deploy key the resulting TEST (and the NPM allowance) through eth_call state overrides only, and simulates
// the exact pool-creation + liquidity multicall. Nothing is signed or sent.
import { readFileSync } from "node:fs";
import { createPublicClient, http, parseAbi, encodeFunctionData, encodeAbiParameters, keccak256, toHex, formatEther, decodeFunctionResult } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const pub = createPublicClient({ transport: http("https://rpc.elysium.kinetiq.xyz") });
const PAD = "0x587Fdf18E66eC6249270217a8d887bd4c83D38F9", TEST = "0x77429a6c5aD74D8E768F0012F7f96314d06C1036", WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const NPM = "0xF025e0Fe9E331A0eF05c2ad3C4E9C64b625cda6f", FEE = 10000, TICK = 887200, GAS_RESERVE = 6n * 10n ** 15n;
const PAD_ABI = JSON.parse(readFileSync(new URL("../build/LatchPad.json", import.meta.url), "utf8")).abi;
const NPM_ABI = parseAbi([
  "function createAndInitializePoolIfNecessary(address token0, address token1, uint24 fee, uint160 sqrtPriceX96) payable returns (address pool)",
  "struct MintParams { address token0; address token1; uint24 fee; int24 tickLower; int24 tickUpper; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; address recipient; uint256 deadline; }",
  "function mint(MintParams params) payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function refundETH() payable", "function multicall(bytes[] data) payable returns (bytes[] results)",
]);
const me = privateKeyToAccount(readFileSync(new URL("../keys/deployer-mainnet.key", import.meta.url), "utf8").trim()).address;
const bal = await pub.getBalance({ address: me });
const spend = bal - GAS_RESERVE, buyHype = spend / 2n, poolHype = spend - buyHype;
const out = await pub.readContract({ address: PAD, abi: PAD_ABI, functionName: "tokensForHype", args: [TEST, buyHype] });
const [cost, fee] = await pub.readContract({ address: PAD, abi: PAD_ABI, functionName: "quoteBuy", args: [TEST, out] });
const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
await pub.simulateContract({ account: me, address: PAD, abi: PAD_ABI, functionName: "buy", args: [TEST, out, deadline], value: ((cost + fee) * 101n) / 100n });
console.log(`1. buy simulates ok: ${formatEther(out)} TEST for ${formatEther(cost + fee)} HYPE`);

// price after the buy: virtual constant product, (V+H+cost) / (tokenReserve - out)
const c = await pub.readContract({ address: PAD, abi: PAD_ABI, functionName: "curves", args: [TEST] });
const depth = c[1] + c[2] + cost, tokens = c[3] - out;
const priceE18 = (depth * 10n ** 18n) / tokens;
const sqrt = (n) => { if (n < 2n) return n; let x = n, y = (x + 1n) / 2n; while (y < x) { x = y; y = (x + n / x) / 2n; } return x; };
const sqrtPriceX96 = sqrt((priceE18 * 2n ** 192n) / 10n ** 18n); // TEST is token0, WHYPE token1
// pretend, for this call only, that the deploy key holds the TEST and has approved the NPM
const NS = 0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n;
const balSlot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [me, NS]));
const allowOuter = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [me, NS + 1n]));
const allowSlot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [NPM, allowOuter]));
const calls = [
  encodeFunctionData({ abi: NPM_ABI, functionName: "createAndInitializePoolIfNecessary", args: [TEST, WHYPE, FEE, sqrtPriceX96] }),
  encodeFunctionData({ abi: NPM_ABI, functionName: "mint", args: [{ token0: TEST, token1: WHYPE, fee: FEE, tickLower: -TICK, tickUpper: TICK, amount0Desired: out, amount1Desired: poolHype, amount0Min: 0n, amount1Min: 0n, recipient: me, deadline }] }),
  encodeFunctionData({ abi: NPM_ABI, functionName: "refundETH" }),
];
const { data } = await pub.call({ account: me, to: NPM, data: encodeFunctionData({ abi: NPM_ABI, functionName: "multicall", args: [calls] }), value: poolHype,
  stateOverride: [{ address: TEST, stateDiff: [{ slot: balSlot, value: toHex(out, { size: 32 }) }, { slot: allowSlot, value: toHex(out, { size: 32 }) }] }] });
const [results] = decodeFunctionResult({ abi: NPM_ABI, functionName: "multicall", data });
const pool = decodeFunctionResult({ abi: NPM_ABI, functionName: "createAndInitializePoolIfNecessary", data: results[0] });
const [tokenId, liquidity, a0, a1] = decodeFunctionResult({ abi: NPM_ABI, functionName: "mint", data: results[1] });
console.log(`2. pool would be created at ${pool}, priced ${formatEther(priceE18)} HYPE per TEST`);
console.log(`3. liquidity simulates ok: position #${tokenId}, liquidity ${liquidity}, deposits ${formatEther(a0)} TEST + ${formatEther(a1)} WHYPE`);
console.log(`   unused HYPE refunded: ${formatEther(poolHype - a1)}`);
