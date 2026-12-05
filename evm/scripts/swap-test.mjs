// A small first swap in the TEST/WHYPE Uniswap v3 pool (Elysium), so DEX sites index it.
// Swaps 0.001 HYPE for TEST from the deploy key, through Uniswap's SwapRouter02 (it wraps HYPE itself).
//   ssh ops-host node /srv/latch/scripts/swap-test.mjs            dry run
//   ssh ops-host node /srv/latch/scripts/swap-test.mjs --send     does it
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http, parseAbi, parseEther, formatEther, defineChain } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const RPC = "https://rpc.elysium.kinetiq.xyz";
const TEST = "0x77429a6c5aD74D8E768F0012F7f96314d06C1036", WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const POOL = "0x0724945DF9A2CD87Af14C1234d86be0061fa0ABe", FACTORY = "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f";
const ROUTER = "0x2d01411773c8C24805306E89A41F7855C3c4Fe65"; // SwapRouter02 (Uniswap SDK, Elysium); checked below
const AMOUNT = parseEther("0.001"), FEE = 10000;
const stop = (m) => { console.error(`STOP: ${m} Nothing sent.`); process.exit(1); };
const R = parseAbi([
  "function factory() view returns (address)", "function factoryV2() view returns (address)", "function WETH9() view returns (address)",
  "struct ExactInputSingleParams { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }",
  "function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)",
]);
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const account = privateKeyToAccount(readFileSync(new URL("../keys/deployer-mainnet.key", import.meta.url), "utf8").trim());
const chain = defineChain({ id: 99901, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });

if ((await pub.readContract({ address: ROUTER, abi: R, functionName: "factory" })).toLowerCase() !== FACTORY.toLowerCase()) stop("the router isn't Uniswap's Elysium v3 router.");
if ((await pub.readContract({ address: ROUTER, abi: R, functionName: "WETH9" })).toLowerCase() !== WHYPE.toLowerCase()) stop("the router doesn't use WHYPE.");
const bal = await pub.getBalance({ address: account.address });
if (bal < AMOUNT + parseEther("0.0005")) stop(`the deploy key has ${formatEther(bal)} HYPE; it needs 0.0015.`);
const params = { tokenIn: WHYPE, tokenOut: TEST, fee: FEE, recipient: account.address, amountIn: AMOUNT, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n };
const { result: quoted } = await pub.simulateContract({ account, address: ROUTER, abi: R, functionName: "exactInputSingle", args: [params], value: AMOUNT }).catch((e) => stop(`the swap doesn't simulate: ${e.shortMessage}`));
params.amountOutMinimum = (quoted * 97n) / 100n;
console.log(`router ${ROUTER} · verified: Uniswap v3 on Elysium, wraps HYPE as WHYPE`);
console.log(`swap   0.001 HYPE → ~${formatEther(quoted)} TEST in pool ${POOL} (min ${formatEther(params.amountOutMinimum)})`);
console.log(`key    ${formatEther(bal)} HYPE before`);
if (!process.argv.includes("--send")) { console.log("dry run: nothing sent. Add --send to swap."); process.exit(0); }
const wallet = createWalletClient({ account, chain, transport: http(RPC) });
const hash = await wallet.writeContract({ address: ROUTER, abi: R, functionName: "exactInputSingle", args: [params], value: AMOUNT });
const r = await pub.waitForTransactionReceipt({ hash });
if (r.status !== "success") stop(`the swap reverted (${hash}).`);
const got = await pub.readContract({ address: TEST, abi: ERC20, functionName: "balanceOf", args: [account.address] });
console.log(`swapped: ${hash}`);
console.log(`deploy key now holds ${formatEther(got)} TEST`);
console.log(`DexScreener (allow a few minutes): https://dexscreener.com/elysium/${POOL.toLowerCase()}`);
