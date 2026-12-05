// Deploy the v4 launcher: market-cap stages, rules by stage, up to five payees, referrals, the loyalty fee, holder
// drops and a first pool swap at launch. It reuses the live rule library (deployments/99901-v3.json) and deploys, in
// order: LatchDrop, the LatchTokenV4 implementation, LatchPadV4Ext, LatchPadV4 (core) and a LatchZap for the new pad.
// Every v4 coin exempts the Hub, Locks, Alliances and LatchDrop. No owner, no admin: once deployed nothing can change.
//   ssh ops-host TREASURY=0x… node /srv/latch/scripts/deploy-v4.mjs           dry run: checks everything, sends nothing
//   ssh ops-host TREASURY=0x… node /srv/latch/scripts/deploy-v4.mjs --send    deploys
// REHEARSE=1 RPC=http://127.0.0.1:18549 runs the same deploy on a local fork (scripts/rehearse-v4.sh).
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, formatEther, defineChain, getContractAddress, parseAbi, encodeAbiParameters, parseAbiParameters, keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const REHEARSE = process.env.REHEARSE === "1";
const RPC = REHEARSE ? process.env.RPC || "http://127.0.0.1:18549" : "https://rpc.elysium.kinetiq.xyz";
const V1_PAD = "0x587Fdf18E66eC6249270217a8d887bd4c83D38F9", SNOW_PAD = "0xe509b40f366593E8B94c1273BF5A496E5337f9AA";
const LATCH = "0x6940e31950470d61731a79bd0c9aa556b4aa8ef4", WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const FACTORY = "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f", NPM = "0xF025e0Fe9E331A0eF05c2ad3C4E9C64b625cda6f";
const INIT_HASH = "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54";
const PM = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1", HOOK = "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC", V4_FEE = 8388608, V4_SPACING = 200;
const RULES = ["RuleFomoBuys", "RuleSellCooldown", "RuleDailySellCap", "RuleAntiBundle", "RuleHolderGated", "RuleBlocklist", "RuleAllowlist", "RuleWalletsOnly", "RuleVenueLock", "RuleNoDust", "RuleRedLight", "RuleLatchOnly"];
const TREASURY = process.env.TREASURY;
const OUT = `${REHEARSE ? 31337 : 99901}-v4.json`;
const stop = (m) => { console.error(`STOP: ${m} Nothing more sent.`); process.exit(1); };

const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Core = A("LatchPadV4"), Ext = A("LatchPadV4Ext"), Token = A("LatchTokenV4"), Drop = A("LatchDrop"), Zap = A("LatchZap");
const PadAbi = [...Core.abi, ...Ext.abi.filter((e) => e.type !== "constructor" && !Core.abi.some((c) => c.type === e.type && c.name === e.name))];
{
  const dir = new URL("../contracts/", import.meta.url), built = fs.statSync(new URL("../build/LatchPadV4.json", import.meta.url)).mtimeMs;
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(new URL(e.name + "/", d)) : e.name.endsWith(".sol") ? [new URL(e.name, d)] : []);
  const newer = walk(dir).filter((f) => fs.statSync(f).mtimeMs > built);
  if (newer.length) stop("build is older than " + newer.map((f) => f.pathname.split("/contracts/")[1]).join(", ") + ": run node scripts/compile.mjs and the tests first.");
}
for (const [n, art] of [["LatchPadV4", Core], ["LatchPadV4Ext", Ext], ["LatchTokenV4", Token]]) {
  const size = (art.deployedBytecode || "0x").length / 2 - 1;
  if (size > 24576) stop(`${n} is ${size} bytes, over the 24,576-byte limit.`);
}
if (!/^0x[0-9a-fA-F]{40}$/.test(TREASURY || "")) stop("set TREASURY=0x… (the wallet that receives Latch's 0.1%).");
if (fs.existsSync(new URL(`../deployments/${OUT}`, import.meta.url)) && !REHEARSE) stop(`deployments/${OUT} already exists.`);
const V3 = JSON.parse(fs.readFileSync(new URL("../deployments/99901-v3.json", import.meta.url), "utf8"));
const HUB = JSON.parse(fs.readFileSync(new URL("../deployments/99901-hub.json", import.meta.url), "utf8"));
const chain = defineChain({ id: REHEARSE ? 31337 : 99901, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 4 }) });
const account = privateKeyToAccount(fs.readFileSync(new URL("../keys/deployer-mainnet.key", import.meta.url), "utf8").trim());
if ((await pub.getChainId()) !== (REHEARSE ? 31337 : 99901)) stop(REHEARSE ? "not the local fork." : "not Elysium mainnet.");
const ruleAddrs = RULES.map((n) => V3.rules[n]);
for (const [n, a] of [["v1 pad", V1_PAD], ["Snowball pad", SNOW_PAD], ["LATCH", LATCH], ["WHYPE", WHYPE], ["Hub", HUB.hub], ["Locks", HUB.locks], ["Alliances", HUB.alliances], ["Uniswap v3 factory", FACTORY], ["Uniswap position manager", NPM], ["Uniswap v4 PoolManager", PM], ...RULES.map((n, i) => [n, ruleAddrs[i]])])
  if (!a || ((await pub.getCode({ address: a })) || "0x") === "0x") stop(`${n} has no code at ${a}.`);
