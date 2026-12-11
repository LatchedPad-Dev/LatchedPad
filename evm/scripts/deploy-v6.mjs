// Deploy Hub v2, vault v2 and the v6 launcher. In order, from one key, with every address predicted from its nonce first:
//   0 LatchHubV2 (WHYPE, Uniswap v3 factory, the v4 PoolManager and Montra's hook as the first Hub has them, Locks v2
//     and Alliances v2 ahead of time, and the v4, v5 and v6 pads whose coins anyone can connect with their own market);
//   1 LatchLocksV2 (Hub v2, the Latch treasury vault for the marketplace fee); 2 LatchAlliancesV2 (Hub v2);
//   3 LatchPQVaultFactoryV2 (pq/contracts/v2; it creates LatchHSSVerifier and the vault v2 implementation), naming the
//     v6 pad ahead of time (the vault's LAUNCH and trade actions call it) and the Hub v2 contracts as its HUB, LOCKS
//     and ALLIANCES;
//   4 LatchDropV6 (the first Hub, whose gate old coins pass to migrate; vault v2 factory; the v6 pad ahead of time);
//   5 the LatchTokenV6 implementation (v1 and v2 vault clone code hashes, the red light rule, the first LatchLocks,
//     which may not hold a vaults-only coin; Locks v2 may, since only vaults can hold its locks of such coins);
//   6 RuleWalletsOnlyV6 (counts vault v2 as a wallet; it takes the place of v5's WalletsOnly in v6's rule library);
//   7 LatchPadV5Ext (unchanged code, this pad's settings);
//   8 LatchPadV6 (v5's rule library with that one rule swapped, the Hub v2 contracts and the drop exempt, the zap below);
//   9 LatchZapV6 (this pad): wallets trade coins paired with the new LATCH through it. The pad and zap name each other.
// It stops before sending if the key's nonce moved, and after each deploy if the address or any setting differs.
// Needs v5 live (deployments/<chain>-v5.json: its pad, rules, treasury and launch fee) and pq/build compiled.
// No owner, no admin anywhere.
//   node scripts/deploy-v6.mjs            dry run: checks everything, sends nothing
//   node scripts/deploy-v6.mjs --send     deploys; saves deployments/<chain>-v6.json
// REHEARSE=1 RPC=http://127.0.0.1:18559 for the private fork (scripts/rehearse-v6.sh runs it).
// The key is read from KEY_FILE (default keys/deployer-mainnet.key, which ops/with-deploy-key.sh provides for one run).
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, formatEther, defineChain, getContractAddress, parseAbi, keccak256, toFunctionSelector } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const REHEARSE = process.env.REHEARSE === "1";
const RPC = REHEARSE ? process.env.RPC || "http://127.0.0.1:18559" : "https://rpc.elysium.kinetiq.xyz";
const CHAIN_ID = REHEARSE ? 31337 : 99901;
const KEY_FILE = process.env.KEY_FILE || new URL("../keys/deployer-mainnet.key", import.meta.url).pathname;
const PQ_RECORD = process.env.PQ_RECORD || new URL(`../../pq/deployments/${CHAIN_ID}-pq.json`, import.meta.url).pathname;
const V5_RECORD = process.env.V5_RECORD || new URL(`../deployments/${CHAIN_ID}-v5.json`, import.meta.url).pathname;
const PQ_BUILD = process.env.PQ_BUILD || new URL("../../pq/build/", import.meta.url).pathname;
const V1_PAD = "0x587Fdf18E66eC6249270217a8d887bd4c83D38F9", SNOW_PAD = "0xe509b40f366593E8B94c1273BF5A496E5337f9AA";
const LATCH = "0x6940e31950470d61731a79bd0c9aa556b4aa8ef4", WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const FACTORY = "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f", NPM = "0xF025e0Fe9E331A0eF05c2ad3C4E9C64b625cda6f";
const INIT_HASH = "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54";
const LAUNCH_SEL_V4 = "0x96401e4b";
const OUT = new URL(`../deployments/${CHAIN_ID}-v6.json`, import.meta.url);
const OUT_HUB2 = new URL(`../deployments/${CHAIN_ID}-hub2.json`, import.meta.url);
const stop = (m) => { console.error(`STOP: ${m} Nothing more sent.`); process.exit(1); };
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const clone = (impl) => `0x363d3d373d3d3d363d73${impl.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`;

