// Contract tests on a private local chain (hardhat node), or a fork of Elysium mainnet with FORK_URL.
// Run: node --test test/pad.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, decodeEventLog, BaseError, ContractFunctionRevertedError } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";

const PORT = 18545, RPC = `http://127.0.0.1:${PORT}`;
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Token = A("LatchToken"), Pad = A("LatchPad"), Coin = A("MockCoin");
// a refusal raised by the token bubbles up through the pad: let the pad's ABI decode it
Pad.abi = [...Pad.abi, ...Token.abi.filter((x) => x.type === "error" && !Pad.abi.some((y) => y.type === "error" && y.name === x.name))];
// fresh keys every run: the well-known test addresses carry bot-planted EIP-7702 code on real chains
const [deployer, creator, alice, bob, carol] = Array.from({ length: 5 }, () => privateKeyToAccount(generatePrivateKey()));
const chain = { ...hardhat, id: 31337 };
const pub = createPublicClient({ chain, transport: http(RPC) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const w = (acct) => createWalletClient({ account: acct, chain, transport: http(RPC) });

const E = 10n ** 18n, SUPPLY = 1_000_000_000n * E, pct = (p) => (SUPPLY * BigInt(Math.round(p * 100))) / 10_000n;
const F = { MAX_TX: 1, WALLET_CAP: 2, OPEN_AT: 4, HOURS: 8, WEEKDAYS: 16, LOCKUP: 32, LOTS: 64 };
const claims = (o = {}) => ({ flags: 0, maxTx: 0n, capStart: 0n, capEnd: 0n, rampSecs: 0, openTs: 0n, unlockTs: 0n, hoursStart: 0, hoursEnd: 0, weekdayMask: 0, lot: 0n, ...o });
const LAUNCH_FEE = parseEther("0.1");
const ZERO = "0x0000000000000000000000000000000000000000";
const now = async () => (await pub.getBlock()).timestamp;
const later = async () => (await now()) + 3600n;

let node, pad, coin, impl;
const gas = {};

async function send(acct, address, abi, functionName, args = [], value) {
  const hash = await w(acct).writeContract({ address, abi, functionName, args, value });
  const r = await pub.waitForTransactionReceipt({ hash });
  assert.equal(r.status, "success", `${functionName} reverted`);
  return r;
}
async function deploy(art, args = [], label = "mock") {
  const hash = await w(deployer).deployContract({ abi: art.abi, bytecode: art.bytecode, args });
  const r = await pub.waitForTransactionReceipt({ hash });
  gas[`deploy ${label}`] = r.gasUsed;
  return r.contractAddress;
}
async function reverts(acct, address, abi, functionName, args, value, name) {
  try {
    await pub.simulateContract({ account: acct, address, abi, functionName, args, value });
  } catch (e) {
    const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
    assert.equal(r?.data?.errorName ?? r?.reason ?? String(e.shortMessage), name);
    return;
  }
  assert.fail(`${functionName} should revert with ${name}`);
}
const launchArgs = (c, { supply = SUPPLY, virtual = 30n * E, share = 1500, name = "Night Market", symbol = "NIGHT" } = {}) => [name, symbol, "ipfs://x", supply, c, virtual, share];
async function launch(c, opts = {}) {
  const r = await send(creator, pad, Pad.abi, "launch", launchArgs(c, opts), LAUNCH_FEE);
  gas.launch = r.gasUsed;
  const log = r.logs.map((l) => { try { return decodeEventLog({ abi: Pad.abi, ...l }); } catch { return null; } }).find((x) => x?.eventName === "Launched");
  return log.args.token;
}
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const buy = async (acct, token, amount) => {
  const [cost, fee] = await read(pad, Pad.abi, "quoteBuy", [token, amount]);
  const r = await send(acct, pad, Pad.abi, "buy", [token, amount, await later()], cost + fee);
  gas.buy = r.gasUsed;
  return { cost, fee };
};
const sell = async (acct, token, amount, minOut = 0n) => send(acct, pad, Pad.abi, "sell", [token, amount, minOut, await later()]);
const bal = (token, who) => read(token, Token.abi, "balanceOf", [who]);
const buyArgs = async (token, amount) => { const [c, f] = await read(pad, Pad.abi, "quoteBuy", [token, amount]); return [[token, amount, await later()], c + f]; };
const tick = async (s) => { await tc.increaseTime({ seconds: s }); await tc.mine({ blocks: 1 }); };

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", env: process.env, detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  if (process.env.FORK_URL) console.log("forked from", process.env.FORK_URL, "at block", String(await pub.getBlockNumber()));
  for (const a of [deployer, creator, alice, bob, carol]) await tc.setBalance({ address: a.address, value: parseEther("100000") });
  impl = await deploy(Token, [], "LatchToken impl");
  coin = await deploy(Coin); // a plain ERC-20: stands in for a foreign token and for a wallet that can't take HYPE
  // 1% fee; each creator picks their share of it, up to 50%; the rest goes into that coin's own buyback pool
  pad = await deploy(Pad, [impl, 100, 5000, 1n * E, 1000n * E, LAUNCH_FEE], "LatchPad");
});
after(() => { try { process.kill(-node.pid); } catch { node?.kill(); } console.log("gas used:", Object.fromEntries(Object.entries(gas).map(([k, v]) => [k, Number(v)]))); });

