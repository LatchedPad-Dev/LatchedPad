// Deploy the v5 launcher and LatchBuybackV2. v5 is v4 with the post-quantum wallet test (no code, an 0xef01
// designator, or a Latch vault clone counts as a wallet), PQCommit, and a fixed zap that may buy for any address.
// It reuses v4's rule library except RuleWalletsOnly, which becomes RuleWalletsOnlyV5. It deploys, in order:
// RuleWalletsOnlyV5, LatchDropV5 (holder drops and migrations), the LatchTokenV5 implementation, LatchPadV5Ext, LatchPadV5 (core), the LatchZap for
// it (the pad and zap name each other, so both addresses are predicted from the nonce), then LatchBuybackV2.
// Needs the vault deployment first (pq/deployments/<chain>-pq.json): the vault clone's code hash is fixed in the
// token and the rule, and TREASURY must be a vault from that factory. No owner, no admin.
//   TREASURY=0x… node scripts/deploy-v5.mjs           dry run: checks everything, sends nothing
//   TREASURY=0x… node scripts/deploy-v5.mjs --send    deploys
// REHEARSE=1 RPC=http://127.0.0.1:18559 runs the same deploy on a private fork (pq/scripts/rehearse-pq.sh runs it).
// The key is read from KEY_FILE (default keys/deployer-mainnet.key, which ops/with-deploy-key.sh provides for one run).
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, formatEther, defineChain, getContractAddress, parseAbi, encodeAbiParameters, parseAbiParameters, keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const REHEARSE = process.env.REHEARSE === "1";
const RPC = REHEARSE ? process.env.RPC || "http://127.0.0.1:18559" : "https://rpc.elysium.kinetiq.xyz";
const CHAIN_ID = REHEARSE ? 31337 : 99901;
const KEY_FILE = process.env.KEY_FILE || new URL("../keys/deployer-mainnet.key", import.meta.url).pathname;
const PQ_RECORD = process.env.PQ_RECORD || new URL(`../../pq/deployments/${CHAIN_ID}-pq.json`, import.meta.url).pathname;
const V1_PAD = "0x587Fdf18E66eC6249270217a8d887bd4c83D38F9", SNOW_PAD = "0xe509b40f366593E8B94c1273BF5A496E5337f9AA";
const LATCH = "0x6940e31950470d61731a79bd0c9aa556b4aa8ef4", WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const FACTORY = "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f", NPM = "0xF025e0Fe9E331A0eF05c2ad3C4E9C64b625cda6f";
const INIT_HASH = "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54";
const PM = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1", HOOK = "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC", V4_FEE = 8388608, V4_SPACING = 200;
const RULES = ["RuleFomoBuys", "RuleSellCooldown", "RuleDailySellCap", "RuleAntiBundle", "RuleHolderGated", "RuleBlocklist", "RuleAllowlist", "RuleWalletsOnly", "RuleVenueLock", "RuleNoDust", "RuleRedLight", "RuleLatchOnly"];
const TREASURY = process.env.TREASURY;
const OUT = new URL(`../deployments/${CHAIN_ID}-v5.json`, import.meta.url);
const stop = (m) => { console.error(`STOP: ${m} Nothing more sent.`); process.exit(1); };
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Core = A("LatchPadV5"), Ext = A("LatchPadV5Ext"), Token = A("LatchTokenV5"), Drop = A("LatchDropV5"), Zap = A("LatchZap"), WalletsV5 = A("RuleWalletsOnlyV5"), BB = A("LatchBuybackV2");
const PadAbi = [...Core.abi, ...Ext.abi.filter((e) => e.type !== "constructor" && !Core.abi.some((c) => c.type === e.type && c.name === e.name))];
{
  const dir = new URL("../contracts/", import.meta.url), built = fs.statSync(new URL("../build/LatchPadV5.json", import.meta.url)).mtimeMs;
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(new URL(e.name + "/", d)) : e.name.endsWith(".sol") ? [new URL(e.name, d)] : []);
  const newer = walk(dir).filter((f) => fs.statSync(f).mtimeMs > built);
  if (newer.length) stop("build is older than " + newer.map((f) => f.pathname.split("/contracts/")[1]).join(", ") + ": run node scripts/compile.mjs and the tests first.");
}
for (const [n, art] of [["LatchPadV5", Core], ["LatchPadV5Ext", Ext], ["LatchTokenV5", Token], ["LatchBuybackV2", BB]]) {
  const size = (art.deployedBytecode || "0x").length / 2 - 1;
  if (size > 24576) stop(`${n} is ${size} bytes, over the 24,576-byte limit.`);
}
if (!/^0x[0-9a-fA-F]{40}$/.test(TREASURY || "")) stop("set TREASURY=0x… (Latch's vault, which receives Latch's 0.1%).");
if (fs.existsSync(OUT) && !REHEARSE) stop(`deployments/${CHAIN_ID}-v5.json already exists.`);
if (!fs.existsSync(PQ_RECORD)) stop(`no vault deployment at ${PQ_RECORD}: deploy the vaults first (pq/scripts/deploy-pq.mjs).`);
if (!fs.existsSync(KEY_FILE)) stop(`no key at ${KEY_FILE}${REHEARSE ? "" : " (run through: bash ops/with-deploy-key.sh …)"}.`);
const PQ = JSON.parse(fs.readFileSync(PQ_RECORD, "utf8"));
if (PQ.chainId !== CHAIN_ID) stop(`the vault record is for chain ${PQ.chainId}.`);
const V4 = JSON.parse(fs.readFileSync(new URL("../deployments/99901-v4.json", import.meta.url), "utf8"));
const HUB = JSON.parse(fs.readFileSync(new URL("../deployments/99901-hub.json", import.meta.url), "utf8"));
// a Latch vault's runtime code is the EIP-1167 clone of the factory's implementation
const VAULT_HASH = keccak256(`0x363d3d373d3d3d363d73${PQ.implementation.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`);

