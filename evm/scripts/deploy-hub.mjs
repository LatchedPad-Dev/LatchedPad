// Deploy the Latch Hub on Elysium mainnet: LatchHub, LatchLocks, LatchLend, LatchAlliances (four transactions, in that
// order, so each knows the others' addresses from the deploy key's nonce). Wired to WHYPE, Uniswap v3's factory and the
// Uniswap v4 PoolManager (all checked on chain). The marketplace's 0.5% treasury share goes to TREASURY.
// No owner, no admin: once deployed nothing can change. The pads and their coins are untouched.
//   ssh ops-host TREASURY=0x… node /srv/latch/scripts/deploy-hub.mjs           dry run: checks everything, sends nothing
//   ssh ops-host TREASURY=0x… node /srv/latch/scripts/deploy-hub.mjs --send    deploys
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, parseAbi, formatEther, getContractAddress, encodeDeployData, defineChain } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const RPC = "https://rpc.elysium.kinetiq.xyz";
const WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const FACTORY = "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f";
const PM = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1";
const MONTRA_HOOK = "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC"; // the only v4 hook the Hub accepts
const TEST = "0x77429a6c5aD74D8E768F0012F7f96314d06C1036", TEST_POOL = "0x0724945DF9A2CD87Af14C1234d86be0061fa0ABe";
const LATCH_POOL_ID = "0x844844771a63ab77a82fc4937d4f4692fcf495daad386b8276eee147f339b2f8";
const TREASURY = process.env.TREASURY;
const stop = (m) => { console.error(`STOP: ${m} Nothing sent.`); process.exit(1); };

const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Hub = A("LatchHub"), Locks = A("LatchLocks"), Lend = A("LatchLend"), All = A("LatchAlliances");
{
  const dir = new URL("../contracts/", import.meta.url), built = fs.statSync(new URL("../build/LatchHub.json", import.meta.url)).mtimeMs;
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(new URL(e.name + "/", d)) : e.name.endsWith(".sol") ? [new URL(e.name, d)] : []);
  const newer = walk(dir).filter((f) => fs.statSync(f).mtimeMs > built);
  if (newer.length) { console.error("build is older than " + newer.map((f) => f.pathname.split("/contracts/")[1]).join(", ") + ": run node scripts/compile.mjs (it must finish without errors) and the tests first."); process.exit(1); }
}
if (!/^0x[0-9a-fA-F]{40}$/.test(TREASURY || "")) stop("set TREASURY=0x… (the wallet that receives the marketplace's treasury share).");
const chain = defineChain({ id: 99901, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 4 }) });
const account = privateKeyToAccount(fs.readFileSync(new URL("../keys/deployer-mainnet.key", import.meta.url), "utf8").trim());
if ((await pub.getChainId()) !== 99901) stop("not Elysium mainnet.");

// 1. what the Hub is wired to
const POOL = parseAbi(["function factory() view returns (address)", "function token0() view returns (address)", "function token1() view returns (address)"]);
if ((await pub.readContract({ address: TEST_POOL, abi: POOL, functionName: "factory" })).toLowerCase() !== FACTORY.toLowerCase()) stop("TEST's pool isn't from this factory.");
const sym = await pub.readContract({ address: WHYPE, abi: parseAbi(["function symbol() view returns (string)"]), functionName: "symbol" });
if (!/HYPE/i.test(sym)) stop(`WHYPE's symbol is ${sym}.`);
const PMA = parseAbi(["function extsload(bytes32) view returns (bytes32)"]);
const { keccak256, encodeAbiParameters } = await import("viem");
const slot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [LATCH_POOL_ID, 6n]));
if (BigInt(await pub.readContract({ address: PM, abi: PMA, functionName: "extsload", args: [slot] })) === 0n) stop("the v4 PoolManager doesn't know LATCH's pool.");
console.log("wiring   WHYPE, Uniswap v3 factory and v4 PoolManager check out (TEST's v3 pool and LATCH's v4 pool found)");

