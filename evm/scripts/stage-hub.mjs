// Local staging for the Latch Hub (run after stage-local.mjs, on the same chain): an outside token with a real
// Uniswap v3 pool, the four Hub contracts, the token connected and funded, a lock, a listing and a lender deposit,
// so the Connect page can be clicked through. Prints the ?hub=… query for the site.
//   WEH=0x… FACTORY=0x… NPM=0x… node scripts/stage-hub.mjs
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, parseEther, getContractAddress } from "viem";
import { hardhat } from "viem/chains";

const RPC = process.env.RPC || "http://127.0.0.1:18547";
const chain = { ...hardhat, id: 31337, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });
const [me] = await pub.request({ method: "eth_accounts" });
const w = createWalletClient({ account: me, chain, transport: http(RPC) });
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const U = (p) => JSON.parse(fs.readFileSync(`/srv/uni/node_modules/@uniswap/${p}`));
const PoolArt = U("v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json"), FacArt = U("v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json");
const NPMArt = U("v3-periphery/artifacts/contracts/NonfungiblePositionManager.sol/NonfungiblePositionManager.json");
const E = 10n ** 18n, M = 1_000_000n * E;
const { WEH: weth, FACTORY: factory, NPM: npm } = process.env;
async function deploy(art, args = []) { const r = await pub.waitForTransactionReceipt({ hash: await w.deployContract({ abi: art.abi, bytecode: art.bytecode, args }) }); return r.contractAddress; }
async function send(address, abi, functionName, args = [], value) {
  const r = await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address, abi, functionName, args, value, gas: 8_000_000n }) });
  if (r.status !== "success") throw new Error(`${functionName} reverted`);
  return r;
}
const isqrt = (n) => { if (n < 2n) return n; let x = n, y = (x + 1n) / 2n; while (y < x) { x = y; y = (x + n / x) / 2n; } return x; };
const ERC20 = A("MockCreatorCoin").abi, Weth = A("WHYPE9").abi;

// an outside token (records its creator, like Montra coins) with a 1% Uniswap v3 pool: 100M coins / 100 HYPE
const CC = A("MockCreatorCoin");
const token = await deploy(CC, [me]);
await send(token, CC.abi, "mint", [me, 1_000_000_000n * E]);
const [t0, t1] = token.toLowerCase() < weth.toLowerCase() ? [token, weth] : [weth, token];
const amt = (t) => (t === token ? 100n * M : 100n * E);
await send(factory, FacArt.abi, "createPool", [t0, t1, 10000]);
const pool = await pub.readContract({ address: factory, abi: FacArt.abi, functionName: "getPool", args: [t0, t1, 10000] });
await send(pool, PoolArt.abi, "initialize", [isqrt((amt(t1) << 192n) / amt(t0))]);
await send(weth, Weth, "deposit", [], 100n * E);
await send(token, ERC20, "approve", [npm, 2n ** 255n]);
await send(weth, ERC20, "approve", [npm, 2n ** 255n]);
const now = (await pub.getBlock()).timestamp;
await send(npm, NPMArt.abi, "mint", [{ token0: t0, token1: t1, fee: 10000, tickLower: -887200, tickUpper: 887200, amount0Desired: amt(t0), amount1Desired: amt(t1), amount0Min: 0n, amount1Min: 0n, recipient: me, deadline: now + 3600n }]);

// the Hub
const Hub = A("LatchHub"), Locks = A("LatchLocks"), Lend = A("LatchLend"), All = A("LatchAlliances");
const n = await pub.getTransactionCount({ address: me });
const at = (k) => getContractAddress({ from: me, nonce: BigInt(n + k) });
const hub = await deploy(Hub, [weth, factory, me /* no v4 locally */, "0x0000000000000000000000000000000000000000", at(1), at(3)]);
const locks = await deploy(Locks, [hub, at(2), me]);
const lend = await deploy(Lend, [locks]);
const all = await deploy(All, [hub]);
const block = await pub.getBlockNumber();

await send(hub, Hub.abi, "importV3", [token, pool]);
await send(hub, Hub.abi, "deposit", [token, 4000, 3000, 2000, 1000], 5n * E);
await send(token, ERC20, "approve", [locks, 2n ** 255n]);
await send(locks, Locks.abi, "lock", [token, 20n * M, 30n * 86400n]);
await send(locks, Locks.abi, "lock", [token, 10n * M, 365n * 86400n]);
await send(locks, Locks.abi, "list", [2n, parseEther("3"), parseEther("3"), 0n]);
await send(lend, Lend.abi, "deposit", [token], 50n * E);
// six hourly prices so buybacks and loans are live in the preview
for (let i = 0; i < 6; i++) { await pub.request({ method: "evm_increaseTime", params: [3601] }); await pub.request({ method: "evm_mine", params: [] }); await send(hub, Hub.abi, "poke", [token]); }
// a second outside token with a pool, not connected yet (connected from the site in the click-through)
const token2 = await deploy(CC, [me]);
await send(token2, CC.abi, "mint", [me, 1_000_000_000n * E]);
const [u0, u1] = token2.toLowerCase() < weth.toLowerCase() ? [token2, weth] : [weth, token2];
const amt2 = (t) => (t === token2 ? 50n * M : 50n * E);
await send(factory, FacArt.abi, "createPool", [u0, u1, 10000]);
const pool2 = await pub.readContract({ address: factory, abi: FacArt.abi, functionName: "getPool", args: [u0, u1, 10000] });
await send(pool2, PoolArt.abi, "initialize", [isqrt((amt2(u1) << 192n) / amt2(u0))]);
await send(weth, Weth, "deposit", [], 50n * E);
await send(token2, ERC20, "approve", [npm, 2n ** 255n]);
const now2 = (await pub.getBlock()).timestamp;
await send(npm, NPMArt.abi, "mint", [{ token0: u0, token1: u1, fee: 10000, tickLower: -887200, tickUpper: 887200, amount0Desired: amt2(u0), amount1Desired: amt2(u1), amount0Min: 0n, amount1Min: 0n, recipient: me, deadline: now2 + 3600n }]);
console.log(JSON.stringify({ token, pool, token2, pool2, hub, locks, lend, all, block: String(block), query: `hub=${hub}&locks=${locks}&lend=${lend}&all=${all}&hubBlock=${block}` }));