test("launch puts the whole supply on the curve; the pad is the only venue; well under the 2M small-block limit", async () => {
  const t = await launch(claims({ flags: F.MAX_TX | F.WALLET_CAP, maxTx: pct(1), capStart: pct(2), capEnd: pct(2) }));
  assert.equal(await bal(t, pad), SUPPLY);
  assert.equal(await read(t, Token.abi, "creator"), creator.address);
  assert.deepEqual((await read(t, Token.abi, "venues")).map((a) => a.toLowerCase()), [pad.toLowerCase()]);
  assert.ok(gas.launch < 1_500_000n, `launch used ${gas.launch}`);
});

test("buys within the rules settle; price rises; fee is 1%", async () => {
  const t = await launch(claims({ flags: F.MAX_TX | F.WALLET_CAP, maxTx: pct(1), capStart: pct(2), capEnd: pct(2) }));
  const p0 = await read(pad, Pad.abi, "priceE18", [t]);
  const { cost, fee } = await buy(alice, t, pct(0.5));
  assert.equal(await bal(t, alice.address), pct(0.5));
  assert.ok((await read(pad, Pad.abi, "priceE18", [t])) > p0);
  assert.equal(fee, (cost + 99n) / 100n);
  assert.ok(gas.buy < 500_000n, `buy used ${gas.buy}`);
});

test("rule 1: a buy over the max per transfer is refused", async () => {
  const t = await launch(claims({ flags: F.MAX_TX, maxTx: pct(1) }));
  const [args, v] = await buyArgs(t, pct(1.2));
  await reverts(alice, pad, Pad.abi, "buy", args, v, "OverMaxTx");
  assert.equal(await read(t, Token.abi, "wouldRefuse", [pad, alice.address, pct(1.2)]), 1);
});

test("rule 2: a buy past the wallet cap is refused; exactly at the cap is fine; a rising cap grows", async () => {
  const t = await launch(claims({ flags: F.WALLET_CAP, capStart: pct(2), capEnd: pct(2) }));
  await buy(alice, t, pct(1.5));
  const [args, v] = await buyArgs(t, pct(0.6));
  await reverts(alice, pad, Pad.abi, "buy", args, v, "OverWalletCap");
  await buy(alice, t, pct(0.5));
  const r = await launch(claims({ flags: F.WALLET_CAP, capStart: pct(1), capEnd: pct(3), rampSecs: 3600 }));
  const [a2, v2] = await buyArgs(r, pct(2));
  await reverts(alice, pad, Pad.abi, "buy", a2, v2, "OverWalletCap");
  await tick(3600);
  await buy(alice, r, pct(2));
});

test("rule 3: nothing moves before opening; opening more than 30 days out is refused at launch", async () => {
  const t = await launch(claims({ flags: F.OPEN_AT, openTs: (await now()) + 600n }));
  const [args, v] = await buyArgs(t, pct(0.1));
  await reverts(alice, pad, Pad.abi, "buy", args, v, "NotOpenYet");
  await tick(601);
  await buy(alice, t, pct(0.1));
  await reverts(creator, pad, Pad.abi, "launch", launchArgs(claims({ flags: F.OPEN_AT, openTs: (await now()) + 31n * 86400n })), LAUNCH_FEE, "BadClaims");
});

