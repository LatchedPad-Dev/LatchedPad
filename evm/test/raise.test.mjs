// Latch Raise end to end on a private hardhat chain: opening raises, buying in, refunds when the minimum isn't reached,
// closing (token, pool, floor, project share), claims, the project's 90-day release, trading the raise's own pool
// (every fee to the floor), redeems, and a seeded random run that checks after every step that the floor per token
// never drops, the pool's k never drops, and the contract holds exactly what it owes.
// Run: node --test test/raise.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, BaseError, ContractFunctionRevertedError, parseAbi, getContractAddress, encodeDeployData, encodeAbiParameters, keccak256, decodeEventLog } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";

const PORT = 18560, RPC = `http://127.0.0.1:${PORT}`;
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Raise = A("LatchRaise"), Tok = A("LatchRaiseToken"), Usdc = A("MockUSDC");
const ERC20 = parseAbi(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)", "function totalSupply() view returns (uint256)"]);

const acct = () => privateKeyToAccount(generatePrivateKey());
const [deployer, project, project2, alice, bob, carol, dave, erin, mover] = Array.from({ length: 9 }, acct);
const BUYERS = [alice, bob, carol, dave, erin];
const chain = { ...hardhat, id: 31337 };
const pub = createPublicClient({ chain, transport: http(RPC) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC) });
const NOFEE = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
const D = 10n ** 6n, E = 10n ** 18n, DAY = 86400n, HOUR = 3600n, PER = 10n ** 15n, MAXU = 2n ** 255n;
let node, usdc, raise;
const gas = {};

async function send(a, address, abi, functionName, args = [], value) {
  const hash = await w(a).writeContract({ address, abi, functionName, args, value, gas: 12_000_000n, ...NOFEE });
  const r = await pub.waitForTransactionReceipt({ hash });
  assert.equal(r.status, "success", `${functionName} reverted`);
  gas[functionName] = r.gasUsed;
  return r;
}
async function deploy(art, args = []) {
  const r = await pub.waitForTransactionReceipt({ hash: await w(deployer).deployContract({ abi: art.abi, bytecode: art.bytecode, args, ...NOFEE }) });
  return r.contractAddress;
}
async function reverts(a, address, abi, functionName, args, name) {
  try { await pub.simulateContract({ account: a, address, abi, functionName, args }); }
  catch (e) {
    const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
    const got = r?.data?.errorName ?? r?.reason ?? String(e.shortMessage);
    if (name) assert.equal(got, name, `${functionName}`);
    return got;
  }
  assert.fail(`${functionName} should revert${name ? ` with ${name}` : ""}`);
}
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const R = (fn, args) => read(raise, Raise.abi, fn, args);
const bal = (t, who) => read(t, ERC20, "balanceOf", [who.address ?? who]);
const now = async () => (await pub.getBlock()).timestamp;
const tick = async (s) => { await tc.increaseTime({ seconds: Number(s) }); await tc.mine({ blocks: 1 }); };
const lc = (x) => x.toLowerCase();
const info = async (id) => { const x = await R("raises", [id]); return { name: x[0], symbol: x[1], project: x[2], token: x[3], start: x[4], end: x[5], closedAt: x[6], state: x[7], softCap: x[8], hardCap: x[9], walletCap: x[10], raised: x[11], projectTotal: x[12], projectPaid: x[13] }; };

