// Review 28b PoCs (recheck of Latch Raise with its own pool, commit 93f7f9c). LatchRaise on a private hardhat chain
// that the test starts and stops itself; Uniswap v3's factory only for 28b-3 (a pool made elsewhere).
// Copy into evm/test/ and run from evm/: PORT=<free port> node --test test/28b-raise-pool.test.mjs
//   28b-1  (what holds) the pool's edges: dust, the 1% rounding up, the recipient and deadline checks, unknown tokens,
//          and that splitting a trade never beats making it whole.
//   28b-2  (what holds) three raises side by side (one fails), with buys, sells, redeems, buying to redeem when the
//          pool is under the floor, a sandwich, and USDC and tokens sent straight to LatchRaise. After every step:
//          k never drops, the floor per token never drops (cross-multiplied), the other token's pool and floor don't
//          move, and LatchRaise holds exactly what it owes in USDC and in each token, plus what was sent to it.
//   28b-3  (note) the token's address is known before the close (CREATE from LatchRaise), so anyone can make and
//          price a Uniswap pool for it in advance. It doesn't touch LatchRaise.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, BaseError, ContractFunctionRevertedError, parseAbi, getContractAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";

const PORT = Number(process.env.PORT || 18729), RPC = `http://127.0.0.1:${PORT}`;
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const UNI = process.env.UNI || new URL("../node_modules/@uniswap", import.meta.url).pathname;
const U = (p) => JSON.parse(fs.readFileSync(`${UNI}/${p}`));
const Factory = U("v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json");
const PoolArt = U("v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json");
const Raise = A("LatchRaise"), Usdc = A("MockUSDC");
const ERC20 = parseAbi(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)", "function totalSupply() view returns (uint256)"]);

const acct = () => privateKeyToAccount(generatePrivateKey());
const [deployer, project, alice, bob, carol, dave, mover, stranger] = Array.from({ length: 8 }, acct);
const chain = { ...hardhat, id: 31337 };
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 600_000 }) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC, { timeout: 600_000 }) });
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC, { timeout: 600_000 }) });
const NOFEE = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
const D = 10n ** 6n, E = 10n ** 18n, DAY = 86400n, PER = 10n ** 15n, MAXU = 2n ** 255n, FAR = 2n ** 40n;
const ZERO = "0x0000000000000000000000000000000000000000";
let node, usdc, raise;

async function send(a, address, abi, functionName, args = []) {
  const r = await pub.waitForTransactionReceipt({ hash: await w(a).writeContract({ address, abi, functionName, args, gas: 12_000_000n, ...NOFEE }) });
  assert.equal(r.status, "success", `${functionName} reverted`);
  return r;
}
async function deploy(art, args = []) {
  return (await pub.waitForTransactionReceipt({ hash: await w(deployer).deployContract({ abi: art.abi, bytecode: art.bytecode, args, ...NOFEE }) })).contractAddress;
}
async function reverts(a, address, abi, functionName, args, name) {
  try { await pub.simulateContract({ account: a, address, abi, functionName, args }); }
  catch (e) {
    const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
    const got = r?.data?.errorName ?? r?.reason ?? String(e.shortMessage);
    if (name) assert.equal(got, name, functionName);
    return got;
  }
  assert.fail(`${functionName} should revert${name ? ` with ${name}` : ""}`);
}
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const R = (fn, args) => read(raise, Raise.abi, fn, args);
const bal = (t, who) => read(t, ERC20, "balanceOf", [who.address ?? who]);
const tick = async (s) => { await tc.increaseTime({ seconds: Number(s) }); await tc.mine({ blocks: 1 }); };
const info = async (id) => { const x = await R("raises", [id]); return { token: x[3], state: x[7], raised: x[11], projectTotal: x[12], projectPaid: x[13] }; };
const pool = async (t) => { const [u, k] = await R("poolOf", [t]); return { u, t: k }; };
const usd = (x) => `$${(Number(x) / 1e6).toFixed(2)}`;

