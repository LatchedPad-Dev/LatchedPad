// Deploy Latch Raise on Elysium mainnet: one transaction, LatchRaise, wired to Elysium's USDC (checked on chain first).
// LatchRaise runs each token's pool itself. No owner, no admin: once deployed nothing can change.
// Nothing else on Latch is touched.
//   ssh ops-host bash /srv/latch-staging/r1-raise.sh           dry run: checks everything, sends nothing
//   ssh ops-host bash /srv/latch-staging/r1-raise.sh --send    deploys (pauses the runner's use of the deploy key)
// It refuses to deploy a second LatchRaise once deployments/<chain>-raise.json exists (add --again to mean it), and
// refuses a build whose bytecode isn't the reviewed one (RAISE_SHA below).
// Rehearsal on a private fork: RPC=http://127.0.0.1:18548 KEY_FILE=/path/to/test.key node scripts/deploy-raise.mjs --send
import fs from "node:fs";
import { createHash } from "node:crypto";
import { createPublicClient, createWalletClient, http, parseAbi, formatEther, getContractAddress, encodeDeployData, defineChain } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const RPC = process.env.RPC || "https://rpc.elysium.kinetiq.xyz";
const USDC = "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65";
const USDC_L1 = "0xb88339CB7199b77E23DB6E890353E22632Ba630f"; // USDC on HyperEVM, which Elysium's bridged USDC stands for
// sha256 of build/LatchRaise.json's bytecode string, for the source with LatchRaise's own pool (after review 28); the compile is reproducible
const RAISE_SHA = "fd1decdcb1a405d87ee265ff0d35bc0b83d6974d3239e835de195047933137d6";
const stop = (m) => { console.error(`STOP: ${m} Nothing sent.`); process.exit(1); };

const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Raise = A("LatchRaise");
{
  const built = fs.statSync(new URL("../build/LatchRaise.json", import.meta.url)).mtimeMs;
  const newer = ["LatchRaise.sol", "LatchRaiseToken.sol"].filter((f) => fs.statSync(new URL(`../contracts/${f}`, import.meta.url)).mtimeMs > built);
  if (newer.length) stop(`the build is older than ${newer.join(", ")}: run node scripts/compile.mjs and node --test test/raise.test.mjs first.`);
  const sha = createHash("sha256").update(Raise.bytecode).digest("hex");
  if (sha !== RAISE_SHA) stop(`build/LatchRaise.json isn't the reviewed build (bytecode sha256 ${sha}, expected ${RAISE_SHA}).`);
}
const pub0 = createPublicClient({ transport: http(RPC, { retryCount: 4 }) });
const chainId = await pub0.getChainId();
const fork = chainId === 31337;
if (chainId !== 99901 && !fork) stop(`chain ${chainId} is not Elysium mainnet.`);
const record = new URL(`../deployments/${fork ? "31337" : "99901"}-raise.json`, import.meta.url);
if (fs.existsSync(record) && !process.argv.includes("--again")) stop(`LatchRaise is already deployed (${record.pathname}). Add --again only to deploy a second one on purpose.`);
const chain = defineChain({ id: chainId, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 4, timeout: 120_000 }) });
const keyFile = process.env.KEY_FILE ? new URL(`file://${process.env.KEY_FILE}`) : new URL("../keys/deployer-mainnet.key", import.meta.url);
if (process.env.KEY_FILE && !fork) stop("KEY_FILE is only for fork rehearsals.");
const account = privateKeyToAccount(fs.readFileSync(keyFile, "utf8").trim());

// 1. what LatchRaise is wired to
const rd = (address, abi, functionName, args = []) => pub.readContract({ address, abi: parseAbi(abi), functionName, args });
if ((await rd(USDC, ["function decimals() view returns (uint8)"], "decimals")) !== 6) stop("USDC doesn't have 6 decimals.");
if ((await rd(USDC, ["function symbol() view returns (string)"], "symbol")) !== "USDC") stop("USDC's symbol isn't USDC.");
{
  const l1 = await rd(USDC, ["function l1Address() view returns (address)"], "l1Address");
  if (l1.toLowerCase() !== USDC_L1.toLowerCase()) stop(`Elysium's USDC is bridged from ${l1}, not HyperEVM's USDC.`);
}
console.log("wiring   USDC checks out: 6 decimals, bridged from HyperEVM's USDC");

// 2. address and cost
const nonce = await pub.getTransactionCount({ address: account.address });
const at = getContractAddress({ from: account.address, nonce: BigInt(nonce) });
const args = [USDC];
const gasPrice = await pub.getGasPrice();
const gas = await pub.estimateGas({ account, data: encodeDeployData({ abi: Raise.abi, bytecode: Raise.bytecode, args }) });
const cost = gasPrice * gas, bal = await pub.getBalance({ address: account.address });
console.log(`deploy   LatchRaise → ${at} (key ${account.address}, nonce ${nonce})${fork ? " · FORK REHEARSAL" : ""}`);
console.log(`cost     ≈ ${formatEther(cost)} HYPE (gas ${gas} at ${gasPrice} wei) · key holds ${formatEther(bal)} HYPE`);
if (bal < (cost * 3n) / 2n) stop(`the deploy key needs about ${formatEther((cost * 3n) / 2n)} HYPE; send it ${formatEther((cost * 3n) / 2n - bal)} more.`);
if (!process.argv.includes("--send")) { console.log("dry run: nothing sent. Add --send to deploy."); process.exit(0); }

// 3. deploy and read back
const w = createWalletClient({ account, chain, transport: http(RPC, { timeout: 120_000 }) });
const hash = await w.deployContract({ abi: Raise.abi, bytecode: Raise.bytecode, args });
const r = await pub.waitForTransactionReceipt({ hash });
if (r.status !== "success") stop(`the deploy reverted (${hash}).`);
if (r.contractAddress.toLowerCase() !== at.toLowerCase()) stop(`LatchRaise landed at ${r.contractAddress}, expected ${at}.`);
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const read = (fn) => pub.readContract({ address: at, abi: Raise.abi, functionName: fn });
const ok = same(await read("usdc"), USDC) && (await read("count")) === 0n
  && (await read("TOKENS_PER_USDC")) === 10n ** 15n && (await read("FLOOR_BPS")) === 5000n && (await read("POOL_BPS")) === 2500n && (await read("REDEEM_FEE_BPS")) === 300n && (await read("TRADE_FEE_BPS")) === 100n;
if (!ok) stop("read-back mismatch: do not use this deploy.");
const out = record;
if (fs.existsSync(out)) fs.renameSync(out, new URL(`${out.href}.${Date.now()}.old`));
fs.writeFileSync(out, JSON.stringify({ chainId, raise: at, deployedAtBlock: Number(r.blockNumber), tx: hash, wiring: { usdc: USDC } }, null, 2));
console.log(`LIVE     LatchRaise ${at} · block ${r.blockNumber} · tx ${hash} · settings read back correctly · saved ${out.pathname.split("/evm/")[1]}`);
