// Rehearses a full Latch Raise on a private fork of Elysium mainnet, with Elysium's real USDC: deploy, open a raise,
// buy in, close, claim, trade the raise's own pool (fees to the floor), redeem, pay the project, and a raise that
// misses its minimum and refunds. Buyers get USDC on the fork from a large holder (the v4 PoolManager), which only
// changes the fork. Nothing here sends anything to the real chain.
//   node scripts/rehearse-raise.mjs
import fs from "node:fs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, parseAbi, keccak256, defineChain } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const PORT = 18562, RPC = `http://127.0.0.1:${PORT}`, FORK = "https://rpc.elysium.kinetiq.xyz";
const USDC = "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65";
const WHALE = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1"; // Uniswap v4 PoolManager: holds ~$500k USDC
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Raise = A("LatchRaise");
const ERC20 = parseAbi(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)", "function totalSupply() view returns (uint256)", "function decimals() view returns (uint8)"]);
const chain = defineChain({ id: 31337, name: "Elysium fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 600_000 }) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC, { timeout: 600_000 }) });
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC, { timeout: 600_000 }) });
const D = 10n ** 6n, E = 10n ** 18n, DAY = 86400n, MAXU = 2n ** 255n;
const [deployer, project, alice, bob, carol, trader] = Array.from({ length: 6 }, () => privateKeyToAccount(generatePrivateKey()));
const usd = (x) => `$${(Number(x) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
let ok = 0;
const check = (cond, msg) => { assert.ok(cond, msg); ok++; console.log("  ok  " + msg); };

const node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", env: { ...process.env, FORK_URL: FORK }, detached: true });
const stopNode = () => { try { process.kill(-node.pid); } catch {} };
process.on("exit", stopNode);
for (let i = 0; i < 180; i++) { try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
console.log(`fork of Elysium at block ${await pub.getBlockNumber()}`);

const send = async (a, address, abi, functionName, args = []) => {
  const r = await pub.waitForTransactionReceipt({ hash: await w(a).writeContract({ address, abi, functionName, args, gas: 12_000_000n }) });
  assert.equal(r.status, "success", `${functionName} reverted`);
  return r;
};
const deploy = async (art, args = []) => (await pub.waitForTransactionReceipt({ hash: await w(deployer).deployContract({ abi: art.abi, bytecode: art.bytecode, args }) })).contractAddress;
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const R = (fn, args) => read(raise, Raise.abi, fn, args);
const bal = (t, a) => read(t, ERC20, "balanceOf", [a.address ?? a]);
const tick = async (s) => { await tc.increaseTime({ seconds: Number(s) }); await tc.mine({ blocks: 1 }); };
const info = async (id) => { const x = await R("raises", [id]); return { token: x[3], state: x[7], raised: x[11], projectTotal: x[12], projectPaid: x[13] }; };

for (const a of [deployer, project, alice, bob, carol, trader]) await tc.setBalance({ address: a.address, value: parseEther("100") });
await tc.setBalance({ address: WHALE, value: parseEther("10") });
await tc.impersonateAccount({ address: WHALE });
const fund = async (a, amt) => { const h = await w({ address: WHALE, type: "json-rpc" }).writeContract({ address: USDC, abi: ERC20, functionName: "transfer", args: [a.address, amt], account: WHALE }); await pub.waitForTransactionReceipt({ hash: h }); };
for (const [a, amt] of [[alice, 60_000n], [bob, 40_000n], [carol, 20_000n], [trader, 20_000n]]) await fund(a, amt * D);

console.log("\n1. wiring");
check((await read(USDC, ERC20, "decimals")) === 6, "Elysium USDC has 6 decimals");
const raise = await deploy(Raise, [USDC]);
check((await R("usdc")).toLowerCase() === USDC.toLowerCase(), "LatchRaise deployed, wired to Elysium's USDC");

console.log("\n2. a $100k raise");
await send(deployer, raise, Raise.abi, "create", ["Fork Project", "FORK", 20_000n * D, 100_000n * D, 0n, 0n, 7n * DAY, project.address]);
const id = await R("count");
const put = async (a, amt) => { await send(a, USDC, ERC20, "approve", [raise, amt]); await send(a, raise, Raise.abi, "contribute", [id, amt]); };
await put(alice, 50_000n * D);
await put(bob, 30_000n * D);
await put(carol, 20_000n * D);
check((await info(id)).raised === 100_000n * D, "buyers put in $100,000 of real USDC (exact amounts arrive)");
await send(deployer, raise, Raise.abi, "close", [id]);
const { token } = await info(id);
check((await R("poolPrice", [token])) === 1_000n, "closed: the token's pool in LatchRaise trades at $0.001");
const floor0 = await R("floorOf", [token]);
const [pu, pt] = await R("poolOf", [token]);
check(floor0 === 50_000n * D && pu === 25_000n * D && pt === 25_000_000n * E, `floor ${usd(floor0)}, pool ${usd(pu)} + ${(Number(pt) / 1e24).toFixed(2)}M tokens, project ${usd((await info(id)).projectTotal)}`);
const fp0 = await R("floorPrice", [token]);
check(fp0 === 400n, `floor per token $${Number(fp0) / 1e6}`);
for (const a of [alice, bob, carol]) await send(a, raise, Raise.abi, "claim", [id]);
check((await bal(token, alice)) === 50_000_000n * E, "alice claims 50M tokens for $50,000");

console.log("\n3. trading, fees and redeems");
const FAR = 2n ** 63n;
await send(trader, USDC, ERC20, "approve", [raise, MAXU]);
await send(trader, token, ERC20, "approve", [raise, MAXU]);
const [bq] = await R("buyQuote", [token, 15_000n * D]);
await send(trader, raise, Raise.abi, "buy", [token, 15_000n * D, bq, trader.address, FAR]); // buy with USDC
const supply1 = await read(token, ERC20, "totalSupply");
const [sq] = await R("sellQuote", [token, await bal(token, trader)]);
await send(trader, raise, Raise.abi, "sell", [token, await bal(token, trader), sq, trader.address, FAR]); // sell it all back
const floor1 = await R("floorOf", [token]);
check(floor1 - floor0 === 150n * D, `the buy's whole 1% fee is in the floor: ${usd(floor1 - floor0)}`);
check(supply1 - (await read(token, ERC20, "totalSupply")) === (bq + 99n) / 100n, `the sell's 1% fee is burned: ${(Number(supply1 - (await read(token, ERC20, "totalSupply"))) / 1e18).toLocaleString()} tokens`);
const fp1 = await R("floorPrice", [token]);
check(fp1 > fp0, `floor per token rose to $${Number(fp1) / 1e6}`);
const amt = 10_000_000n * E, q = await R("redeemQuote", [token, amt]);
await send(bob, token, ERC20, "approve", [raise, amt]);
const u0 = await bal(USDC, bob);
await send(bob, raise, Raise.abi, "redeem", [token, amt, q]);
check((await bal(USDC, bob)) - u0 === q, `bob redeems 10M tokens for ${usd(q)} in USDC`);
check((await R("floorPrice", [token])) >= fp1, `floor per token after the redeem: $${Number(await R("floorPrice", [token])) / 1e6}`);