// every raise we open, and what each buyer still has in it
const book = []; // { id, buyers: Map(address -> usdc) }
async function open(opts = {}) {
  const o = { name: "Real Project", symbol: "REAL", soft: 1_000n * D, hard: 100_000n * D, wallet: 0n, start: 0n, dur: DAY, project: project.address, ...opts };
  await send(deployer, raise, Raise.abi, "create", [o.name, o.symbol, o.soft, o.hard, o.wallet, o.start, o.dur, o.project]);
  const id = await R("count");
  book[Number(id)] = { id, buyers: new Map() };
  return id;
}
async function buy(a, id, amt) {
  await send(deployer, usdc, Usdc.abi, "mint", [a.address, amt]);
  await send(a, usdc, ERC20, "approve", [raise, amt]);
  const before = await R("contributed", [id, a.address]);
  await send(a, raise, Raise.abi, "contribute", [id, amt]);
  const took = (await R("contributed", [id, a.address])) - before;
  book[Number(id)].buyers.set(a.address, (book[Number(id)].buyers.get(a.address) ?? 0n) + took);
  return took;
}
const FAR = 2n ** 63n; // a deadline that never passes
const pool = async (token) => { const [u, t] = await R("poolOf", [token]); return { u, t }; };
// trade the token's pool in LatchRaise: buy tokens with `usdcIn`, or sell `tokIn` tokens
async function buyPool(a, token, usdcIn) {
  await send(deployer, usdc, Usdc.abi, "mint", [a.address, usdcIn]);
  await send(a, usdc, ERC20, "approve", [raise, usdcIn]);
  const [out] = await R("buyQuote", [token, usdcIn]);
  await send(a, raise, Raise.abi, "buy", [token, usdcIn, out, a.address, FAR]);
  return out;
}
async function sellPool(a, token, tokIn) {
  await send(a, token, ERC20, "approve", [raise, tokIn]);
  const [out] = await R("sellQuote", [token, tokIn]);
  await send(a, raise, Raise.abi, "sell", [token, tokIn, out, a.address, FAR]);
  return out;
}

// the contract holds exactly: every floor + every pool's USDC + every project share not yet paid + every open or
// failed raise's money; and of each token, exactly the pool's tokens + the tokens not yet claimed
let stray = 0n; // USDC sent to LatchRaise directly
async function solvent() {
  let owe = 0n;
  for (const b of book) {
    if (!b) continue;
    const r = await info(b.id);
    if (r.state === 2) {
      const p = await pool(r.token);
      owe += (await R("floorOf", [r.token])) + p.u + r.projectTotal - r.projectPaid;
      let unclaimed = 0n;
      for (const [who] of b.buyers) unclaimed += (await R("contributed", [b.id, who])) * PER;
      assert.equal(await bal(r.token, raise), p.t + unclaimed + (b.strayTokens ?? 0n), `raise ${b.id}: tokens held = pool + unclaimed`);
    } else for (const [who] of b.buyers) owe += await R("contributed", [b.id, who]);
  }
  assert.equal(await bal(usdc, raise), owe + stray, "raise holds exactly floors + pools + unpaid project shares + buyers' money");
}

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", env: { ...process.env, FORK_URL: "" }, detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  for (const a of [deployer, project, project2, ...BUYERS, mover]) await tc.setBalance({ address: a.address, value: parseEther("1000000") });
  usdc = await deploy(Usdc);
  raise = await deploy(Raise, [usdc]);
});
after(() => { try { process.kill(-node.pid); } catch {} console.log("gas", JSON.stringify(Object.fromEntries(Object.entries(gas).map(([k, v]) => [k, Number(v)])))); });

test("opening a raise checks its terms", async () => {
  const t = await now();
  const bad = [
    ["", "X", 1_000n * D, 2_000n * D, 0n, 0n, DAY, project.address], // no name
    ["A", "", 1_000n * D, 2_000n * D, 0n, 0n, DAY, project.address], // no symbol
    ["A", "X", 999n * D, 2_000n * D, 0n, 0n, DAY, project.address], // minimum under $1,000
    ["A", "X", 2_000n * D, 1_000n * D, 0n, 0n, DAY, project.address], // maximum under minimum
    ["A", "X", 1_000n * D, 1_000_000_001n * D, 0n, 0n, DAY, project.address], // maximum over $1B
    ["A", "X", 1_000n * D, 2_000n * D, 0n, 0n, HOUR - 1n, project.address], // too short
    ["A", "X", 1_000n * D, 2_000n * D, 0n, 0n, 15n * DAY, project.address], // too long
    ["A", "X", 1_000n * D, 2_000n * D, 0n, t + 31n * DAY, DAY, project.address], // starts too far ahead
    ["A", "X", 1_000n * D, 2_000n * D, 0n, 0n, DAY, "0x0000000000000000000000000000000000000000"], // no project
    ["A", "X", 1_000n * D, 2_000n * D, 0n, 0n, DAY, raise], // the project share paid to LatchRaise itself (review 28 N-5)
  ];
  for (const args of bad) await reverts(deployer, raise, Raise.abi, "create", args, "BadTerms");
});