test("rules 4 and 5: trading hours and days", async () => {
  const t0 = Number(await now()), h = Math.floor((t0 % 86400) / 3600);
  const closed = await launch(claims({ flags: F.HOURS, hoursStart: (h + 2) % 24, hoursEnd: (h + 4) % 24 }));
  const [args, v] = await buyArgs(closed, pct(0.1));
  await reverts(alice, pad, Pad.abi, "buy", args, v, "OutsideHours");
  const open = await launch(claims({ flags: F.HOURS, hoursStart: h, hoursEnd: (h + 2) % 24 }));
  await buy(alice, open, pct(0.1));
  const wd = (Math.floor(t0 / 86400) + 3) % 7;
  const offDay = await launch(claims({ flags: F.WEEKDAYS, weekdayMask: 0x7f & ~(1 << wd) }));
  const [a2, v2] = await buyArgs(offDay, pct(0.1));
  await reverts(alice, pad, Pad.abi, "buy", a2, v2, "ClosedToday");
});

test("rule 6: holders can buy but not sell until unlock; lock-ups over 90 days are refused at launch", async () => {
  const t = await launch(claims({ flags: F.LOCKUP, unlockTs: (await now()) + 3600n }));
  await buy(bob, t, pct(1));
  await reverts(bob, pad, Pad.abi, "sell", [t, pct(0.5), 0n, await later()], undefined, "LockedUp");
  await tick(3601);
  await sell(bob, t, pct(0.5));
  await reverts(creator, pad, Pad.abi, "launch", launchArgs(claims({ flags: F.LOCKUP, unlockTs: (await now()) + 91n * 86400n })), LAUNCH_FEE, "BadClaims");
  await reverts(creator, pad, Pad.abi, "launch", launchArgs(claims({ flags: F.LOCKUP, unlockTs: 2n ** 64n - 1n })), LAUNCH_FEE, "BadClaims");
});

test("rule 7: whole lots only; lots that could never trade are refused at launch", async () => {
  const t = await launch(claims({ flags: F.LOTS, lot: 1000n * E }));
  const [args, v] = await buyArgs(t, 1500n * E);
  await reverts(alice, pad, Pad.abi, "buy", args, v, "NotWholeLot");
  await buy(alice, t, 2000n * E);
  await reverts(creator, pad, Pad.abi, "launch", launchArgs(claims({ flags: F.LOTS | F.MAX_TX, lot: pct(2), maxTx: pct(1) })), LAUNCH_FEE, "BadClaims");
  await reverts(creator, pad, Pad.abi, "launch", launchArgs(claims({ flags: F.LOTS | F.WALLET_CAP, lot: pct(3), capStart: pct(2), capEnd: pct(2) })), LAUNCH_FEE, "BadClaims");
  await reverts(creator, pad, Pad.abi, "launch", launchArgs(claims({ flags: F.LOTS, lot: SUPPLY + 1n })), LAUNCH_FEE, "BadClaims");
  // a wallet cap can never exceed the supply (an oversized cap would overflow the ramp maths)
  await reverts(creator, pad, Pad.abi, "launch", launchArgs(claims({ flags: F.WALLET_CAP, capStart: pct(1), capEnd: 2n ** 255n, rampSecs: 3600 })), LAUNCH_FEE, "BadClaims");
});

test("the creator follows the rules like everyone: no cap bypass, no selling or sending through a lock-up", async () => {
  const t = await launch(claims({ flags: F.WALLET_CAP | F.LOCKUP, capStart: pct(2), capEnd: pct(2), unlockTs: (await now()) + 3600n }));
  const [args, v] = await buyArgs(t, pct(2.5));
  await reverts(creator, pad, Pad.abi, "buy", args, v, "OverWalletCap");
  await buy(creator, t, pct(1));
  await reverts(creator, pad, Pad.abi, "sell", [t, pct(1), 0n, await later()], undefined, "LockedUp");
  await reverts(creator, t, Token.abi, "transfer", [alice.address, pct(1)], undefined, "LockedUp");
});

