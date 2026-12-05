// LatchBuyback against the real LATCH pool (Uniswap v4, Montra's hook) on a private fork of Elysium mainnet.
// Run: node --test test/buyback.fork.mjs     (reads mainnet; sends nothing to it)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, parseAbi, BaseError, ContractFunctionRevertedError } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const PORT = 18549, RPC = `http://127.0.0.1:${PORT}`;
const PM = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1", LATCH = "0x6940e31950470d61731a79bd0C9aA556b4Aa8EF4";
const FEE = 8388608, SPACING = 200, HOOK = "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC", DEAD = "0x000000000000000000000000000000000000dEaD";
const B = JSON.parse(fs.readFileSync(new URL("../build/LatchBuyback.json", import.meta.url)));
const ERC = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const me = privateKeyToAccount(generatePrivateKey()), other = privateKeyToAccount(generatePrivateKey());
const chain = { id: 31337, name: "fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 120_000 }) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC) });
let node, bb;
const R = (fn, args = []) => pub.readContract({ address: bb, abi: B.abi, functionName: fn, args });
const call = async (a, fn) => { const r = await pub.waitForTransactionReceipt({ hash: await w(a).writeContract({ address: bb, abi: B.abi, functionName: fn, gas: 1_500_000n }) }); assert.equal(r.status, "success", fn); return r; };
const reverts = async (fn, name) => { try { await pub.simulateContract({ account: other, address: bb, abi: B.abi, functionName: fn }); } catch (e) { const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null; assert.equal(r?.data?.errorName, name); return; } assert.fail(`${fn} should revert ${name}`); };
const latchOf = (a) => pub.readContract({ address: LATCH, abi: ERC, functionName: "balanceOf", args: [a] });
const tick = async (s) => { await tc.increaseTime({ seconds: s }); await tc.mine({ blocks: 1 }); };

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", env: { ...process.env, FORK_URL: "https://rpc.elysium.kinetiq.xyz" }, detached: true });
  for (let i = 0; i < 180; i++) { try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 1000)); } }
  for (const a of [me, other]) await tc.setBalance({ address: a.address, value: parseEther("100") });
  const r = await pub.waitForTransactionReceipt({ hash: await w(me).deployContract({ abi: B.abi, bytecode: B.bytecode, args: [PM, LATCH, FEE, SPACING, HOOK, me.address] }) });
  bb = r.contractAddress;
});
after(() => { try { process.kill(-node.pid); } catch { node?.kill(); } });

test("reads LATCH's live pool price", async () => {
  const p = await R("sqrtPrice");
  assert.ok(p > 0n, "pool found by its key");
  console.log("  sqrtPriceX96", p, "≈", Number(p) ** 2 / 2 ** 192, "LATCH per HYPE");
});

test("buys 15% of what it holds, holds the LATCH, and waits 15 minutes", async () => {
  await reverts("buy", "NothingToDo");
  await pub.waitForTransactionReceipt({ hash: await w(me).sendTransaction({ to: bb, value: parseEther("1") }) });
  const [q, ready] = await R("buyQuote");
  assert.equal(q, parseEther("0.15")); assert.ok(ready);
  const p0 = await R("sqrtPrice");
  const r = await call(other, "buy");
  console.log("  buy gas", r.gasUsed);
  const spent = await R("totalHypeSpent"), got = await R("totalLatchBought");
  assert.ok(spent > 0n && spent <= parseEther("0.15"), `spent ${spent}`);
  assert.equal(await latchOf(bb), got, "holds exactly what it bought");
  assert.equal(await pub.getBalance({ address: bb }), parseEther("1") - spent, "HYPE left = sent - spent");
  const p1 = await R("sqrtPrice");
  assert.ok(p1 < p0 && p1 >= (p0 * 9950n) / 10000n, "price moved within the cap");
  console.log(`  spent ${Number(spent) / 1e18} HYPE → ${Number(got) / 1e18} LATCH; sqrt price -${Number((p0 - p1) * 100000n / p0) / 1000}%`);
  await reverts("buy", "TooSoon");
  await tick(15 * 60);
  const before2 = await pub.getBalance({ address: bb });
  await call(other, "buy");
  assert.ok((await R("totalHypeSpent")) - spent <= (before2 * 1500n) / 10000n);
  assert.equal(await R("buys"), 2n);
});