// 2. addresses and cost
const nonce = await pub.getTransactionCount({ address: account.address });
const at = (k) => getContractAddress({ from: account.address, nonce: BigInt(nonce + k) });
const args = {
  hub: [WHYPE, FACTORY, PM, MONTRA_HOOK, at(1), at(3)],
  locks: [at(0), at(2), TREASURY],
  lend: [at(1)],
  all: [at(0)],
};
const gasPrice = await pub.getGasPrice();
let gas = 0n;
for (const [art, a] of [[Hub, args.hub], [Locks, args.locks], [Lend, args.lend], [All, args.all]]) gas += await pub.estimateGas({ account, data: encodeDeployData({ abi: art.abi, bytecode: art.bytecode, args: a }) });
const cost = gasPrice * gas, bal = await pub.getBalance({ address: account.address });
console.log(`deploy   Hub → ${at(0)} · Locks → ${at(1)} · Lend → ${at(2)} · Alliances → ${at(3)} (key ${account.address}, nonce ${nonce})`);
console.log(`treasury ${TREASURY} (marketplace fees)`);
console.log(`cost     ≈ ${formatEther(cost)} HYPE (gas ${gas} at ${gasPrice} wei) · key holds ${formatEther(bal)} HYPE`);
if (bal < (cost * 3n) / 2n) stop(`the deploy key needs about ${formatEther((cost * 3n) / 2n)} HYPE; send it ${formatEther((cost * 3n) / 2n - bal)} more.`);
if (!process.argv.includes("--send")) { console.log("dry run: nothing sent. Add --send to deploy."); process.exit(0); }

// 3. deploy in order and read back
const w = createWalletClient({ account, chain, transport: http(RPC) });
const txs = {};
async function deploy(art, a, label, expect) {
  const hash = await w.deployContract({ abi: art.abi, bytecode: art.bytecode, args: a });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") stop(`${label} deploy reverted (${hash}).`);
  if (r.contractAddress.toLowerCase() !== expect.toLowerCase()) stop(`${label} landed at ${r.contractAddress}, expected ${expect}.`);
  txs[label] = hash;
  console.log(`${label.padEnd(10)}${r.contractAddress} · block ${r.blockNumber} · tx ${hash}`);
  return r;
}
const hubR = await deploy(Hub, args.hub, "hub", at(0));
await deploy(Locks, args.locks, "locks", at(1));
await deploy(Lend, args.lend, "lend", at(2));
await deploy(All, args.all, "alliances", at(3));
const rd = (address, abi, fn) => pub.readContract({ address, abi: abi.abi, functionName: fn });
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const ok = same(await rd(at(0), Hub, "whype"), WHYPE) && same(await rd(at(0), Hub, "v3Factory"), FACTORY) && same(await rd(at(0), Hub, "manager"), PM) && same(await rd(at(0), Hub, "trustedHook"), MONTRA_HOOK)
  && same(await rd(at(0), Hub, "locks"), at(1)) && same(await rd(at(0), Hub, "alliances"), at(3))
  && same(await rd(at(1), Locks, "hub"), at(0)) && same(await rd(at(1), Locks, "lend"), at(2)) && same(await rd(at(1), Locks, "treasury"), TREASURY)
  && same(await rd(at(2), Lend, "locks"), at(1)) && same(await rd(at(3), All, "hub"), at(0)) && (await rd(at(0), Hub, "tokenCount")) === 0n;
if (!ok) stop("read-back mismatch: do not use this deploy.");
fs.writeFileSync(new URL("../deployments/99901-hub.json", import.meta.url), JSON.stringify({ chainId: 99901, hub: at(0), locks: at(1), lend: at(2), alliances: at(3), deployedAtBlock: Number(hubR.blockNumber), txs, treasury: TREASURY, wiring: { whype: WHYPE, v3Factory: FACTORY, v4PoolManager: PM, trustedHook: MONTRA_HOOK } }, null, 2));
console.log(`LIVE     Latch Hub · all settings read back correctly · saved deployments/99901-hub.json`);