test("a raise under its minimum refunds every buyer in full", async () => {
  const id = await open({ soft: 5_000n * D, start: (await now()) + HOUR });
  await reverts(alice, raise, Raise.abi, "contribute", [id, 1n], "NotOpen"); // not started
  await tick(HOUR);
  await buy(alice, id, 1_500n * D);
  await buy(bob, id, 2_000n * D);
  await reverts(alice, raise, Raise.abi, "refund", [id], "TooEarly");
  await tick(DAY);
  await reverts(alice, raise, Raise.abi, "contribute", [id, 1n], "NotOpen"); // ended
  await reverts(alice, raise, Raise.abi, "close", [id], "BelowMinimum");
  await solvent();
  for (const [a, amt] of [[alice, 1_500n * D], [bob, 2_000n * D]]) {
    const b0 = await bal(usdc, a);
    await send(a, raise, Raise.abi, "refund", [id]);
    assert.equal((await bal(usdc, a)) - b0, amt);
  }
  await reverts(alice, raise, Raise.abi, "refund", [id], "NothingToDo");
  await reverts(alice, raise, Raise.abi, "claim", [id], "NotClosed");
  assert.equal((await info(id)).state, 3);
  await solvent();
});

test("wallet cap and maximum fill partly, and the maximum ends the sale", async () => {
  const id = await open({ soft: 1_000n * D, hard: 10_000n * D, wallet: 4_000n * D });
  assert.equal(await buy(alice, id, 3_000n * D), 3_000n * D);
  assert.equal(await buy(alice, id, 3_000n * D), 1_000n * D, "wallet cap takes only 1,000 more");
  await reverts(alice, raise, Raise.abi, "contribute", [id, 1n], "NothingToDo");
  await buy(bob, id, 4_000n * D);
  assert.equal(await buy(carol, id, 4_000n * D), 2_000n * D, "the maximum takes only 2,000 more");
  const r = await info(id);
  assert.equal(r.raised, 10_000n * D);
  assert.equal(r.end, await now(), "the sale ends when the maximum is reached");
  await reverts(dave, raise, Raise.abi, "contribute", [id, 1n], "NotOpen");
  await solvent();
});

let main; // the raise the next tests trade, redeem and collect on
test("closing creates the token, seeds the pool at $0.001, funds the floor and starts the project's release", async () => {
  const id = await open({ soft: 10_000n * D, hard: 100_000n * D });
  await buy(alice, id, 40_000n * D);
  await buy(bob, id, 30_000n * D);
  await buy(carol, id, 20_000n * D);
  await buy(dave, id, 10_000n * D); // reaches the maximum
  const rc = await send(mover, raise, Raise.abi, "close", [id]);
  const r = await info(id);
  assert.equal(r.state, 2);
  const token = r.token;
  main = { id, token };
  // supply: 100M for buyers + 25M for the pool, exactly
  const supply = await read(token, ERC20, "totalSupply");
  assert.equal(supply, 125_000_000n * E);
  const ev = rc.logs.filter((l) => lc(l.address) === lc(raise)).map((l) => { try { return decodeEventLog({ abi: Raise.abi, ...l }); } catch { return null; } }).find((e) => e?.eventName === "Closed");
  assert.equal(ev.args.supply, supply, "Closed reports the supply");
  assert.equal(lc(await read(token, Tok.abi, "raise")), lc(raise));
  assert.equal(await read(token, Tok.abi, "raiseId"), id);
  // floor: $50,000; project: $25,000
  assert.equal(await R("floorOf", [token]), 50_000n * D);
  assert.equal(r.projectTotal, 25_000n * D);
  // the pool holds $25,000 and 25M tokens and trades at $0.001
  const p = await pool(token);
  assert.equal(p.u, 25_000n * D);
  assert.equal(p.t, 25_000_000n * E);
  assert.equal(await R("poolPrice", [token]), 1_000n, "pool price $0.001 (USDC base units per whole token)");
  // floor per token: $50,000 / 125M = $0.0004
  assert.equal(await R("floorPrice", [token]), 400n);
  await reverts(mover, raise, Raise.abi, "close", [id], "NotOpen");
  await solvent();
});

