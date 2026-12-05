// Deploy the v3 launcher on Elysium mainnet: the 12 rule modules, LatchTokenV3 (implementation), then LatchPadV3 wired
// to Uniswap v3, WHYPE, LATCH, the earlier pads and the live Latch Hub (whose contracts every v3 coin exempts). Latch's
// 0.1% goes to TREASURY. No owner, no admin: once deployed nothing can change.
//   ssh ops-host TREASURY=0x… node /srv/latch/scripts/deploy-v3.mjs           dry run: checks everything, sends nothing
//   ssh ops-host TREASURY=0x… node /srv/latch/scripts/deploy-v3.mjs --send    deploys
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, formatEther, encodeDeployData, defineChain, getContractAddress, parseAbi, encodeAbiParameters, parseAbiParameters } from "viem";
import { privateKeyToAccount } from "viem/accounts";

// REHEARSE=1 runs the very same deploy against a local fork of mainnet (scripts/rehearse-v3.sh) and saves the record as
// deployments/31337-v3.json, so nothing about the real deploy record changes.
const REHEARSE = process.env.REHEARSE === "1";
const RPC = REHEARSE ? process.env.RPC || "http://127.0.0.1:18548" : "https://rpc.elysium.kinetiq.xyz";
const V1_PAD = "0x587Fdf18E66eC6249270217a8d887bd4c83D38F9", SNOW_PAD = "0xe509b40f366593E8B94c1273BF5A496E5337f9AA";
const LATCH = "0x6940e31950470d61731a79bd0c9aa556b4aa8ef4", WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const FACTORY = "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f", NPM = "0xF025e0Fe9E331A0eF05c2ad3C4E9C64b625cda6f";
const INIT_HASH = "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54";
// LATCH's own Uniswap v4 pool (Montra): native HYPE / LATCH, dynamic fee, spacing 200, Montra's hook. LatchZap buys
// LATCH here so LATCH-paired coins can be bought with plain HYPE.
const PM = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1", HOOK = "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC", V4_FEE = 8388608, V4_SPACING = 200;
const RULES = ["RuleFomoBuys", "RuleSellCooldown", "RuleDailySellCap", "RuleAntiBundle", "RuleHolderGated", "RuleBlocklist", "RuleAllowlist", "RuleWalletsOnly", "RuleVenueLock", "RuleNoDust", "RuleRedLight", "RuleLatchOnly"];
const TREASURY = process.env.TREASURY;
const stop = (m) => { console.error(`STOP: ${m} Nothing sent.`); process.exit(1); };

const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Token = A("LatchTokenV3"), Pad = A("LatchPadV3"), Zap = A("LatchZap");
{
  const dir = new URL("../contracts/", import.meta.url), built = fs.statSync(new URL("../build/LatchPadV3.json", import.meta.url)).mtimeMs;
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(new URL(e.name + "/", d)) : e.name.endsWith(".sol") ? [new URL(e.name, d)] : []);
  const newer = walk(dir).filter((f) => fs.statSync(f).mtimeMs > built);
  if (newer.length) { console.error("build is older than " + newer.map((f) => f.pathname.split("/contracts/")[1]).join(", ") + ": run node scripts/compile.mjs and the tests first."); process.exit(1); }
}
if (!/^0x[0-9a-fA-F]{40}$/.test(TREASURY || "")) stop("set TREASURY=0x… (the wallet that receives Latch's 0.1%).");
const HUB = JSON.parse(fs.readFileSync(new URL("../deployments/99901-hub.json", import.meta.url), "utf8"));
const chain = defineChain({ id: REHEARSE ? 31337 : 99901, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 4 }) });
const account = privateKeyToAccount(fs.readFileSync(new URL("../keys/deployer-mainnet.key", import.meta.url), "utf8").trim());
if ((await pub.getChainId()) !== (REHEARSE ? 31337 : 99901)) stop(REHEARSE ? "not the local fork." : "not Elysium mainnet.");
for (const [n, a] of [["v1 pad", V1_PAD], ["Snowball pad", SNOW_PAD], ["LATCH", LATCH], ["Hub", HUB.hub], ["Locks", HUB.locks], ["Alliances", HUB.alliances]]) if (((await pub.getCode({ address: a })) || "0x") === "0x") stop(`${n} has no code at ${a}.`);
const launchFee = await pub.readContract({ address: V1_PAD, abi: parseAbi(["function launchFee() view returns (uint256)"]), functionName: "launchFee" });
const exempt = [HUB.hub, HUB.locks, HUB.alliances];
console.log(`wiring   Uniswap v3, WHYPE, LATCH, v1 + Snowball pads, Hub ${HUB.hub} (+ Locks, Alliances exempt in every coin) · launch fee ${formatEther(launchFee)} HYPE`);