const chain = defineChain({ id: CHAIN_ID, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 4, timeout: 120_000 }) });
const account = privateKeyToAccount(fs.readFileSync(KEY_FILE, "utf8").trim());
if ((await pub.getChainId()) !== CHAIN_ID) stop(REHEARSE ? "not the local fork." : "not Elysium mainnet.");
const reused = RULES.map((n) => V4.rules[n]);
for (const [n, a] of [["v1 pad", V1_PAD], ["Snowball pad", SNOW_PAD], ["LATCH", LATCH], ["WHYPE", WHYPE], ["Hub", HUB.hub], ["Locks", HUB.locks], ["Alliances", HUB.alliances], ["Uniswap v3 factory", FACTORY], ["Uniswap position manager", NPM], ["Uniswap v4 PoolManager", PM], ["vault factory", PQ.factory], ["vault implementation", PQ.implementation], ...RULES.filter((n) => n !== "RuleWalletsOnly").map((n) => [n, V4.rules[n]])])
  if (!a || ((await pub.getCode({ address: a })) || "0x") === "0x") stop(`${n} has no code at ${a}.`);
const pqf = parseAbi(["function isVault(address) view returns (bool)", "function implementation() view returns (address)"]);
if (!same(await pub.readContract({ address: PQ.factory, abi: pqf, functionName: "implementation" }), PQ.implementation)) stop("the vault factory's implementation differs from the record.");
if (!(await pub.readContract({ address: PQ.factory, abi: pqf, functionName: "isVault", args: [TREASURY] }))) stop(`TREASURY ${TREASURY} is not a vault from the factory ${PQ.factory}: make Latch's vault first.`);
if (keccak256(await pub.getCode({ address: TREASURY })) !== VAULT_HASH) stop("the treasury vault's code hash differs from the computed clone hash.");
{ // LATCH's Montra pool must be live: the buyback and LATCH-paired launches swap through it
  const id = keccak256(encodeAbiParameters(parseAbiParameters("address,address,uint24,int24,address"), ["0x0000000000000000000000000000000000000000", LATCH, V4_FEE, V4_SPACING, HOOK]));
  const slot = keccak256(encodeAbiParameters(parseAbiParameters("bytes32,uint256"), [id, 6n]));
  const s0 = await pub.readContract({ address: PM, abi: parseAbi(["function extsload(bytes32) view returns (bytes32)"]), functionName: "extsload", args: [slot] });
  if (BigInt(s0) === 0n) stop("LATCH's v4 pool (Montra) wasn't found.");
}
const launchFee = await pub.readContract({ address: V1_PAD, abi: parseAbi(["function launchFee() view returns (uint256)"]), functionName: "launchFee" });
const latchPool = { manager: PM, fee: V4_FEE, tickSpacing: V4_SPACING, hooks: HOOK };
const nonce = await pub.getTransactionCount({ address: account.address });
const at = (k) => getContractAddress({ from: account.address, nonce: BigInt(nonce + k) });
const ruleAddr = at(0), dropAddr = at(1), implAddr = at(2), extAddr = at(3), padAddr = at(4), zapAddr = at(5), bbAddr = at(6);
const ruleAddrs = RULES.map((n, i) => (n === "RuleWalletsOnly" ? ruleAddr : reused[i]));
const exempt = [HUB.hub, HUB.locks, HUB.alliances, dropAddr];
const common = [implAddr, launchFee, WHYPE, LATCH, TREASURY, V1_PAD, SNOW_PAD, FACTORY, NPM, INIT_HASH, latchPool, dropAddr];
const gasPrice = await pub.getGasPrice();
const limits = { rule: 1_000_000n, drop: 2_000_000n, impl: 5_000_000n, ext: 6_000_000n, pad: 7_500_000n, zap: 2_000_000n, bb: 3_000_000n };
const gas = Object.values(limits).reduce((a, b) => a + b, 0n);
const cost = gasPrice * gas, bal = await pub.getBalance({ address: account.address });
console.log(`chain    ${CHAIN_ID}${REHEARSE ? " (private fork)" : " (Elysium mainnet)"} · key ${account.address} · nonce ${nonce}`);
console.log(`vaults   factory ${PQ.factory} · clone code hash ${VAULT_HASH} · treasury ${TREASURY} is a vault`);
console.log(`reuse    ${RULES.length - 1} v4 rules · launch fee ${formatEther(launchFee)} HYPE`);
console.log(`deploy   RuleWalletsOnlyV5 → ${ruleAddr} · drop → ${dropAddr} · token impl → ${implAddr} · ext → ${extAddr} · pad → ${padAddr} · zap → ${zapAddr} · buyback v2 → ${bbAddr}`);
console.log(`cost     ≤ ${formatEther(cost)} HYPE (gas limits ${gas} at ${gasPrice} wei) · key holds ${formatEther(bal)} HYPE`);
if (bal < (cost * 3n) / 2n) stop(`the deploy key needs about ${formatEther((cost * 3n) / 2n)} HYPE.`);
if (!process.argv.includes("--send")) { console.log("dry run: nothing sent. Add --send to deploy."); process.exit(0); }