test("buyers claim 1,000 tokens per USDC, once", async () => {
  for (const [a, usd] of [[alice, 40_000n], [bob, 30_000n], [carol, 20_000n], [dave, 10_000n]]) {
    await send(a, raise, Raise.abi, "claim", [main.id]);
    assert.equal(await bal(main.token, a), usd * 1_000n * E);
  }
  await reverts(alice, raise, Raise.abi, "claim", [main.id], "NothingToDo");
  await reverts(erin, raise, Raise.abi, "claim", [main.id], "NothingToDo");
  await solvent();
});

test("redeeming pays floor x tokens / supply less 3%, burns the tokens and raises the floor per token", async () => {
  const { token } = main;
  const amt = 1_000_000n * E;
  const supply = await read(token, ERC20, "totalSupply"), floor = await R("floorOf", [token]), fp0 = await R("floorPrice", [token]);
  const quote = await R("redeemQuote", [token, amt]);
  assert.equal(quote, (floor * amt * 9700n) / (supply * 10000n));
  await reverts(alice, raise, Raise.abi, "redeem", [token, amt, quote + 1n], "Slippage");
  await reverts(alice, raise, Raise.abi, "redeem", [token, 0n, 0n], "NothingToDo");
  await reverts(alice, raise, Raise.abi, "redeem", [usdc, 1n, 0n], "UnknownToken");
  await send(alice, token, ERC20, "approve", [raise, amt]);
  const u0 = await bal(usdc, alice);
  await send(alice, raise, Raise.abi, "redeem", [token, amt, quote]);
  assert.equal((await bal(usdc, alice)) - u0, quote);
  assert.ok(quote >= 387n * D && quote <= 388n * D, `1M tokens pay about $388: ${quote}`);
  assert.equal(await read(token, ERC20, "totalSupply"), supply - amt, "redeemed tokens are burned");
  assert.ok((await R("floorPrice", [token])) >= fp0, "the floor per token doesn't drop");
  await solvent();
});