const ERCX = parseAbi(["function transfer(address,uint256) returns (bool)"]);
test("every hour: 25% burned and 25% shared among 100k+ holders pro rata, from one snapshot", async () => {
  // three wallets get LATCH from the pool manager's balance (fork only): 1M, 200k, and 50k (under the minimum)
  const [HA, HB, HC] = [0, 1, 2].map(() => privateKeyToAccount(generatePrivateKey()).address);
  await tc.impersonateAccount({ address: PM }); await tc.setBalance({ address: PM, value: parseEther("1") });
  for (const [to, amt] of [[HA, 1_000_000n], [HB, 200_000n], [HC, 50_000n]]) await pub.waitForTransactionReceipt({ hash: await createWalletClient({ account: PM, chain, transport: http(RPC) }).writeContract({ address: LATCH, abi: ERCX, functionName: "transfer", args: [to, amt * 10n ** 18n] }) });
  const now = Number((await pub.getBlock()).timestamp); await tick(3600 - (now % 3600) + 5);
  const held = await latchOf(bb), pot = (held * 2500n) / 10000n;
  const list = [HA, HB, HC, DEAD, PM, bb].sort((x, y) => (BigInt(x) < BigInt(y) ? -1 : 1));
  try { await pub.simulateContract({ account: other, address: bb, abi: B.abi, functionName: "share", args: [list] }); assert.fail("anyone could share"); } catch (e) { assert.match(String(e.message), /NotDistributor/); }
  try { await pub.simulateContract({ account: me, address: bb, abi: B.abi, functionName: "share", args: [[...list].reverse()] }); assert.fail("unsorted accepted"); } catch (e) { assert.match(String(e.message), /BadList/); }
  const a0 = await latchOf(HA), b0 = await latchOf(HB), c0 = await latchOf(HC);
  const r = await pub.waitForTransactionReceipt({ hash: await w(me).writeContract({ address: bb, abi: B.abi, functionName: "share", args: [list], gas: 2_000_000n }) });
  assert.equal(r.status, "success"); console.log("  share gas", r.gasUsed);
  const ga = (await latchOf(HA)) - a0, gb = (await latchOf(HB)) - b0;
  assert.equal(await latchOf(HC), c0, "under 100k gets nothing");
  assert.ok(ga > 0n && gb > 0n);
  assert.ok(Math.abs(Number((ga * 1000n) / gb) / 1000 - 5) < 0.01, "pro rata 1M : 200k");
  assert.ok(pot - ga - gb < 10n, "the whole 25% is paid");
  const dead0 = await latchOf(DEAD);
  await call(other, "burn");
  assert.equal((await latchOf(DEAD)) - dead0, (held * 2500n) / 10000n, "burn is 25% of the same snapshot");
  await reverts("burn", "TooSoon");
  try { await pub.simulateContract({ account: me, address: bb, abi: B.abi, functionName: "share", args: [list] }); assert.fail("twice an hour"); } catch (e) { assert.match(String(e.message), /TooSoon/); }
  assert.equal(await R("totalLatchShared"), ga + gb);
  // next hour: a new snapshot of what's left
  await tick(3600);
  const held2 = await latchOf(bb);
  await call(other, "burn");
  assert.equal(await R("totalLatchBurned"), (held * 2500n) / 10000n + (held2 * 2500n) / 10000n);
  try { await pub.simulateContract({ account: other, address: bb, abi: B.abi, functionName: "unlockCallback", args: ["0x"] }); assert.fail("callback open"); } catch (e) { assert.ok(!/callback open/.test(e.message)); }
  assert.ok(!B.abi.some((x) => x.type === "function" && /withdraw|owner|sweep|rescue/i.test(x.name)), "no way to take funds out");
});
