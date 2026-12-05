// Deploy the second v3 launcher: the same LatchPadV3 rules and coins, plus every launch opens its own Uniswap pool in
// the launch transaction (LATCH pairs swap the HYPE launch fee for LATCH on Montra to fill the Snowball first). It
// reuses the live rule library and LatchTokenV3 implementation from deployments/99901-v3.json (they only ever talk to
// a coin's own pad), and deploys the new pad and its LatchZap. The first v3 launcher (Latch Coin's) stays as it is.
//   ssh ops-host TREASURY=0x… node /srv/latch/scripts/deploy-v3b.mjs           dry run: checks everything, sends nothing
//   ssh ops-host TREASURY=0x… node /srv/latch/scripts/deploy-v3b.mjs --send    deploys
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, formatEther, defineChain, getContractAddress, parseAbi, encodeAbiParameters, parseAbiParameters, keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const REHEARSE = process.env.REHEARSE === "1";
const RPC = REHEARSE ? process.env.RPC || "http://127.0.0.1:18548" : "https://rpc.elysium.kinetiq.xyz";
const V1_PAD = "0x587Fdf18E66eC6249270217a8d887bd4c83D38F9", SNOW_PAD = "0xe509b40f366593E8B94c1273BF5A496E5337f9AA";
const LATCH = "0x6940e31950470d61731a79bd0c9aa556b4aa8ef4", WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const FACTORY = "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f", NPM = "0xF025e0Fe9E331A0eF05c2ad3C4E9C64b625cda6f";
const INIT_HASH = "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54";
const PM = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1", HOOK = "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC", V4_FEE = 8388608, V4_SPACING = 200;
const RULES = ["RuleFomoBuys", "RuleSellCooldown", "RuleDailySellCap", "RuleAntiBundle", "RuleHolderGated", "RuleBlocklist", "RuleAllowlist", "RuleWalletsOnly", "RuleVenueLock", "RuleNoDust", "RuleRedLight", "RuleLatchOnly"];
const TREASURY = process.env.TREASURY;
const OUT = `${REHEARSE ? 31337 : 99901}-v3b.json`;
const stop = (m) => { console.error(`STOP: ${m} Nothing sent.`); process.exit(1); };

const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Pad = A("LatchPadV3"), Zap = A("LatchZap");
{
  const dir = new URL("../contracts/", import.meta.url), built = fs.statSync(new URL("../build/LatchPadV3.json", import.meta.url)).mtimeMs;
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(new URL(e.name + "/", d)) : e.name.endsWith(".sol") ? [new URL(e.name, d)] : []);
  const newer = walk(dir).filter((f) => fs.statSync(f).mtimeMs > built);
  if (newer.length) stop("build is older than " + newer.map((f) => f.pathname.split("/contracts/")[1]).join(", ") + ": run node scripts/compile.mjs and the tests first.");
}
if (!Pad.abi.some((x) => x.name === "openPool")) stop("build/LatchPadV3.json isn't the pool-at-launch launcher.");
if (!/^0x[0-9a-fA-F]{40}$/.test(TREASURY || "")) stop("set TREASURY=0x… (the wallet that receives Latch's 0.1%).");
if (fs.existsSync(new URL(`../deployments/${OUT}`, import.meta.url)) && !REHEARSE) stop(`deployments/${OUT} already exists.`);
const V3 = JSON.parse(fs.readFileSync(new URL("../deployments/99901-v3.json", import.meta.url), "utf8"));
const HUB = JSON.parse(fs.readFileSync(new URL("../deployments/99901-hub.json", import.meta.url), "utf8"));
const chain = defineChain({ id: REHEARSE ? 31337 : 99901, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 4 }) });
const account = privateKeyToAccount(fs.readFileSync(new URL("../keys/deployer-mainnet.key", import.meta.url), "utf8").trim());
if ((await pub.getChainId()) !== (REHEARSE ? 31337 : 99901)) stop(REHEARSE ? "not the local fork." : "not Elysium mainnet.");
const ruleAddrs = RULES.map((n) => V3.rules[n]);
const impl = V3.tokenImplementation;
for (const [n, a] of [["v1 pad", V1_PAD], ["Snowball pad", SNOW_PAD], ["LATCH", LATCH], ["Hub", HUB.hub], ["Locks", HUB.locks], ["Alliances", HUB.alliances], ["token implementation", impl], ["Uniswap v4 PoolManager", PM], ...RULES.map((n, i) => [n, ruleAddrs[i]])])
  if (!a || ((await pub.getCode({ address: a })) || "0x") === "0x") stop(`${n} has no code at ${a}.`);