const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const P = (n) => JSON.parse(fs.readFileSync(`${PQ_BUILD}/${n}.json`, "utf8"));
for (const f of [V5_RECORD, PQ_RECORD, `${PQ_BUILD}/LatchPQVaultFactoryV2.json`]) if (!fs.existsSync(f)) stop(`missing ${f}.`);
const Hub2 = A("LatchHubV2"), Locks2 = A("LatchLocksV2"), All2 = A("LatchAlliancesV2"), Hub1 = A("LatchHub");
const Core = A("LatchPadV6"), Zap = A("LatchZapV6"), WalletsV6 = A("RuleWalletsOnlyV6"), Ext = A("LatchPadV5Ext"), Token = A("LatchTokenV6"), Drop = A("LatchDropV6"), V5Core = A("LatchPadV5"), VF = P("LatchPQVaultFactoryV2");
const PadAbi = [...Core.abi, ...Ext.abi.filter((e) => e.type !== "constructor" && !Core.abi.some((c) => c.type === e.type && c.name === e.name))];
{
  const dir = new URL("../contracts/", import.meta.url), built = fs.statSync(new URL("../build/LatchPadV6.json", import.meta.url)).mtimeMs;
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(new URL(e.name + "/", d)) : e.name.endsWith(".sol") ? [new URL(e.name, d)] : []);
  const newer = walk(dir).filter((f) => fs.statSync(f).mtimeMs > built);
  if (newer.length) stop("build is older than " + newer.map((f) => f.pathname.split("/contracts/")[1]).join(", ") + ": run node scripts/compile.mjs and the tests first.");
  // review 27 N-1: vault v2 too (its clone hash is fixed in every v6 coin), when its sources are beside the build
  const pqSrc = new URL("../../pq/contracts/v2/", import.meta.url), pqBuilt = `${PQ_BUILD}/LatchPQVaultV2.json`;
  if (fs.existsSync(pqSrc) && fs.existsSync(pqBuilt)) {
    const stale = walk(pqSrc).filter((f) => fs.statSync(f).mtimeMs > fs.statSync(pqBuilt).mtimeMs);
    if (stale.length) stop("pq/build is older than " + stale.map((f) => f.pathname.split("/contracts/")[1]).join(", ") + ": run node scripts/compile.mjs in pq/ and the tests first.");
  }
}
if (fs.existsSync(OUT) && !REHEARSE) stop(`deployments/${CHAIN_ID}-v6.json already exists.`);
if (!fs.existsSync(KEY_FILE)) stop(`no key at ${KEY_FILE}${REHEARSE ? "" : " (run through: bash ops/with-deploy-key.sh …)"}.`);
const PQ = JSON.parse(fs.readFileSync(PQ_RECORD, "utf8")), V5 = JSON.parse(fs.readFileSync(V5_RECORD, "utf8"));
if (PQ.chainId !== CHAIN_ID || V5.chainId !== CHAIN_ID) stop("a record is for another chain.");
const V4 = JSON.parse(fs.readFileSync(new URL("../deployments/99901-v4.json", import.meta.url), "utf8"));
const HUB = JSON.parse(fs.readFileSync(new URL("../deployments/99901-hub.json", import.meta.url), "utf8"));
const VAULT_HASH = keccak256(clone(PQ.implementation));
const RULES = Object.keys(V5.rules), ruleAddrs = Object.values(V5.rules);

const chain = defineChain({ id: CHAIN_ID, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 4, timeout: 120_000 }) });
const account = privateKeyToAccount(fs.readFileSync(KEY_FILE, "utf8").trim());
if ((await pub.getChainId()) !== CHAIN_ID) stop(REHEARSE ? "not the local fork." : "not Elysium mainnet.");
const code = async (a) => ((await pub.getCode({ address: a })) || "0x") !== "0x";
for (const [n, a] of [["v5 pad", V5.pad], ["v4 pad", V4.pad], ["treasury vault", V5.treasury], ["vault factory v1", PQ.factory], ["canary", PQ.canary], ["Hub", HUB.hub], ["Locks", HUB.locks], ["Lend", HUB.lend],
  ["Alliances", HUB.alliances], ["WHYPE", WHYPE], ["Uniswap v3 factory", FACTORY], ["position manager", NPM], ["LATCH v4 pool manager", V5.latchPool.manager], ...RULES.map((n, i) => [n, ruleAddrs[i]])])
  if (!a || !(await code(a))) stop(`${n} has no code at ${a}.`);