const w = createWalletClient({ account, chain, transport: http(RPC, { timeout: 120_000 }) });
const txs = {};
let firstBlock;
async function deploy(art, args, label, expect, gasLimit) {
  const hash = await w.deployContract({ abi: art.abi, bytecode: art.bytecode, args, gas: gasLimit });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") stop(`${label} deploy reverted (${hash}).`);
  if (!same(r.contractAddress, expect)) stop(`${label} landed at ${r.contractAddress}, expected ${expect}.`);
  txs[label] = hash;
  firstBlock ??= Number(r.blockNumber);
  console.log(`${label.padEnd(18)}${r.contractAddress} · tx ${hash}`);
  return r;
}
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
await deploy(WalletsV5, [VAULT_HASH], "RuleWalletsOnlyV5", ruleAddr, limits.rule);
await deploy(Drop, [HUB.hub, padAddr], "LatchDropV5", dropAddr, limits.drop); // only that pad can open drops and migrations (audits/24 H-1)
if (!same(await read(dropAddr, Drop.abi, "hub"), HUB.hub) || !same(await read(dropAddr, Drop.abi, "pad"), padAddr)) stop("drop read-back mismatch: do not use this deploy.");
// the token reads the red light rule's cycle so a stage can't move while the light keeps sellers out (review 19, L-2)
await deploy(Token, [VAULT_HASH, V4.rules.RuleRedLight], "LatchTokenV5", implAddr, limits.impl);
if ((await read(ruleAddr, WalletsV5.abi, "VAULT_CLONE_CODEHASH")) !== VAULT_HASH || (await read(implAddr, Token.abi, "VAULT_CLONE_CODEHASH")) !== VAULT_HASH) stop("vault code hash read-back mismatch: do not use this deploy.");
if (!same(await read(implAddr, Token.abi, "RED_LIGHT"), V4.rules.RuleRedLight)) stop("red light read-back mismatch: do not use this deploy.");
await deploy(Ext, common, "LatchPadV5Ext", extAddr, limits.ext);
const padR = await deploy(Core, [...common, ruleAddrs, exempt, extAddr, zapAddr], "LatchPadV5", padAddr, limits.pad);
const IMM = ["tokenImplementation", "launchFee", "whype", "latch", "treasury", "v1Pad", "snowballPad", "v3Factory", "positions", "poolInitCodeHash", "latchManager", "latchPoolFee", "latchPoolSpacing", "latchPoolHooks", "drop"];
const want = { tokenImplementation: implAddr, launchFee, whype: WHYPE, latch: LATCH, treasury: TREASURY, v1Pad: V1_PAD, snowballPad: SNOW_PAD, v3Factory: FACTORY, positions: NPM, poolInitCodeHash: INIT_HASH, latchManager: PM, latchPoolFee: V4_FEE, latchPoolSpacing: V4_SPACING, latchPoolHooks: HOOK, drop: dropAddr };
for (const fn of IMM) {
  const p = await read(padAddr, PadAbi, fn), e = await read(extAddr, Ext.abi, fn);
  if (!same(p, want[fn]) || !same(e, want[fn])) stop(`read-back mismatch on ${fn} (pad ${p}, ext ${e}, want ${want[fn]}): do not use this deploy.`);
}
const lib = await read(padAddr, PadAbi, "ruleLibraryList"), ex = await read(padAddr, PadAbi, "exemptList");
if (!same(await read(padAddr, PadAbi, "ext"), extAddr) || !same(await read(padAddr, PadAbi, "zap"), zapAddr) || lib.length !== RULES.length || !lib.every((a, i) => same(a, ruleAddrs[i]))
  || ex.length !== exempt.length || !ex.every((a, i) => same(a, exempt[i])) || (await read(padAddr, PadAbi, "tokenCount")) !== 0n) stop("pad read-back mismatch: do not use this deploy.");
