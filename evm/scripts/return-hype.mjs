// Sends the deploy key's HYPE on HyperEVM (chain 999) back to a wallet you name, minus gas.
// It signs only on HyperEVM: it refuses any other chain, so the key's Elysium nonce stays at 0
// and the Latch deploy addresses don't move. It asks you to type SEND before anything is sent.
//   ssh -t ops-host node /srv/latch/scripts/return-hype.mjs 0xYourWallet
//   add --check to see the plan without sending
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { createPublicClient, createWalletClient, http, isAddress, getAddress, formatEther, defineChain } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const HYPEREVM = defineChain({ id: 999, name: "HyperEVM", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: ["https://rpc.hyperliquid.xyz/evm"] } } });
const [to, flag] = process.argv.slice(2);
if (!to || !isAddress(to)) { console.error("usage: node return-hype.mjs 0xYourWallet [--check]"); process.exit(1); }
const dest = getAddress(to);
const account = privateKeyToAccount(readFileSync(new URL("../keys/deployer-mainnet.key", import.meta.url), "utf8").trim());
if (dest === account.address) { console.error("STOP: that is the deploy key itself."); process.exit(1); }
const pub = createPublicClient({ chain: HYPEREVM, transport: http() });

const chainId = await pub.getChainId();
if (chainId !== 999) { console.error(`STOP: connected to chain ${chainId}, not HyperEVM (999). Nothing sent.`); process.exit(1); }
const [bal, gasPrice, nonce] = await Promise.all([pub.getBalance({ address: account.address }), pub.getGasPrice(), pub.getTransactionCount({ address: account.address })]);
const gas = 21_000n, maxFee = (gasPrice * 15n) / 10n, cost = gas * maxFee, value = bal - cost;
console.log(`from     ${account.address} (the deploy key) on HyperEVM`);
console.log(`to       ${dest}`);
console.log(`balance  ${formatEther(bal)} HYPE`);
console.log(`sending  ${value > 0n ? formatEther(value) : "0"} HYPE  (keeps ${formatEther(cost)} HYPE for gas)`);
console.log(`chain    HyperEVM (999) · this key's HyperEVM nonce ${nonce} · its Elysium nonce is not touched`);
if (value <= 0n) { console.error("STOP: nothing to send after gas."); process.exit(1); }
if (flag === "--check") { console.log("check only: nothing sent."); process.exit(0); }

const rl = createInterface({ input: process.stdin, output: process.stdout });
const ans = (await rl.question("Type SEND to send it: ")).trim(); rl.close();
if (ans !== "SEND") { console.log("Not sent."); process.exit(0); }
const wallet = createWalletClient({ account, chain: HYPEREVM, transport: http() });
const hash = await wallet.sendTransaction({ to: dest, value, gas, maxFeePerGas: maxFee, maxPriorityFeePerGas: maxFee < gasPrice ? maxFee : gasPrice });
console.log(`sent: ${hash}`);
const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
console.log(r.status === "success" ? `confirmed in block ${r.blockNumber}` : `the transaction failed: ${r.status}`);
