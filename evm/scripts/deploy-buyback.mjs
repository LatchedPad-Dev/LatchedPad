// Deploy LatchBuyback on Elysium mainnet: Latch's public buyback wallet. It buys LATCH from LATCH's Uniswap v4 pool
// (native HYPE / LATCH, Montra's hook) with 15% of the HYPE it holds every 15 minutes; every hour 25% of its LATCH is burned and
// 25% is shared among 100k+ LATCH holders pro rata (sent by the runner from the deploy key, the distributor).
// No owner; nothing can take HYPE or LATCH out. The pool key is read from the pool's own Initialize event and checked live.
//   ssh ops-host node /srv/latch/scripts/deploy-buyback.mjs           dry run: checks everything, sends nothing
//   ssh ops-host node /srv/latch/scripts/deploy-buyback.mjs --send    deploys
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, formatEther, getContractAddress, encodeDeployData, defineChain, keccak256, encodeAbiParameters, parseAbiItem } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const RPC = "https://rpc.elysium.kinetiq.xyz";
const PM = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1";
const LATCH = "0x6940e31950470d61731a79bd0C9aA556b4Aa8EF4";
const KEY = { currency0: "0x0000000000000000000000000000000000000000", currency1: LATCH, fee: 8388608, tickSpacing: 200, hooks: "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC" };
const POOL_ID = "0x844844771a63ab77a82fc4937d4f4692fcf495daad386b8276eee147f339b2f8", INIT_BLOCK = 14887710n;
const stop = (m) => { console.error(`STOP: ${m} Nothing sent.`); process.exit(1); };

const art = JSON.parse(fs.readFileSync(new URL("../build/LatchBuyback.json", import.meta.url)));
{
  const built = fs.statSync(new URL("../build/LatchBuyback.json", import.meta.url)).mtimeMs;
  if (fs.statSync(new URL("../contracts/LatchBuyback.sol", import.meta.url)).mtimeMs > built) stop("build is older than LatchBuyback.sol: run node scripts/compile.mjs and the fork test first.");
}
const chain = defineChain({ id: 99901, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 4 }) });
const account = privateKeyToAccount(fs.readFileSync(new URL("../keys/deployer-mainnet.key", import.meta.url), "utf8").trim());
if ((await pub.getChainId()) !== 99901) stop("not Elysium mainnet.");

// 1. the pool key is LATCH's real pool: its id hashes to the Initialize event's id, and that event names these values
const id = keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }], [KEY.currency0, KEY.currency1, KEY.fee, KEY.tickSpacing, KEY.hooks]));
if (id !== POOL_ID) stop("pool key doesn't hash to LATCH's pool id.");
const Init = parseAbiItem("event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)");
const ev = await pub.getLogs({ address: PM, event: Init, args: { id: POOL_ID }, fromBlock: INIT_BLOCK, toBlock: INIT_BLOCK });
if (ev.length !== 1 || ev[0].args.currency1.toLowerCase() !== LATCH.toLowerCase() || ev[0].args.hooks.toLowerCase() !== KEY.hooks.toLowerCase() || ev[0].args.fee !== KEY.fee || ev[0].args.tickSpacing !== KEY.tickSpacing) stop("LATCH's Initialize event doesn't match the key.");
console.log(`pool     LATCH/HYPE v4 pool ${POOL_ID.slice(0, 10)}… · hook ${KEY.hooks} · dynamic fee · spacing 200 (matches its Initialize event)`);

// 2. deploy plan
const args = [PM, LATCH, KEY.fee, KEY.tickSpacing, KEY.hooks, account.address]; // the deploy key (Latch runner) sends the hourly holder share
const nonce = await pub.getTransactionCount({ address: account.address });
const will = getContractAddress({ from: account.address, nonce: BigInt(nonce) });
const gas = await pub.estimateGas({ account: account.address, data: encodeDeployData({ abi: art.abi, bytecode: art.bytecode, args }) });
const price = await pub.getGasPrice(), bal = await pub.getBalance({ address: account.address });
console.log(`deploy   LatchBuyback → ${will} (key ${account.address}, nonce ${nonce})`);
console.log(`cost     ≈ ${formatEther(gas * price)} HYPE · key holds ${formatEther(bal)} HYPE`);
if (bal < (gas * price * 3n) / 2n) stop("the deploy key can't cover the gas.");
if (!process.argv.includes("--send")) { console.log("dry run: nothing sent. Add --send to deploy."); process.exit(0); }

// 3. deploy and read back
const w = createWalletClient({ account, chain, transport: http(RPC) });
const hash = await w.deployContract({ abi: art.abi, bytecode: art.bytecode, args });
const r = await pub.waitForTransactionReceipt({ hash });
if (r.status !== "success") stop(`deploy reverted (${hash}).`);
const bb = r.contractAddress;
const rd = (fn) => pub.readContract({ address: bb, abi: art.abi, functionName: fn });
const ok = (await rd("manager")).toLowerCase() === PM.toLowerCase() && (await rd("latch")).toLowerCase() === LATCH.toLowerCase() && (await rd("poolId")) === POOL_ID && (await rd("sqrtPrice")) > 0n;
if (!ok) stop("read-back mismatch: do not use this deploy.");
fs.writeFileSync(new URL("../deployments/99901-buyback.json", import.meta.url), JSON.stringify({ chainId: 99901, buyback: bb, tx: hash, deployedAtBlock: Number(r.blockNumber), poolManager: PM, latch: LATCH, poolKey: KEY, poolId: POOL_ID }, null, 2));
console.log(`LIVE     Buyback wallet ${bb} · block ${r.blockNumber} · tx ${hash} · reads LATCH's pool · saved deployments/99901-buyback.json`);
