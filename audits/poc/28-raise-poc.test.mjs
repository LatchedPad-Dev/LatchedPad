// Review 28 PoCs (Latch Raise separate review). Setup copied from evm/test/raise.test.mjs: real Uniswap v3 (factory,
// position manager) and LatchRaise on a private hardhat chain that the test starts and stops itself.
// Copy into evm/test/ and run from evm/: PORT=<free port> node --test test/28-raise-poc.test.mjs
//   28-1  (L-1) the floor gets only what its own full-range position earns: a concentrated position in the same pool
//         takes most of the 1% fees, the factory owner can switch on the protocol fee, and anyone can open the same
//         pair on another fee tier.
//   28-2  (what holds) several raises side by side, both token orderings, one failed: donations to the future pool,
//         to the position (increaseLiquidity by a stranger), USDC and tokens sent straight to LatchRaise, a stranger's
//         NFT sent to it, dust redeems, redeems on either side of a collect. After every step the floor per token is
//         checked exactly (cross-multiplied, not through floorPrice's rounding) and the USDC held is checked against
//         every floor, every unpaid project share and every open or failed raise, plus the donations.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, BaseError, ContractFunctionRevertedError, parseAbi, getContractAddress, encodeDeployData, encodeAbiParameters, keccak256 } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";

const PORT = Number(process.env.PORT || 18728), RPC = `http://127.0.0.1:${PORT}`;
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const UNI = process.env.UNI || new URL("../node_modules/@uniswap", import.meta.url).pathname;
const U = (p) => JSON.parse(fs.readFileSync(`${UNI}/${p}`));
const Factory = U("v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json");
const PoolArt = U("v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json");
const NPM = U("v3-periphery/artifacts/contracts/NonfungiblePositionManager.sol/NonfungiblePositionManager.json");
const Raise = A("LatchRaise"), Tok = A("LatchRaiseToken"), Usdc = A("MockUSDC"), Weth = A("WHYPE9"), Trader = A("MockV3Trader");
const ERC20 = parseAbi(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)", "function totalSupply() view returns (uint256)"]);

const acct = () => privateKeyToAccount(generatePrivateKey());
const [deployer, project, alice, bob, carol, lp, trader, mover, stranger] = Array.from({ length: 9 }, acct);
const chain = { ...hardhat, id: 31337 };
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 600_000 }) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC, { timeout: 600_000 }) });
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC, { timeout: 600_000 }) });
const NOFEE = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
const D = 10n ** 6n, E = 10n ** 18n, DAY = 86400n, PER = 10n ** 15n, MAXU = 2n ** 255n;
let node, usdc, weth, factory, npm, trader_, raise;

