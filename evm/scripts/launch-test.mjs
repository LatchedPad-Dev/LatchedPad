// Launches the TEST coin on Latch (Elysium mainnet) from the deploy key, which pays the 0.1 HYPE
// launch fee and gas. Name "test", symbol "TEST", 1,000,000,000 supply, no rules, 30 HYPE curve
// depth, 15% creator share, image and metadata at https://latchedpad.com/meta/test.json.
//   ssh ops-host node /srv/latch/scripts/launch-test.mjs --send     (or --check for a dry run)
// The deploy key's job (deploying the contracts) is done, so sending from it no longer matters.
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http, parseAbi, decodeEventLog, formatEther, defineChain } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const ELYSIUM = defineChain({ id: 99901, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: ["https://rpc.elysium.kinetiq.xyz"] } } });
const PAD = "0x587Fdf18E66eC6249270217a8d887bd4c83D38F9";
const ABI = JSON.parse(readFileSync(new URL("../build/LatchPad.json", import.meta.url), "utf8")).abi;
const E = 10n ** 18n;
const COIN = { name: "test", symbol: "TEST", uri: "https://latchedpad.com/meta/test.json", supply: 1_000_000_000n * E, virtualHype: 30n * E, creatorShareBps: 1500 };
const claims = { flags: 0, maxTx: 0n, capStart: 0n, capEnd: 0n, rampSecs: 0, openTs: 0n, unlockTs: 0n, hoursStart: 0, hoursEnd: 0, weekdayMask: 0, lot: 0n };
const stop = (m) => { console.error(`STOP: ${m} Nothing sent.`); process.exit(1); };

const account = privateKeyToAccount(readFileSync(new URL("../keys/deployer-mainnet.key", import.meta.url), "utf8").trim());
const pub = createPublicClient({ chain: ELYSIUM, transport: http() });
if ((await pub.getChainId()) !== 99901) stop("not connected to Elysium.");
const fee = await pub.readContract({ address: PAD, abi: ABI, functionName: "launchFee" });
const args = [COIN.name, COIN.symbol, COIN.uri, COIN.supply, claims, COIN.virtualHype, COIN.creatorShareBps];
const [bal, gasPrice] = await Promise.all([pub.getBalance({ address: account.address }), pub.getGasPrice()]);
console.log(`from     ${account.address} (deploy key) · balance ${formatEther(bal)} HYPE`);
console.log(`coin     ${COIN.name} ($${COIN.symbol}) · supply 1,000,000,000 · no rules · curve 30 HYPE · creator share 15%`);
console.log(`image    https://latchedpad.com/meta/test.png (metadata ${COIN.uri})`);
console.log(`cost     launch fee ${formatEther(fee)} HYPE + gas`);
const gas = await pub.estimateContractGas({ account, address: PAD, abi: ABI, functionName: "launch", args, value: fee }).catch((e) => stop(`the launch doesn't simulate: ${e.shortMessage}`));
const need = fee + (gas * gasPrice * 3n) / 2n;
if (bal < need) stop(`the deploy key needs ${formatEther(need)} HYPE on Elysium and holds ${formatEther(bal)}; send it ${formatEther(need - bal)} more.`);
console.log(`gas      ~${gas} · dry run ok`);
if (!process.argv.includes("--send")) { console.log("check only: nothing sent. Add --send to launch."); process.exit(0); }

const wallet = createWalletClient({ account, chain: ELYSIUM, transport: http() });
const hash = await wallet.writeContract({ address: PAD, abi: ABI, functionName: "launch", args, value: fee, gas: (gas * 13n) / 10n });
console.log(`sent: ${hash}`);
const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
if (r.status !== "success") stop(`the launch reverted (${r.status}).`);
for (const l of r.logs) {
  try { const ev = decodeEventLog({ abi: ABI, data: l.data, topics: l.topics }); if (ev.eventName === "Launched") { console.log(`launched: ${ev.args.token}`); console.log(`page:     https://latchedpad.com/coin.html?c=${ev.args.token}`); } } catch {}
}
