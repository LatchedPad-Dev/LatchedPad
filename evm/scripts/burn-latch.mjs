// Decision G-2 (d): once LATCH has moved, the HYPE meant for the buyback burns the new LATCH through
// LatchZapV6.burnLatch. This script sends it in small burns, each with a minimum, so a trade placed just before one
// makes it fail rather than overpay (review 24a N-6). It never sends more than HYPE given.
//   node scripts/burn-latch.mjs <HYPE>           dry run: prints the plan (burn sizes, LATCH each should burn)
//   node scripts/burn-latch.mjs <HYPE> --send    sends the burns one by one from KEY_FILE, logging each
// CHUNK_BPS (default 50): the most one burn spends, as a share of the curve's depth (virtual + real HYPE), in basis
// points. TOLERANCE_BPS (default 50): how far below the quote a burn may land. REHEARSE=1 RPC=… on the private fork.
// A burn that reverts (the price moved past its minimum) stops the run; the HYPE not yet sent stays in the wallet.
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, formatEther, parseEther, defineChain } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const REHEARSE = process.env.REHEARSE === "1";
const RPC = REHEARSE ? process.env.RPC || "http://127.0.0.1:18561" : "https://rpc.elysium.kinetiq.xyz";
const CHAIN_ID = REHEARSE ? 31337 : 99901;
const KEY_FILE = process.env.KEY_FILE || "/srv/latch/keys/deployer-mainnet.key";
const CHUNK_BPS = BigInt(process.env.CHUNK_BPS || "50"), TOL_BPS = BigInt(process.env.TOLERANCE_BPS || "50");
const stop = (m) => { console.error(`STOP: ${m}`); process.exit(1); };
const amountArg = process.argv[2];
if (!/^\d+(\.\d+)?$/.test(amountArg || "")) stop("give the HYPE to burn with, e.g. 0.5.");
const TOTAL = parseEther(amountArg);
if (CHUNK_BPS < 1n || CHUNK_BPS > 500n || TOL_BPS > 300n) stop("CHUNK_BPS must be 1 to 500 and TOLERANCE_BPS at most 300.");

const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Core = A("LatchPadV6"), Ext = A("LatchPadV5Ext"), Zap = A("LatchZapV6");
const PadAbi = [...Core.abi, ...Ext.abi.filter((e) => e.type !== "constructor" && !Core.abi.some((c) => c.type === e.type && c.name === e.name))];
const ZapAbi = [...Zap.abi, ...Core.abi.filter((e) => e.type === "error" && !Zap.abi.some((z) => z.type === "error" && z.name === e.name))];
const V6 = JSON.parse(fs.readFileSync(process.env.V6_RECORD || new URL(`../deployments/${CHAIN_ID}-v6.json`, import.meta.url), "utf8"));
if (!V6.zap) stop("the v6 record has no zap.");

const chain = defineChain({ id: CHAIN_ID, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 4, timeout: 120_000 }) });
if ((await pub.getChainId()) !== CHAIN_ID) stop(REHEARSE ? "not the local fork." : "not Elysium mainnet.");
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const L = await read(V6.pad, PadAbi, "latchV6");
if (/^0x0+$/.test(L)) stop("the new LATCH hasn't launched yet.");

async function plan() {
  const [, , vq, qr] = await read(V6.pad, PadAbi, "curves", [L]);
  const chunk = ((vq + qr) * CHUNK_BPS) / 10_000n;
  if (chunk === 0n) stop("the curve is too shallow to burn into.");
  return chunk;
}
const chunk = await plan();
const n = (TOTAL + chunk - 1n) / chunk;
console.log(`new LATCH ${L} · zap ${V6.zap} · ${formatEther(TOTAL)} HYPE in ${n} burn(s) of at most ${formatEther(chunk)} HYPE (${Number(CHUNK_BPS) / 100}% of the curve's depth) · each may land ${Number(TOL_BPS) / 100}% under its quote`);
const q0 = await read(V6.pad, PadAbi, "tokensForQuote", [L, TOTAL < chunk ? TOTAL : chunk]);
console.log(`first burn now: ${formatEther(q0)} new LATCH`);
if (!process.argv.includes("--send")) { console.log("dry run: nothing sent. Add --send to burn."); process.exit(0); }

if (!fs.existsSync(KEY_FILE)) stop(`no key at ${KEY_FILE}.`);
const account = privateKeyToAccount(fs.readFileSync(KEY_FILE, "utf8").trim());
const w = createWalletClient({ account, chain, transport: http(RPC, { timeout: 120_000 }) });
if ((await pub.getBalance({ address: account.address })) < TOTAL + parseEther("0.005")) stop(`${account.address} holds less than ${formatEther(TOTAL)} HYPE plus gas.`);
let left = TOTAL, burned = 0n;
while (left > 0n) {
  const size = left < chunk ? left : chunk;
  const quote = await read(V6.pad, PadAbi, "tokensForQuote", [L, size]);
  const min = (quote * (10_000n - TOL_BPS)) / 10_000n;
  const deadline = (await pub.getBlock()).timestamp + 600n; // the chain's time, not this machine's clock
  try { await pub.simulateContract({ account, address: V6.zap, abi: ZapAbi, functionName: "burnLatch", args: [min, deadline], value: size }); }
  catch (e) { stop(`the next burn would revert (${e.walk?.((x) => x?.data?.errorName)?.data?.errorName || e.shortMessage}); ${formatEther(left)} HYPE not sent, ${formatEther(burned)} new LATCH burned so far.`); }
  const hash = await w.writeContract({ address: V6.zap, abi: ZapAbi, functionName: "burnLatch", args: [min, deadline], value: size });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") stop(`burn reverted (${hash}); ${formatEther(left)} HYPE not sent, ${formatEther(burned)} new LATCH burned so far.`);
  left -= size; burned += quote;
  console.log(`BURNED  ${formatEther(size)} HYPE → about ${formatEther(quote)} new LATCH (at least ${formatEther(min)}) · tx ${hash}`);
}
console.log(`DONE    ${formatEther(TOTAL)} HYPE burned about ${formatEther(burned)} new LATCH`);