const nonce = await pub.getTransactionCount({ address: account.address });
const at = (k) => getContractAddress({ from: account.address, nonce: BigInt(nonce + k) });
const ruleAddrs = RULES.map((_, i) => at(i));
const implAddr = at(RULES.length), padAddr = at(RULES.length + 1), zapAddr = at(RULES.length + 2);
const padArgs = [implAddr, launchFee, WHYPE, LATCH, TREASURY, V1_PAD, SNOW_PAD, FACTORY, NPM, INIT_HASH, ruleAddrs, exempt];
const gasPrice = await pub.getGasPrice();
let gas = 0n;
for (const n of RULES) gas += await pub.estimateGas({ account, data: A(n).bytecode });
gas += await pub.estimateGas({ account, data: Token.bytecode });
const padGas = 6_500_000n; // the pad's constructor checks code at addresses deployed just before it, so it can't be estimated yet
gas += padGas + 1_500_000n; // + the zap
{ // the Montra pool the zap swaps through must be live
  const id = (await import("viem")).keccak256(encodeAbiParameters(parseAbiParameters("address,address,uint24,int24,address"), ["0x0000000000000000000000000000000000000000", LATCH, V4_FEE, V4_SPACING, HOOK]));
  const slot = (await import("viem")).keccak256(encodeAbiParameters(parseAbiParameters("bytes32,uint256"), [id, 6n]));
  const s0 = await pub.readContract({ address: PM, abi: parseAbi(["function extsload(bytes32) view returns (bytes32)"]), functionName: "extsload", args: [slot] });
  if (BigInt(s0) === 0n) stop("LATCH's v4 pool (Montra) wasn't found.");
}
const cost = gasPrice * gas, bal = await pub.getBalance({ address: account.address });
console.log(`deploy   ${RULES.length} rules → ${ruleAddrs[0]} … ${ruleAddrs[RULES.length - 1]} · token impl → ${implAddr} · pad → ${padAddr} · zap → ${zapAddr} (nonce ${nonce})`);
console.log(`cost     ≈ ${formatEther(cost)} HYPE (gas ≈ ${gas} at ${gasPrice} wei) · key holds ${formatEther(bal)} HYPE`);
if (bal < (cost * 3n) / 2n) stop(`the deploy key needs about ${formatEther((cost * 3n) / 2n)} HYPE; send it ${formatEther((cost * 3n) / 2n - bal)} more.`);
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
for (let i = 0; i < RULES.length; i++) await deploy(A(RULES[i]), [], RULES[i], ruleAddrs[i]);
await deploy(Token, [], "LatchTokenV3", implAddr);
const padR = await deploy(Pad, padArgs, "LatchPadV3", padAddr, 9_000_000n);
const rd = (fn) => pub.readContract({ address: padAddr, abi: Pad.abi, functionName: fn });
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const lib = await rd("ruleLibraryList"), ex = await rd("exemptList");
const ok = same(await rd("tokenImplementation"), implAddr) && (await rd("launchFee")) === launchFee && same(await rd("whype"), WHYPE) && same(await rd("latch"), LATCH)
  && same(await rd("treasury"), TREASURY) && lib.length === RULES.length && lib.every((a, i) => same(a, ruleAddrs[i])) && ex.length === 3 && ex.every((a, i) => same(a, exempt[i])) && (await rd("tokenCount")) === 0n;
if (!ok) stop("read-back mismatch: do not use this deploy.");
await deploy(Zap, [PM, LATCH, V4_FEE, V4_SPACING, HOOK, padAddr], "LatchZap", zapAddr, 2_000_000n);
const zr = (fn) => pub.readContract({ address: zapAddr, abi: Zap.abi, functionName: fn });
if (!same(await zr("pad"), padAddr) || !same(await zr("latch"), LATCH) || !same(await zr("hooks"), HOOK) || Number(await zr("fee")) !== V4_FEE || !same(await zr("manager"), PM) || Number(await zr("tickSpacing")) !== V4_SPACING) stop("zap read-back mismatch: do not use the zap.");
fs.writeFileSync(new URL(`../deployments/${REHEARSE ? 31337 : 99901}-v3.json`, import.meta.url), JSON.stringify({ chainId: REHEARSE ? 31337 : 99901, pad: padAddr, zap: zapAddr, tokenImplementation: implAddr, rules: Object.fromEntries(RULES.map((n, i) => [n, ruleAddrs[i]])), exempt, deployedAtBlock: Number(padR.blockNumber), txs, treasury: TREASURY }, null, 2));
console.log(`LIVE     v3 launcher ${padAddr} · zap ${zapAddr} · all settings read back correctly · saved deployments/${REHEARSE ? 31337 : 99901}-v3.json`);
