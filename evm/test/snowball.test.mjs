// Snowball pad, end to end against real Uniswap v3 (factory, pool, position manager, router from the official
// npm artifacts, same pool init code hash as Elysium) on a private hardhat chain.
// Run: node --test test/snowball.test.mjs   (needs /srv/uni/node_modules/@uniswap/{v3-core,v3-periphery})
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, decodeEventLog, BaseError, ContractFunctionRevertedError, keccak256, parseAbi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";

const PORT = 18546, RPC = `http://127.0.0.1:${PORT}`;
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const UNI = process.env.UNI || new URL("../node_modules/@uniswap", import.meta.url).pathname;
const U = (p) => JSON.parse(fs.readFileSync(`${UNI}/${p}`));
const Factory = U("v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json");
const PoolArt = U("v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json");
const NPM = U("v3-periphery/artifacts/contracts/NonfungiblePositionManager.sol/NonfungiblePositionManager.json");
const Router = U("v3-periphery/artifacts/contracts/SwapRouter.sol/SwapRouter.json");
const Token = A("LatchTokenSnowball"), Pad = A("LatchPadSnowball"), Weth = A("WHYPE9");
Pad.abi = [...Pad.abi, ...Token.abi.filter((x) => x.type === "error" && !Pad.abi.some((y) => y.type === "error" && y.name === x.name))];
const ERC20 = parseAbi(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);