await deploy(Zap, [PM, LATCH, V4_FEE, V4_SPACING, HOOK, padAddr], "LatchZap", zapAddr, limits.zap);
const zr = (fn) => read(zapAddr, Zap.abi, fn);
if (!same(await zr("pad"), padAddr) || !same(await zr("latch"), LATCH) || !same(await zr("hooks"), HOOK) || Number(await zr("fee")) !== V4_FEE || !same(await zr("manager"), PM) || Number(await zr("tickSpacing")) !== V4_SPACING) stop("zap read-back mismatch: do not use the zap.");
await deploy(BB, [PM, LATCH, V4_FEE, V4_SPACING, HOOK, HUB.locks], "LatchBuybackV2", bbAddr, limits.bb);
const br = (fn) => read(bbAddr, BB.abi, fn);
if (!same(await br("manager"), PM) || !same(await br("latch"), LATCH) || Number(await br("fee")) !== V4_FEE || Number(await br("tickSpacing")) !== V4_SPACING || !same(await br("hooks"), HOOK) || !same(await br("locks"), HUB.locks)) stop("buyback v2 read-back mismatch: do not send it HYPE.");
fs.writeFileSync(OUT, JSON.stringify({ chainId: CHAIN_ID, pad: padAddr, ext: extAddr, drop: dropAddr, zap: zapAddr, tokenImplementation: implAddr, buybackV2: bbAddr, vaultCloneCodehash: VAULT_HASH, vaultFactory: PQ.factory,
  rules: Object.fromEntries(RULES.map((n, i) => [n, ruleAddrs[i]])), exempt, latchPool, launchFee: launchFee.toString(), deployedAtBlock: firstBlock, padBlock: Number(padR.blockNumber), txs, treasury: TREASURY }, null, 2) + "\n");
console.log(`LIVE     v5 launcher ${padAddr} · ext ${extAddr} · drop ${dropAddr} · zap ${zapAddr} · buyback v2 ${bbAddr} · all settings read back correctly · saved deployments/${CHAIN_ID}-v5.json`);