const v5r = (fn) => pub.readContract({ address: V5.pad, abi: parseAbi([`function ${fn}() view returns (address)`]), functionName: fn });
if (!same(await v5r("treasury"), V5.treasury) || !same(await v5r("drop"), V5.drop)) stop("the v5 record differs from the live v5 pad.");
const launchFee = BigInt(V5.launchFee);

const MANAGER = await pub.readContract({ address: HUB.hub, abi: Hub1.abi, functionName: "manager" });
const HOOK = await pub.readContract({ address: HUB.hub, abi: Hub1.abi, functionName: "trustedHook" });
const nonce = await pub.getTransactionCount({ address: account.address });
const at = (k) => getContractAddress({ from: account.address, nonce: BigInt(nonce + k) });
const hub2Addr = at(0), locks2Addr = at(1), all2Addr = at(2);
const vfAddr = at(3), dropAddr = at(4), implAddr = at(5), walletsAddr = at(6), extAddr = at(7), padAddr = at(8), zapAddr = at(9);
const verifierAddr = getContractAddress({ from: vfAddr, nonce: 1n }), vimplAddr = getContractAddress({ from: vfAddr, nonce: 2n });
const VAULT2_HASH = keccak256(clone(vimplAddr));
const WI = RULES.findIndex((n) => /WalletsOnly/.test(n));
if (WI < 0) stop("v5's rule library has no WalletsOnly rule to swap.");
const libV6 = ruleAddrs.map((a, i) => (i === WI ? walletsAddr : a)), rulesV6 = { ...V5.rules, [RULES[WI]]: walletsAddr };
const launchSelV5 = toFunctionSelector(V5Core.abi.find((e) => e.type === "function" && e.name === "launch"));
const launchSelV6 = toFunctionSelector(Core.abi.find((e) => e.type === "function" && e.name === "launch"));
const hub2Args = [WHYPE, FACTORY, MANAGER, HOOK, locks2Addr, all2Addr, V4.pad, V5.pad, padAddr];
const deps = { canary: PQ.canary, locks: locks2Addr, lend: HUB.lend, hub: hub2Addr, alliances: all2Addr, whype: WHYPE, padV4: V4.pad, padV5: V5.pad, padV6: padAddr,
  launchSelV4: LAUNCH_SEL_V4, launchSelV5, launchSelV6, v3Factory: FACTORY, v3InitHash: INIT_HASH };
const exempt = [hub2Addr, locks2Addr, all2Addr, dropAddr];
const common = [implAddr, launchFee, WHYPE, LATCH, V5.treasury, V1_PAD, SNOW_PAD, FACTORY, NPM, INIT_HASH, V5.latchPool, dropAddr];
const gasPrice = await pub.getGasPrice();
const limits = { hub2: 7_000_000n, locks2: 5_000_000n, all2: 2_500_000n, vf: 16_000_000n, drop: 2_500_000n, impl: 5_000_000n, wallets: 1_000_000n, ext: 6_000_000n, pad: 7_500_000n, zap: 1_500_000n };
const gas = Object.values(limits).reduce((a, b) => a + b, 0n);
const cost = gasPrice * gas, bal = await pub.getBalance({ address: account.address });
console.log(`chain    ${CHAIN_ID}${REHEARSE ? " (private fork)" : " (Elysium mainnet)"} · key ${account.address} · nonce ${nonce}`);
console.log(`v5       pad ${V5.pad} · treasury ${V5.treasury} · ${RULES.length} rules reused · launch fee ${formatEther(launchFee)} HYPE`);
console.log(`hub v2   hub → ${hub2Addr} · locks → ${locks2Addr} · alliances → ${all2Addr} · v4 manager ${MANAGER} · hook ${HOOK}`);
console.log(`deploy   vault v2 factory → ${vfAddr} (verifier ${verifierAddr}, implementation ${vimplAddr}) · drop → ${dropAddr} · token impl → ${implAddr} · RuleWalletsOnlyV6 → ${walletsAddr} · ext → ${extAddr} · pad → ${padAddr} · zap → ${zapAddr}`);
console.log(`hashes   v1 vault clone ${VAULT_HASH} · v2 vault clone ${VAULT2_HASH} · launch selectors v5 ${launchSelV5} v6 ${launchSelV6}`);
console.log(`cost     ≤ ${formatEther(cost)} HYPE (gas limits ${gas} at ${gasPrice} wei) · key holds ${formatEther(bal)} HYPE`);
if (bal < (cost * 3n) / 2n) stop(`the deploy key needs about ${formatEther((cost * 3n) / 2n)} HYPE.`);
if (!process.argv.includes("--send")) { console.log("dry run: nothing sent. Add --send to deploy."); process.exit(0); }

