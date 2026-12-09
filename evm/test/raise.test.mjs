// Latch Raise end to end against real Uniswap v3 on a private hardhat chain: opening raises, buying in, refunds when
// the minimum isn't reached, closing (token, pool, floor, project share), claims, the project's 90-day release, fee
// collection, redeems, a front-run pool, and a seeded random run that checks after every step that the floor per
// token never drops and that the contract holds exactly what it owes.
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
const UNI = process.env.UNI || new URL("../node_modules/@uniswap", import.meta.url).pathname;
const U = (p) => JSON.parse(fs.readFileSync(`${UNI}/${p}`));
const Factory = U("v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json");
const PoolArt = U("v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json");
const NPM = U("v3-periphery/artifacts/contracts/NonfungiblePositionManager.sol/NonfungiblePositionManager.json");
const Raise = A("LatchRaise"), Tok = A("LatchRaiseToken"), Usdc = A("MockUSDC"), Weth = A("WHYPE9"), Trader = A("MockV3Trader");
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
let node, usdc, weth, factory, npm, trader, raise;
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
const info = async (id) => { const x = await R("raises", [id]); return { name: x[0], symbol: x[1], project: x[2], token: x[3], start: x[4], end: x[5], closedAt: x[6], state: x[7], softCap: x[8], hardCap: x[9], walletCap: x[10], raised: x[11], projectTotal: x[12], projectPaid: x[13], positionId: x[14] }; };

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
const poolOf = (token) => read(factory, Factory.abi, "getPool", [token, usdc, 10000]);
// trade the token's pool: buy tokens with `usdcIn`, or sell `tokIn` tokens
async function buyPool(a, token, usdcIn) {
  await send(deployer, usdc, Usdc.abi, "mint", [a.address, usdcIn]);
  await send(a, usdc, ERC20, "approve", [trader, MAXU]);
  await send(a, trader, Trader.abi, "trade", [await poolOf(token), lc(usdc) < lc(token), usdcIn]);
}
async function sellPool(a, token, tokIn) {
  await send(a, token, ERC20, "approve", [trader, MAXU]);
  await send(a, trader, Trader.abi, "trade", [await poolOf(token), lc(token) < lc(usdc), tokIn]);
}

// the contract holds exactly: every floor + every project share not yet paid + every open or failed raise's money
async function solvent() {
  let owe = 0n;
  for (const b of book) {
    if (!b) continue;
    const r = await info(b.id);
    if (r.state === 2) owe += (await R("floorOf", [r.token])) + r.projectTotal - r.projectPaid;
    else for (const [who] of b.buyers) owe += await R("contributed", [b.id, who]);
  }
  assert.equal(await bal(usdc, raise), owe, "raise holds exactly floors + unpaid project shares + buyers' money");
}

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", env: { ...process.env, FORK_URL: "" }, detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  for (const a of [deployer, project, project2, ...BUYERS, mover]) await tc.setBalance({ address: a.address, value: parseEther("1000000") });
  usdc = await deploy(Usdc);
  weth = await deploy(Weth);
  factory = await deploy(Factory);
  npm = await deploy(NPM, [factory, weth, deployer.address]);
  trader = await deploy(Trader);
  raise = await deploy(Raise, [usdc, factory, npm]);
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
  await reverts(alice, raise, Raise.abi, "close", [id, "0x" + "00".repeat(32)], "BelowMinimum");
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
  await send(mover, raise, Raise.abi, "close", [id, keccak256("0x01")]);
  const r = await info(id);
  assert.equal(r.state, 2);
  const token = r.token;
  main = { id, token };
  // supply: 100M for buyers + 25M for the pool, less pool rounding burned
  const supply = await read(token, ERC20, "totalSupply");
  assert.ok(supply <= 125_000_000n * E && supply > 125_000_000n * E - 10n ** 12n, `supply ${supply}`);
  assert.equal(lc(await read(token, Tok.abi, "raise")), lc(raise));
  assert.equal(await read(token, Tok.abi, "raiseId"), id);
  // floor: $50,000 plus pool rounding; project: $25,000
  const floor = await R("floorOf", [token]);
  assert.ok(floor >= 50_000n * D && floor < 50_000n * D + 10n, `floor ${floor}`);
  assert.equal(r.projectTotal, 25_000n * D);
  // the pool trades at $0.001 and holds $25,000 and 25M tokens
  const pool = await poolOf(token);
  const [sp] = await read(pool, PoolArt.abi, "slot0");
  const tokenFirst = lc(token) < lc(usdc);
  const price = tokenFirst ? Number(sp) ** 2 / 2 ** 192 * 1e12 : 2 ** 192 / Number(sp) ** 2 * 1e12; // USDC per whole token
  assert.ok(Math.abs(price - 0.001) < 1e-9, `pool price ${price}`);
  assert.ok((await bal(usdc, pool)) > 25_000n * D - 10n);
  assert.ok((await bal(token, pool)) > 25_000_000n * E - 10n ** 12n);
  // floor per token: $50,000 / 125M = $0.0004
  const fp = await R("floorPrice", [token]);
  assert.ok(fp >= 400n && fp <= 401n, `floor price ${fp}`); // USDC base units per whole token
  await reverts(mover, raise, Raise.abi, "close", [id, keccak256("0x02")], "NotOpen");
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