test("selling pays out, needs no approval, and the curve stays solvent", async () => {
  const t = await launch(claims());
  for (const who of [alice, bob]) await buy(who, t, pct(3));
  for (const who of [bob, alice]) {
    const before = await pub.getBalance({ address: who.address });
    const [gross, fee] = await read(pad, Pad.abi, "quoteSell", [t, pct(3)]);
    const r = await sell(who, t, pct(3), gross - fee);
    gas.sell = r.gasUsed;
    assert.equal((await pub.getBalance({ address: who.address })) - before + r.gasUsed * r.effectiveGasPrice, gross - fee);
  }
  const c = await read(pad, Pad.abi, "curves", [t]);
  assert.equal(c[3], SUPPLY, "all tokens back on the curve");
  const owed = await read(pad, Pad.abi, "creatorFeesOwed", [creator.address]);
  assert.ok((await pub.getBalance({ address: pad })) >= owed + c[2] + c[8], "pad holds every reserve, pool and fee it owes");
});

test("slippage and deadlines: extra HYPE is refunded; stale or underpaid trades revert", async () => {
  const t = await launch(claims());
  const [c, f] = await read(pad, Pad.abi, "quoteBuy", [t, pct(1)]);
  const before = await pub.getBalance({ address: alice.address });
  const r = await send(alice, pad, Pad.abi, "buy", [t, pct(1), await later()], c + f + parseEther("5"));
  assert.equal(before - (await pub.getBalance({ address: alice.address })) - r.gasUsed * r.effectiveGasPrice, c + f, "extra refunded");
  const [c2, f2] = await read(pad, Pad.abi, "quoteBuy", [t, pct(1)]);
  await reverts(alice, pad, Pad.abi, "buy", [t, pct(1), await later()], c2 + f2 - 1n, "Slippage");
  const past = (await now()) - 1n;
  await reverts(alice, pad, Pad.abi, "buy", [t, pct(1), past], c2 + f2, "Expired");
  const [g, fee] = await read(pad, Pad.abi, "quoteSell", [t, pct(0.5)]);
  await reverts(alice, pad, Pad.abi, "sell", [t, pct(0.5), g - fee + 1n, await later()], undefined, "Slippage");
  await reverts(alice, pad, Pad.abi, "sell", [t, pct(0.5), 0n, past], undefined, "Expired");
});

test("creator fees: claimable, never to the zero address; each creator picks their split up to 50%", async () => {
  for (const share of [0, 3000, 5000]) {
    const t = await launch(claims(), { share });
    const owed0 = await read(pad, Pad.abi, "creatorFeesOwed", [creator.address]);
    const pool0 = (await read(pad, Pad.abi, "curves", [t]))[8];
    const { fee } = await buy(alice, t, pct(0.5));
    const toCreator = (fee * BigInt(share)) / 10_000n;
    assert.equal((await read(pad, Pad.abi, "creatorFeesOwed", [creator.address])) - owed0, toCreator);
    assert.equal((await read(pad, Pad.abi, "curves", [t]))[8] - pool0, fee - toCreator, "the rest goes into this coin's buyback pool");
    assert.equal((await read(pad, Pad.abi, "curves", [t]))[7], share);
  }
  await reverts(creator, pad, Pad.abi, "launch", launchArgs(claims(), { share: 5001 }), LAUNCH_FEE, "BadAmount");
  await reverts(creator, pad, Pad.abi, "claimCreatorFees", [ZERO], undefined, "ZeroAddress");
  const owed = await read(pad, Pad.abi, "creatorFeesOwed", [creator.address]);
  const before = await pub.getBalance({ address: creator.address });
  const r = await send(creator, pad, Pad.abi, "claimCreatorFees", [creator.address]);
  assert.equal((await pub.getBalance({ address: creator.address })) - before + r.gasUsed * r.effectiveGasPrice, owed);
  await reverts(creator, pad, Pad.abi, "claimCreatorFees", [creator.address], undefined, "BadAmount");
});

test("a wallet that can't receive HYPE can still sell, by naming where the HYPE goes (never the zero address)", async () => {
  const t = await launch(claims());
  await buy(bob, t, pct(1));
  const [g, f] = await read(pad, Pad.abi, "quoteSell", [t, pct(0.5)]);
  await reverts(bob, pad, Pad.abi, "sellTo", [t, pct(0.5), 0n, coin, await later()], undefined, "PayFailed");
  await reverts(bob, pad, Pad.abi, "sellTo", [t, pct(0.5), 0n, ZERO, await later()], undefined, "ZeroAddress");
  const before = await pub.getBalance({ address: carol.address });
  await send(bob, pad, Pad.abi, "sellTo", [t, pct(0.5), g - f, carol.address, await later()]);
  assert.equal((await pub.getBalance({ address: carol.address })) - before, g - f);
});

