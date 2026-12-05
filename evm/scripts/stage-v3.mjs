// Local staging for the v3 launcher (after stage-local.mjs and stage-hub.mjs, on the same chain): the rule modules,
// LatchTokenV3 and LatchPadV3 wired to the staged Uniswap, pads and Hub. Prints the address for the site's ?v3=… .
//   node scripts/stage-v3.mjs
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, parseEther, keccak256 } from "viem";
import { hardhat } from "viem/chains";

const RPC = process.env.RPC || "http://127.0.0.1:18547";
const chain = { ...hardhat, id: 31337, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });
const [me] = await pub.request({ method: "eth_accounts" });
const w = createWalletClient({ account: me, chain, transport: http(RPC) });
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const PoolArt = JSON.parse(fs.readFileSync("/srv/uni/node_modules/@uniswap/v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json"));
const S = JSON.parse(fs.readFileSync("/srv/latch-stage.json")), HB = JSON.parse(fs.readFileSync("/srv/latch-hub-stage.json"));
async function deploy(art, args = []) { const r = await pub.waitForTransactionReceipt({ hash: await w.deployContract({ abi: art.abi, bytecode: art.bytecode, args, gas: 12_000_000n }) }); if (r.status !== "success") throw new Error("deploy failed"); return r.contractAddress; }
const RULES = ["RuleFomoBuys", "RuleSellCooldown", "RuleDailySellCap", "RuleAntiBundle", "RuleHolderGated", "RuleBlocklist", "RuleAllowlist", "RuleWalletsOnly", "RuleVenueLock", "RuleNoDust", "RuleRedLight", "RuleLatchOnly"];
const rules = [];
for (const n of RULES) rules.push(await deploy(A(n)));
const impl = await deploy(A("LatchTokenV3"));
const pad = await deploy(A("LatchPadV3"), [impl, parseEther("0.1"), S.weth, S.latch, me, S.v1pad, S.spad, S.factory, S.npm, keccak256(PoolArt.bytecode), rules, [HB.hub, HB.locks, HB.all]]);
console.log(JSON.stringify({ pad, impl, rules, block: String(await pub.getBlockNumber()) }));
