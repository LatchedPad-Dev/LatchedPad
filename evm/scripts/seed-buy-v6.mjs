// Decision G-5 (a): right after the new LATCH launches, Latch's vault v2 buys SEED HYPE of it on the curve, so holders
// who move early have HYPE to sell into. The buy is signed offline ("Buy a coin on a Latch curve" on the signer v2 page);
// any account can send the signed data to the vault. This script never signs.
//   node scripts/seed-buy-v6.mjs <new LATCH> <Latch's vault v2>                 prints what to type on the signer page
//   node scripts/seed-buy-v6.mjs <new LATCH> <Latch's vault v2> --send <file>   checks the signed data in <file>, then sends it
// SEED (default 2) is the HYPE to spend; the page's maximum is SEED + 5%, and the pad returns what the buy doesn't use.
// The vault needs that maximum in HYPE before the buy. REHEARSE=1 RPC=… on the private fork. KEY_FILE pays the gas.
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, formatEther, parseEther, defineChain, parseAbi, decodeFunctionData, decodeAbiParameters, getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const REHEARSE = process.env.REHEARSE === "1";
const RPC = REHEARSE ? process.env.RPC || "http://127.0.0.1:18561" : "https://rpc.elysium.kinetiq.xyz";
const CHAIN_ID = REHEARSE ? 31337 : 99901;
const KEY_FILE = process.env.KEY_FILE || "/srv/latch/keys/deployer-mainnet.key";
const stop = (m) => { console.error(`STOP: ${m} Nothing sent.`); process.exit(1); };
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const [tokenArg, vaultArg] = process.argv.slice(2);
if (!/^0x[0-9a-fA-F]{40}$/.test(tokenArg || "") || !/^0x[0-9a-fA-F]{40}$/.test(vaultArg || "")) stop("give the new LATCH's address and Latch's vault v2 address.");
const NEW = getAddress(tokenArg), VAULT = getAddress(vaultArg);
const SEED = parseEther(process.env.SEED || "2"), MAX = (SEED * 105n) / 100n;
const sendAt = process.argv.indexOf("--send");

const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Core = A("LatchPadV6"), Ext = A("LatchPadV5Ext"), Token = A("LatchTokenV6");
const PQB = process.env.PQ_BUILD || new URL("../../pq/build/", import.meta.url).pathname;
const VA = JSON.parse(fs.readFileSync(`${PQB}/LatchPQVaultV2.json`, "utf8"));
const ERRS = [Token, VA].flatMap((x) => x.abi.filter((e) => e.type === "error"));
const PadAbi = [...Core.abi, ...Ext.abi.filter((e) => e.type !== "constructor" && !Core.abi.some((c) => c.type === e.type && c.name === e.name)), ...ERRS];
const VaultAbi = [...VA.abi, ...ERRS.filter((e) => !VA.abi.some((x) => x.type === "error" && x.name === e.name))];
const V6 = JSON.parse(fs.readFileSync(process.env.V6_RECORD || new URL(`../deployments/${CHAIN_ID}-v6.json`, import.meta.url), "utf8"));

const chain = defineChain({ id: CHAIN_ID, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 4, timeout: 120_000 }) });
if ((await pub.getChainId()) !== CHAIN_ID) stop(REHEARSE ? "not the local fork." : "not Elysium mainnet.");
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const erc = parseAbi(["function balanceOf(address) view returns (uint256)"]);

// checks: the vault is a vault v2 and the coin's fee seat; the coin is on the v6 pad and paired with HYPE
if (!(await read(V6.vaultFactoryV2, parseAbi(["function isVault(address) view returns (bool)"]), "isVault", [VAULT]))) stop(`${VAULT} is not a vault from the vault v2 factory ${V6.vaultFactoryV2}.`);
const cv = await read(V6.pad, PadAbi, "curves", [NEW]);
if (!same(cv[1], V6.deps.whype)) stop(`${NEW} is not a HYPE coin on the v6 pad ${V6.pad}.`);
// a COMMITTED vault queues trades for 30 days, and the signed trade's 24-hour deadline would have passed (audits/24 L-2)
if (await read(VAULT, parseAbi(["function committed() view returns (bool)"]), "committed")) stop(`${VAULT} is COMMITTED: it queues trades for 30 days and this buy would expire in the queue. Use a vault that isn't COMMITTED.`);
const price = (c) => Number(formatEther(c[2] + c[3])) / Number(formatEther(c[4]));
const bal = await pub.getBalance({ address: VAULT });
const outNow = await read(V6.pad, PadAbi, "tokensForQuote", [NEW, SEED]);
const [costNow, feeNow] = await read(V6.pad, PadAbi, "quoteBuy", [NEW, outNow]);
console.log(`coin     ${NEW} · price now ${price(cv).toExponential(4)} HYPE · curve holds ${formatEther(cv[3])} HYPE from buyers`);
console.log(`vault    ${VAULT} · holds ${formatEther(bal)} HYPE${bal < MAX ? ` · NEEDS ${formatEther(MAX)} HYPE: send it ${formatEther(MAX - bal)} more first` : ""}`);

