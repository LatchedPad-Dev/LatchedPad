// Pair pad end to end against real Uniswap v3 on a private hardhat chain: HYPE, LATCH and Latch-coin pairs,
// per-coin fees and splits, 30-minute holder rewards, Snowball into the coin/pair pool.
// Run: node --test test/pair.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, decodeEventLog, BaseError, ContractFunctionRevertedError, keccak256, parseAbi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";

const PORT = 18548, RPC = `http://127.0.0.1:${PORT}`;
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const UNI = process.env.UNI || new URL("../node_modules/@uniswap", import.meta.url).pathname;
const U = (p) => JSON.parse(fs.readFileSync(`${UNI}/${p}`));
const Factory = U("v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json");
const PoolArt = U("v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json");
const NPM = U("v3-periphery/artifacts/contracts/NonfungiblePositionManager.sol/NonfungiblePositionManager.json");
const Token = A("LatchTokenPair"), Pad = A("LatchPadPair"), Weth = A("WHYPE9"), Coin = A("MockCoin");
const SnowTok = A("LatchTokenSnowball"), SnowPad = A("LatchPadSnowball");
Pad.abi = [...Pad.abi, ...Token.abi.filter((x) => x.type === "error" && !Pad.abi.some((y) => y.type === "error" && y.name === x.name))];
const ERC20 = parseAbi(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"]);

const [deployer, creator, alice, bob, carol, keeper, treasury] = Array.from({ length: 7 }, () => privateKeyToAccount(generatePrivateKey()));
const chain = { ...hardhat, id: 31337 };
const pub = createPublicClient({ chain, transport: http(RPC) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const w = (acct) => createWalletClient({ account: acct, chain, transport: http(RPC) });
const E = 10n ** 18n, SUPPLY = 1_000_000_000n * E, M = 1_000_000n * E;
const claims = (o = {}) => ({ flags: 0, maxTx: 0n, capStart: 0n, capEnd: 0n, rampSecs: 0, openTs: 0n, unlockTs: 0n, hoursStart: 0, hoursEnd: 0, weekdayMask: 0, lot: 0n, ...o });
const LAUNCH_FEE = parseEther("0.1"), WINDOW = 1800n;
let node, pad, weth, latch, factory, npm, snowPad;
const gas = {};

async function send(acct, address, abi, functionName, args = [], value) {
  const hash = await w(acct).writeContract({ address, abi, functionName, args, value, gas: 12_000_000n });
  const r = await pub.waitForTransactionReceipt({ hash });
  assert.equal(r.status, "success", `${functionName} reverted`);
  return r;
}
async function deploy(art, args = []) {
  const r = await pub.waitForTransactionReceipt({ hash: await w(deployer).deployContract({ abi: art.abi, bytecode: art.bytecode, args }) });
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
const tick = async (s) => { await tc.increaseTime({ seconds: Number(s) }); await tc.mine({ blocks: 1 }); };
const nextWindow = async () => { const t = await now(); await tick(WINDOW - (t % WINDOW) + 5n); };
const KEYS = ["creator", "quote", "virtualQuote", "quoteReserve", "tokenReserve", "created", "trades", "lastTradeTime", "lastRollTime", "feeBps", "creatorBps", "rewardsBps", "volume", "snowballPot", "rewardPot", "rewardsPaid", "burned", "rolled", "spareTokens", "spareQuote", "positionId", "burnBps", "lastBurnTime", "burnPot"];
const curve = async (t) => Object.fromEntries((await read(pad, Pad.abi, "curves", [t])).map((v, i) => [KEYS[i], v]));
const events = (r, abi, name) => r.logs.map((l) => { try { return decodeEventLog({ abi, ...l }); } catch { return null; } }).filter((x) => x?.eventName === name);
async function launch({ quote, virtual = 30n * E, fee = 100, cBps = 3000, rBps = 5000, bBps = 0, c = claims() }) {
  const r = await send(creator, pad, Pad.abi, "launch", ["Pair", "PAIR", "", SUPPLY, c, quote, virtual, fee, cBps, rBps, bBps], LAUNCH_FEE);
  gas.launch = r.gasUsed;
  return events(r, Pad.abi, "Launched")[0].args.token;
}
// buy with HYPE (HYPE pairs) or with the pair token (approve first)
async function buy(acct, t, amount) {
  const c = await curve(t);
  const [cost, fee] = await read(pad, Pad.abi, "quoteBuy", [t, amount]);
  const total = cost + fee;
  if (c.quote.toLowerCase() === weth.toLowerCase()) return send(acct, pad, Pad.abi, "buy", [t, amount, total, await later()], total);
  await send(acct, c.quote, ERC20, "approve", [pad, total]);
  const r = await send(acct, pad, Pad.abi, "buy", [t, amount, total, await later()]);
  gas.buyErc20 = r.gasUsed;
  return r;
}
const sell = async (acct, t, amount) => send(acct, pad, Pad.abi, "sell", [t, amount, 0n, acct.address, await later()]);
const bal = (t, who) => read(t, ERC20, "balanceOf", [who]);

// every token the pad holds is accounted for: its own coins (curve + spares, plus any held as another coin's pair)
// and every pair token (reserves, pots, spares, treasury and creator fees)
async function solvent() {
  const owed = {};
  const add = (k, v) => { k = k.toLowerCase(); owed[k] = (owed[k] || 0n) + v; };
  for (const t of all) {
    const c = await curve(t);
    add(t, c.tokenReserve + c.spareTokens);
    add(c.quote, c.quoteReserve + c.snowballPot + c.rewardPot + c.spareQuote + c.burnPot);
  }
  for (const q of Object.keys(owed)) {
    const extra = (await read(pad, Pad.abi, "treasuryOwed", [q])) + (await read(pad, Pad.abi, "creatorOwed", [creator.address, q]));
    assert.equal(await read(q, ERC20, "balanceOf", [pad]), owed[q] + extra, `pad holds exactly what it owes in ${q}`);
  }
  assert.equal(await pub.getBalance({ address: pad }), await read(pad, Pad.abi, "treasuryHype"), "native HYPE = treasury's launch fees");
}
const all = [];

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", env: { ...process.env, FORK_URL: "" }, detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  for (const a of [deployer, creator, alice, bob, carol, keeper]) await tc.setBalance({ address: a.address, value: parseEther("1000000") });
  weth = await deploy(Weth);
  latch = await deploy(Coin); // stands in for LATCH
  factory = await deploy(Factory);
  npm = await deploy(NPM, [factory, weth, deployer.address]);
  const hash = keccak256(PoolArt.bytecode);
  const simpl = await deploy(SnowTok);
  snowPad = await deploy(SnowPad, [simpl, 100, 5000, 5n * E, 500n * E, LAUNCH_FEE, weth, factory, npm, hash]);
  const impl = await deploy(Token);
  pad = await deploy(Pad, [impl, LAUNCH_FEE, weth, latch, treasury.address, "0x0000000000000000000000000000000000000000", snowPad, factory, npm, hash]);
  for (const a of [alice, bob, carol, keeper, creator]) await send(deployer, latch, Coin.abi, "mint", [a.address, 1_000_000_000n * E]);
});
after(() => { try { process.kill(-node.pid); } catch { node?.kill(); } console.log("gas used:", Object.fromEntries(Object.entries(gas).map(([k, v]) => [k, Number(v)]))); });

test("pairs: HYPE, LATCH and safe Latch coins are allowed; anything else is refused", async () => {
  assert.ok(await read(pad, Pad.abi, "pairable", [weth]));
  assert.ok(await read(pad, Pad.abi, "pairable", [latch]));
  const other = await deploy(Coin);
  assert.ok(!(await read(pad, Pad.abi, "pairable", [other])), "a random token");
  // Snowball coins: safe rules yes, a wallet cap no
  const mk = async (c) => { const r = await send(creator, snowPad, SnowPad.abi, "launch", ["S", "S", "", SUPPLY, c, 30n * E, 1000], LAUNCH_FEE); return events(r, SnowPad.abi, "Launched")[0].args.token; };
  const free = await mk(claims({ flags: 8, hoursStart: 0, hoursEnd: 23 }));
  const capped = await mk(claims({ flags: 2, capStart: SUPPLY / 50n, capEnd: SUPPLY / 50n }));
  assert.ok(await read(pad, Pad.abi, "pairable", [free]));
  assert.ok(!(await read(pad, Pad.abi, "pairable", [capped])));
  await reverts(creator, pad, Pad.abi, "launch", ["X", "X", "", SUPPLY, claims(), other, 30n * E, 100, 3000, 5000, 0], LAUNCH_FEE, "BadPair");
});

test("fees: the creator picks 0.1% to 3% and the split; out of range is refused", async () => {
  for (const [fee, c, r, b] of [[9, 3000, 5000, 0], [301, 3000, 5000, 0], [100, 6000, 5000, 0], [100, 3000, 5000, 2001]])
    await reverts(creator, pad, Pad.abi, "launch", ["X", "X", "", SUPPLY, claims(), weth, 30n * E, fee, c, r, b], LAUNCH_FEE, "BadSplit");
});

test("HYPE pair: buy and sell in plain HYPE; Latch takes 0.1%, the rest splits 30/50/20", async () => {
  const t = await launch({ quote: weth, fee: 100 }); all.push(t);
  assert.equal((await curve(t)).snowballPot, LAUNCH_FEE, "launch fee seeds a HYPE pair's Snowball");
  await buy(alice, t, 20n * M);
  const c = await curve(t);
  const fee = (c.volume + 99n) / 100n; // ceil 1%
  const cut = c.volume / 1000n;
  assert.equal(await read(pad, Pad.abi, "treasuryOwed", [weth]), cut);
  const rest = fee - cut;
  assert.equal(await read(pad, Pad.abi, "creatorOwed", [creator.address, weth]), (rest * 3000n) / 10000n);
  assert.equal(c.rewardPot, (rest * 5000n) / 10000n);
  const h0 = await pub.getBalance({ address: alice.address });
  await sell(alice, t, 1n * M);
  assert.ok((await pub.getBalance({ address: alice.address })) > h0 - parseEther("0.01"), "paid in HYPE");
  await solvent();
});

test("LATCH pair: pay and get paid in LATCH", async () => {
  const t = await launch({ quote: latch, virtual: 1_000_000n * E, fee: 300, cBps: 2000, rBps: 6000 }); all.push(t);
  const l0 = await read(latch, ERC20, "balanceOf", [bob.address]);
  await buy(bob, t, 15n * M);
  assert.ok((await read(latch, ERC20, "balanceOf", [bob.address])) < l0);
  const l1 = await read(latch, ERC20, "balanceOf", [bob.address]);
  await sell(bob, t, 1n * M);
  assert.ok((await read(latch, ERC20, "balanceOf", [bob.address])) > l1);
  assert.equal(await read(pad, Pad.abi, "treasuryHype"), LAUNCH_FEE, "a non-HYPE pair's launch fee goes to the treasury");
  await solvent();
});

test("rewards: only holders of 1% for a whole half hour earn, pro rata, in the pair token", async () => {
  const t = await launch({ quote: latch, virtual: 1_000_000n * E }); all.push(t);
  await buy(alice, t, 20n * M); // joins now, earns from the next full window
  await buy(carol, t, 200_000n * E); // under 1% of circulating
  await buy(creator, t, 30n * M); // the creator never earns
  await nextWindow();
  await buy(bob, t, 10n * M); // joins mid-window
  await reverts(keeper, pad, Pad.abi, "payout", [t], undefined, "NothingToSettle");
  await nextWindow();
  // window 1 (alice held all of it; bob joined part way)
  const a0 = await read(latch, ERC20, "balanceOf", [alice.address]), b0 = await read(latch, ERC20, "balanceOf", [bob.address]);
  const pot1 = (await curve(t)).rewardPot;
  assert.ok(pot1 > 0n);
  let r = await send(keeper, pad, Pad.abi, "payout", [t]);
  gas.payout = r.gasUsed;
  const ev = events(r, Pad.abi, "PaidOut")[0].args;
  assert.equal(ev.holders, 1n, "only alice");
  const tip = (pot1 * 50n) / 10000n;
  assert.equal((await read(latch, ERC20, "balanceOf", [alice.address])) - a0, pot1 - tip, "alice gets the pot less the tip");
  assert.equal(await read(latch, ERC20, "balanceOf", [bob.address]), b0);
  await reverts(keeper, pad, Pad.abi, "payout", [t], undefined, "NothingToSettle");
  // window 2: both held all of it; pro rata 20:10
  await buy(carol, t, 100_000n * E); // volume for the pot
  await nextWindow();
  const a1 = await read(latch, ERC20, "balanceOf", [alice.address]), b1 = await read(latch, ERC20, "balanceOf", [bob.address]);
  const pot2 = (await curve(t)).rewardPot;
  r = await send(keeper, pad, Pad.abi, "payout", [t]);
  assert.equal(events(r, Pad.abi, "PaidOut")[0].args.holders, 2n);
  const ga = (await read(latch, ERC20, "balanceOf", [alice.address])) - a1, gb = (await read(latch, ERC20, "balanceOf", [bob.address])) - b1;
  assert.ok(gb > 0n && ga > 0n);
  const ratio = Number((ga * 1000n) / gb) / 1000;
  assert.ok(Math.abs(ratio - 2) < 0.01, `pro rata 2:1, got ${ratio}`);
  assert.ok(pot2 - ga - gb - (pot2 * 50n) / 10000n < 10n, "whole pot paid");
  // window 3: bob drops under the threshold part way: he sits it out
  await sell(bob, t, 9_950_000n * E);
  await buy(carol, t, 100_000n * E);
  await nextWindow();
  r = await send(keeper, pad, Pad.abi, "payout", [t]);
  assert.equal(events(r, Pad.abi, "PaidOut")[0].args.holders, 1n, "bob dropped out");
  assert.ok(!(await read(t, Token.abi, "members")).map((x) => x.toLowerCase()).includes(bob.address.toLowerCase()), "and off the list");
  // a missed window rolls its pot forward
  await buy(carol, t, 100_000n * E);
  await nextWindow(); await nextWindow();
  const potBefore = (await curve(t)).rewardPot;
  r = await send(keeper, pad, Pad.abi, "payout", [t]);
  assert.ok(events(r, Pad.abi, "PaidOut")[0].args.paid > 0n);
  assert.ok(potBefore > 0n);
  await solvent();
});

test("rewards: a holder already over 1% can be registered; a wallet sending coins around can't double count", async () => {
  const t = all[all.length - 1];
  await nextWindow();
  // carol tops up by transfer from alice: both stay tracked, no one earns twice
  await send(alice, t, ERC20, "transfer", [carol.address, 2n * M]);
  assert.ok((await read(t, Token.abi, "members")).map((x) => x.toLowerCase()).includes(carol.address.toLowerCase()));
  await send(keeper, t, Token.abi, "register", [bob.address]); // bob is under: nothing happens
  assert.ok(!(await read(t, Token.abi, "members")).map((x) => x.toLowerCase()).includes(bob.address.toLowerCase()));
});

test("Latch-coin pair: a coin paired with another Latch coin", async () => {
  const base = all[1]; // the LATCH-paired coin, no rules
  const t = await launch({ quote: base, virtual: 10n * M }); all.push(t);
  await buy(bob, base, 50n * M); // bob gets some of the pair coin
  await buy(bob, t, 5n * M);
  assert.equal(await bal(t, bob.address), 5n * M);
  await sell(bob, t, 1n * M);
});

test("Snowball works for every pair: HYPE pairs pool with WHYPE, LATCH pairs with LATCH", async () => {
  for (const t of [all[0], all[1]]) {
    await tick(3601);
    const r = await send(keeper, pad, Pad.abi, "roll", [t]);
    const ev = events(r, Pad.abi, "Rolled")[0].args;
    assert.ok(ev.liquidity > 0n, "liquidity added");
    const c = await curve(t);
    const p = await read(pad, Pad.abi, "poolFor", [t, c.quote]);
    assert.ok(((await pub.getCode({ address: p })) || "0x").length > 2);
    assert.equal((await read(t, Token.abi, "pool")).toLowerCase(), p.toLowerCase());
  }
  await solvent();
});

test("the treasury and creators get paid in the pair token", async () => {
  const tr0 = await pub.getBalance({ address: treasury.address });
  await send(keeper, pad, Pad.abi, "sweepTreasury", [weth]);
  assert.ok((await pub.getBalance({ address: treasury.address })) > tr0, "HYPE");
  await send(keeper, pad, Pad.abi, "sweepTreasury", [latch]);
  assert.ok((await read(latch, ERC20, "balanceOf", [treasury.address])) > 0n, "LATCH");
  await send(creator, pad, Pad.abi, "claimCreatorFees", [latch, creator.address]);
  assert.ok((await read(latch, ERC20, "balanceOf", [creator.address])) > 0n);
});

test("gas: transfers with reward tracking stay modest", async () => {
  const t = all[2];
  const r = await send(alice, t, ERC20, "transfer", [bob.address, 1n * M]);
  gas.transfer = r.gasUsed;
  assert.ok(r.gasUsed < 200_000n, `transfer used ${r.gasUsed}`);
  assert.ok(gas.payout < 3_000_000n);
});

test("review fixes: a coin with a max per transfer can't be a pair; contracts never join the rewards list", async () => {
  const r = await send(creator, snowPad, SnowPad.abi, "launch", ["M", "M", "", SUPPLY, claims({ flags: 1, maxTx: SUPPLY / 100n }), 30n * E, 1000], LAUNCH_FEE);
  const maxTx = events(r, SnowPad.abi, "Launched")[0].args.token;
  assert.ok(!(await read(pad, Pad.abi, "pairable", [maxTx])), "max per transfer refused");
  await reverts(creator, pad, Pad.abi, "launch", ["X", "X", "", SUPPLY, claims(), maxTx, 30n * E, 100, 3000, 5000, 0], LAUNCH_FEE, "BadPair");
  // a contract (here a plain token contract) receiving well over 1% is never listed, by transfer or register
  const t = await launch({ quote: weth }); all.push(t);
  await buy(alice, t, 30n * M);
  const box = await deploy(Coin);
  await send(alice, t, ERC20, "transfer", [box, 20n * M]);
  await send(keeper, t, Token.abi, "register", [box]);
  const list = (await read(t, Token.abi, "members")).map((x) => x.toLowerCase());
  assert.ok(!list.includes(box.toLowerCase()), "contract not listed");
  assert.ok(list.includes(alice.address.toLowerCase()), "the wallet is");
  await solvent();
});

test("custom split: you, holders, burns and Snowball; the burn pot buys back and burns hourly", async () => {
  const t = await launch({ quote: weth, fee: 200, cBps: 2000, rBps: 3000, bBps: 2500 }); all.push(t); // Snowball gets 25%
  const supply0 = await read(t, Token.abi, "totalSupply");
  const owed0 = await read(pad, Pad.abi, "creatorOwed", [creator.address, weth]);
  const before = await curve(t);
  await buy(alice, t, 20n * M);
  const c = await curve(t);
  const vol = c.volume - before.volume, fee = (vol * 200n) / 10000n, cut = (vol * 10n) / 10000n, rest = fee - cut;
  assert.equal(c.burnBps, 2500);
  const near = (a, b, m) => assert.ok((a > b ? a - b : b - a) <= 3n, `${m}: ${a} vs ${b}`);
  near(c.burnPot, (rest * 2500n) / 10000n, "25% of the rest to the burn pot");
  near(c.rewardPot - before.rewardPot, (rest * 3000n) / 10000n, "30% to holders");
  near((await read(pad, Pad.abi, "creatorOwed", [creator.address, weth])) - owed0, (rest * 2000n) / 10000n, "20% to the creator");
  near(c.snowballPot - before.snowballPot, rest - (rest * 2000n) / 10000n - (rest * 3000n) / 10000n - (rest * 2500n) / 10000n, "the rest to Snowball");
  await reverts(keeper, pad, Pad.abi, "buyBurn", [t], undefined, "TooSoon"); // never in a trade's second
  await tick(3600n);
  const p0 = await read(pad, Pad.abi, "priceE18", [t]);
  const [amt, ready] = await read(pad, Pad.abi, "burnQuote", [t]);
  assert.ok(ready && amt === c.burnPot, "whole pot when under the pace cap");
  const r = await send(keeper, pad, Pad.abi, "buyBurn", [t]);
  const ev = events(r, Pad.abi, "BoughtBack")[0].args;
  assert.ok(ev.tokensBurned > 0n);
  assert.equal(supply0 - (await read(t, Token.abi, "totalSupply")), ev.tokensBurned, "supply falls by what was burned");
  assert.ok((await read(pad, Pad.abi, "priceE18", [t])) > p0, "price rises");
  assert.equal((await curve(t)).burnPot, 0n);
  assert.equal((await curve(t)).burned, ev.tokensBurned);
  await reverts(keeper, pad, Pad.abi, "buyBurn", [t], undefined, "NothingToRoll");
  await solvent();
});
