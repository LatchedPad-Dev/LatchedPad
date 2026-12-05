// Launches TEST2 on Latch's pair pad (Elysium mainnet) from the deploy key, which pays the 0.1 HYPE launch fee and gas.
// Paired with HYPE, so the launch fee seeds its Snowball. Name "test 2", symbol "TEST2", 1,000,000,000 supply, no
// rules, 30 HYPE curve depth, 1% fee split: creator 30%, holder rewards 40%, burns 10%, Snowball 20% (after Latch's
// 0.1%). Same image as TEST; metadata at https://latchedpad.com/meta/test2.json.
//   ssh ops-host node /srv/latch/scripts/launch-test2.mjs           dry run: checks everything, sends nothing
//   ssh ops-host node /srv/latch/scripts/launch-test2.mjs --send    launches
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http, decodeEventLog, formatEther, defineChain } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const ELYSIUM = defineChain({ id: 99901, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: ["https://rpc.elysium.kinetiq.xyz"] } } });
const rec = JSON.parse(readFileSync(new URL("../deployments/99901-pair.json", import.meta.url), "utf8"));
const PAD = rec.pad;
const ABI = JSON.parse(readFileSync(new URL("../build/LatchPadPair.json", import.meta.url), "utf8")).abi;
const E = 10n ** 18n;
const COIN = { name: "test 2", symbol: "TEST2", uri: "https://latchedpad.com/meta/test2.json", supply: 1_000_000_000n * E, virtualQuote: 30n * E, feeBps: 100, creatorBps: 3000, rewardsBps: 4000, burnBps: 1000 };
const claims = { flags: 0, maxTx: 0n, capStart: 0n, capEnd: 0n, rampSecs: 0, openTs: 0n, unlockTs: 0n, hoursStart: 0, hoursEnd: 0, weekdayMask: 0, lot: 0n };
const stop = (m) => { console.error(`STOP: ${m} Nothing sent.`); process.exit(1); };

const account = privateKeyToAccount(readFileSync(new URL("../keys/deployer-mainnet.key", import.meta.url), "utf8").trim());
const pub = createPublicClient({ chain: ELYSIUM, transport: http(undefined, { retryCount: 4 }) });
if ((await pub.getChainId()) !== 99901) stop("not connected to Elysium.");
if (!ABI.some((x) => x.name === "buyBurn")) stop("the build isn't the pad with burns.");
const whype = await pub.readContract({ address: PAD, abi: ABI, functionName: "whype" });
const fee = await pub.readContract({ address: PAD, abi: ABI, functionName: "launchFee" });
const meta = await fetch(COIN.uri).then((r) => (r.ok ? r.json() : null)).catch(() => null);
if (!meta || meta.symbol !== COIN.symbol) stop(`the metadata at ${COIN.uri} isn't published yet.`);
const args = [COIN.name, COIN.symbol, COIN.uri, COIN.supply, claims, whype, COIN.virtualQuote, COIN.feeBps, COIN.creatorBps, COIN.rewardsBps, COIN.burnBps];
const [bal, gasPrice] = await Promise.all([pub.getBalance({ address: account.address }), pub.getGasPrice()]);
console.log(`pad      ${PAD} (pair pad with burns)`);
console.log(`from     ${account.address} (deploy key) · balance ${formatEther(bal)} HYPE`);
console.log(`coin     ${COIN.name} ($${COIN.symbol}) · supply 1,000,000,000 · no rules · paired with HYPE · curve 30 HYPE`);
console.log(`fee      1% · after Latch's 0.1%: creator 30% · holders 40% · burns 10% · Snowball 20%`);
console.log(`image    ${meta.image} (metadata ${COIN.uri})`);
console.log(`cost     launch fee ${formatEther(fee)} HYPE (seeds the Snowball) + gas`);
const gas = await pub.estimateContractGas({ account, address: PAD, abi: ABI, functionName: "launch", args, value: fee }).catch((e) => stop(`the launch doesn't simulate: ${e.shortMessage}`));
const need = fee + (gas * gasPrice * 3n) / 2n;
if (bal < need) stop(`the deploy key needs ${formatEther(need)} HYPE on Elysium and holds ${formatEther(bal)}; send it ${formatEther(need - bal)} more.`);
if (!process.argv.includes("--send")) { console.log("dry run: nothing sent. Add --send to launch."); process.exit(0); }

const wallet = createWalletClient({ account, chain: ELYSIUM, transport: http() });
const hash = await wallet.writeContract({ address: PAD, abi: ABI, functionName: "launch", args, value: fee, gas: (gas * 13n) / 10n });
const r = await pub.waitForTransactionReceipt({ hash });
if (r.status !== "success") stop(`launch reverted (${hash}).`);
let token;
for (const l of r.logs) { try { const d = decodeEventLog({ abi: ABI, ...l }); if (d.eventName === "Launched") token = d.args.token; } catch {} }
console.log(`LIVE     $TEST2 ${token} · tx ${hash}`);
console.log(`page     https://latchedpad.com/coin.html?c=${token}`);