async function send(a, address, abi, functionName, args = []) {
  const hash = await w(a).writeContract({ address, abi, functionName, args, gas: 12_000_000n, ...NOFEE });
  const r = await pub.waitForTransactionReceipt({ hash });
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
const lc = (x) => x.toLowerCase();
const info = async (id) => { const x = await R("raises", [id]); return { name: x[0], symbol: x[1], token: x[3], state: x[7], raised: x[11], projectTotal: x[12], projectPaid: x[13], positionId: x[14] }; };
const poolOf = (token, fee = 10000) => read(factory, Factory.abi, "getPool", [token, usdc, fee]);
const usd = (x) => `$${(Number(x) / 1e6).toFixed(2)}`;

const book = []; // raise id -> buyers
async function open(o) {
  await send(deployer, raise, Raise.abi, "create", [o.name ?? "Real Project", o.symbol ?? "REAL", o.soft, o.hard, 0n, 0n, DAY, project.address]);
  const id = await R("count");
  book[Number(id)] = { id, buyers: new Set() };
  return id;
}
async function buy(a, id, amt) {
  await send(deployer, usdc, Usdc.abi, "mint", [a.address, amt]);
  await send(a, usdc, ERC20, "approve", [raise, amt]);
  await send(a, raise, Raise.abi, "contribute", [id, amt]);
  book[Number(id)].buyers.add(a.address);
}
async function swap(a, token, usdcIn) { // buy tokens with usdcIn
  await send(deployer, usdc, Usdc.abi, "mint", [a.address, usdcIn]);
  await send(a, usdc, ERC20, "approve", [trader_, MAXU]);
  await send(a, trader_, Trader.abi, "trade", [await poolOf(token), lc(usdc) < lc(token), usdcIn]);
}
async function sell(a, token, tokIn) {
  await send(a, token, ERC20, "approve", [trader_, MAXU]);
  await send(a, trader_, Trader.abi, "trade", [await poolOf(token), lc(token) < lc(usdc), tokIn]);
}
const tokenAddr = (id, closer, salt, r, raised) => getContractAddress({
  opcode: "CREATE2", from: raise,
  salt: keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "address" }, { type: "bytes32" }], [id, closer, salt])),
  bytecode: encodeDeployData({ abi: Tok.abi, bytecode: Tok.bytecode, args: [r.name, r.symbol, raised * PER + ((raised * 2500n) / 10000n) * PER, id] }),
});
const poolAddr = (a, b, fee) => {
  const [t0, t1] = lc(a) < lc(b) ? [a, b] : [b, a];
  return getContractAddress({ opcode: "CREATE2", from: factory, salt: keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }], [t0, t1, fee])), bytecode: PoolArt.bytecode });
};

let donated = 0n; // USDC sent straight to LatchRaise: held, owed to nobody
async function owed() {
  let owe = 0n;
  for (const b of book) {
    if (!b) continue;
    const r = await info(b.id);
    if (r.state === 2) owe += (await R("floorOf", [r.token])) + r.projectTotal - r.projectPaid;
    else for (const who of b.buyers) owe += await R("contributed", [b.id, who]);
  }
  return owe;
}
async function solvent(msg) { assert.equal(await bal(usdc, raise), (await owed()) + donated, `holds exactly what it owes plus donations: ${msg}`); }
const fs0 = new Map(); // token -> [floor, supply], checked exactly: floor1 * supply0 >= floor0 * supply1
async function floorHolds(token, msg) {
  const f = await R("floorOf", [token]), s = await read(token, ERC20, "totalSupply");
  const p = fs0.get(token);
  if (p) assert.ok(f * p[1] >= p[0] * s, `floor per token dropped (${msg}): ${p[0]}/${p[1]} -> ${f}/${s}`);
  fs0.set(token, [f, s]);
}

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", env: { ...process.env, FORK_URL: "" }, detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  await tc.mine({ blocks: 1 });
  for (const a of [deployer, project, alice, bob, carol, lp, trader, mover, stranger]) await tc.setBalance({ address: a.address, value: parseEther("1000000") });
  usdc = await deploy(Usdc);
  weth = await deploy(Weth);
  factory = await deploy(Factory); // deployer owns the factory, as an outside address owns Elysium's
  npm = await deploy(NPM, [factory, weth, deployer.address]);
  trader_ = await deploy(Trader);
  raise = await deploy(Raise, [usdc, factory, npm]);
});
after(() => { try { process.kill(-node.pid); } catch {} });