const book = [];
async function open(o) {
  await send(deployer, raise, Raise.abi, "create", [o.name ?? "Real Project", o.symbol ?? "REAL", o.soft, o.hard, 0n, 0n, DAY, project.address]);
  const id = await R("count");
  book[Number(id)] = { id, buyers: new Set() };
  return id;
}
async function contribute(a, id, amt) {
  await send(deployer, usdc, Usdc.abi, "mint", [a.address, amt]);
  await send(a, usdc, ERC20, "approve", [raise, amt]);
  await send(a, raise, Raise.abi, "contribute", [id, amt]);
  book[Number(id)].buyers.add(a.address);
}
async function buy(a, t, usdcIn, slack = 0n) {
  await send(deployer, usdc, Usdc.abi, "mint", [a.address, usdcIn]);
  await send(a, usdc, ERC20, "approve", [raise, usdcIn]);
  const [q] = await R("buyQuote", [t, usdcIn]);
  const b0 = await bal(t, a);
  await send(a, raise, Raise.abi, "buy", [t, usdcIn, q - (q * slack) / 10000n, a.address, FAR]);
  return (await bal(t, a)) - b0;
}
async function sell(a, t, tokIn) {
  await send(a, t, ERC20, "approve", [raise, tokIn]);
  const [q] = await R("sellQuote", [t, tokIn]);
  const u0 = await bal(usdc, a);
  await send(a, raise, Raise.abi, "sell", [t, tokIn, q, a.address, FAR]);
  return (await bal(usdc, a)) - u0;
}
async function redeem(a, t, amt) {
  const q = await R("redeemQuote", [t, amt]);
  await send(a, t, ERC20, "approve", [raise, amt]);
  await send(a, raise, Raise.abi, "redeem", [t, amt, q]);
  return q;
}

let donatedUsdc = 0n;
const donatedTok = new Map();
async function solvent(msg) {
  let owe = 0n;
  for (const b of book) {
    if (!b) continue;
    const r = await info(b.id);
    if (r.state === 2) {
      const p = await pool(r.token);
      owe += (await R("floorOf", [r.token])) + p.u + r.projectTotal - r.projectPaid;
      let unclaimed = 0n;
      for (const who of b.buyers) unclaimed += (await R("contributed", [b.id, who])) * PER;
      assert.equal(await bal(r.token, raise), p.t + unclaimed + (donatedTok.get(r.token) ?? 0n), `tokens held exactly: ${msg}`);
    } else for (const who of b.buyers) owe += await R("contributed", [b.id, who]);
  }
  assert.equal(await bal(usdc, raise), owe + donatedUsdc, `USDC held exactly: ${msg}`);
}
const last = new Map(); // token -> { f, s, k }
async function holds(t, msg) {
  const f = await R("floorOf", [t]), s = await read(t, ERC20, "totalSupply"), p = await pool(t), k = p.u * p.t;
  const o = last.get(t);
  if (o) {
    assert.ok(f * o.s >= o.f * s, `floor per token dropped (${msg})`);
    assert.ok(k >= o.k, `k dropped (${msg})`);
  }
  last.set(t, { f, s, k });
}

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", env: { ...process.env, FORK_URL: "" }, detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  await tc.mine({ blocks: 1 });
  for (const a of [deployer, project, alice, bob, carol, dave, mover, stranger]) await tc.setBalance({ address: a.address, value: parseEther("1000000") });
  usdc = await deploy(Usdc);
  raise = await deploy(Raise, [usdc]);
});
after(() => { try { process.kill(-node.pid); } catch {} });

// ── 28b-1 ───────────────────────────────────────────────────────────────────────────────────────────────────────
let T1; // a closed $10k raise used by 28b-1
test("28b-1: dust, rounding up, recipients, deadlines and split trades", async () => {
  const id = await open({ soft: 1_000n * D, hard: 10_000n * D });
  await contribute(alice, id, 10_000n * D);
  await send(mover, raise, Raise.abi, "close", [id]);
  T1 = (await info(id)).token;
  await send(alice, raise, Raise.abi, "claim", [id]);
  const p0 = await pool(T1);
  assert.equal(p0.u, 2_500n * D);
  assert.equal(p0.t, 2_500_000n * E);
  assert.equal(await R("poolPrice", [T1]), 1_000n, "$0.001 exactly");

  // dust: 1 base unit is all fee and buys nothing; 2 pays half in fee; tiny sells get no USDC
  await send(deployer, usdc, Usdc.abi, "mint", [bob.address, 10n * D]);
  await send(bob, usdc, ERC20, "approve", [raise, MAXU]);
  assert.deepEqual(await R("buyQuote", [T1, 1n]), [0n, 1n]);
  await reverts(bob, raise, Raise.abi, "buy", [T1, 1n, 0n, bob.address, FAR], "Slippage");
  const [o2, f2] = await R("buyQuote", [T1, 2n]);
  assert.equal(f2, 1n);
  assert.ok(o2 > 0n && o2 * 1_000n <= 1n * PER * 1_000n, "2 base units buy about 1 base unit's worth");
  await send(alice, T1, ERC20, "approve", [raise, MAXU]);
  for (const x of [1n, 100n, 10n ** 14n]) await reverts(alice, raise, Raise.abi, "sell", [T1, x, 0n, alice.address, FAR], "Slippage");
  const [, sf] = await R("sellQuote", [T1, 101n]);
  assert.equal(sf, 2n, "the 1% on 101 rounds up to 2");

  // checks before anything moves
  await reverts(bob, raise, Raise.abi, "buy", [T1, 5n * D, 0n, ZERO, FAR], "BadTerms");
  await reverts(bob, raise, Raise.abi, "buy", [T1, 5n * D, 0n, raise, FAR], "BadTerms");
  await reverts(alice, raise, Raise.abi, "sell", [T1, E, 0n, raise, FAR], "BadTerms");
  await reverts(bob, raise, Raise.abi, "buy", [T1, 5n * D, 0n, bob.address, 1n], "Expired");
  await reverts(bob, raise, Raise.abi, "buy", [usdc, 5n * D, 0n, bob.address, FAR], "UnknownToken");
  await reverts(alice, raise, Raise.abi, "sell", [stranger.address, E, 0n, alice.address, FAR], "UnknownToken");
  await reverts(bob, raise, Raise.abi, "buy", [T1, 5n * D, MAXU, bob.address, FAR], "Slippage");
  await reverts(bob, raise, Raise.abi, "buy", [T1, 0n, 0n, bob.address, FAR], "NothingToDo");

  // ten buys of $100 never get more than one buy of $1,000; ten sells never get more than one sell
  const snap = await tc.snapshot();
  const whole = await buy(dave, T1, 1_000n * D);
  const wholeBack = await sell(dave, T1, whole);
  await tc.revert({ id: snap });
  let split = 0n;
  for (let i = 0; i < 10; i++) split += await buy(dave, T1, 100n * D);
  assert.ok(split <= whole, `split buys ${split} vs whole ${whole}`);
  let back = 0n;
  for (let i = 0; i < 10; i++) back += await sell(dave, T1, i < 9 ? split / 10n : split - (split / 10n) * 9n);
  assert.ok(back <= wholeBack && back < 1_000n * D, `a round trip loses: ${usd(back)} back for $1,000`);
  book[Number(id)].buyers.add(alice.address);
  await solvent("28b-1");
});