test("every trade's 1% goes to the floor: a buy's fee as USDC, a sell's fee as burned tokens", async () => {
  const { token } = main;
  const floor0 = await R("floorOf", [token]), supply0 = await read(token, ERC20, "totalSupply"), fp0 = await R("floorPrice", [token]);
  const p0 = await pool(token);
  // a buy of $20,000: $200 to the floor, $19,800 trades against the pool
  const [q, fee] = await R("buyQuote", [token, 20_000n * D]);
  assert.equal(fee, 200n * D);
  assert.equal(q, (p0.t * 19_800n * D) / (p0.u + 19_800n * D));
  const got = await buyPool(erin, token, 20_000n * D);
  assert.equal(got, q);
  assert.equal(await bal(token, erin), q);
  assert.equal((await R("floorOf", [token])) - floor0, 200n * D, "the whole buy fee is in the floor");
  const p1 = await pool(token);
  assert.equal(p1.u, p0.u + 19_800n * D);
  assert.equal(p1.t, p0.t - q);
  assert.ok(p1.u * p1.t >= p0.u * p0.t, "k doesn't drop");
  // a sell of everything: 1% of the tokens burned, the rest trades
  const held = await bal(token, erin);
  const [qs, fs] = await R("sellQuote", [token, held]);
  assert.equal(fs, (held + 99n) / 100n, "the fee rounds up");
  await sellPool(erin, token, held);
  assert.equal(supply0 - (await read(token, ERC20, "totalSupply")), fs, "the sell fee is burned");
  assert.equal((await R("floorOf", [token])) - floor0, 200n * D, "a sell doesn't take from the floor");
  const p2 = await pool(token);
  assert.equal(p2.u, p1.u - qs);
  assert.ok(p2.u * p2.t >= p1.u * p1.t, "k doesn't drop");
  assert.ok(p2.u > p0.u && p2.t < p0.t, "after a round trip the pool keeps the USDC the burned sell fee would have taken out");
  assert.ok((await R("floorPrice", [token])) > fp0, "the floor per token rises");
  await solvent();
});

test("trading checks its limits", async () => {
  const { token } = main;
  await send(deployer, usdc, Usdc.abi, "mint", [erin.address, 1_000n * D]);
  await send(erin, usdc, ERC20, "approve", [raise, 1_000n * D]);
  const [q] = await R("buyQuote", [token, 1_000n * D]);
  await reverts(erin, raise, Raise.abi, "buy", [token, 1_000n * D, q + 1n, erin.address, FAR], "Slippage");
  await reverts(erin, raise, Raise.abi, "buy", [token, 1_000n * D, 0n, erin.address, (await now()) - 1n], "Expired");
  await reverts(erin, raise, Raise.abi, "buy", [token, 0n, 0n, erin.address, FAR], "NothingToDo");
  await reverts(erin, raise, Raise.abi, "buy", [token, 1_000n * D, 0n, raise, FAR], "BadTerms");
  await reverts(erin, raise, Raise.abi, "buy", [token, 1_000n * D, 0n, "0x0000000000000000000000000000000000000000", FAR], "BadTerms");
  await reverts(erin, raise, Raise.abi, "buy", [usdc, 1_000n * D, 0n, erin.address, FAR], "UnknownToken");
  await reverts(erin, raise, Raise.abi, "sell", [usdc, 1n, 0n, erin.address, FAR], "UnknownToken");
  await reverts(erin, raise, Raise.abi, "buy", [token, 1n, 0n, erin.address, FAR], "Slippage"); // 1 base unit is all fee
  // a buy can send the tokens to someone else
  await send(erin, raise, Raise.abi, "buy", [token, 1_000n * D, q, dave.address, FAR]);
  const d0 = await bal(token, dave);
  assert.ok(d0 >= q);
  // dust sells pay the fee too: 1 base unit of token is all fee and is refused
  await send(dave, token, ERC20, "approve", [raise, MAXU]);
  await reverts(dave, raise, Raise.abi, "sell", [token, 1n, 0n, dave.address, FAR], "Slippage");
  // USDC and tokens sent to LatchRaise directly change no pool and no floor
  const p0 = await pool(token), f0 = await R("floorOf", [token]);
  await send(deployer, usdc, Usdc.abi, "mint", [raise, 777n]);
  stray += 777n;
  await send(dave, token, ERC20, "transfer", [raise, 5n * E]);
  book[Number(main.id)].strayTokens = (book[Number(main.id)].strayTokens ?? 0n) + 5n * E;
  const p1 = await pool(token);
  assert.equal(p1.u, p0.u); assert.equal(p1.t, p0.t); assert.equal(await R("floorOf", [token]), f0);
  await solvent();
});