test("each coin has its own buyback pool: seeded by the launch fee, fed by its own trades, kept apart", async () => {
  const a = await launch(claims()), b = await launch(claims());
  assert.equal((await read(pad, Pad.abi, "curves", [a]))[8], LAUNCH_FEE, "launch fee seeds the coin's pool");
  await reverts(creator, pad, Pad.abi, "launch", launchArgs(claims()), 0n, "BadAmount");
  const { fee } = await buy(alice, a, pct(1));
  assert.equal((await read(pad, Pad.abi, "curves", [a]))[8], LAUNCH_FEE + fee - (fee * 1500n) / 10_000n);
  assert.equal((await read(pad, Pad.abi, "curves", [b]))[8], LAUNCH_FEE, "another coin's trades never touch this pool");
});

test("anyone can run a buyback: it buys the coin off its own curve and burns it; price rises; supply falls", async () => {
  const t = await launch(claims());
  await buy(alice, t, pct(2));
  await tick(1);
  const before = await read(pad, Pad.abi, "curves", [t]);
  const supply0 = await read(t, Token.abi, "totalSupply");
  const p0 = await read(pad, Pad.abi, "priceE18", [t]);
  const [hype, ready] = await read(pad, Pad.abi, "buybackQuote", [t]);
  assert.ok(ready && hype > 0n);
  const r = await send(carol, pad, Pad.abi, "buyback", [t]);
  gas.buyback = r.gasUsed;
  const after = await read(pad, Pad.abi, "curves", [t]);
  const burned = after[11];
  assert.ok(burned > 0n);
  assert.equal(after[8], before[8] - hype, "pool spent");
  assert.equal(after[2], before[2] + hype, "the HYPE stays in the curve as reserve");
  assert.equal(after[3], before[3] - burned, "burned coins leave the curve");
  assert.equal(await read(t, Token.abi, "totalSupply"), supply0 - burned, "and leave the supply");
  assert.ok((await read(pad, Pad.abi, "priceE18", [t])) > p0, "price rises");
});

test("buyback pacing: never in the same second as a trade, once an hour, at most 0.03% of the curve's depth", async () => {
  const t = await launch(claims({}), { virtual: 10n * E });
  for (let i = 0; i < 6; i++) { await buy(alice, t, pct(5)); await sell(alice, t, pct(5)); }
  await tick(1);
  const c = await read(pad, Pad.abi, "curves", [t]);
  const cap = ((c[1] + c[2]) * 3n) / 10_000n;
  const [hype] = await read(pad, Pad.abi, "buybackQuote", [t]);
  assert.equal(hype, c[8] < cap ? c[8] : cap, "spends the pool, capped at 0.03% of depth");
  assert.ok(c[8] > cap, "pool is bigger than one run in this test");
  // a trade and a buyback in the same block, so the same second: the buyback is refused
  await tc.setAutomine(false);
  const [args, v] = await buyArgs(t, pct(0.1));
  const h1 = await w(bob).writeContract({ address: pad, abi: Pad.abi, functionName: "buy", args, value: v, gas: 400_000n });
  const h2 = await w(carol).writeContract({ address: pad, abi: Pad.abi, functionName: "buyback", args: [t], gas: 400_000n });
  await tc.mine({ blocks: 1 });
  await tc.setAutomine(true);
  assert.equal((await pub.waitForTransactionReceipt({ hash: h1 })).status, "success");
  assert.equal((await pub.waitForTransactionReceipt({ hash: h2 })).status, "reverted", "buyback in the trade's second reverts");
  // a second later it runs; another within the hour is refused; an hour on it runs again
  await tick(1);
  await send(carol, pad, Pad.abi, "buyback", [t]);
  await tick(60);
  assert.equal((await read(pad, Pad.abi, "buybackQuote", [t]))[1], false, "not ready within the hour");
  await reverts(carol, pad, Pad.abi, "buyback", [t], undefined, "TooSoon");
  await tick(3600);
  await send(bob, pad, Pad.abi, "buyback", [t]);
});