const liveLib = await pub.readContract({ address: V3.pad, abi: parseAbi(["function ruleLibraryList() view returns (address[])"]), functionName: "ruleLibraryList" });
if (liveLib.length !== RULES.length || liveLib.some((a, i) => a.toLowerCase() !== ruleAddrs[i].toLowerCase())) stop("the rule library doesn't match the live v3 launcher's.");
{ // LATCH's Montra pool must be live: LATCH-paired launches swap their fee through it
  const id = keccak256(encodeAbiParameters(parseAbiParameters("address,address,uint24,int24,address"), ["0x0000000000000000000000000000000000000000", LATCH, V4_FEE, V4_SPACING, HOOK]));
  const slot = keccak256(encodeAbiParameters(parseAbiParameters("bytes32,uint256"), [id, 6n]));
  const s0 = await pub.readContract({ address: PM, abi: parseAbi(["function extsload(bytes32) view returns (bytes32)"]), functionName: "extsload", args: [slot] });
  if (BigInt(s0) === 0n) stop("LATCH's v4 pool (Montra) wasn't found.");
}
const launchFee = await pub.readContract({ address: V1_PAD, abi: parseAbi(["function launchFee() view returns (uint256)"]), functionName: "launchFee" });
const latchPool = { manager: PM, fee: V4_FEE, tickSpacing: V4_SPACING, hooks: HOOK };
const nonce = await pub.getTransactionCount({ address: account.address });
const at = (k) => getContractAddress({ from: account.address, nonce: BigInt(nonce + k) });
const dropAddr = at(0), implAddr = at(1), extAddr = at(2), padAddr = at(3), zapAddr = at(4);
const exempt = [HUB.hub, HUB.locks, HUB.alliances, dropAddr];
const common = [implAddr, launchFee, WHYPE, LATCH, TREASURY, V1_PAD, SNOW_PAD, FACTORY, NPM, INIT_HASH, latchPool, dropAddr];
const gasPrice = await pub.getGasPrice();
const limits = { drop: 1_200_000n, impl: 4_500_000n, ext: 5_500_000n, pad: 7_000_000n, zap: 2_000_000n };
const gas = Object.values(limits).reduce((a, b) => a + b, 0n);
const cost = gasPrice * gas, bal = await pub.getBalance({ address: account.address });
console.log(`reuse    ${RULES.length} rules (${ruleAddrs[0]} …) · launch fee ${formatEther(launchFee)} HYPE · treasury ${TREASURY}`);
console.log(`deploy   drop → ${dropAddr} · token impl → ${implAddr} · ext → ${extAddr} · pad → ${padAddr} · zap → ${zapAddr} (nonce ${nonce})`);
console.log(`cost     ≤ ${formatEther(cost)} HYPE (gas limits ${gas} at ${gasPrice} wei) · key holds ${formatEther(bal)} HYPE`);
if (bal < (cost * 3n) / 2n) stop(`the deploy key needs about ${formatEther((cost * 3n) / 2n)} HYPE.`);
if (!process.argv.includes("--send")) { console.log("dry run: nothing sent. Add --send to deploy."); process.exit(0); }