// the live launcher's rule library must be exactly what we reuse
const liveLib = await pub.readContract({ address: V3.pad, abi: Pad.abi, functionName: "ruleLibraryList" });
if (liveLib.length !== RULES.length || liveLib.some((a, i) => a.toLowerCase() !== ruleAddrs[i].toLowerCase())) stop("the rule library doesn't match the live v3 launcher's.");
{ // LATCH's Montra pool must be live: the launch swaps through it
  const id = keccak256(encodeAbiParameters(parseAbiParameters("address,address,uint24,int24,address"), ["0x0000000000000000000000000000000000000000", LATCH, V4_FEE, V4_SPACING, HOOK]));
  const slot = keccak256(encodeAbiParameters(parseAbiParameters("bytes32,uint256"), [id, 6n]));
  const s0 = await pub.readContract({ address: PM, abi: parseAbi(["function extsload(bytes32) view returns (bytes32)"]), functionName: "extsload", args: [slot] });
  if (BigInt(s0) === 0n) stop("LATCH's v4 pool (Montra) wasn't found.");
}
const launchFee = await pub.readContract({ address: V1_PAD, abi: parseAbi(["function launchFee() view returns (uint256)"]), functionName: "launchFee" });
const exempt = [HUB.hub, HUB.locks, HUB.alliances];
const latchPool = { manager: PM, fee: V4_FEE, tickSpacing: V4_SPACING, hooks: HOOK };
const nonce = await pub.getTransactionCount({ address: account.address });
const padAddr = getContractAddress({ from: account.address, nonce: BigInt(nonce) }), zapAddr = getContractAddress({ from: account.address, nonce: BigInt(nonce + 1) });
const padArgs = [impl, launchFee, WHYPE, LATCH, TREASURY, V1_PAD, SNOW_PAD, FACTORY, NPM, INIT_HASH, ruleAddrs, exempt, latchPool];
const gasPrice = await pub.getGasPrice();
const gas = 6_500_000n + 1_500_000n;
const cost = gasPrice * gas, bal = await pub.getBalance({ address: account.address });
console.log(`reuse    ${RULES.length} rules (${ruleAddrs[0]} …) · token impl ${impl} · launch fee ${formatEther(launchFee)} HYPE`);
console.log(`deploy   pad → ${padAddr} · zap → ${zapAddr} (nonce ${nonce})`);
console.log(`cost     ≈ ${formatEther(cost)} HYPE (gas ≈ ${gas} at ${gasPrice} wei) · key holds ${formatEther(bal)} HYPE`);
if (bal < (cost * 3n) / 2n) stop(`the deploy key needs about ${formatEther((cost * 3n) / 2n)} HYPE.`);
if (!process.argv.includes("--send")) { console.log("dry run: nothing sent. Add --send to deploy."); process.exit(0); }

const w = createWalletClient({ account, chain, transport: http(RPC) });
const txs = {};
async function deploy(art, args, label, expect, gasLimit) {
  const hash = await w.deployContract({ abi: art.abi, bytecode: art.bytecode, args, gas: gasLimit });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") stop(`${label} deploy reverted (${hash}).`);
  if (r.contractAddress.toLowerCase() !== expect.toLowerCase()) stop(`${label} landed at ${r.contractAddress}, expected ${expect}.`);
  txs[label] = hash;
  console.log(`${label.padEnd(18)}${r.contractAddress} · tx ${hash}`);
  return r;
}
const padR = await deploy(Pad, padArgs, "LatchPadV3", padAddr, 9_000_000n);
const rd = (fn) => pub.readContract({ address: padAddr, abi: Pad.abi, functionName: fn });
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const lib = await rd("ruleLibraryList"), ex = await rd("exemptList");
const ok = same(await rd("tokenImplementation"), impl) && (await rd("launchFee")) === launchFee && same(await rd("whype"), WHYPE) && same(await rd("latch"), LATCH)
  && same(await rd("treasury"), TREASURY) && lib.length === RULES.length && lib.every((a, i) => same(a, ruleAddrs[i])) && ex.length === 3 && ex.every((a, i) => same(a, exempt[i])) && (await rd("tokenCount")) === 0n
  && same(await rd("latchManager"), PM) && Number(await rd("latchPoolFee")) === V4_FEE && Number(await rd("latchPoolSpacing")) === V4_SPACING && same(await rd("latchPoolHooks"), HOOK);
if (!ok) stop("read-back mismatch: do not use this deploy.");
await deploy(Zap, [PM, LATCH, V4_FEE, V4_SPACING, HOOK, padAddr], "LatchZap", zapAddr, 2_000_000n);
const zr = (fn) => pub.readContract({ address: zapAddr, abi: Zap.abi, functionName: fn });
if (!same(await zr("pad"), padAddr) || !same(await zr("latch"), LATCH) || !same(await zr("hooks"), HOOK) || Number(await zr("fee")) !== V4_FEE || !same(await zr("manager"), PM) || Number(await zr("tickSpacing")) !== V4_SPACING) stop("zap read-back mismatch: do not use the zap.");
fs.writeFileSync(new URL(`../deployments/${OUT}`, import.meta.url), JSON.stringify({ chainId: REHEARSE ? 31337 : 99901, pad: padAddr, zap: zapAddr, tokenImplementation: impl, rules: Object.fromEntries(RULES.map((n, i) => [n, ruleAddrs[i]])), exempt, latchPool, deployedAtBlock: Number(padR.blockNumber), txs, treasury: TREASURY, earlier: V3.pad }, null, 2));
console.log(`LIVE     v3 launcher (pool at launch) ${padAddr} · zap ${zapAddr} · all settings read back correctly · saved deployments/${OUT}`);