test("buying ahead of a full day of buybacks and selling after loses money", async () => {
  const t = await launch(claims({}), { virtual: 10n * E });
  for (let i = 0; i < 12; i++) { await buy(alice, t, pct(5)); await sell(alice, t, pct(5)); }
  await tick(1);
  const start = await pub.getBalance({ address: bob.address });
  let spentGas = 0n, runs = 0;
  const [c, f] = await read(pad, Pad.abi, "quoteBuy", [t, pct(10)]);
  let r = await send(bob, pad, Pad.abi, "buy", [t, pct(10), await later()], c + f); spentGas += r.gasUsed * r.effectiveGasPrice;
  // bob is the only holder, so every buyback works in his favour; he runs every one he can for 24 hours
  for (let i = 0; i < 24; i++) {
    await tick(3600);
    if (!(await read(pad, Pad.abi, "buybackQuote", [t]))[1]) break;
    r = await send(bob, pad, Pad.abi, "buyback", [t]); spentGas += r.gasUsed * r.effectiveGasPrice; runs++;
  }
  assert.equal(runs, 24, "the pool lasted the whole day");
  await tick(1);
  r = await sell(bob, t, pct(10)); spentGas += r.gasUsed * r.effectiveGasPrice;
  const pnl = (await pub.getBalance({ address: bob.address })) + spentGas - start;
  assert.ok(pnl < 0n, `a day of buybacks made ${pnl} wei`);
});

test("nothing to buy back is refused; unknown coins are refused", async () => {
  const t = await launch(claims());
  for (let i = 0; i < 40; i++) {
    await tick(3600);
    if (!(await read(pad, Pad.abi, "buybackQuote", [t]))[0]) break;
    await send(carol, pad, Pad.abi, "buyback", [t]); // spends the launch-fee seed, a slice an hour
  }
  await tick(3600);
  await reverts(carol, pad, Pad.abi, "buyback", [t], undefined, "NothingToBuyBack");
  await reverts(carol, pad, Pad.abi, "buyback", [coin], undefined, "UnknownToken");
});

test("misuse is refused: re-initialising, pulling tokens, foreign tokens, bad text, bad supply", async () => {
  const t = await launch(claims());
  const args = ["x", "X", "", 10n ** 18n, alice.address, claims()];
  await reverts(alice, t, Token.abi, "initialize", args, undefined, "InvalidInitialization");
  await reverts(alice, impl, Token.abi, "initialize", args, undefined, "InvalidInitialization");
  await buy(bob, t, pct(1));
  await reverts(alice, t, Token.abi, "padPull", [bob.address, 1n], undefined, "OnlyPad");
  await reverts(alice, t, Token.abi, "padBurn", [1n], undefined, "OnlyPad");
  await reverts(alice, pad, Pad.abi, "buy", [coin, 1n, await later()], 1n, "UnknownToken");
  await reverts(creator, pad, Pad.abi, "launch", launchArgs(claims(), { name: "x".repeat(33) }), LAUNCH_FEE, "BadText");
  await reverts(creator, pad, Pad.abi, "launch", launchArgs(claims(), { symbol: "" }), LAUNCH_FEE, "BadText");
  await reverts(creator, pad, Pad.abi, "launch", launchArgs(claims(), { supply: 10n ** 17n }), LAUNCH_FEE, "BadAmount");
  await reverts(creator, pad, Pad.abi, "launch", launchArgs(claims(), { supply: 10n ** 36n + 1n }), LAUNCH_FEE, "BadAmount");
  await reverts(creator, pad, Pad.abi, "launch", launchArgs(claims({ flags: F.HOURS, hoursStart: 5, hoursEnd: 5 })), LAUNCH_FEE, "BadClaims");
  await reverts(creator, pad, Pad.abi, "launch", launchArgs(claims(), { virtual: 1n }), LAUNCH_FEE, "BadAmount");
});

test("a holder at the wallet cap can still send to themselves", async () => {
  const t = await launch(claims({ flags: F.WALLET_CAP, capStart: pct(1), capEnd: pct(1) }));
  await buy(alice, t, pct(1));
  await send(alice, t, Token.abi, "transfer", [alice.address, pct(0.5)]);
  assert.equal(await bal(t, alice.address), pct(1));
});

test("the largest allowed supply with the deepest curve trades without overflow", async () => {
  const big = 10n ** 36n;
  const t = await launch(claims(), { supply: big, virtual: 1000n * E });
  const out = big / 100n;
  await buy(alice, t, out);
  await buy(bob, t, out);
  const [g] = await read(pad, Pad.abi, "quoteSell", [t, out]);
  assert.ok(g > 0n);
  await sell(alice, t, out);
  await sell(bob, t, out);
});