const w = createWalletClient({ account, chain, transport: http(RPC, { timeout: 120_000 }) });
const txs = {};
let firstBlock, k = 0;
async function deploy(art, args, label, expect, gasLimit) {
  if ((await pub.getTransactionCount({ address: account.address })) !== nonce + k) stop(`the key's nonce moved: ${label} would not land at ${expect}.`);
  const hash = await w.deployContract({ abi: art.abi, bytecode: art.bytecode, args, gas: gasLimit });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") stop(`${label} deploy reverted (${hash}).`);
  if (!same(r.contractAddress, expect)) stop(`${label} landed at ${r.contractAddress}, expected ${expect}.`);
  txs[label] = hash;
  firstBlock ??= Number(r.blockNumber);
  k++;
  console.log(`${label.padEnd(22)}${r.contractAddress} · tx ${hash} · gas ${r.gasUsed}`);
  return r;
}
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });

await deploy(Hub2, hub2Args, "LatchHubV2", hub2Addr, limits.hub2);
await deploy(Locks2, [hub2Addr, V5.treasury], "LatchLocksV2", locks2Addr, limits.locks2);
await deploy(All2, [hub2Addr], "LatchAlliancesV2", all2Addr, limits.all2);
{
  const hr = (fn) => read(hub2Addr, Hub2.abi, fn);
  const names = ["whype", "v3Factory", "manager", "trustedHook", "locks", "alliances", "padV4", "padV5", "padV6"];
  for (let i = 0; i < names.length; i++) if (!same(await hr(names[i]), hub2Args[i])) stop(`Hub v2 ${names[i]} reads ${await hr(names[i])}, want ${hub2Args[i]}: do not use this deploy.`);
  if (!same(await read(locks2Addr, Locks2.abi, "hub"), hub2Addr) || !same(await read(locks2Addr, Locks2.abi, "treasury"), V5.treasury) || !same(await read(all2Addr, All2.abi, "hub"), hub2Addr)
    || (await read(hub2Addr, Hub2.abi, "tokenCount")) !== 0n) stop("Hub v2 read-back mismatch: do not use this deploy.");
}
await deploy(VF, [deps], "LatchPQVaultFactoryV2", vfAddr, limits.vf);
if (!same(await read(vfAddr, VF.abi, "implementation"), vimplAddr) || !(await code(vimplAddr)) || !(await code(verifierAddr))) stop("vault v2 factory read-back mismatch: do not use this deploy.");
{
  const VI = P("LatchPQVaultV2");
  const vr = (fn) => read(vimplAddr, VI.abi, fn);
  for (const [fn, want] of [["VERIFIER", verifierAddr], ["LAUNCH_SEL_V4", LAUNCH_SEL_V4], ["LAUNCH_SEL_V5", launchSelV5], ["LAUNCH_SEL_V6", launchSelV6], ["PAD_V6", padAddr], ["PAD_V5", V5.pad], ["PAD_V4", V4.pad], ["CANARY", PQ.canary], ["LOCKS", locks2Addr], ["HUB", hub2Addr], ["ALLIANCES", all2Addr], ["WHYPE", WHYPE], ["V3_FACTORY", FACTORY], ["FACTORY", vfAddr]])
    if (!same(await vr(fn), want)) stop(`vault v2 implementation ${fn} reads ${await vr(fn)}, want ${want}: do not use this deploy.`);
}
await deploy(Drop, [HUB.hub, vfAddr, padAddr], "LatchDropV6", dropAddr, limits.drop);
if (!same(await read(dropAddr, Drop.abi, "hub"), HUB.hub) || !same(await read(dropAddr, Drop.abi, "vaultFactory"), vfAddr) || !same(await read(dropAddr, Drop.abi, "pad"), padAddr)) stop("drop read-back mismatch: do not use this deploy.");
await deploy(Token, [VAULT_HASH, VAULT2_HASH, V5.rules.RuleRedLight, HUB.locks], "LatchTokenV6", implAddr, limits.impl);
if ((await read(implAddr, Token.abi, "VAULT_CLONE_CODEHASH")) !== VAULT_HASH || (await read(implAddr, Token.abi, "VAULT2_CLONE_CODEHASH")) !== VAULT2_HASH
  || !same(await read(implAddr, Token.abi, "RED_LIGHT"), V5.rules.RuleRedLight) || !same(await read(implAddr, Token.abi, "LOCKS"), HUB.locks)) stop("token read-back mismatch: do not use this deploy.");
