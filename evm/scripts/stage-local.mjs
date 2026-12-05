// Local staging chain for the site: v1 pad + Snowball pad + real Uniswap v3 on a hardhat node at RPC.
// Deploys everything, launches a v1 coin and a Snowball coin with a few trades, prints the site URL params.
//   RPC=http://127.0.0.1:18547 node scripts/stage-local.mjs
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, parseEther, decodeEventLog, keccak256 } from "viem";
import { hardhat } from "viem/chains";

const RPC = process.env.RPC || "http://127.0.0.1:18547";
const chain = { ...hardhat, id: 31337, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });
const [me] = await pub.request({ method: "eth_accounts" });
const w = createWalletClient({ account: me, chain, transport: http(RPC) });
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const U = (p) => JSON.parse(fs.readFileSync(`/srv/uni/node_modules/@uniswap/${p}`));
const PoolArt = U("v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json");
const E = 10n ** 18n;
async function deploy(art, args = []) { const r = await pub.waitForTransactionReceipt({ hash: await w.deployContract({ abi: art.abi, bytecode: art.bytecode, args }) }); return r.contractAddress; }
async function send(address, abi, functionName, args = [], value) {
  const r = await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address, abi, functionName, args, value, gas: 8_000_000n }) });
  if (r.status !== "success") throw new Error(`${functionName} reverted`);
  return r;
}
const weth = await deploy(A("WHYPE9"));
const factory = await deploy(U("v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json"));
const npm = await deploy(U("v3-periphery/artifacts/contracts/NonfungiblePositionManager.sol/NonfungiblePositionManager.json"), [factory, weth, me]);
const v1impl = await deploy(A("LatchToken"));
const v1pad = await deploy(A("LatchPad"), [v1impl, 100, 5000, 5n * E, 500n * E, parseEther("0.1")]);
const simpl = await deploy(A("LatchTokenSnowball"));
const SP = A("LatchPadSnowball");
const spad = await deploy(SP, [simpl, 100, 5000, 5n * E, 500n * E, parseEther("0.1"), weth, factory, npm, keccak256(PoolArt.bytecode)]);
const claims = { flags: 2, maxTx: 0n, capStart: 20_000_000n * E, capEnd: 20_000_000n * E, rampSecs: 0, openTs: 0n, unlockTs: 0n, hoursStart: 0, hoursEnd: 0, weekdayMask: 0, lot: 0n };
async function launch(pad, abi, name, symbol) {
  const r = await send(pad, abi, "launch", [name, symbol, "", 1_000_000_000n * E, claims, 30n * E, 1500], parseEther("0.1"));
  return r.logs.map((l) => { try { return decodeEventLog({ abi, ...l }); } catch { return null; } }).find((x) => x?.eventName === "Launched").args.token;
}
const v1coin = await launch(v1pad, A("LatchPad").abi, "Old Curve", "OLD");
const snow = await launch(spad, SP.abi, "Snow Test", "SNOW");
for (const [pad, abi, t] of [[v1pad, A("LatchPad").abi, v1coin], [spad, SP.abi, snow]]) {
  const [c, f] = await pub.readContract({ address: pad, abi, functionName: "quoteBuy", args: [t, 10_000_000n * E] });
  await send(pad, abi, "buy", [t, 10_000_000n * E, BigInt(Math.floor(Date.now() / 1000) + 86400 * 30)], c + f);
}
// pairing: a stand-in LATCH (plain ERC-20) and the pair pad, with a HYPE pair and a LATCH pair
const Coin = A("MockCoin"), PP = A("LatchPadPair");
const latch = await deploy(Coin);
await send(latch, Coin.abi, "mint", [me, 1_000_000_000n * E]);
const pimpl = await deploy(A("LatchTokenPair"));
const ppad = await deploy(PP, [pimpl, parseEther("0.1"), weth, latch, me, v1pad, spad, factory, npm, keccak256(PoolArt.bytecode)]);
async function launchPair(name, symbol, quote, virt, split = [3000, 5000, 0]) {
  const r = await send(ppad, PP.abi, "launch", [name, symbol, "", 1_000_000_000n * E, { ...claims, flags: 0 }, quote, virt, 100, ...split], parseEther("0.1"));
  return r.logs.map((l) => { try { return decodeEventLog({ abi: PP.abi, ...l }); } catch { return null; } }).find((x) => x?.eventName === "Launched").args.token;
}
const hypePair = await launchPair("Hype Pair", "HPAIR", weth, 30n * E, [2000, 3000, 2500]); // 25% of the fee to burns
const latchPair = await launchPair("Latch Pair", "LPAIR", latch, 3_000_000n * E);
const block = await pub.getBlockNumber();
console.log(JSON.stringify({ rpc: RPC, me, weth, factory, npm, v1pad, v1impl, spad, simpl, v1coin, snow, latch, ppad, pimpl, hypePair, latchPair, block: String(block) }));
