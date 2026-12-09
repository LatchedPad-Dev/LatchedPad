// Gas, v5 against v4 (plan III.4: at most 2% regression on launch, buy and sell). Runs on the private mainnet fork
// after rehearse-v5.sh: the live v4 pad (deployments/99901-v4.json) and the rehearsed v5 pad (31337-v5.json) get the
// same launch, then the same buys, sells and transfers, each from fresh accounts. Fork only (chain 31337).
//   RPC=http://127.0.0.1:18559 node scripts/gas-v4-v5.mjs
import fs from "node:fs";
import { createPublicClient, createWalletClient, createTestClient, http, defineChain, parseEther, decodeEventLog } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const RPC = process.env.RPC || "http://127.0.0.1:18559";
const chain = defineChain({ id: 31337, name: "fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 300_000 }) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC, { timeout: 300_000 }) });
if ((await pub.getChainId()) !== 31337) { console.error("fork only"); process.exit(1); }
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const abiOf = (v) => { const C = A(`LatchPadV${v}`), X = A(`LatchPadV${v}Ext`), T = A(`LatchTokenV${v}`); return { pad: [...C.abi, ...X.abi.filter((e) => e.type !== "constructor" && !C.abi.some((c) => c.type === e.type && c.name === e.name))], token: T.abi }; };
const D = { 4: JSON.parse(fs.readFileSync(new URL("../deployments/99901-v4.json", import.meta.url), "utf8")), 5: JSON.parse(fs.readFileSync(new URL("../deployments/31337-v5.json", import.meta.url), "utf8")) };
const WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81", E = 10n ** 18n, M = 1_000_000n * E;
const acct = () => privateKeyToAccount(generatePrivateKey());
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC, { timeout: 300_000 }) });
const later = async () => (await pub.getBlock()).timestamp + 3600n;
async function send(a, address, abi, functionName, args = [], value) {
  const r = await pub.waitForTransactionReceipt({ hash: await w(a).writeContract({ address, abi, functionName, args, value, gas: 12_000_000n }) });
  if (r.status !== "success") throw new Error(`${functionName} reverted`);
  return r;
}
const claims = { flags: 0, maxTx: 0n, capStart: 0n, capEnd: 0n, rampSecs: 0, openTs: 0n, unlockTs: 0n, hoursStart: 0, hoursEnd: 0, weekdayMask: 0, lot: 0n };
const noDrop = { bps: 0, root: "0x" + "00".repeat(32), holdersOf: "0x0000000000000000000000000000000000000000", snapshotBlock: 0n };
const vaultCode = `0x363d3d373d3d3d363d73${"5a".repeat(20)}5af43d82803e903d91602b57fd5bf3`; // any clone; a venue on v4

async function measure(v) {
  const { pad: P, token: T } = abiOf(v), pad = D[v].pad;
  const [creator, alice, bob, carol] = Array.from({ length: 4 }, acct);
  for (const a of [creator, alice, bob, carol]) await tc.setBalance({ address: a.address, value: parseEther("100000") });
  const L = { name: "Gas", symbol: "GAS", uri: "", supply: 1_000_000_000n * E, claims, quote: WHYPE, virtualQuote: 300n * E, sniperBps: 0, sniperSecs: 0, rules: [],
    stages: [{ mcap: 0n, feeBps: 100, creatorBps: 5000, rewardsBps: 3000, burnBps: 1000 }], payees: [{ to: creator.address, bps: 10000 }],
    extra: { refBps: 0, loyaltyBps: 0, loyaltySecs: 0 }, dropCfg: noDrop, ...(v === 5 ? { pqCommit: "0x" + "00".repeat(32), migrate: { from: "0x0000000000000000000000000000000000000000", bps: 0 } } : {}) };
  const g = {};
  let r = await send(creator, pad, P, "launch", [L], BigInt(D[v].launchFee));
  g.launch = r.gasUsed;
  const t = r.logs.map((l) => { try { return decodeEventLog({ abi: P, ...l }); } catch { return null; } }).find((x) => x?.eventName === "Launched").args.token;
  const buy = async (a, amt) => { const [c, f] = await pub.readContract({ address: pad, abi: P, functionName: "quoteBuy", args: [t, amt] }); return (await send(a, pad, P, "buy", [t, amt, c + f, await later()], c + f)).gasUsed; };
  g["buy (first for the buyer)"] = await buy(alice, 5n * M);
  g["buy (second)"] = await buy(alice, 5n * M);
  g["buy (another buyer)"] = await buy(bob, 5n * M);
  g.sell = (await send(alice, pad, P, "sell", [t, M, 0n, alice.address, await later()])).gasUsed;
  g["transfer to a new wallet"] = (await send(alice, t, T, "transfer", [carol.address, M])).gasUsed;
  const vault = "0x" + (0xf00d0000n + BigInt(v)).toString(16).padStart(40, "0");
  await tc.setCode({ address: vault, bytecode: vaultCode });
  g["transfer to a vault-shaped clone (v5: wallet, v4: venue)"] = (await send(alice, t, T, "transfer", [vault, M])).gasUsed;
  return g;
}
const g4 = await measure(4), g5 = await measure(5);
let worst = 0;
console.log("action".padEnd(58), "v4".padStart(9), "v5".padStart(9), "change".padStart(8));
for (const k of Object.keys(g4)) {
  const d = (Number(g5[k] - g4[k]) / Number(g4[k])) * 100;
  if (["launch", "buy (first for the buyer)", "buy (second)", "buy (another buyer)", "sell"].includes(k)) worst = Math.max(worst, d);
  console.log(k.padEnd(58), String(g4[k]).padStart(9), String(g5[k]).padStart(9), `${d >= 0 ? "+" : ""}${d.toFixed(2)}%`.padStart(8));
}
console.log(worst <= 2 ? `OK: launch, buy and sell are within 2% of v4 (worst ${worst.toFixed(2)}%).` : `OVER: worst regression ${worst.toFixed(2)}% (limit 2%).`);
process.exit(worst <= 2 ? 0 : 1);