console.log("\n4. the project's share");
await tick(90n * DAY);
await send(project, raise, Raise.abi, "claimProject", [id]);
check((await bal(USDC, project)) === 25_000n * D, "after 90 days the project has received exactly $25,000");

console.log("\n5. a raise that misses its minimum");
await send(deployer, raise, Raise.abi, "create", ["Short Project", "SHORT", 50_000n * D, 100_000n * D, 0n, 0n, DAY, project.address]);
const id2 = await R("count");
await send(carol, USDC, ERC20, "approve", [raise, 1_000n * D]);
await fund(carol, 1_000n * D);
await send(carol, raise, Raise.abi, "contribute", [id2, 1_000n * D]);
await tick(DAY);
const c0 = await bal(USDC, carol);
await send(carol, raise, Raise.abi, "refund", [id2]);
check((await bal(USDC, carol)) - c0 === 1_000n * D, "carol gets her $1,000 back");

const owe = (await R("floorOf", [token])) + (await R("poolOf", [token]))[0]; // the project is paid in full; the short raise is refunded
check((await bal(USDC, raise)) === owe, `LatchRaise holds exactly the floor and the pool: ${usd(owe)}`);
console.log(`\nREHEARSAL OK: ${ok} checks on a fork of Elysium`);
stopNode();
process.exit(0);
