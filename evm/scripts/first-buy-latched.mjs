// First $LATCHED buy from the deploy key, paying HYPE through LatchZap (HYPE -> LATCH on Montra -> $LATCHED).
// Its fee seeds the coin's Snowball pot, and the runner's next pass rolls it, creating the $LATCHED/LATCH pool.
//   node scripts/first-buy-latched.mjs 0.05          simulate only: shows what you'd get, sends nothing
//   node scripts/first-buy-latched.mjs 0.05 --send   sends the buy
import fs from "fs";
import { createPublicClient, createWalletClient, http, parseEther, formatEther, defineChain, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const COIN = "0x28999833e0fD10A6961a1143FF0eD8E84c788f52";
const ZAP = "0x53733E5C92Fed2a92A77f0484733217057d6b3eB";
const PAD = "0x217C04C8CfFEBd4621d62B882Bac2F2354F9e736";
const RPC = "https://rpc.elysium.kinetiq.xyz";
const hype = process.argv[2], SEND = process.argv.includes("--send");
if (!hype || isNaN(Number(hype)) || Number(hype) <= 0 || Number(hype) > 0.15) { console.log("usage: node scripts/first-buy-latched.mjs <HYPE, at most 0.15> [--send]"); process.exit(1); }

const chain = defineChain({ id: 99901, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
const account = privateKeyToAccount(fs.readFileSync(new URL("../keys/deployer-mainnet.key", import.meta.url), "utf8").trim());
const zapAbi = parseAbi(["function buy(address coin, uint256 tokensOut, uint256 minTokens, uint256 deadline) payable returns (uint256 out)"]);
const padAbi = parseAbi(["function rollQuote(address token) view returns (uint256 amount, bool ready)"]);
const erc = parseAbi(["function balanceOf(address) view returns (uint256)", "function totalSupply() view returns (uint256)"]);

const value = parseEther(hype);
const bal = await pub.getBalance({ address: account.address });
console.log(`wallet ${account.address} holds ${formatEther(bal)} HYPE · buying with ${hype} HYPE`);
if (bal < value + parseEther("0.03")) { console.log("not enough HYPE left for this buy plus gas headroom"); process.exit(1); }

const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
const { result: out } = await pub.simulateContract({ account, address: ZAP, abi: zapAbi, functionName: "buy", args: [COIN, 0n, 0n, deadline], value });
const min = (out * 99n) / 100n, supply = await pub.readContract({ address: COIN, abi: erc, functionName: "totalSupply" });
console.log(`expect ≈ ${formatEther(out)} $LATCHED (${(Number(out * 10000n / supply) / 100).toFixed(2)}% of supply) · accept at least ${formatEther(min)}`);
if (!SEND) { console.log("simulation only; add --send to buy"); process.exit(0); }

const w = createWalletClient({ account, chain, transport: http(RPC) });
const hash = await w.writeContract({ address: ZAP, abi: zapAbi, functionName: "buy", args: [COIN, 0n, min, deadline], value, gas: 1_500_000n });
console.log("sent", hash);
const r = await pub.waitForTransactionReceipt({ hash });
console.log("status", r.status, "· block", r.blockNumber);
console.log("now holds", formatEther(await pub.readContract({ address: COIN, abi: erc, functionName: "balanceOf", args: [account.address] })), "$LATCHED");
const [pot, ready] = await pub.readContract({ address: PAD, abi: padAbi, functionName: "rollQuote", args: [COIN] });
console.log(`Snowball pot ${formatEther(pot)} LATCH · roll ready: ${ready} (the runner rolls it within ~30s, creating the pool)`);