await deploy(WalletsV6, [VAULT_HASH, VAULT2_HASH], "RuleWalletsOnlyV6", walletsAddr, limits.wallets);
if ((await read(walletsAddr, WalletsV6.abi, "VAULT_CLONE_CODEHASH")) !== VAULT_HASH || (await read(walletsAddr, WalletsV6.abi, "VAULT2_CLONE_CODEHASH")) !== VAULT2_HASH) stop("RuleWalletsOnlyV6 read-back mismatch: do not use this deploy.");
await deploy(Ext, common, "LatchPadV5Ext (v6)", extAddr, limits.ext);
const padR = await deploy(Core, [...common, libV6, exempt, extAddr, zapAddr], "LatchPadV6", padAddr, limits.pad);
const IMM = ["tokenImplementation", "launchFee", "whype", "latch", "treasury", "v1Pad", "snowballPad", "v3Factory", "positions", "poolInitCodeHash", "drop"];
const want = { tokenImplementation: implAddr, launchFee, whype: WHYPE, latch: LATCH, treasury: V5.treasury, v1Pad: V1_PAD, snowballPad: SNOW_PAD, v3Factory: FACTORY, positions: NPM, poolInitCodeHash: INIT_HASH, drop: dropAddr };
for (const fn of IMM) {
  const p = await read(padAddr, PadAbi, fn), e = await read(extAddr, Ext.abi, fn);
  if (!same(p, want[fn]) || !same(e, want[fn])) stop(`read-back mismatch on ${fn} (pad ${p}, ext ${e}, want ${want[fn]}): do not use this deploy.`);
}
const lib = await read(padAddr, PadAbi, "ruleLibraryList"), ex = await read(padAddr, PadAbi, "exemptList");
if (!same(await read(padAddr, PadAbi, "ext"), extAddr) || !same(await read(padAddr, PadAbi, "zap"), zapAddr) || (await read(padAddr, PadAbi, "latchV6")) !== "0x0000000000000000000000000000000000000000" || lib.length !== libV6.length || !lib.every((a, i) => same(a, libV6[i]))
  || ex.length !== exempt.length || !ex.every((a, i) => same(a, exempt[i])) || (await read(padAddr, PadAbi, "tokenCount")) !== 0n) stop("pad read-back mismatch: do not use this deploy.");
await deploy(Zap, [padAddr], "LatchZapV6", zapAddr, limits.zap);
if (!same(await read(zapAddr, Zap.abi, "pad"), padAddr)) stop("zap read-back mismatch: do not use this deploy.");
fs.mkdirSync(new URL("../deployments/", import.meta.url), { recursive: true });
fs.writeFileSync(OUT_HUB2, JSON.stringify({ chainId: CHAIN_ID, hub: hub2Addr, locks: locks2Addr, alliances: all2Addr, args: hub2Args, treasury: V5.treasury,
  deployedAtBlock: firstBlock, txs: { hub: txs.LatchHubV2, locks: txs.LatchLocksV2, alliances: txs.LatchAlliancesV2 } }, null, 2) + "\n");
fs.writeFileSync(OUT, JSON.stringify({ chainId: CHAIN_ID, pad: padAddr, zap: zapAddr, ext: extAddr, drop: dropAddr, tokenImplementation: implAddr,
  vaultFactoryV2: vfAddr, vaultImplementationV2: vimplAddr, hssVerifier: verifierAddr, vaultCloneCodehash: VAULT_HASH, vault2CloneCodehash: VAULT2_HASH,
  hubV2: { hub: hub2Addr, locks: locks2Addr, alliances: all2Addr }, launchSelV5, launchSelV6, deps, rules: rulesV6, exempt, latchPool: V5.latchPool, launchFee: launchFee.toString(), treasury: V5.treasury,
  deployedAtBlock: firstBlock, padBlock: Number(padR.blockNumber), txs }, null, 2) + "\n");
console.log(`LIVE     hub v2 ${hub2Addr} · vault v2 factory ${vfAddr} · v6 pad ${padAddr} · zap ${zapAddr} · drop ${dropAddr} · all settings read back correctly · saved deployments/${CHAIN_ID}-v6.json`);