// ── 28b-2 ───────────────────────────────────────────────────────────────────────────────────────────────────────
test("28b-2: buys, sells, redeems, arbitrage and a sandwich across raises: k, floors and holdings stay exact", async () => {
  const a = await open({ name: "Alpha", symbol: "ALP", soft: 1_000n * D, hard: 40_000n * D });
  const b = await open({ name: "Beta", symbol: "BET", soft: 1_000n * D, hard: 40_000n * D });
  const c = await open({ name: "Gamma", symbol: "GAM", soft: 90_000n * D, hard: 99_000n * D });
  for (const [who, id, amt] of [[alice, a, 20_000n * D + 3n], [bob, a, 13_333_333_333n], [carol, b, 9_999n * D + 7n], [dave, b, 7_654_321n], [bob, c, 4_000n * D], [carol, c, 1n]]) await contribute(who, id, amt);
  await tick(DAY);
  await send(mover, raise, Raise.abi, "close", [a]);
  await send(mover, raise, Raise.abi, "close", [b]);
  await send(bob, raise, Raise.abi, "refund", [c]); // C fails while A and B trade
  const ta = (await info(a)).token, tb = (await info(b)).token;
  for (const [who, id] of [[alice, a], [bob, a], [carol, b]]) await send(who, raise, Raise.abi, "claim", [id]); // dave leaves his B claim unclaimed
  await solvent("closed and claimed");
  for (const t of [ta, tb, T1]) await holds(t, "start");

  // things sent straight to LatchRaise are kept, owed to nobody, and change nothing else
  await send(deployer, usdc, Usdc.abi, "mint", [stranger.address, 1_000n * D]);
  await send(stranger, usdc, ERC20, "transfer", [raise, 555n]);
  donatedUsdc += 555n;
  await send(alice, ta, ERC20, "transfer", [raise, 3n * E]);
  donatedTok.set(ta, 3n * E);
  await solvent("donations");

  // sellers push A's pool under the floor; buying from the pool to redeem then pays, and lifts both
  const fpA = async () => { const f = await R("floorOf", [ta]), s = await read(ta, ERC20, "totalSupply"); return (f * E * 97n) / (s * 100n); };
  while ((await R("poolPrice", [ta])) * 10n >= (await fpA()) * 8n) { await sell(alice, ta, 1_000_000n * E); await holds(ta, "dump"); }
  const spent = 50n * D, got = await buy(stranger, ta, spent);
  const paid = await redeem(stranger, ta, got);
  console.log(`  28b-2: with the pool under the floor, ${usd(spent)} bought ${Number(got / E)} tokens that redeemed for ${usd(paid)}`);
  assert.ok(paid > spent, "buying from the pool to redeem pays when the pool is under the floor");
  await holds(ta, "arbitrage");
  await solvent("arbitrage");

  // a sandwich around a buy with 3% slippage allowed: the victim still gets at least its minimum
  const before = await pool(tb);
  const frontrun = await buy(stranger, tb, 2_000n * D);
  const [vq] = await R("buyQuote", [tb, 2_000n * D]);
  await send(deployer, usdc, Usdc.abi, "mint", [dave.address, 2_000n * D]);
  await send(dave, usdc, ERC20, "approve", [raise, 2_000n * D]);
  await send(dave, raise, Raise.abi, "buy", [tb, 2_000n * D, vq, dave.address, FAR]);
  const back = await sell(stranger, tb, frontrun);
  console.log(`  28b-2: sandwich on B: $2,000 in, ${usd(back)} back (the 1% on each leg stays in the floor)`);
  await holds(tb, "sandwich");
  assert.ok((await pool(tb)).u > before.u, "the pool keeps USDC from the sandwich");

  // a seeded random run over A, B and T1
  let seed = 2828;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const toks = [[ta, a, [alice, bob]], [tb, b, [carol, dave]], [T1, 1n, [alice, dave]]];
  for (let s = 0; s < 90; s++) {
    const [t, id, whos] = toks[Math.floor(rnd() * 3)], who = whos[s % 2];
    const others = await Promise.all(toks.filter((x) => x[0] !== t).map(async ([o]) => [o, await R("floorOf", [o]), (await pool(o)).u]));
    const k = rnd(), held = await bal(t, who);
    if (k < 0.35) await buy(who, t, BigInt(Math.floor(1 + rnd() * 3_000)) * D + BigInt(Math.floor(rnd() * 1e6)));
    else if (k < 0.6 && held > 10n ** 16n) { const x = (held * BigInt(1 + Math.floor(rnd() * 60))) / 100n; const [q] = await R("sellQuote", [t, x]); if (q > 0n) await sell(who, t, x); }
    else if (k < 0.9 && held > 10n ** 16n) { const x = (held * BigInt(1 + Math.floor(rnd() * 50))) / 100n; if ((await R("redeemQuote", [t, x])) > 0n) await redeem(who, t, x); }
    else { await tick(15n * DAY); if ((await R("released", [id])) > (await info(id)).projectPaid) await send(project, raise, Raise.abi, "claimProject", [id]); }
    for (const [o, f, u] of others) { assert.equal(await R("floorOf", [o]), f, `step ${s}: another token's floor moved`); assert.equal((await pool(o)).u, u, `step ${s}: another pool moved`); }
    await holds(t, `step ${s}`);
    if (s % 9 === 8) await solvent(`step ${s}`);
  }
  // everyone leaves by redeem; dave claims late; the project is paid out; carol takes back her $0.000001
  await send(dave, raise, Raise.abi, "claim", [b]);
  for (const [who, t] of [[alice, ta], [bob, ta], [carol, tb], [dave, tb], [alice, T1], [dave, T1]]) {
    const held = await bal(t, who);
    if (held > 0n && (await R("redeemQuote", [t, held])) > 0n) { await redeem(who, t, held); await holds(t, "exit"); }
  }
  await tick(90n * DAY);
  for (const id of [1n, a, b]) if ((await R("released", [id])) > (await info(id)).projectPaid) await send(project, raise, Raise.abi, "claimProject", [id]);
  await send(carol, raise, Raise.abi, "refund", [c]);
  await solvent("the end");
  const left = await Promise.all([ta, tb, T1].map(async (t) => `${usd(await R("floorOf", [t]))} floor + ${usd((await pool(t)).u)} pool`));
  console.log(`  28b-2: left in LatchRaise: ${left.join("; ")}; plus 555 base units sent to it`);
});

// ── 28b-3 ───────────────────────────────────────────────────────────────────────────────────────────────────────
test("28b-3: the next token's address is known, so a Uniswap pool for it can be made and priced before the close", async () => {
  const factory = await deploy(Factory);
  const id = await open({ soft: 1_000n * D, hard: 1_000n * D });
  await contribute(alice, id, 1_000n * D);
  const nonce = BigInt(await pub.getTransactionCount({ address: raise })); // a contract's nonce counts the contracts it made
  const next = getContractAddress({ from: raise, nonce });
  await send(stranger, factory, Factory.abi, "createPool", [next, usdc, 3000]);
  const p = await read(factory, Factory.abi, "getPool", [next, usdc, 3000]);
  await send(stranger, p, PoolArt.abi, "initialize", [2n ** 96n]); // a price of 1 base unit for 1 base unit: $1e12 a token
  await send(mover, raise, Raise.abi, "close", [id]);
  assert.equal((await info(id)).token.toLowerCase(), next.toLowerCase(), "the token landed where predicted");
  assert.equal(await R("poolPrice", [next]), 1_000n, "LatchRaise's own pool is untouched: $0.001");
  console.log(`  28b-3: a Uniswap pool for the token existed before the token, priced by a stranger: ${p}`);
});