const [deployer, creator, alice, bob, keeper] = Array.from({ length: 5 }, () => privateKeyToAccount(generatePrivateKey()));
const chain = { ...hardhat, id: 31337 };
const pub = createPublicClient({ chain, transport: http(RPC) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const w = (acct) => createWalletClient({ account: acct, chain, transport: http(RPC) });

const E = 10n ** 18n, SUPPLY = 1_000_000_000n * E, pct = (p) => (SUPPLY * BigInt(Math.round(p * 100))) / 10_000n;
const F = { MAX_TX: 1, WALLET_CAP: 2, OPEN_AT: 4, HOURS: 8, WEEKDAYS: 16, LOCKUP: 32, LOTS: 64 };
const claims = (o = {}) => ({ flags: 0, maxTx: 0n, capStart: 0n, capEnd: 0n, rampSecs: 0, openTs: 0n, unlockTs: 0n, hoursStart: 0, hoursEnd: 0, weekdayMask: 0, lot: 0n, ...o });
const LAUNCH_FEE = parseEther("0.1"), FEE = 10000, TICK = 887200;
let node, pad, impl, weth, factory, npm, router;
const gas = {};

async function send(acct, address, abi, functionName, args = [], value) {
  const hash = await w(acct).writeContract({ address, abi, functionName, args, value, gas: 8_000_000n });
  const r = await pub.waitForTransactionReceipt({ hash });
  assert.equal(r.status, "success", `${functionName} reverted`);
  return r;
}
async function deploy(art, args = [], label) {
  const hash = await w(deployer).deployContract({ abi: art.abi, bytecode: art.bytecode, args });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (label) gas[`deploy ${label}`] = r.gasUsed;
  return r.contractAddress;
}
async function reverts(acct, address, abi, functionName, args, value, name) {
  try { await pub.simulateContract({ account: acct, address, abi, functionName, args, value }); }
  catch (e) {
    const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
    const got = r?.data?.errorName ?? r?.reason ?? String(e.shortMessage);
    if (name) assert.equal(got, name);
    return got;
  }
  assert.fail(`${functionName} should revert${name ? ` with ${name}` : ""}`);
}
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const now = async () => (await pub.getBlock()).timestamp;
const later = async () => (await now()) + 3600n;
const tick = async (s) => { await tc.increaseTime({ seconds: s }); await tc.mine({ blocks: 1 }); };
const curve = async (t) => {
  const v = await read(pad, Pad.abi, "curves", [t]);
  const k = ["creator", "virtualHype", "hypeReserve", "tokenReserve", "created", "trades", "volume", "creatorShareBps", "snowballPot", "lastTradeTime", "lastRollTime", "burned", "rolledHype", "spareTokens", "spareWhype", "positionId"];
  return Object.fromEntries(k.map((n, i) => [n, v[i]]));
};
async function launch(c, share = 1500) {
  const r = await send(creator, pad, Pad.abi, "launch", ["Snow", "SNOW", "ipfs://x", SUPPLY, c, 30n * E, share], LAUNCH_FEE);
  gas.launch = r.gasUsed;
  return r.logs.map((l) => { try { return decodeEventLog({ abi: Pad.abi, ...l }); } catch { return null; } }).find((x) => x?.eventName === "Launched").args.token;
}
const buy = async (acct, t, amount) => {
  const [cost, fee] = await read(pad, Pad.abi, "quoteBuy", [t, amount]);
  return send(acct, pad, Pad.abi, "buy", [t, amount, await later()], cost + fee);
};
async function roll(acct, t) {
  const r = await send(acct, pad, Pad.abi, "roll", [t]);
  const k = (await curve(t)).rolledHype > 0n && gas.seen?.[t] ? "roll" : "first roll (creates the pool)";
  gas.seen = { ...gas.seen, [t]: true };
  if (!gas[k] || r.gasUsed > gas[k]) gas[k] = r.gasUsed;
  return r.logs.map((l) => { try { return decodeEventLog({ abi: Pad.abi, ...l }); } catch { return null; } }).find((x) => x?.eventName === "Rolled" || x?.eventName === "BoughtBack");
}
const poolOf = (t) => read(pad, Pad.abi, "poolFor", [t]);
const slot0 = async (p) => (await read(p, PoolArt.abi, "slot0"))[0];
const liquidity = (p) => read(p, PoolArt.abi, "liquidity");
const swapIn = async (acct, tokenIn, tokenOut, amountIn, value) =>
  send(acct, router, Router.abi, "exactInputSingle", [{ tokenIn, tokenOut, fee: FEE, recipient: acct.address, deadline: await later(), amountIn, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n }], value);
const swapArgs = async (acct, tokenIn, tokenOut, amountIn) => [[{ tokenIn, tokenOut, fee: FEE, recipient: acct.address, deadline: await later(), amountIn, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n }]];

// the pad's books must always match what it actually holds
async function solvent(ts) {
  let hype = 0n, wh = 0n;
  for (const t of ts) {
    const c = await curve(t);
    hype += c.hypeReserve + c.snowballPot;
    wh += c.spareWhype;
    assert.equal(await read(t, ERC20, "balanceOf", [pad]), c.tokenReserve + c.spareTokens, "coin balance = reserve + spare");
  }
  hype += await read(pad, Pad.abi, "creatorFeesOwed", [creator.address]);
  assert.equal(await pub.getBalance({ address: pad }), hype, "HYPE balance = reserves + pots + creator fees");
  assert.equal(await read(weth, ERC20, "balanceOf", [pad]), wh, "WHYPE balance = spare WHYPE");
}
const all = [];

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", env: { ...process.env, FORK_URL: "" }, detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  for (const a of [deployer, creator, alice, bob, keeper]) await tc.setBalance({ address: a.address, value: parseEther("100000") });
  weth = await deploy(Weth);
  factory = await deploy(Factory);
  npm = await deploy(NPM, [factory, weth, deployer.address]);
  router = await deploy(Router, [factory, weth]);
  impl = await deploy(Token, [], "token impl");
  const hash = keccak256(PoolArt.bytecode);
  assert.equal(hash, "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54", "same pool code as Elysium's Uniswap");
  pad = await deploy(Pad, [impl, 100, 5000, 1n * E, 1000n * E, LAUNCH_FEE, weth, factory, npm, hash], "pad");
});
after(() => { try { process.kill(-node.pid); } catch { node?.kill(); } delete gas.seen; console.log("gas used:", Object.fromEntries(Object.entries(gas).map(([k, v]) => [k, Number(v)]))); });

test("launch: the coin knows its pool from block one; the pool and the pad are its venues", async () => {
  const t = await launch(claims()); all.push(t);
  const p = await poolOf(t);
  assert.equal((await read(t, Token.abi, "pool")).toLowerCase(), p.toLowerCase());
  assert.deepEqual((await read(t, Token.abi, "venues")).map((a) => a.toLowerCase()), [pad.toLowerCase(), p.toLowerCase()]);
  assert.equal(await pub.getCode({ address: p }), undefined);
  assert.ok(gas.launch < 1_500_000n, `launch used ${gas.launch}`);
  assert.equal((await curve(t)).snowballPot, LAUNCH_FEE);
});