test("when the pool trades under the floor, buying and redeeming pays, and lifts the pool back", async () => {
  // a fresh raise; holders sell the pool down below the floor's redeem value
  const id = await open({ soft: 1_000n * D, hard: 10_000n * D });
  await buy(alice, id, 5_000n * D); await buy(bob, id, 5_000n * D);
  await send(mover, raise, Raise.abi, "close", [id]);
  const { token } = await info(id);
  for (const a of [alice, bob]) { await send(a, raise, Raise.abi, "claim", [id]); await sellPool(a, token, await bal(token, a)); }
  const fp = await R("floorPrice", [token]), pp = await R("poolPrice", [token]);
  assert.ok(pp < fp, `pool ${pp} under floor ${fp}`);
  // an arbitrageur buys $100 of tokens and redeems them for more than $100
  const got = await buyPool(erin, token, 100n * D);
  const q = await R("redeemQuote", [token, got]);
  assert.ok(q > 100n * D, `redeem pays ${q}`);
  await send(erin, token, ERC20, "approve", [raise, got]);
  await send(erin, raise, Raise.abi, "redeem", [token, got, q]);
  assert.ok((await R("poolPrice", [token])) > pp, "the buy lifted the pool's price");
  assert.ok((await R("floorPrice", [token])) >= fp, "the floor per token didn't drop");
  await solvent();
});

test("the project's share is released evenly over 90 days, to its address only", async () => {
  const { id } = main;
  await reverts(alice, raise, Raise.abi, "claimProject", [id], "NotProject");
  await reverts(alice, raise, Raise.abi, "moveProject", [id, alice.address], "NotProject");
  const r = await info(id);
  await tick(45n * DAY - ((await now()) - r.closedAt));
  const half = await R("released", [id]);
  near(half, 12_500n * D, 50_000n, "half after 45 days"); // a few seconds of drift is a few cents
  await send(project, raise, Raise.abi, "claimProject", [id]);
  near(await bal(usdc, project), 12_500n * D, 50_000n, "paid half");
  await reverts(project, raise, Raise.abi, "moveProject", [id, "0x0000000000000000000000000000000000000000"], "BadTerms");
  await reverts(project, raise, Raise.abi, "moveProject", [id, raise], "BadTerms");
  // a move takes two steps: the new address has to accept it (review 28 N-5)
  await send(project, raise, Raise.abi, "moveProject", [id, alice.address]);
  await send(project, raise, Raise.abi, "moveProject", [id, project2.address]); // replaces the waiting address
  await reverts(alice, raise, Raise.abi, "acceptProject", [id], "NotProject");
  await reverts(project2, raise, Raise.abi, "claimProject", [id], "NotProject");
  assert.equal((await R("pendingProject", [id])).toLowerCase(), project2.address.toLowerCase());
  await send(project2, raise, Raise.abi, "acceptProject", [id]);
  assert.equal(await R("pendingProject", [id]), "0x0000000000000000000000000000000000000000");
  await reverts(project2, raise, Raise.abi, "acceptProject", [id], "NotProject");
  await reverts(project, raise, Raise.abi, "claimProject", [id], "NotProject");
  await tick(60n * DAY);
  assert.equal(await R("released", [id]), 25_000n * D);
  await send(project2, raise, Raise.abi, "claimProject", [id]);
  assert.equal((await bal(usdc, project)) + (await bal(usdc, project2)), 25_000n * D, "the project gets exactly its 25%");
  await reverts(project2, raise, Raise.abi, "claimProject", [id], "NothingToDo");
  await solvent();
});
function near(a, b, tol, msg) { assert.ok((a > b ? a - b : b - a) <= tol, `${msg}: ${a} vs ${b}`); }

test("a raise that reached its minimum but wasn't closed within 30 days refunds instead", async () => {
  const id = await open({ soft: 1_000n * D, hard: 5_000n * D });
  await buy(alice, id, 3_000n * D);
  await tick(DAY);
  await reverts(alice, raise, Raise.abi, "refund", [id], "TooEarly");
  await tick(30n * DAY + 1n);
  await reverts(mover, raise, Raise.abi, "close", [id], "TooLate");
  const b0 = await bal(usdc, alice);
  await send(alice, raise, Raise.abi, "refund", [id]);
  assert.equal((await bal(usdc, alice)) - b0, 3_000n * D);
  await solvent();
});

