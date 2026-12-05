// Deploy the post-quantum vaults: LatchCanary (target = the hash-to-curve point, pq/js/canary-target.mjs), then
// LatchPQVaultFactory, which deploys the LatchPQVault implementation in its constructor. Vaults are wired to the live
// v4 pad, Locks, Lend, Hub, Alliances and WHYPE. No owner, no admin: once deployed nothing can change.
//   node scripts/deploy-pq.mjs            dry run: checks everything, sends nothing
//   node scripts/deploy-pq.mjs --send     deploys
// REHEARSE=1 RPC=http://127.0.0.1:18549 runs the same deploy on a private fork (scripts/rehearse-pq.sh).
// The key is read from KEY_FILE (default /srv/latch/keys/deployer-mainnet.key, which ops/with-deploy-key.sh
// provides for one run). The rehearsal passes a throwaway key.
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, formatEther, defineChain, getContractAddress, encodeDeployData, keccak256, getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { canaryTarget } from "../js/canary-target.mjs";

const REHEARSE = process.env.REHEARSE === "1";
const RPC = REHEARSE ? process.env.RPC || "http://127.0.0.1:18549" : "https://rpc.elysium.kinetiq.xyz";
const CHAIN_ID = REHEARSE ? 31337 : 99901;
const KEY_FILE = process.env.KEY_FILE || "/srv/latch/keys/deployer-mainnet.key";
const TARGET = "0xC5B547b0e21f7BcB77915Fef731c1EAbA11b7490";
const LIVE = {
  PAD_V4: "0x5b6eEDE9709c75aaD9472df0Be4c0D7252DC0513", LOCKS: "0x55322952f89652732DcE7E11cb6146e36Fcb376c",
  LEND: "0x41bf3438D408398bcAE9789F87fCC9df6e21B086", HUB: "0x96ae84bF9f559260C11B6d00Fd1B85DC1c63C76b",
  ALLIANCES: "0x22C40949c24175D955f2c3d99f5dd164BC144464", WHYPE: "0xbA876237B0F021A6c6D852d6c26E107997cC5E81",
};
const OUT = new URL(`../deployments/${CHAIN_ID}-pq.json`, import.meta.url);
const stop = (m) => { console.error(`STOP: ${m} Nothing more sent.`); process.exit(1); };
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
{ // the build must be newer than every contract source
  const dir = new URL("../contracts/", import.meta.url), built = fs.statSync(new URL("../build/LatchPQVaultFactory.json", import.meta.url)).mtimeMs;
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(new URL(e.name + "/", d)) : e.name.endsWith(".sol") ? [new URL(e.name, d)] : []);
  const newer = walk(dir).filter((f) => fs.statSync(f).mtimeMs > built);
  if (newer.length) stop("build is older than " + newer.map((f) => f.pathname.split("/contracts/")[1]).join(", ") + ": run npm test first.");
}
const Canary = A("LatchCanary"), Factory = A("LatchPQVaultFactory"), Vault = A("LatchPQVault");
const t = canaryTarget();
if (!same(t.address, TARGET)) stop(`canary target computes to ${t.address}, expected ${TARGET}.`);
if (fs.existsSync(OUT) && !REHEARSE) stop(`deployments/${CHAIN_ID}-pq.json already exists.`);
if (!fs.existsSync(KEY_FILE)) stop(`no key at ${KEY_FILE}${REHEARSE ? "" : " (run through: bash ops/with-deploy-key.sh …)"}.`);

const chain = defineChain({ id: CHAIN_ID, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 4, timeout: 120_000 }) });
const account = privateKeyToAccount(fs.readFileSync(KEY_FILE, "utf8").trim());
if ((await pub.getChainId()) !== CHAIN_ID) stop(REHEARSE ? "not the local fork." : "not Elysium mainnet.");
for (const [n, a] of Object.entries(LIVE)) if (((await pub.getCode({ address: a })) || "0x") === "0x") stop(`${n} has no code at ${a}.`);