test("first roll: creates the pool at the curve price, adds locked full-range liquidity, tips the caller", async () => {
  const t = all[0];
  await buy(alice, t, pct(2));
  await tick(2);
  const [hype, ready] = await read(pad, Pad.abi, "rollQuote", [t]);
  assert.ok(ready);
  const k0 = await pub.getBalance({ address: keeper.address });
  const pot0 = (await curve(t)).snowballPot;
  const ev = await roll(keeper, t);
  assert.equal((await curve(t)).snowballPot, pot0 - hype, "pot shrank by the roll");
  assert.equal(ev.eventName, "Rolled");
  assert.equal(ev.args.hype, hype);
  assert.equal(ev.args.tip, (hype * 50n) / 10000n);
  assert.ok(await pub.getBalance({ address: keeper.address }) > k0 - parseEther("0.01"));
  const p = await poolOf(t);
  assert.ok((await pub.getCode({ address: p }))?.length > 2, "pool exists");
  assert.ok((await liquidity(p)) > 0n);
  const target = await read(pad, Pad.abi, "curveSqrtPriceX96", [t]);
  const sp = await slot0(p);
  const gap = sp > target ? sp - target : target - sp;
  assert.ok(gap * 10000n <= target * 100n, "pool priced at the curve");
  const c = await curve(t);
  assert.ok(c.positionId > 0n);
  assert.equal((await read(npm, NPM.abi, "ownerOf", [c.positionId])).toLowerCase(), pad.toLowerCase(), "the pad owns the position");
  await solvent(all);
});

test("rolls are paced: not twice within the hour, not in the same second as a trade", async () => {
  const t = all[0];
  await reverts(keeper, pad, Pad.abi, "roll", [t], undefined, "TooSoon");
  await tick(3600);
  await tc.setAutomine(false);
  const h1 = await w(alice).writeContract({ address: pad, abi: Pad.abi, functionName: "buy", args: [t, pct(0.1), await later()], value: parseEther("1"), gas: 1_000_000n });
  const h2 = await w(keeper).writeContract({ address: pad, abi: Pad.abi, functionName: "roll", args: [t], gas: 3_000_000n });
  await tc.mine({ blocks: 1 });
  await tc.setAutomine(true);
  assert.equal((await pub.getTransactionReceipt({ hash: h1 })).status, "success");
  assert.equal((await pub.getTransactionReceipt({ hash: h2 })).status, "reverted", "a roll in a trade's second is refused");
});

test("people trade the pool; the pool's fees are collected and rolled back in; liquidity only grows", async () => {
  const t = all[0], p = await poolOf(t);
  const L0 = await liquidity(p);
  await swapIn(bob, weth, t, parseEther("0.002"), parseEther("0.002"));
  const got = await read(t, ERC20, "balanceOf", [bob.address]);
  assert.ok(got > 0n, "bought in the pool");
  await send(bob, t, ERC20, "approve", [router, got]);
  await swapIn(bob, t, weth, got / 2n);
  for (let i = 0; i < 3; i++) {
    await buy(alice, t, pct(0.5));
    await tick(3601);
    const ev = await roll(keeper, t);
    assert.equal(ev.eventName, "Rolled");
    assert.ok(ev.args.liquidity > 0n, "pulled back to the curve price and added");
    const tg = await read(pad, Pad.abi, "curveSqrtPriceX96", [t]), sp = await slot0(p);
    assert.ok((sp > tg ? sp - tg : tg - sp) * 10000n <= tg * 100n, "pool back at the curve price");
  }
  const L1 = await liquidity(p);
  assert.ok(L1 > L0, "pool deeper");
  const c = await curve(t);
  assert.ok(c.rolledHype > 0n);
  await solvent(all);
});

test("nobody can take the liquidity out: the pad has no withdraw, and the position can't be moved", async () => {
  const names = Pad.abi.filter((x) => x.type === "function").map((x) => x.name);
  for (const bad of ["decreaseLiquidity", "withdraw", "transferPosition", "sweep", "rescue", "collectTo"]) assert.ok(!names.includes(bad), bad);
  const c = await curve(all[0]);
  await reverts(alice, npm, NPM.abi, "decreaseLiquidity", [{ tokenId: c.positionId, liquidity: 1n, amount0Min: 0n, amount1Min: 0n, deadline: await later() }]);
  await reverts(alice, npm, NPM.abi, "transferFrom", [pad, alice.address, c.positionId]);
});