// ── 28-1 ────────────────────────────────────────────────────────────────────────────────────────────────────────
test("28-1: a concentrated position in the same pool takes most of the trading fees the floor was meant to get", async () => {
  const id = await open({ soft: 10_000n * D, hard: 100_000n * D });
  await buy(alice, id, 60_000n * D);
  await buy(bob, id, 35_000n * D);
  await buy(lp, id, 5_000n * D); // the outside LP (it could be the project, paid in USDC) is also a buyer
  await send(mover, raise, Raise.abi, "close", [id, keccak256("0x2801")]);
  const { token } = await info(id);
  for (const a of [alice, bob, lp]) await send(a, raise, Raise.abi, "claim", [id]);
  const pool = await poolOf(token);
  const tokenFirst = lc(token) < lc(usdc);

  // a. the LP offers up to $2,500 and 2.5M tokens in a range from about 2% under the price to 4% over it (the
  //    floor's position: $25,000 and 25M tokens over the full range)
  const [, cur] = await read(pool, PoolArt.abi, "slot0");
  const base = Math.floor(Number(cur) / 200) * 200;
  const [lo, hi] = [base - 200, base + 400];
  await send(deployer, usdc, Usdc.abi, "mint", [lp.address, 2_500n * D]);
  await send(lp, usdc, ERC20, "approve", [npm, MAXU]);
  await send(lp, token, ERC20, "approve", [npm, MAXU]);
  const [t0, t1] = tokenFirst ? [token, usdc] : [usdc, token];
  const [d0, d1] = tokenFirst ? [2_500_000n * E, 2_500n * D] : [2_500n * D, 2_500_000n * E];
  await send(lp, npm, NPM.abi, "mint", [{ token0: t0, token1: t1, fee: 10000, tickLower: lo, tickUpper: hi, amount0Desired: d0, amount1Desired: d1, amount0Min: 0n, amount1Min: 0n, recipient: lp.address, deadline: 2n ** 40n }]);
  const lpId = await read(npm, NPM.abi, "tokenOfOwnerByIndex", [lp.address, 0n]);

  // b. ordinary trading inside that range: 10 buys of $300, each sold back
  const round = async (n) => {
    let usdcIn = 0n;
    for (let i = 0; i < n; i++) {
      const t0b = await bal(token, trader);
      await swap(trader, token, 300n * D);
      usdcIn += 300n * D;
      await sell(trader, token, (await bal(token, trader)) - t0b);
    }
    return usdcIn;
  };
  const usdcIn = await round(10);
  const f0 = await R("floorOf", [token]);
  await send(mover, raise, Raise.abi, "collect", [id]);
  const floorGot = (await R("floorOf", [token])) - f0;
  const u0 = await bal(usdc, lp);
  await send(lp, npm, NPM.abi, "collect", [{ tokenId: lpId, recipient: lp.address, amount0Max: 2n ** 128n - 1n, amount1Max: 2n ** 128n - 1n }]);
  const lpGot = (await bal(usdc, lp)) - u0;
  const paid = usdcIn / 100n; // the 1% fee on the USDC side of the trades
  console.log(`  28-1a: USDC fees paid ${usd(paid)}: the floor got ${usd(floorGot)}, the outside LP ${usd(lpGot)}`);
  assert.ok(floorGot * 4n < paid, "the floor got under a quarter of the USDC fees");
  assert.ok(lpGot * 2n > paid, "a position a tenth the size of the floor's took most of them");

  // c. the factory's owner can switch on the protocol fee for this pool (up to a quarter of each fee at 4)
  await send(deployer, pool, PoolArt.abi, "setFeeProtocol", [4, 4]);
  await round(5);
  const [p0, p1] = await read(pool, PoolArt.abi, "protocolFees");
  assert.ok((tokenFirst ? p1 : p0) > 0n, "the protocol fee now takes part of every trade's fee");
  console.log(`  28-1c: after setFeeProtocol(4,4), 5 more rounds put ${usd(tokenFirst ? p1 : p0)} of USDC fees in the factory owner's pocket`);

  // d. anyone can open the same pair on the 0.05% tier, where trades pay the floor nothing
  await send(stranger, factory, Factory.abi, "createPool", [token, usdc, 500]);
  assert.notEqual(await poolOf(token, 500), "0x0000000000000000000000000000000000000000");
  await floorHolds(token, "28-1");
});

