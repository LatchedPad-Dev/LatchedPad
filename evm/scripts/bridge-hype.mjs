// Bridges the deploy key's HYPE from HyperEVM to Elysium through Kinetiq's canonical bridge,
// to the same address, so it can pay for the Latch deploy.
//   ssh -t ops-host node /srv/latch/scripts/bridge-hype.mjs          (asks you to type SEND)
//   add --check to see the plan and a dry run without sending, or --send to skip the SEND prompt
// It calls depositEth() on the Elysium Inbox on HyperEVM (an Arbitrum Orbit deposit): the HYPE is
// credited to this same address on Elysium, and the key sends nothing on Elysium, so its Elysium
// nonce stays 0 and the deploy addresses don't move. Before anything is signed it checks that the
// Inbox belongs to the Elysium rollup (chain 99901) and that the deposit simulates cleanly.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { createPublicClient, createWalletClient, http, parseAbi, encodeFunctionData, formatEther, defineChain } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const HYPEREVM = defineChain({ id: 999, name: "HyperEVM", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: ["https://rpc.hyperliquid.xyz/evm"] } } });
const ELYSIUM = defineChain({ id: 99901, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: ["https://rpc.elysium.kinetiq.xyz"] } } });
// from elysium.kinetiq.xyz/docs/contract-addresses (mainnet, on HyperEVM), re-checked on chain below
const INBOX = "0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff", BRIDGE = "0x503D572157113fAaaD4DbeD2647Bb10b949216B6", ROLLUP = "0x508C173dFe5F737B3493195Bf785d71fA76fD217";
const abi = parseAbi(["function bridge() view returns (address)", "function rollup() view returns (address)", "function chainId() view returns (uint256)", "function paused() view returns (bool)", "function depositEth() payable returns (uint256)"]);
const check = process.argv.includes("--check");
const stop = (m) => { console.error(`STOP: ${m} Nothing sent.`); process.exit(1); };

const account = privateKeyToAccount(readFileSync(new URL("../keys/deployer-mainnet.key", import.meta.url), "utf8").trim());
const hyper = createPublicClient({ chain: HYPEREVM, transport: http() });
const ely = createPublicClient({ chain: ELYSIUM, transport: http() });
const eq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

if ((await hyper.getChainId()) !== 999) stop("not connected to HyperEVM (999).");
const read = (address, functionName) => hyper.readContract({ address, abi, functionName });
if (!eq(await read(INBOX, "bridge"), BRIDGE)) stop("the Inbox doesn't point at the Elysium bridge.");
if (!eq(await read(BRIDGE, "rollup"), ROLLUP)) stop("the bridge doesn't point at the Elysium rollup.");
if ((await read(ROLLUP, "chainId")) !== 99901n) stop("the rollup isn't Elysium (99901).");
if (await read(INBOX, "paused")) stop("the bridge Inbox is paused.");

const [bal, gasPrice, elyBal, elyNonce] = await Promise.all([hyper.getBalance({ address: account.address }), hyper.getGasPrice(), ely.getBalance({ address: account.address }), ely.getTransactionCount({ address: account.address })]);
const data = encodeFunctionData({ abi, functionName: "depositEth" });
const gas = 150_000n, maxFee = (gasPrice * 15n) / 10n, cost = gas * maxFee, value = bal - cost;
if (value <= 0n) stop("nothing to bridge after gas.");
await hyper.call({ account: account.address, to: INBOX, data, value }).catch((e) => stop(`the deposit doesn't simulate: ${e.shortMessage}`));

console.log(`from      ${account.address} (the deploy key) on HyperEVM`);
console.log(`to        the same address on Elysium, through the Elysium Inbox ${INBOX}`);
console.log(`checked   Inbox -> Bridge ${BRIDGE} -> Rollup ${ROLLUP} -> chain 99901 · not paused · dry run ok`);
console.log(`bridging  ${formatEther(value)} HYPE  (keeps ${formatEther(cost)} HYPE for gas)`);
console.log(`Elysium   balance now ${formatEther(elyBal)} HYPE`);
if (check) { console.log("check only: nothing sent."); process.exit(0); }

if (!process.argv.includes("--send")) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ans = (await rl.question("Type SEND to bridge it: ")).trim(); rl.close();
  if (ans !== "SEND") { console.log("Not sent."); process.exit(0); }
}
const wallet = createWalletClient({ account, chain: HYPEREVM, transport: http() });
const hash = await wallet.sendTransaction({ to: INBOX, data, value, gas, maxFeePerGas: maxFee, maxPriorityFeePerGas: maxFee < gasPrice ? maxFee : gasPrice });
console.log(`sent on HyperEVM: ${hash}`);
const r = await hyper.waitForTransactionReceipt({ hash, timeout: 180_000 });
if (r.status !== "success") stop(`the deposit transaction failed (${r.status}).`);
console.log(`confirmed on HyperEVM in block ${r.blockNumber}. Waiting for it on Elysium (usually a few minutes)…`);
for (let i = 0; i < 120; i++) {
  const b = await ely.getBalance({ address: account.address }).catch(() => elyBal);
  if (b > elyBal) {
    const n = await ely.getTransactionCount({ address: account.address });
    console.log(`arrived on Elysium: ${formatEther(b)} HYPE`);
    process.exit(0);
  }
  await new Promise((s) => setTimeout(s, 10_000));
}
console.log("Not on Elysium yet after 20 minutes. The deposit is confirmed on HyperEVM; it will arrive. Check again later."); process.exit(2);
