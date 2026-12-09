// Deploy Latch Raise on Elysium mainnet: one transaction, LatchRaise, wired to Elysium's USDC, Uniswap v3's factory
// and its position manager (all checked on chain first). No owner, no admin: once deployed nothing can change.
// Nothing else on Latch is touched.
//   ssh ops-host node /srv/latch/scripts/deploy-raise.mjs           dry run: checks everything, sends nothing
//   ssh ops-host node /srv/latch/scripts/deploy-raise.mjs --send    deploys
// Rehearsal on a private fork: RPC=http://127.0.0.1:18548 KEY_FILE=/path/to/test.key node scripts/deploy-raise.mjs --send
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, parseAbi, formatEther, getContractAddress, encodeDeployData, defineChain } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const RPC = process.env.RPC || "https://rpc.elysium.kinetiq.xyz";
const USDC = "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65";
const FACTORY = "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f";
const NPM = "0xF025e0Fe9E331A0eF05c2ad3C4E9C64b625cda6f";
const stop = (m) => { console.error(`STOP: ${m} Nothing sent.`); process.exit(1); };

const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Raise = A("LatchRaise");
{
  const built = fs.statSync(new URL("../build/LatchRaise.json", import.meta.url)).mtimeMs;
  const newer = ["LatchRaise.sol", "LatchRaiseToken.sol"].filter((f) => fs.statSync(new URL(`../contracts/${f}`, import.meta.url)).mtimeMs > built);
  if (newer.length) stop(`the build is older than ${newer.join(", ")}: run node scripts/compile.mjs and node --test test/raise.test.mjs first.`);
}
const pub0 = createPublicClient({ transport: http(RPC, { retryCount: 4 }) });
const chainId = await pub0.getChainId();
const fork = chainId === 31337;
if (chainId !== 99901 && !fork) stop(`chain ${chainId} is not Elysium mainnet.`);
const chain = defineChain({ id: chainId, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 4, timeout: 120_000 }) });
const keyFile = process.env.KEY_FILE ? new URL(`file://${process.env.KEY_FILE}`) : new URL("../keys/deployer-mainnet.key", import.meta.url);
if (process.env.KEY_FILE && !fork) stop("KEY_FILE is only for fork rehearsals.");
const account = privateKeyToAccount(fs.readFileSync(keyFile, "utf8").trim());

// 1. what LatchRaise is wired to
const rd = (address, abi, functionName, args = []) => pub.readContract({ address, abi: parseAbi(abi), functionName, args });
if ((await rd(USDC, ["function decimals() view returns (uint8)"], "decimals")) !== 6) stop("USDC doesn't have 6 decimals.");
if ((await rd(USDC, ["function symbol() view returns (string)"], "symbol")) !== "USDC") stop("USDC's symbol isn't USDC.");
if ((await rd(FACTORY, ["function feeAmountTickSpacing(uint24) view returns (int24)"], "feeAmountTickSpacing", [10000])) !== 200) stop("the v3 factory's 1% tier doesn't have tick spacing 200.");
if ((await rd(NPM, ["function factory() view returns (address)"], "factory")).toLowerCase() !== FACTORY.toLowerCase()) stop("the position manager isn't wired to this factory.");
console.log("wiring   USDC (6 decimals), Uniswap v3 factory (1% tier, spacing 200) and position manager check out");

// 2. address and cost
const nonce = await pub.getTransactionCount({ address: account.address });
const at = getContractAddress({ from: account.address, nonce: BigInt(nonce) });
const args = [USDC, FACTORY, NPM];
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
const ok = same(await read("usdc"), USDC) && same(await read("v3Factory"), FACTORY) && same(await read("positions"), NPM) && (await read("count")) === 0n
  && (await read("TOKENS_PER_USDC")) === 10n ** 15n && (await read("FLOOR_BPS")) === 5000n && (await read("POOL_BPS")) === 2500n && (await read("REDEEM_FEE_BPS")) === 300n && (await read("POOL_FEE")) === 10000;
if (!ok) stop("read-back mismatch: do not use this deploy.");
const out = new URL(`../deployments/${fork ? "31337" : "99901"}-raise.json`, import.meta.url);
fs.writeFileSync(out, JSON.stringify({ chainId, raise: at, deployedAtBlock: Number(r.blockNumber), tx: hash, wiring: { usdc: USDC, v3Factory: FACTORY, positions: NPM } }, null, 2));
console.log(`LIVE     LatchRaise ${at} · block ${r.blockNumber} · tx ${hash} · settings read back correctly · saved ${out.pathname.split("/evm/")[1]}`);
