// Deploy LatchVaultMover on Elysium mainnet (wallet phase 4): one transaction, wired to the live vault v2 factory
// (checked on chain first). No owner, no admin, no state: once deployed nothing can change. Nothing else on Latch is
// touched.
//   ssh ops-host bash /srv/latch-staging/m1-mover.sh           dry run: checks everything, sends nothing
//   ssh ops-host bash /srv/latch-staging/m1-mover.sh --send    deploys
// It refuses to deploy a second mover once deployments/<chain>-mover.json exists (add --again to mean it), and refuses a
// build whose bytecode isn't the reviewed one (MOVER_SHA below).
// Rehearsal on a private fork: RPC=http://127.0.0.1:18548 KEY_FILE=/path/to/test.key PQ_BUILD=/path/to/pq/build node scripts/deploy-mover.mjs --send
import fs from "node:fs";
import { createHash } from "node:crypto";
import { createPublicClient, createWalletClient, http, parseAbi, formatEther, getContractAddress, encodeDeployData, defineChain, keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const RPC = process.env.RPC || "https://rpc.elysium.kinetiq.xyz";
const FACTORY = "0x37167ebc315D13e760cc2B51B22dde76a7781ac5"; // vault v2 factory, deployments/99901-v6.json vaultFactoryV2
const IMPL = "0xcdc70BE7961255AD357700547aE3FF854c3De089";    // its implementation, vaultImplementationV2
const FACTORY_HASH = "0x8fcf7d2a16b87f26889690b52bfb86de8ea0ff4d807f25babdfab56bfacbc63b"; // its code hash, as app/js/config.js pins it
// sha256 of LatchVaultMover.json's bytecode string, for pq/contracts/v2/LatchVaultMover.sol as reviewed; the compile is reproducible
const MOVER_SHA = "bad7d131b01fbb6e3d0f3a1d4c45fecaa69a982af1ca00965c81a16ebcd838c4";
const stop = (m) => { console.error(`STOP: ${m} Nothing sent.`); process.exit(1); };

const PQ_BUILD = process.env.PQ_BUILD || new URL("../build/", import.meta.url).pathname; // m1-mover.sh copies the reviewed build here
const artifact = `${PQ_BUILD.replace(/\/$/, "")}/LatchVaultMover.json`;
if (!fs.existsSync(artifact)) stop(`missing ${artifact}.`);
const Mover = JSON.parse(fs.readFileSync(artifact, "utf8"));
{
  const sha = createHash("sha256").update(Mover.bytecode).digest("hex");
  if (sha !== MOVER_SHA) stop(`${artifact} isn't the reviewed build (bytecode sha256 ${sha}, expected ${MOVER_SHA}).`);
}
const pub0 = createPublicClient({ transport: http(RPC, { retryCount: 4 }) });
const chainId = await pub0.getChainId();
const fork = chainId === 31337;
if (chainId !== 99901 && !fork) stop(`chain ${chainId} is not Elysium mainnet.`);
const record = new URL(`../deployments/${fork ? "31337" : "99901"}-mover.json`, import.meta.url);
if (fs.existsSync(record) && !process.argv.includes("--again")) stop(`LatchVaultMover is already deployed (${record.pathname}). Add --again only to deploy a second one on purpose.`);
const chain = defineChain({ id: chainId, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 4, timeout: 120_000 }) });
const keyFile = process.env.KEY_FILE ? new URL(`file://${process.env.KEY_FILE}`) : new URL("../keys/deployer-mainnet.key", import.meta.url);
if (process.env.KEY_FILE && !fork) stop("KEY_FILE is only for fork rehearsals.");
const account = privateKeyToAccount(fs.readFileSync(keyFile, "utf8").trim());

// 1. the factory it is wired to
const F = parseAbi(["function implementation() view returns (address)", "function isVault(address) view returns (bool)"]);
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const fcode = await pub.getCode({ address: FACTORY });
if (!fcode) stop(`no code at the vault v2 factory ${FACTORY}.`);
if (keccak256(fcode) !== FACTORY_HASH) stop(`the code at ${FACTORY} isn't the live vault v2 factory (code hash ${keccak256(fcode)}).`);
if (!same(await pub.readContract({ address: FACTORY, abi: F, functionName: "implementation" }), IMPL)) stop("the factory's implementation isn't the live vault v2 implementation.");
console.log(`wiring   vault v2 factory ${FACTORY} checks out (code hash and implementation ${IMPL})`);

// 2. address and cost
const nonce = await pub.getTransactionCount({ address: account.address });
const at = getContractAddress({ from: account.address, nonce: BigInt(nonce) });
const args = [FACTORY];
const gasPrice = await pub.getGasPrice();
const gas = await pub.estimateGas({ account, data: encodeDeployData({ abi: Mover.abi, bytecode: Mover.bytecode, args }) });
const cost = gasPrice * gas, bal = await pub.getBalance({ address: account.address });
console.log(`deploy   LatchVaultMover → ${at} (key ${account.address}, nonce ${nonce})${fork ? " · FORK REHEARSAL" : ""}`);
console.log(`cost     ≈ ${formatEther(cost)} HYPE (gas ${gas} at ${gasPrice} wei) · key holds ${formatEther(bal)} HYPE`);
if (bal < (cost * 3n) / 2n) stop(`the deploy key needs about ${formatEther((cost * 3n) / 2n)} HYPE; send it ${formatEther((cost * 3n) / 2n - bal)} more.`);
if (!process.argv.includes("--send")) { console.log("dry run: nothing sent. Add --send to deploy."); process.exit(0); }

// 3. deploy and read back
const w = createWalletClient({ account, chain, transport: http(RPC, { timeout: 120_000 }) });
const hash = await w.deployContract({ abi: Mover.abi, bytecode: Mover.bytecode, args });
const r = await pub.waitForTransactionReceipt({ hash });
if (r.status !== "success") stop(`the deploy reverted (${hash}).`);
if (!same(r.contractAddress, at)) stop(`LatchVaultMover landed at ${r.contractAddress}, expected ${at}.`);
if (!same(await pub.readContract({ address: at, abi: Mover.abi, functionName: "factory" }), FACTORY)) stop("read-back mismatch: do not use this deploy.");
const codehash = keccak256(await pub.getCode({ address: at }));
if (fs.existsSync(record)) fs.renameSync(record, new URL(`${record.href}.${Date.now()}.old`));
fs.writeFileSync(record, JSON.stringify({ chainId, mover: at, factory: FACTORY, codehash, deployedAtBlock: Number(r.blockNumber), tx: hash }, null, 2));
console.log(`for the site: MOVER_LIVE = { address: "${at}", codehash: "${codehash}" }`);
console.log(`LIVE     LatchVaultMover ${at} · block ${r.blockNumber} · tx ${hash} · factory read back correctly · saved ${record.pathname.split("/evm/")[1] || record.pathname}`);