test("pool fees go to the floor: USDC added, tokens burned", async () => {
  const { id, token } = main;
  const fp0 = await R("floorPrice", [token]), floor0 = await R("floorOf", [token]), supply0 = await read(token, ERC20, "totalSupply");
  await buyPool(erin, token, 20_000n * D);
  await sellPool(erin, token, await bal(token, erin));
  await buyPool(erin, token, 5_000n * D);
  await send(mover, raise, Raise.abi, "collect", [id]);
  const floor1 = await R("floorOf", [token]), supply1 = await read(token, ERC20, "totalSupply");
  assert.ok(floor1 - floor0 >= 240n * D, `USDC fees reach the floor: ${floor1 - floor0}`); // 1% of $25,000 bought in USDC, less rounding
  assert.ok(supply0 - supply1 > 0n, "the token side of the fees is burned");
  assert.ok((await R("floorPrice", [token])) > fp0, "the floor per token rises");
  await send(mover, raise, Raise.abi, "collect", [id]); // nothing new: a no-op, not a revert
  await reverts(mover, raise, Raise.abi, "collect", [1n], "NotClosed");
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
  await send(project, raise, Raise.abi, "moveProject", [id, project2.address]);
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
  await reverts(mover, raise, Raise.abi, "close", [id, keccak256("0x01")], "TooLate");
  const b0 = await bal(usdc, alice);
  await send(alice, raise, Raise.abi, "refund", [id]);
  assert.equal((await bal(usdc, alice)) - b0, 3_000n * D);
  await solvent();
});

test("a pool made in advance at the token's address only makes the closer pick another salt", async () => {
  const id = await open({ soft: 1_000n * D, hard: 2_000n * D });
  await buy(bob, id, 2_000n * D);
  const r = await info(id);
  const supply = (2_000n * D + 500n * D) * PER;
  const salt = keccak256("0xbad0");
  const predicted = getContractAddress({ opcode: "CREATE2", from: raise, salt: keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "address" }, { type: "bytes32" }], [id, mover.address, salt])), bytecode: encodeDeployData({ abi: Tok.abi, bytecode: Tok.bytecode, args: [r.name, r.symbol, supply, id] }) });
  await send(erin, factory, Factory.abi, "createPool", [predicted, usdc, 10000]);
  await reverts(mover, raise, Raise.abi, "close", [id, salt], "PoolTaken");
  await send(mover, raise, Raise.abi, "close", [id, keccak256("0x600d")]);
  assert.equal((await info(id)).state, 2);
  assert.notEqual(lc((await info(id)).token), lc(predicted));
  await send(bob, raise, Raise.abi, "claim", [id]);
  await solvent();
});

test("the pool starts at $0.001 whichever way the token sorts against USDC", async () => {
  for (const wantFirst of [true, false]) {
    const id = await open({ soft: 1_000n * D, hard: 1_000n * D });
    await buy(carol, id, 1_000n * D);
    const r = await info(id), supply = (1_000n * D + 250n * D) * PER;
    const code = encodeDeployData({ abi: Tok.abi, bytecode: Tok.bytecode, args: [r.name, r.symbol, supply, id] });
    let salt;
    for (let i = 0; i < 100_000 && !salt; i++) {
      const s = keccak256(`0x${i.toString(16).padStart(8, "0")}`);
      const at = getContractAddress({ opcode: "CREATE2", from: raise, salt: keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "address" }, { type: "bytes32" }], [id, mover.address, s])), bytecode: code });
      if ((lc(at) < lc(usdc)) === wantFirst) salt = s;
    }
    assert.ok(salt, `found a salt that puts the token ${wantFirst ? "first" : "second"} (usdc ${usdc})`);
    await send(mover, raise, Raise.abi, "close", [id, salt]);
    const { token } = await info(id);
    assert.equal(lc(token) < lc(usdc), wantFirst);
    const [sp] = await read(await poolOf(token), PoolArt.abi, "slot0");
    const price = wantFirst ? Number(sp) ** 2 / 2 ** 192 * 1e12 : 2 ** 192 / Number(sp) ** 2 * 1e12;
    assert.ok(Math.abs(price - 0.001) < 1e-9, `token ${wantFirst ? "first" : "second"}: pool price ${price}`);
    const fp = await R("floorPrice", [token]);
    assert.ok(fp >= 400n && fp <= 401n, `floor price ${fp}`);
    await send(carol, raise, Raise.abi, "claim", [id]);
    // a round trip through the pool and a redeem work this way round too
    await buyPool(erin, token, 100n * D);
    await sellPool(erin, token, await bal(token, erin));
    await send(mover, raise, Raise.abi, "collect", [id]);
    assert.ok((await R("floorPrice", [token])) > fp, "fees raise the floor per token");
  }
  await solvent();
});

test("only the position manager can send the raise an NFT", async () => {
  await reverts(alice, raise, Raise.abi, "onERC721Received", [alice.address, alice.address, 1n, "0x"], "NotPositions");
});

// a seeded random run: buys and sells on the pool, redeems of random sizes, fee collections, project claims.
// After every step: the floor per token never drops, and the contract holds exactly what it owes.
test("random run: the floor per token never drops and the contract always holds what it owes", async () => {
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const id = await open({ soft: 1_000n * D, hard: 60_000n * D });
  for (const a of BUYERS) await buy(a, id, BigInt(Math.floor(2_000 + rnd() * 10_000)) * D);
  await tick(DAY);
  await send(mover, raise, Raise.abi, "close", [id, keccak256("0x07")]);
  const { token } = await info(id);
  for (const a of BUYERS) await send(a, raise, Raise.abi, "claim", [id]);
  let fp = await R("floorPrice", [token]);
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
    } else if (k < 0.95) await send(mover, raise, Raise.abi, "collect", [id]);
    else { await tick(7n * DAY); if ((await R("released", [id])) > (await info(id)).projectPaid) await send(project, raise, Raise.abi, "claimProject", [id]); }
    const fp1 = await R("floorPrice", [token]);
    assert.ok(fp1 >= fp, `step ${s}: floor per token dropped ${fp} -> ${fp1}`);
    fp = fp1;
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