if (sendAt < 0) {
  const whole = outNow / 10n ** 18n; // whole coins, rounded down
  console.log(`buy      ${formatEther(SEED)} HYPE buys ${whole.toLocaleString("en")} coins now (cost ${formatEther(costNow)} + fee ${formatEther(feeNow)})`);
  console.log(`\nOn the offline signer v2, step 4, "Buy a coin on a Latch curve":`);
  console.log(`  Coin address        ${NEW}`);
  console.log(`  Pad version         6`);
  console.log(`  Coins to buy        ${whole}`);
  console.log(`  Most HYPE to pay    ${formatEther(MAX)}`);
  console.log(`  Valid for (hours)   1, or more if the data takes longer to reach this box (at most 24)`);
  console.log(`If others buy first, the buy costs more; up to ${formatEther(MAX)} HYPE it still runs, above that it reverts and nothing is spent.`);
  console.log(`dry run: nothing sent. Save the page's transaction data to a file, then run again with --send <file>.`);
  process.exit(0);
}

// --send: the signed data must be executePQ(BUY_CURVE) on the v6 pad, for this coin, paying HYPE, within MAX
const file = process.argv[sendAt + 1];
if (!file || !fs.existsSync(file)) stop("give the file with the signer page's transaction data after --send.");
const data = fs.readFileSync(file, "utf8").trim();
if (!/^0x[0-9a-fA-F]+$/.test(data)) stop("the file is not transaction data (0x…).");
let call;
try { call = decodeFunctionData({ abi: VaultAbi, data }); } catch { stop("the data is not a vault v2 call."); }
if (call.functionName !== "executePQ") stop(`the data calls ${call.functionName}, not executePQ.`);
const [a, deadline] = call.args;
if (Number(a.kind) !== 19) stop(`the signed action is kind ${a.kind}, not BUY_CURVE (19).`);
const [ver, token, quote, tokensOut, maxIn, payDeadline] = decodeAbiParameters(["uint8", "address", "address", "uint256", "uint256", "uint256"].map((type) => ({ type })), a.payload);
if (ver !== 6) stop(`the buy is for pad version ${ver}, not 6.`);
if (!same(token, NEW)) stop(`the buy is for ${token}, not ${NEW}.`);
if (!same(quote, "0x0000000000000000000000000000000000000000")) stop("the buy does not pay in HYPE.");
if (maxIn > MAX) stop(`the buy may pay up to ${formatEther(maxIn)} HYPE, more than ${formatEther(MAX)}.`);
const now = (await pub.getBlock()).timestamp;
if (deadline <= now || payDeadline <= now) stop(`the signature expired at ${new Date(Number(deadline < payDeadline ? deadline : payDeadline) * 1000).toISOString()}. Sign again (the page then needs "Burn the pending signature" first, after it expires).`);
if (bal < maxIn) stop(`the vault holds ${formatEther(bal)} HYPE and the buy may need ${formatEther(maxIn)}: send it ${formatEther(maxIn - bal)} more first.`);
const [cost, fee] = await read(V6.pad, PadAbi, "quoteBuy", [NEW, tokensOut]);
if (cost + fee > maxIn) stop(`buying ${formatEther(tokensOut)} now costs ${formatEther(cost + fee)} HYPE, more than the signed ${formatEther(maxIn)}: someone bought first. Run the dry run again and sign new numbers.`);
console.log(`signed   BUY_CURVE ${formatEther(tokensOut)} coins for at most ${formatEther(maxIn)} HYPE · costs ${formatEther(cost + fee)} now · valid until ${new Date(Number(deadline) * 1000).toISOString()}`);

const account = privateKeyToAccount(fs.readFileSync(KEY_FILE, "utf8").trim());
let gas;
try { gas = await pub.estimateGas({ account, to: VAULT, data }); } catch (e) { stop(`the vault refuses it: ${e.walk?.((x) => x?.data?.errorName)?.data?.errorName || e.shortMessage || e.message}.`); }
const w = createWalletClient({ account, chain, transport: http(RPC, { timeout: 120_000 }) });
const r = await pub.waitForTransactionReceipt({ hash: await w.sendTransaction({ to: VAULT, data, gas: (gas * 13n) / 10n }) });
if (r.status !== "success") stop(`the transaction reverted (${r.transactionHash}).`);
const got = await read(NEW, erc, "balanceOf", [VAULT]);
const c2 = await read(V6.pad, PadAbi, "curves", [NEW]);
console.log(`LIVE     seed buy · vault holds ${formatEther(got)} new LATCH and ${formatEther(await pub.getBalance({ address: VAULT }))} HYPE · price ${price(c2).toExponential(4)} HYPE (×${(price(c2) / price(cv)).toFixed(2)}) · curve holds ${formatEther(c2[3])} HYPE · gas ${r.gasUsed} · tx ${r.transactionHash}`);