test("an empty pool someone priced wrong is moved to the curve price for free", async () => {
  const t = await launch(claims()); all.push(t);
  const [a, b] = t.toLowerCase() < weth.toLowerCase() ? [t, weth] : [weth, t];
  await send(bob, factory, Factory.abi, "createPool", [a, b, FEE]);
  const p = await poolOf(t);
  const target = await read(pad, Pad.abi, "curveSqrtPriceX96", [t]);
  await send(bob, p, PoolArt.abi, "initialize", [target * 10n]); // 100x off in price
  await tick(2);
  // each roll moves it at most 2x (sqrt), so the gas any roll can spend crossing ticks stays bounded
  let rolls = 0, sp = await slot0(p), tg = target, last = sp;
  while (true) {
    const ev = await roll(keeper, t); rolls++;
    assert.equal(ev.eventName, "Rolled");
    sp = await slot0(p); tg = await read(pad, Pad.abi, "curveSqrtPriceX96", [t]);
    assert.ok(sp < last, "moves toward the curve every roll"); last = sp;
    if ((sp > tg ? sp - tg : tg - sp) * 10000n <= tg * 100n) break;
    assert.ok(rolls < 6, "back at the curve price within a few hours");
    await tick(3601);
  }
  assert.ok(rolls >= 3, `took ${rolls} rolls`);
  await solvent(all);
});

test("a pool someone filled at a wrong price: the roll trades it back toward the curve with spare funds and waits to add", async () => {
  const t = await launch(claims()); all.push(t);
  await buy(alice, t, pct(1));
  const [a, b] = t.toLowerCase() < weth.toLowerCase() ? [t, weth] : [weth, t];
  const target = await read(pad, Pad.abi, "curveSqrtPriceX96", [t]);
  await send(alice, npm, NPM.abi, "createAndInitializePoolIfNecessary", [a, b, FEE, (target * 3n) / 2n]);
  await send(alice, weth, Weth.abi, "deposit", [], parseEther("1"));
  await send(alice, weth, ERC20, "approve", [npm, parseEther("1")]);
  await send(alice, t, ERC20, "approve", [npm, pct(1)]);
  const [d0, d1] = a === t ? [pct(1), parseEther("1")] : [parseEther("1"), pct(1)];
  await send(alice, npm, NPM.abi, "mint", [{ token0: a, token1: b, fee: FEE, tickLower: -TICK, tickUpper: TICK, amount0Desired: d0, amount1Desired: d1, amount0Min: 0n, amount1Min: 0n, recipient: alice.address, deadline: await later() }]);
  const p = await poolOf(t), before = await slot0(p);
  await tick(2);
  const ev = await roll(keeper, t);
  assert.equal(ev.args.liquidity, 0n, "too far to add this time");
  const tg = await read(pad, Pad.abi, "curveSqrtPriceX96", [t]), after = await slot0(p);
  const d = (x) => (x > tg ? x - tg : tg - x);
  assert.ok(d(after) < d(before), "pool pulled toward the curve price");
  assert.ok((await curve(t)).spareTokens + (await curve(t)).spareWhype > 0n, "funds wait as spares");
  await solvent(all);
});

test("rules hold inside the pool: wallet cap refuses a big pool buy; lock-up lets buys out of the pool but not sells in", async () => {
  const unlock = (await now()) + 86400n;
  const t = await launch(claims({ flags: F.WALLET_CAP | F.LOCKUP, capStart: pct(1), capEnd: pct(1), unlockTs: unlock })); all.push(t);
  await buy(alice, t, pct(0.5));
  await tick(2);
  assert.equal((await roll(keeper, t)).eventName, "Rolled", "rolls run during a lock-up");
  // small buy out of the pool: fine during the lock-up (the pool is a venue, like the pad)
  await swapIn(bob, weth, t, parseEther("0.001"), parseEther("0.001"));
  const got = await read(t, ERC20, "balanceOf", [bob.address]);
  assert.ok(got > 0n);
  // selling into the pool during the lock-up is refused
  await send(bob, t, ERC20, "approve", [router, got]);
  await reverts(bob, router, Router.abi, "exactInputSingle", await swapArgs(bob, t, weth, got));
  // a pool buy that would put bob past 1% is refused
  await reverts(bob, router, Router.abi, "exactInputSingle", await swapArgs(bob, weth, t, parseEther("0.05")), parseEther("0.05"));
  await solvent(all);
});