const nonce = await pub.getTransactionCount({ address: account.address });
const canaryAddr = getContractAddress({ from: account.address, nonce: BigInt(nonce) });
const factoryAddr = getContractAddress({ from: account.address, nonce: BigInt(nonce + 1) });
const implAddr = getContractAddress({ from: factoryAddr, nonce: 1n }); // a contract's first CREATE uses nonce 1
const fArgs = [canaryAddr, LIVE.PAD_V4, LIVE.LOCKS, LIVE.LEND, LIVE.HUB, LIVE.ALLIANCES, LIVE.WHYPE];
const est = async (art, args) => (await pub.estimateGas({ account: account.address, data: encodeDeployData({ abi: art.abi, bytecode: art.bytecode, args }) })) * 12n / 10n;
const limits = { canary: await est(Canary, [TARGET]), factory: await est(Factory, fArgs) };
const gas = limits.canary + limits.factory;
const gasPrice = await pub.getGasPrice(), cost = gasPrice * gas, bal = await pub.getBalance({ address: account.address });
console.log(`chain    ${CHAIN_ID}${REHEARSE ? " (private fork)" : " (Elysium mainnet)"} · key ${account.address} · nonce ${nonce}`);
console.log(`canary   target ${TARGET} (hash_to_curve "LATCH-CANARY-v1", suite check passed)`);
console.log(`deploy   canary → ${canaryAddr} · factory → ${factoryAddr} · implementation → ${implAddr}`);
console.log(`wired to pad ${LIVE.PAD_V4} · locks ${LIVE.LOCKS} · lend ${LIVE.LEND} · hub ${LIVE.HUB} · alliances ${LIVE.ALLIANCES} · whype ${LIVE.WHYPE}`);
console.log(`cost     ≤ ${formatEther(cost)} HYPE (gas ${gas} at ${gasPrice} wei) · key holds ${formatEther(bal)} HYPE`);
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
  console.log(`${label.padEnd(22)}${r.contractAddress} · block ${r.blockNumber} · tx ${hash}`);
  return r;
}
await deploy(Canary, [TARGET], "LatchCanary", canaryAddr, limits.canary);
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
if (!same(await read(canaryAddr, Canary.abi, "target"), TARGET) || (await read(canaryAddr, Canary.abi, "fired")) !== false) stop("canary read-back mismatch: do not use this deploy.");
const fr = await deploy(Factory, fArgs, "LatchPQVaultFactory", factoryAddr, limits.factory);
if (!same(await read(factoryAddr, Factory.abi, "canary"), canaryAddr)) stop("factory canary read-back mismatch: do not use this deploy.");
if (!same(await read(factoryAddr, Factory.abi, "implementation"), implAddr)) stop("factory implementation is not at the predicted address: do not use this deploy.");
const want = { FACTORY: factoryAddr, CANARY: canaryAddr, PAD_V4: LIVE.PAD_V4, LOCKS: LIVE.LOCKS, LEND: LIVE.LEND, HUB: LIVE.HUB, ALLIANCES: LIVE.ALLIANCES, WHYPE: LIVE.WHYPE };
for (const [fn, v] of Object.entries(want)) {
  const got = await read(implAddr, Vault.abi, fn);
  if (!same(got, v)) stop(`implementation ${fn} reads ${got}, want ${v}: do not use this deploy.`);
}
const code = async (a) => { const c = await pub.getCode({ address: a }); if (!c || c === "0x") stop(`no code at ${a}.`); return c; };
const factoryHash = keccak256(await code(factoryAddr)), implHash = keccak256(await code(implAddr)), canaryHash = keccak256(await code(canaryAddr));
const rec = { chainId: CHAIN_ID, canary: getAddress(canaryAddr), factory: getAddress(factoryAddr), implementation: getAddress(implAddr), canaryTarget: TARGET,
  factoryHash, implHash, canaryHash, wiredTo: LIVE, deployedAtBlock: firstBlock, factoryBlock: Number(fr.blockNumber), txs, deployer: account.address };
fs.mkdirSync(new URL("../deployments/", import.meta.url), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(rec, null, 2) + "\n");
console.log(`LIVE     vault factory ${rec.factory} · implementation ${rec.implementation} · canary ${rec.canary} · every setting read back correctly · saved deployments/${CHAIN_ID}-pq.json`);
console.log(`
Settings for this deployment:
  LatchScan (scan/market.mjs env):  PQ_FACTORY=${rec.factory} PQ_CANARY=${rec.canary} PQ_START=${rec.factoryBlock}
  runner (evm/scripts/runner.mjs):   PQ_FACTORY=${rec.factory}  (LATCH_VAULT and LATCH_VAULT_KEY come after Latch's own vault is made)
  site + signer:                     node scripts/apply-pq.mjs deployments/${CHAIN_ID}-pq.json`);