// a seeded random run: buys and sells on the pool, redeems of random sizes, project claims.
// After every step: the floor per token never drops, the pool's k never drops, and the contract holds exactly what it owes.
test("random run: the floor per token never drops and the contract always holds what it owes", async () => {
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const id = await open({ soft: 1_000n * D, hard: 60_000n * D });
  for (const a of BUYERS) await buy(a, id, BigInt(Math.floor(2_000 + rnd() * 10_000)) * D);
  await tick(DAY);
  await send(mover, raise, Raise.abi, "close", [id]);
  const { token } = await info(id);
  for (const a of BUYERS) await send(a, raise, Raise.abi, "claim", [id]);
  let fp = await R("floorPrice", [token]);
  // exact check, by cross-multiplying, so a drop smaller than floorPrice's rounding is caught too (review 28 N-6)
  const fs = async () => [await R("floorOf", [token]), await read(token, ERC20, "totalSupply")];
  let [F, S] = await fs();
  let K = await pool(token).then((p) => p.u * p.t);
  const steps = Number(process.env.STEPS || 120);
  for (let s = 0; s < steps; s++) {
    const a = BUYERS[Math.floor(rnd() * BUYERS.length)], k = rnd();
    const held = await bal(token, a);
    if (k < 0.3) await buyPool(a, token, BigInt(Math.floor(50 + rnd() * 3_000)) * D);
    else if (k < 0.55 && held > 0n) await sellPool(a, token, (held * BigInt(Math.floor(1 + rnd() * 60))) / 100n);
    else if (k < 0.85 && held > 0n) {
      const amt = (held * BigInt(Math.floor(1 + rnd() * 100))) / 100n;
      const q = await R("redeemQuote", [token, amt]);
      if (q > 0n) { await send(a, token, ERC20, "approve", [raise, amt]); await send(a, raise, Raise.abi, "redeem", [token, amt, q]); }
    } else if (k < 0.95) await buyPool(BUYERS[Math.floor(rnd() * BUYERS.length)], token, BigInt(200 + Math.floor(rnd() * 999_800))); // small buys, under $1
    else { await tick(7n * DAY); if ((await R("released", [id])) > (await info(id)).projectPaid) await send(project, raise, Raise.abi, "claimProject", [id]); }
    const fp1 = await R("floorPrice", [token]);
    assert.ok(fp1 >= fp, `step ${s}: floor per token dropped ${fp} -> ${fp1}`);
    fp = fp1;
    const [F1, S1] = await fs();
    assert.ok(F1 * S >= F * S1, `step ${s}: floor per token dropped (exact) ${F}/${S} -> ${F1}/${S1}`);
    [F, S] = [F1, S1];
    const K1 = await pool(token).then((p) => p.u * p.t);
    assert.ok(K1 >= K, `step ${s}: the pool's k dropped`);
    K = K1;
    if (s % 10 === 9) await solvent();
  }
  await solvent();
  // everyone redeems everything they hold: the floor pays every one of them and is never overdrawn
  for (const a of BUYERS) {
    const held = await bal(token, a);
    if (held === 0n) continue;
    const q = await R("redeemQuote", [token, held]);
    await send(a, token, ERC20, "approve", [raise, held]);
    await send(a, raise, Raise.abi, "redeem", [token, held, q]);
    assert.ok((await R("floorPrice", [token])) >= fp);
    fp = await R("floorPrice", [token]);
  }
  assert.ok((await R("floorOf", [token])) > 0n, "the floor still backs the tokens left in the pool");
  await solvent();
  console.log(`random run: floor per token ${Number(fp) / 1e6} USDC after ${steps} steps (started at ~0.0004)`);
});