test("rolls run outside trading hours too (adding liquidity isn't a trade)", async () => {
  const h = Number(((await now()) % 86400n) / 3600n);
  const t = await launch(claims({ flags: F.HOURS, hoursStart: (h + 2) % 24, hoursEnd: (h + 4) % 24 })); all.push(t);
  await tick(2);
  assert.equal((await roll(keeper, t)).eventName, "Rolled");
  await tick(3601);
  assert.equal((await roll(keeper, t)).eventName, "Rolled", "second roll collects and adds while closed");
  await solvent(all);
});

test("whole-lot coins can't sit in a pool: their rolls buy back and burn, as in v1", async () => {
  const t = await launch(claims({ flags: F.LOTS, lot: 1000n * E })); all.push(t);
  await buy(alice, t, 1_000_000n * E);
  await tick(2);
  const ev = await roll(keeper, t);
  assert.equal(ev.eventName, "BoughtBack");
  assert.ok(ev.args.tokensBurned > 0n);
  assert.equal(await pub.getCode({ address: await poolOf(t) }), undefined, "no pool");
  await solvent(all);
});

test("only the pool being rolled can call the swap callback", async () => {
  await reverts(alice, pad, Pad.abi, "uniswapV3SwapCallback", [1n, 0n, "0x" + "00".repeat(12) + all[0].slice(2)], undefined, "NotPool");
});

test("creator fees still work; rolls stay within budget", async () => {
  const owed = await read(pad, Pad.abi, "creatorFeesOwed", [creator.address]);
  assert.ok(owed > 0n);
  await send(creator, pad, Pad.abi, "claimCreatorFees", [creator.address]);
  assert.ok(gas.roll < 1_000_000n, `roll used ${gas.roll}`);
  assert.ok(gas["first roll (creates the pool)"] < 7_000_000n, `first roll used ${gas["first roll (creates the pool)"]}`);
  await solvent(all);
});

// ── review fixes ────────────────────────────────────────────────────────────
test("a deep pool, and concentrated liquidity parked by the curve price, can't stall rolls", async () => {
  const t = await launch(claims()); all.push(t);
  await buy(alice, t, pct(3));
  await tick(2);
  assert.ok((await roll(keeper, t)).args.liquidity > 0n);
  const p = await poolOf(t), [a, b] = t.toLowerCase() < weth.toLowerCase() ? [t, weth] : [weth, t];
  // bob parks deep liquidity in a narrow band around the price (2 tick spacings each side)
  const cur = (await read(p, PoolArt.abi, "slot0"))[1];
  const lo = Math.floor(Number(cur) / 200) * 200 - 400, hi = lo + 1000;
  await buy(bob, t, pct(2));
  await send(bob, weth, Weth.abi, "deposit", [], parseEther("20"));
  await send(bob, weth, ERC20, "approve", [npm, parseEther("20")]);
  await send(bob, t, ERC20, "approve", [npm, pct(2)]);
  const [d0, d1] = a === t ? [pct(2), parseEther("20")] : [parseEther("20"), pct(2)];
  await send(bob, npm, NPM.abi, "mint", [{ token0: a, token1: b, fee: FEE, tickLower: lo, tickUpper: hi, amount0Desired: d0, amount1Desired: d1, amount0Min: 0n, amount1Min: 0n, recipient: bob.address, deadline: await later() }]);
  for (let i = 0; i < 3; i++) {
    await buy(alice, t, pct(0.2)); // the curve creeps up; the deep pool barely follows
    await tick(3601);
    const ev = await roll(keeper, t); // must not revert
    assert.equal(ev.eventName, "Rolled");
  }
  assert.ok((await curve(t)).rolledHype > 0n);
  await solvent(all);
});

test("a coin that hasn't opened yet still rolls (its pool fills before trading starts)", async () => {
  const t = await launch(claims({ flags: F.OPEN_AT, openTs: (await now()) + 86400n })); all.push(t);
  await tick(2);
  const [, ready] = await read(pad, Pad.abi, "rollQuote", [t]);
  assert.ok(ready);
  assert.ok((await roll(keeper, t)).args.liquidity > 0n);
  await solvent(all);
});

test("whole-lot coins burn at v1's pace: half the Snowball cap", async () => {
  const lots = await launch(claims({ flags: F.LOTS, lot: 1000n * E })); all.push(lots);
  const plain = await launch(claims()); all.push(plain);
  const [hl] = await read(pad, Pad.abi, "rollQuote", [lots]), [hp] = await read(pad, Pad.abi, "rollQuote", [plain]);
  assert.equal(hl, hp / 2n);
});