// ── 28-2 ────────────────────────────────────────────────────────────────────────────────────────────────────────
test("28-2: side by side raises, donations, strangers and dust: accounting and the floor per token hold exactly", async () => {
  // three raises open together: A and B will close (one token first, one second), C misses its minimum
  const a = await open({ name: "Alpha", symbol: "ALP", soft: 1_000n * D, hard: 20_000n * D });
  const b = await open({ name: "Beta", symbol: "BET", soft: 1_000n * D, hard: 20_000n * D });
  const c = await open({ name: "Gamma", symbol: "GAM", soft: 50_000n * D, hard: 60_000n * D });
  // odd amounts in USDC base units, so the 50/25/25 split and the pool both round
  for (const [who, id, amt] of [[alice, a, 7_000n * D], [bob, a, 3_333_333_333n], [carol, b, 9_999n * D + 7n], [alice, b, 1_234_567n], [bob, c, 4_000n * D], [carol, c, 1n]]) await buy(who, id, amt);
  await solvent("three raises open");
  await tick(DAY);

  // pick salts so A's token sorts before USDC and B's after
  const pick = async (id, first) => {
    const r = await info(id);
    for (let i = 0; ; i++) {
      const s = keccak256(`0x${i.toString(16).padStart(8, "0")}`);
      const at = tokenAddr(id, mover.address, s, r, r.raised);
      if ((lc(at) < lc(usdc)) === first) return { s, at };
    }
  };
  const A1 = await pick(a, true), B1 = await pick(b, false);
  // donate USDC to A's future pool address before it exists, and send USDC and a stranger's NFT to LatchRaise
  const futurePool = poolAddr(A1.at, usdc, 10000);
  await send(deployer, usdc, Usdc.abi, "mint", [stranger.address, 10_000n * D]);
  await send(stranger, usdc, ERC20, "transfer", [futurePool, 1_000n * D]);
  await send(stranger, usdc, ERC20, "transfer", [raise, 777n]);
  donated += 777n;
  await solvent("after donations");

  await send(mover, raise, Raise.abi, "close", [a, A1.s]);
  await send(mover, raise, Raise.abi, "close", [b, B1.s]);
  const ta = (await info(a)).token, tb = (await info(b)).token;
  assert.equal(lc(ta), lc(A1.at));
  assert.equal(lc(await poolOf(ta)), lc(futurePool), "the pool landed where the donation went");
  assert.ok(lc(ta) < lc(usdc) && lc(tb) > lc(usdc));
  await solvent("A and B closed, C still open");
  await reverts(bob, raise, Raise.abi, "close", [c, keccak256("0x01")], "BelowMinimum");

  // C fails and refunds while A and B are live: only C's money moves
  await send(bob, raise, Raise.abi, "refund", [c]);
  await solvent("C refunded in part");
  for (const t of [ta, tb]) await floorHolds(t, "start");

  for (const [who, id] of [[alice, a], [bob, a], [carol, b], [alice, b]]) await send(who, raise, Raise.abi, "claim", [id]);
  await solvent("claims");

  // a stranger adds liquidity to A's position (the position manager lets anyone) and sends tokens to LatchRaise
  const posA = (await info(a)).positionId;
  await swap(stranger, ta, 500n * D);
  await send(stranger, usdc, ERC20, "approve", [npm, MAXU]);
  await send(stranger, ta, ERC20, "approve", [npm, MAXU]);
  await send(stranger, npm, NPM.abi, "increaseLiquidity", [{ tokenId: posA, amount0Desired: 100_000n * E, amount1Desired: 100n * D, amount0Min: 0n, amount1Min: 0n, deadline: 2n ** 40n }]);
  await send(stranger, ta, ERC20, "transfer", [raise, 1_000n * E]);
  await floorHolds(ta, "stranger's liquidity and tokens");
  await solvent("stranger's liquidity and tokens");

  // a stranger's own position NFT sent to LatchRaise is accepted (and stuck there); nothing else changes
  await send(stranger, npm, NPM.abi, "mint", [{ token0: ta, token1: usdc, fee: 10000, tickLower: -887200, tickUpper: 887200, amount0Desired: 10_000n * E, amount1Desired: 10n * D, amount0Min: 0n, amount1Min: 0n, recipient: stranger.address, deadline: 2n ** 40n }]);
  const sid = await read(npm, NPM.abi, "tokenOfOwnerByIndex", [stranger.address, 0n]);
  await send(stranger, npm, parseAbi(["function safeTransferFrom(address,address,uint256)"]), "safeTransferFrom", [stranger.address, raise, sid]);
  await solvent("stranger's NFT");

  // dust: 1 wei pays 0 and is refused; the smallest redeem that pays 1 base unit never pays more than its share
  await reverts(alice, raise, Raise.abi, "redeem", [ta, 1n, 0n], "Slippage");
  const fA = await R("floorOf", [ta]), sA = await read(ta, ERC20, "totalSupply");
  const dust = (sA * 10000n) / (fA * 9700n) + 1n;
  const q = await R("redeemQuote", [ta, dust]);
  assert.equal(q, 1n);
  assert.ok(q * sA <= fA * dust, "rounds against the redeemer");
  await send(alice, ta, ERC20, "approve", [raise, MAXU]);
  await send(alice, raise, Raise.abi, "redeem", [ta, dust, 1n]);
  await floorHolds(ta, "dust redeem");

  // trading on both pools, redeems before and after collects, on both tokens; B's floor never moves for A's actions
  let seed = 28;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  for (let s = 0; s < 60; s++) {
    const [t, id, who] = rnd() < 0.5 ? [ta, a, [alice, bob][s % 2]] : [tb, b, [carol, alice][s % 2]];
    const other = t === ta ? tb : ta, fOther = await R("floorOf", [other]);
    const k = rnd(), held = await bal(t, who);
    if (k < 0.3) await swap(who, t, BigInt(Math.floor(10 + rnd() * 2_000)) * D);
    else if (k < 0.5 && held > 0n) await sell(who, t, (held * BigInt(1 + Math.floor(rnd() * 50))) / 100n);
    else if (k < 0.8 && held > 0n) {
      const amt = (held * BigInt(1 + Math.floor(rnd() * 40))) / 100n, qq = await R("redeemQuote", [t, amt]);
      if (qq > 0n) { await send(who, t, ERC20, "approve", [raise, amt]); await send(who, raise, Raise.abi, "redeem", [t, amt, qq]); }
    } else if (k < 0.95) await send(mover, raise, Raise.abi, "collect", [id]);
    else { await tick(10n * DAY); if ((await R("released", [id])) > (await info(id)).projectPaid) await send(project, raise, Raise.abi, "claimProject", [id]); }
    assert.equal(await R("floorOf", [other]), fOther, `step ${s}: the other raise's floor didn't move`);
    await floorHolds(t, `step ${s}`);
    if (s % 6 === 5) await solvent(`step ${s}`);
  }
  // everyone leaves; the floors still back what is left in the pools; then the project is paid in full
  for (const [who, t] of [[alice, ta], [bob, ta], [carol, tb], [alice, tb]]) {
    const held = await bal(t, who);
    if (held === 0n) continue;
    const qq = await R("redeemQuote", [t, held]);
    await send(who, t, ERC20, "approve", [raise, held]);
    await send(who, raise, Raise.abi, "redeem", [t, held, qq]);
    await floorHolds(t, "exit");
  }
  await tick(90n * DAY);
  for (const id of [a, b]) if ((await R("released", [id])) > (await info(id)).projectPaid) await send(project, raise, Raise.abi, "claimProject", [id]);
  await send(carol, raise, Raise.abi, "refund", [c]);
  await solvent("the end");
  assert.ok((await R("floorOf", [ta])) > 0n && (await R("floorOf", [tb])) > 0n);
  console.log(`  28-2: floors left ${usd(await R("floorOf", [ta]))} (A) and ${usd(await R("floorOf", [tb]))} (B); LatchRaise holds exactly that plus 777 base units donated`);
});