const w = createWalletClient({ account, chain, transport: http(RPC) });
const txs = {};
let firstBlock;
async function deploy(art, args, label, expect, gasLimit) {
  const hash = await w.deployContract({ abi: art.abi, bytecode: art.bytecode, args, gas: gasLimit });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") stop(`${label} deploy reverted (${hash}).`);
  if (r.contractAddress.toLowerCase() !== expect.toLowerCase()) stop(`${label} landed at ${r.contractAddress}, expected ${expect}.`);
  txs[label] = hash;
  firstBlock ??= Number(r.blockNumber);
  console.log(`${label.padEnd(16)}${r.contractAddress} · tx ${hash}`);
  return r;
}
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
await deploy(Drop, [], "LatchDrop", dropAddr, limits.drop);
await deploy(Token, [], "LatchTokenV4", implAddr, limits.impl);
await deploy(Ext, common, "LatchPadV4Ext", extAddr, limits.ext);
const padR = await deploy(Core, [...common, ruleAddrs, exempt, extAddr], "LatchPadV4", padAddr, limits.pad);
// The ext runs on the pad's storage but with its OWN immutables: both must read back identically.
const IMM = ["tokenImplementation", "launchFee", "whype", "latch", "treasury", "v1Pad", "snowballPad", "v3Factory", "positions", "poolInitCodeHash", "latchManager", "latchPoolFee", "latchPoolSpacing", "latchPoolHooks", "drop"];
const want = { tokenImplementation: implAddr, launchFee, whype: WHYPE, latch: LATCH, treasury: TREASURY, v1Pad: V1_PAD, snowballPad: SNOW_PAD, v3Factory: FACTORY, positions: NPM, poolInitCodeHash: INIT_HASH, latchManager: PM, latchPoolFee: V4_FEE, latchPoolSpacing: V4_SPACING, latchPoolHooks: HOOK, drop: dropAddr };
for (const fn of IMM) {
  const p = await pub.readContract({ address: padAddr, abi: PadAbi, functionName: fn });
  const e = await pub.readContract({ address: extAddr, abi: Ext.abi, functionName: fn });
  if (!same(p, want[fn]) || !same(e, want[fn])) stop(`read-back mismatch on ${fn} (pad ${p}, ext ${e}, want ${want[fn]}): do not use this deploy.`);
}
const lib = await pub.readContract({ address: padAddr, abi: PadAbi, functionName: "ruleLibraryList" });
const ex = await pub.readContract({ address: padAddr, abi: PadAbi, functionName: "exemptList" });
if (!same(await pub.readContract({ address: padAddr, abi: PadAbi, functionName: "ext" }), extAddr) || lib.length !== RULES.length || !lib.every((a, i) => same(a, ruleAddrs[i]))
  || ex.length !== exempt.length || !ex.every((a, i) => same(a, exempt[i])) || (await pub.readContract({ address: padAddr, abi: PadAbi, functionName: "tokenCount" })) !== 0n) stop("pad read-back mismatch: do not use this deploy.");
await deploy(Zap, [PM, LATCH, V4_FEE, V4_SPACING, HOOK, padAddr], "LatchZap", zapAddr, limits.zap);
const zr = (fn) => pub.readContract({ address: zapAddr, abi: Zap.abi, functionName: fn });
if (!same(await zr("pad"), padAddr) || !same(await zr("latch"), LATCH) || !same(await zr("hooks"), HOOK) || Number(await zr("fee")) !== V4_FEE || !same(await zr("manager"), PM) || Number(await zr("tickSpacing")) !== V4_SPACING) stop("zap read-back mismatch: do not use the zap.");
fs.writeFileSync(new URL(`../deployments/${OUT}`, import.meta.url), JSON.stringify({ chainId: REHEARSE ? 31337 : 99901, pad: padAddr, ext: extAddr, drop: dropAddr, zap: zapAddr, tokenImplementation: implAddr, rules: Object.fromEntries(RULES.map((n, i) => [n, ruleAddrs[i]])), exempt, latchPool, launchFee: launchFee.toString(), deployedAtBlock: firstBlock, padBlock: Number(padR.blockNumber), txs, treasury: TREASURY }, null, 2));
console.log(`LIVE     v4 launcher ${padAddr} · ext ${extAddr} · drop ${dropAddr} · zap ${zapAddr} · all settings read back correctly · saved deployments/${OUT}`);
