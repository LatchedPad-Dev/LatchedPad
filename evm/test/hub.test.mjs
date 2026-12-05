// Latch Hub end to end against real Uniswap v3 on a private hardhat chain: connecting tokens, vault deposits and
// splits, buybacks, the Rising Floor, locks and boosted rewards, the lock marketplace, floor and lender loans,
// liquidation auctions, per-token lender pools and alliances, plus the attacks two reviews raised.
// Run: node --test test/hub.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, decodeEventLog, BaseError, ContractFunctionRevertedError, getContractAddress, parseAbi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";

const PORT = 18550, RPC = `http://127.0.0.1:${PORT}`;
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const UNI = process.env.UNI || new URL("../node_modules/@uniswap", import.meta.url).pathname;
const U = (p) => JSON.parse(fs.readFileSync(`${UNI}/${p}`));
const Factory = U("v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json");
const PoolArt = U("v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json");
const NPM = U("v3-periphery/artifacts/contracts/NonfungiblePositionManager.sol/NonfungiblePositionManager.json");
const Hub = A("LatchHub"), Locks = A("LatchLocks"), Lend = A("LatchLend"), All = A("LatchAlliances");
const Weth = A("WHYPE9"), Coin = A("MockCoin"), CCoin = A("MockCreatorCoin"), Trader = A("MockV3Trader");
const ERRS = [Hub, Locks, Lend, All].flatMap((x) => x.abi.filter((e) => e.type === "error"));
for (const x of [Hub, Locks, Lend, All]) x.abi = [...x.abi, ...ERRS.filter((e) => !x.abi.some((y) => y.type === "error" && y.name === e.name))];
const ERC20 = parseAbi(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)", "function totalSupply() view returns (uint256)"]);

const acct = () => privateKeyToAccount(generatePrivateKey());
const [deployer, creator, creator2, alice, bob, carol, dave, erin, frank, gina, keeper, lp, treasury] = Array.from({ length: 13 }, acct);
const chain = { ...hardhat, id: 31337 };
const pub = createPublicClient({ chain, transport: http(RPC) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC) });
const E = 10n ** 18n, M = 1_000_000n * E, DEAD = "0x000000000000000000000000000000000000dEaD", ZERO = "0x0000000000000000000000000000000000000000";
const DAY = 86400n, HOUR = 3600n;
let node, weth, factory, npm, trader, hub, locks, lend, all;
const coins = {}; // name -> { token, pool }
const gas = {};
const NOFEE = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };

async function send(a, address, abi, functionName, args = [], value) {
  const hash = await w(a).writeContract({ address, abi, functionName, args, value, gas: 8_000_000n, ...NOFEE });
  const r = await pub.waitForTransactionReceipt({ hash });
  assert.equal(r.status, "success", `${functionName} reverted`);
  gas[functionName] = r.gasUsed;
  return r;
}
async function deploy(art, args = []) {
  const r = await pub.waitForTransactionReceipt({ hash: await w(deployer).deployContract({ abi: art.abi, bytecode: art.bytecode, args, ...NOFEE }) });
  return r.contractAddress;
}
async function reverts(a, address, abi, functionName, args, value, name) {
  try { await pub.simulateContract({ account: a, address, abi, functionName, args, value }); }
  catch (e) {
    const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
    const got = r?.data?.errorName ?? r?.reason ?? String(e.shortMessage);
    if (name) assert.equal(got, name);
    return got;
  }
  assert.fail(`${functionName} should revert${name ? ` with ${name}` : ""}`);
}
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const H = (fn, args) => read(hub, Hub.abi, fn, args), LK = (fn, args) => read(locks, Locks.abi, fn, args), LN = (fn, args) => read(lend, Lend.abi, fn, args), AL = (fn, args) => read(all, All.abi, fn, args);
const bal = (t, who) => read(t, ERC20, "balanceOf", [who]);
const hype = (a) => pub.getBalance({ address: a.address ?? a });
const now = async () => (await pub.getBlock()).timestamp;
const tick = async (s) => { await tc.increaseTime({ seconds: Number(s) }); await tc.mine({ blocks: 1 }); };
const events = (r, abi, name) => r.logs.map((l) => { try { return decodeEventLog({ abi, ...l }); } catch { return null; } }).filter((x) => x?.eventName === name);
const near = (a, b, tol, msg) => assert.ok((a > b ? a - b : b - a) <= tol, `${msg}: ${a} vs ${b}`);
const isqrt = (n) => { if (n < 2n) return n; let x = n, y = (x + 1n) / 2n; while (y < x) { x = y; y = (x + n / x) / 2n; } return x; };
const coinOf = (t) => H("coin", [t]);
const lc = (x) => x.toLowerCase();

// a pool against WHYPE with full-range liquidity: `coinAmt` coins and `hypeAmt` HYPE
async function addPool(token, fee, coinAmt, hypeAmt) {
  const [t0, t1] = lc(token) < lc(weth) ? [token, weth] : [weth, token];
  const amt = (t) => (t === token ? coinAmt : hypeAmt);
  await send(deployer, factory, Factory.abi, "createPool", [t0, t1, fee]);
  const pool = await read(factory, Factory.abi, "getPool", [t0, t1, fee]);
  await send(deployer, pool, PoolArt.abi, "initialize", [isqrt((amt(t1) << 192n) / amt(t0))]);
  await send(lp, weth, Weth.abi, "deposit", [], hypeAmt);
  await send(lp, token, ERC20, "approve", [npm, 2n ** 255n]);
  await send(lp, weth, ERC20, "approve", [npm, 2n ** 255n]);
  const spacing = { 10000: 200, 3000: 60, 500: 10 }[fee];
  const lo = -Math.floor(887272 / spacing) * spacing;
  await send(lp, npm, NPM.abi, "mint", [{ token0: t0, token1: t1, fee, tickLower: lo, tickUpper: -lo, amount0Desired: amt(t0), amount1Desired: amt(t1), amount0Min: 0n, amount1Min: 0n, recipient: lp.address, deadline: (await now()) + 3600n }]);
  return pool;
}
// a coin with a 1% pool: 100M coins and 100 HYPE (1 HYPE = 1M coins)
async function makeCoin(name, art, args) {
  const token = await deploy(art, args);
  await send(deployer, token, art.abi, "mint", [lp.address, 1_000_000_000n * E]);
  for (const a of [alice, bob, carol, erin, gina, frank]) await send(deployer, token, art.abi, "mint", [a.address, 300_000_000n * E]);
  const pool = await addPool(token, 10000, 100n * M, 100n * E);
  coins[name] = { token, pool, art };
  return coins[name];
}
const poolOf = (t) => Object.values(coins).find((x) => x.token === t).pool;
const zeroForOneSell = (t) => lc(t) < lc(weth); // selling the coin into its pool
async function dump(who, t, amount) {
  await send(who, t, ERC20, "approve", [trader, 2n ** 255n]);
  await send(who, trader, Trader.abi, "trade", [poolOf(t), zeroForOneSell(t), amount]);
}
async function pump(who, t, hypeIn) {
  await send(who, weth, Weth.abi, "deposit", [], hypeIn);
  await send(who, weth, ERC20, "approve", [trader, 2n ** 255n]);
  await send(who, trader, Trader.abi, "trade", [poolOf(t), !zeroForOneSell(t), hypeIn]);
}
async function snaps(t, n = 6) { for (let i = 0; i < n; i++) { await tick(HOUR + 1n); await send(keeper, hub, Hub.abi, "poke", [t]); } }

// the Hub holds exactly its pots and floors; each lender pool exactly its cash; locks at least what it owes
async function solvent() {
  let owe = 0n, cash = 0n;
  for (const { token } of Object.values(coins)) {
    cash += (await LN("markets", [token]))[1];
    if (!(await H("isImported", [token]))) continue;
    const c = await coinOf(token);
    owe += c.buybackPot + c.floor;
  }
  assert.equal(await hype(hub), owe, "hub holds exactly buyback pots + floors");
  assert.equal(await hype(lend), cash, "lend holds exactly its pools' cash");
  let lockOwe = await LK("totalCredit");
  const n = await LK("nextId");
  for (let i = 1n; i < n; i++) lockOwe += await LK("earned", [i]);
  assert.ok((await hype(locks)) + 20n >= lockOwe, `locks holds what it owes (${await hype(locks)} vs ${lockOwe})`);
}

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", env: { ...process.env, FORK_URL: "" }, detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  for (const a of [deployer, creator, creator2, alice, bob, carol, dave, erin, frank, gina, keeper, lp]) await tc.setBalance({ address: a.address, value: parseEther("1000000") });
  weth = await deploy(Weth);
  factory = await deploy(Factory);
  npm = await deploy(NPM, [factory, weth, deployer.address]);
  trader = await deploy(Trader);
  await makeCoin("A", Coin, []); // no recorded creator
  await makeCoin("B", CCoin, [creator.address]);
  await makeCoin("C", CCoin, [creator2.address]);
  const n = await pub.getTransactionCount({ address: deployer.address });
  const at = (k) => getContractAddress({ from: deployer.address, nonce: BigInt(n + k) });
  hub = await deploy(Hub, [weth, factory, treasury.address /* no v4 locally */, ZERO, at(1), at(3)]);
  locks = await deploy(Locks, [hub, at(2), treasury.address]);
  lend = await deploy(Lend, [locks]);
  all = await deploy(All, [hub]);
  assert.equal(lc(locks), lc(at(1))); assert.equal(lc(lend), lc(at(2))); assert.equal(lc(all), lc(at(3)));
});
after(() => { try { process.kill(-node.pid); } catch { node?.kill(); } console.log("gas used:", Object.fromEntries(Object.entries(gas).map(([k, v]) => [k, Number(v)]))); });

test("connect: anyone can connect any token, once, with the factory's real pool; the steward is its recorded creator", async () => {
  const { token: a, pool: pa } = coins.A, { token: b, pool: pb } = coins.B;
  await reverts(keeper, hub, Hub.abi, "importV3", [a, pb], undefined, "BadPool");
  await reverts(keeper, hub, Hub.abi, "importV3", [a, keeper.address], undefined, "BadPool");
  await reverts(keeper, hub, Hub.abi, "importV4", [a, 3000, 60, keeper.address], undefined, "BadPool"); // unknown hook
  await reverts(keeper, hub, Hub.abi, "importV4", [a, 0x800000, 60, ZERO], undefined, "BadPool"); // dynamic fee, no hook
  await reverts(keeper, hub, Hub.abi, "deposit", [a, 10000, 0, 0, 0], E, "NotImported");
  const r = await send(keeper, hub, Hub.abi, "importV3", [a, pa]);
  assert.equal(events(r, Hub.abi, "Imported")[0].args.steward, ZERO);
  await reverts(keeper, hub, Hub.abi, "importV3", [a, pa], undefined, "AlreadyImported");
  await send(keeper, hub, Hub.abi, "importV3", [b, pb]); // a stranger connects B; B's creator stays its steward
  await send(creator2, hub, Hub.abi, "importV3", [coins.C.token, coins.C.pool]);
  assert.equal(await H("stewardOf", [b]), creator.address);
  assert.equal(await H("stewardOf", [coins.C.token]), creator2.address);
  assert.equal(await H("tokenCount"), 3n);
  near(await H("spotPrice", [a]), E / 1_000_000n, E / 1_000_000_000n, "spot ≈ 1e-6 HYPE per coin");
  assert.equal((await coinOf(a)).snaps, 1);
  near(await H("depthHype", [a]), 100n * E, E, "depth = the pool's HYPE");
});

test("moving a pool: the steward only, a week apart, to a deeper pool near the recent price; history carries on", async () => {
  const b = coins.B.token;
  const deeper = await addPool(b, 3000, 200n * M, 200n * E);
  const thin = await addPool(b, 500, 1n * M, 1n * E);
  await reverts(creator, hub, Hub.abi, "movePoolV3", [b, deeper], undefined, "TooSoon"); // within a week of connecting
  await snaps(b, 2);
  await tick(7n * DAY);
  await reverts(keeper, hub, Hub.abi, "movePoolV3", [b, deeper], undefined, "NotAllowed");
  await reverts(creator, hub, Hub.abi, "movePoolV3", [b, thin], undefined, "BadPool"); // not deeper
  const before = (await coinOf(b)).snaps;
  await send(creator, hub, Hub.abi, "movePoolV3", [b, deeper]);
  const c = await coinOf(b);
  assert.equal(lc(c.pool), lc(deeper)); assert.equal(c.snaps, before, "price history kept");
  await reverts(creator, hub, Hub.abi, "movePoolV3", [b, coins.B.pool], undefined, "TooSoon"); // once a week
  coins.B.pool = deeper;
});

test("deposits: rewards go to the floor while nothing is locked; the alliance share goes to buybacks while not allied", async () => {
  const a = coins.A.token;
  await reverts(creator, hub, Hub.abi, "deposit", [a, 5000, 5000, 1, 0], E, "BadSplit");
  await send(creator, hub, Hub.abi, "deposit", [a, 2000, 4000, 3000, 1000], 10n * E);
  const c = await coinOf(a);
  assert.equal(c.buybackPot, 5n * E);
  assert.equal(c.floor, 5n * E, "3 for the floor + 2 of rewards nobody could earn yet");
  assert.equal(await hype(locks), 0n);
  await solvent();
});

test("buybacks: need three hourly prices, run only near their median, ≤ ~1% move, burned, tip on what was spent", async () => {
  const a = coins.A.token;
  assert.equal((await H("buyQuote", [a]))[1], false, "one snapshot isn't enough");
  await snaps(a, 2);
  const [q, ready] = await H("buyQuote", [a]);
  assert.equal(q, (5n * E) / 4n); assert.ok(ready);
  // a pump of more than 1% above the median: no buy (a sandwich can't make the Hub overpay)
  const f0 = await bal(a, frank.address);
  await pump(frank, a, 3n * E);
  assert.equal((await H("buyQuote", [a]))[1], false, "out of band after a pump");
  await reverts(keeper, hub, Hub.abi, "buyback", [a], undefined, "TooSoon");
  await dump(frank, a, (await bal(a, frank.address)) - f0); // frank sells back what he bought
  assert.ok((await H("buyQuote", [a]))[1], "back in band");
  const p0 = await H("spotPrice", [a]), d0 = await bal(a, DEAD), k0 = await hype(keeper);
  const r = await send(keeper, hub, Hub.abi, "buyback", [a]);
  const ev = events(r, Hub.abi, "BoughtBack")[0].args;
  assert.equal(ev.tip, (ev.hypeSpent * 50n) / 10000n, "tip is 0.5% of what was spent");
  assert.equal((await hype(keeper)) - k0, ev.tip);
  assert.ok(ev.tokensBought > 0n && ev.tokensBurned === ev.tokensBought);
  assert.equal((await bal(a, DEAD)) - d0, ev.tokensBought);
  const p1 = await H("spotPrice", [a]);
  assert.ok(p1 > p0 && p1 <= (p0 * 10101n) / 10000n, `price moved within ~1% (${p0} → ${p1})`);
  assert.equal((await coinOf(a)).buybackPot, 5n * E - ev.tip - ev.hypeSpent, "unspent stays in the pot");
  await reverts(keeper, hub, Hub.abi, "buyback", [a], undefined, "TooSoon");
  await solvent();
});

test("snapshots rise at most 10% each; slow price = min(snapshots, now); liquidation price = median, no 'now'", async () => {
  const a = coins.A.token;
  await snaps(a, 3);
  const before = await coinOf(a);
  const last = before.prices[(before.snapIdx + 5) % 6];
  const f0 = await bal(a, frank.address);
  await pump(frank, a, 50n * E); // a big pump just before a snapshot
  await tick(HOUR + 1n);
  await send(keeper, hub, Hub.abi, "poke", [a]);
  const c = await coinOf(a);
  assert.equal(c.prices[(c.snapIdx + 5) % 6], last + last / 10n + 1n, "the snapshot was capped at +10%");
  const sorted = [...c.prices].sort((x, y) => (x < y ? -1 : 1));
  assert.equal(await H("liqPrice", [a]), sorted[2], "lower median");
  const spot = await H("spotPrice", [a]);
  assert.equal(await H("slowPrice", [a]), spot < sorted[0] ? spot : sorted[0]);
  await dump(frank, a, (await bal(a, frank.address)) - f0);
  // and a dump recorded in a snapshot can only pull it down 10%
  await dump(frank, a, 100n * M);
  await tick(HOUR + 1n);
  await send(keeper, hub, Hub.abi, "poke", [a]);
  const d = await coinOf(a);
  const prev = d.prices[(d.snapIdx + 4) % 6];
  assert.equal(d.prices[(d.snapIdx + 5) % 6], prev - prev / 10n, "the snapshot was held to -10%");
  await pump(frank, a, (100n * E * 2n) / 3n); // roughly undo the dump
  await snaps(a, 6);
});

test("Rising Floor: redeem pays floor × amount ÷ supply, burns the coins, floor per coin never falls", async () => {
  const a = coins.A.token;
  const fp0 = await H("floorPrice", [a]);
  const supply = await H("floorSupply", [a]), floor = (await coinOf(a)).floor;
  assert.equal(fp0, (floor * E) / supply);
  const amt = 10n * M;
  await send(alice, a, ERC20, "approve", [hub, amt]);
  const h0 = await hype(alice), d0 = await bal(a, DEAD);
  const r = await send(alice, hub, Hub.abi, "redeem", [a, amt, 1n]);
  const out = events(r, Hub.abi, "Redeemed")[0].args.hype;
  assert.equal(out, (floor * amt) / supply);
  assert.equal((await hype(alice)) - h0, out);
  assert.equal((await bal(a, DEAD)) - d0, amt);
  assert.ok((await H("floorPrice", [a])) >= fp0, "floor per coin didn't fall");
  await send(alice, a, ERC20, "approve", [hub, amt]);
  await reverts(alice, hub, Hub.abi, "redeem", [a, amt, out * 2n], undefined, "Slippage");
  await send(creator, hub, Hub.abi, "deposit", [a, 0, 0, 10000, 0], 2n * E);
  assert.ok((await H("floorPrice", [a])) > fp0, "deposits raise it");
  await solvent();
});

test("Rising Floor closes if the token's supply grows after connecting (no mint-and-redeem)", async () => {
  const c = coins.C.token;
  await send(creator2, hub, Hub.abi, "deposit", [c, 0, 0, 10000, 0], E);
  assert.ok((await H("floorPrice", [c])) > 0n);
  await send(deployer, c, CCoin.abi, "mint", [creator2.address, 1_000_000_000n * E]);
  assert.equal(await H("floorPrice", [c]), 0n);
  await send(creator2, c, ERC20, "approve", [hub, M]);
  await reverts(creator2, hub, Hub.abi, "redeem", [c, M, 0n], undefined, "SupplyGrew");
  assert.ok((await H("floorPrice", [c])) === 0n);
  const pot0 = (await coinOf(c)).buybackPot, fl0 = (await coinOf(c)).floor;
  await send(creator2, hub, Hub.abi, "deposit", [c, 0, 0, 10000, 0], E);
  assert.equal((await coinOf(c)).buybackPot - pot0, E, "floor money goes to buybacks while the floor is closed");
  assert.equal((await coinOf(c)).floor, fl0);
});

let L1, L2; // alice 7 days, bob a year
test("locks: 7 days to a year, 1x to 2x weight, rewards shared by weight", async () => {
  const a = coins.A.token;
  await send(alice, a, ERC20, "approve", [locks, 2n ** 255n]);
  await send(bob, a, ERC20, "approve", [locks, 2n ** 255n]);
  await reverts(alice, locks, Locks.abi, "lock", [a, 1000n * E, 6n * DAY], undefined, "BadDuration");
  await reverts(alice, locks, Locks.abi, "lock", [a, 1000n * E, 366n * DAY], undefined, "BadDuration");
  await reverts(alice, locks, Locks.abi, "lock", [coins.A.pool, 1000n * E, 7n * DAY], undefined, "NotImported");
  await reverts(alice, locks, Locks.abi, "lock", [a, 1000n * E, 7n * DAY], undefined, "BadAmount"); // under 0.01% of supply
  let r = await send(alice, locks, Locks.abi, "lock", [a, 100n * M, 7n * DAY]);
  L1 = events(r, Locks.abi, "Locked")[0].args.id;
  r = await send(bob, locks, Locks.abi, "lock", [a, 100n * M, 365n * DAY]);
  L2 = events(r, Locks.abi, "Locked")[0].args.id;
  assert.equal((await LK("lockInfo", [L1])).weight, 100n * M);
  assert.equal((await LK("lockInfo", [L2])).weight, 200n * M);
  assert.equal(await LK("ownerOf", [L2]), bob.address);
  await send(carol, locks, Locks.abi, "notifyReward", [a], 3n * E);
  near(await LK("earned", [L1]), E, 10n, "alice: 1");
  near(await LK("earned", [L2]), 2n * E, 10n, "bob: 2 (double weight)");
  await send(creator, hub, Hub.abi, "deposit", [a, 10000, 0, 0, 0], 3n * E); // the Hub's rewards share
  near(await LK("earned", [L1]), 2n * E, 10n, "alice: 1 + 1");
  await reverts(bob, locks, Locks.abi, "claim", [L1, bob.address], undefined, "NotOwner");
  const h0 = await hype(alice);
  await send(alice, locks, Locks.abi, "claim", [L1, alice.address]);
  near((await hype(alice)) - h0, 2n * E, 10n, "claimed");
  await reverts(alice, locks, Locks.abi, "withdraw", [L1, alice.address], undefined, "StillLocked");
  assert.match(await LK("tokenURI", [L1]), /Latch Lock #1/);
  await solvent();
});

test("marketplace: fixed and falling prices, 1% fee split, listing cancelled by a move, a claim or a borrow", async () => {
  const a = coins.A.token;
  await send(alice, locks, Locks.abi, "list", [L1, E, 0n, 0n]);
  assert.equal(await LK("listPrice", [L1]), E);
  await reverts(carol, locks, Locks.abi, "buy", [L1, E], E - 1n, "BadAmount");
  await reverts(carol, locks, Locks.abi, "buy", [L1, E - 1n], E, "BadAmount"); // over the buyer's max price
  const s0 = await hype(alice), t0 = await hype(treasury), c0 = await hype(carol), pot0 = (await LK("pools", [a]))[3];
  await send(carol, locks, Locks.abi, "buy", [L1, E], (3n * E) / 2n);
  assert.equal(await LK("ownerOf", [L1]), carol.address);
  assert.equal((await hype(alice)) - s0, (E * 99n) / 100n, "seller gets 99%");
  assert.equal((await hype(treasury)) - t0, E / 200n, "treasury 0.5%");
  assert.equal((await LK("pools", [a]))[3] - pot0, E / 200n, "lockers 0.5%");
  assert.equal(c0 - (await hype(carol)), E, "buyer refunded the extra");
  await send(carol, locks, Locks.abi, "list", [L1, 2n * E, E, 1000n]);
  await tick(500n);
  near(await LK("listPrice", [L1]), (3n * E) / 2n, E / 100n, "halfway down");
  await send(carol, locks, Locks.abi, "transferFrom", [carol.address, alice.address, L1]);
  assert.equal(await LK("listPrice", [L1]), 0n, "moving the NFT cancels the listing");
  await send(alice, locks, Locks.abi, "list", [L1, E, E, 0n]);
  await send(alice, locks, Locks.abi, "claim", [L1, alice.address]);
  assert.equal(await LK("listPrice", [L1]), 0n, "claiming cancels the listing");
  await solvent();
});

test("lender pools are per token: lenders choose whose borrowers they fund", async () => {
  const a = coins.A.token;
  await send(dave, lend, Lend.abi, "deposit", [a], 100n * E);
  near(await LN("balanceOf", [a, dave.address]), 100n * E, 1000n, "dave's balance in A's pool");
  assert.equal(await LN("available", [coins.B.token]), 0n, "B's pool is empty: B's positions can't borrow from lenders");
  assert.equal(await LN("rateBps", [a]), 500n, "idle rate 5%");
});

test("loans: half the floor value from the floor (0.5% fee raises it); lenders up to 30% above it, ≤ 10% of pool depth", async () => {
  const a = coins.A.token;
  await snaps(a, 6);
  const [mf, ml] = await LK("maxBorrow", [L2]);
  const fpt = await H("floorPrice", [a]), slow = await H("slowPrice", [a]);
  near(mf, (100n * M * fpt) / E / 2n, 10n, "floor cap");
  const want = ((100n * M * (slow - fpt)) / E * 3000n) / 10000n, depthCap = (await H("depthHype", [a])) / 10n;
  near(ml, want < depthCap ? want : depthCap, 10n, "lender cap: 30% above the floor, within 10% of the pool's HYPE");
  assert.ok(mf > 0n && ml > 0n);
  await reverts(alice, locks, Locks.abi, "borrow", [L2, mf, 0n], undefined, "NotOwner");
  await reverts(bob, locks, Locks.abi, "borrow", [L2, mf + 1n, 0n], undefined, "TooMuch");
  await send(bob, locks, Locks.abi, "list", [L2, 100n * E, 100n * E, 0n]);
  const h0 = await hype(bob), fp0 = await H("floorPrice", [a]);
  const take = (ml * 999n) / 1000n;
  await send(bob, locks, Locks.abi, "borrow", [L2, mf, take]);
  assert.equal(await LK("listPrice", [L2]), 0n, "borrowing cancels the listing");
  near((await hype(bob)) - h0, mf - (mf * 50n) / 10000n + take, 2n, "bob got both loans minus the floor fee");
  assert.ok((await H("floorPrice", [a])) >= fp0, "floor per coin didn't fall");
  assert.equal((await coinOf(a)).floorLent, mf);
  const [dl, df] = await LK("debts", [L2]);
  near(dl, take, 2n, "lender debt"); assert.equal(df, mf);
  await reverts(bob, locks, Locks.abi, "borrow", [L2, mf / 10n, 0n], undefined, "TooMuch");
  await tick(30n * DAY);
  assert.ok((await LK("debts", [L2]))[0] > dl, "interest accrues");
  assert.ok((await LN("balanceOf", [a, dave.address])) > 100n * E, "lenders earn it");
  await solvent();
});

test("rewards repay loans automatically, lenders first; repay() covers the rest and refunds", async () => {
  const a = coins.A.token;
  const [dl] = await LK("debts", [L2]);
  await send(keeper, locks, Locks.abi, "expire", [L1]);
  const had = await LK("earned", [L2]);
  await send(carol, locks, Locks.abi, "notifyReward", [a], dl / 2n);
  await send(keeper, locks, Locks.abi, "sweep", [L2]);
  const [dl2, df2] = await LK("debts", [L2]);
  near(dl2, dl - dl / 2n - had, dl / 1000n + 10n, "rewards repaid the lender debt");
  assert.equal(await LK("earned", [L2]), 0n);
  const h0 = await hype(gina);
  await send(gina, locks, Locks.abi, "repay", [L2], dl2 + df2 + 10n * E);
  const [dl3, df3] = await LK("debts", [L2]);
  assert.equal(dl3, 0n); assert.equal(df3, 0n);
  near(h0 - (await hype(gina)), dl2 + df2, dl2 / 1000n + 10n, "gina paid the debt, the rest refunded");
  assert.equal((await coinOf(a)).floorLent, 0n);
  await solvent();
});

test("floor loans are settled with the locked coins when the lock ends; floor per coin doesn't fall", async () => {
  const a = coins.A.token;
  const [mf] = await LK("maxBorrow", [L2]);
  await send(bob, locks, Locks.abi, "borrow", [L2, mf, 0n]);
  const end = (await LK("lockInfo", [L2])).end;
  await tick(end - (await now()) + HOUR);
  await reverts(carol, locks, Locks.abi, "settleFloor", [L2], undefined, "NotOwner");
  const fp0 = await H("floorPrice", [a]), d0 = await bal(a, DEAD), amt0 = (await LK("lockInfo", [L2])).amount;
  const b0 = await bal(a, bob.address);
  await send(bob, locks, Locks.abi, "withdraw", [L2, bob.address]);
  const burned = (await bal(a, DEAD)) - d0;
  near(burned, (mf * E) / fp0, burned / 1000n + 1n, "just enough coins redeemed into the floor");
  assert.equal((await bal(a, bob.address)) - b0, amt0 - burned);
  assert.ok((await H("floorPrice", [a])) >= fp0);
  assert.equal((await coinOf(a)).floorLent, 0n);
  await reverts(bob, locks, Locks.abi, "ownerOf", [L2], undefined, "ERC721NonexistentToken");
  await solvent();
});

test("a one-transaction dump can't liquidate; a price fall that lasts three hours can, and the auction starts high", async () => {
  const a = coins.A.token;
  await snaps(a, 6);
  await send(gina, a, ERC20, "approve", [locks, 2n ** 255n]);
  const r = await send(gina, locks, Locks.abi, "lock", [a, 100n * M, 200n * DAY]);
  const id = events(r, Locks.abi, "Locked")[0].args.id;
  const [, ml] = await LK("maxBorrow", [id]);
  await send(gina, locks, Locks.abi, "borrow", [id, 0n, (ml * 999n) / 1000n]);
  assert.equal(await LK("liquidatable", [id]), false);
  await dump(frank, a, 150n * M);
  assert.equal(await LK("liquidatable", [id]), false, "the price right now doesn't count");
  await reverts(keeper, locks, Locks.abi, "liquidate", [id], undefined, "Healthy");
  await snaps(a, 1);
  assert.equal(await LK("liquidatable", [id]), false, "one snapshot of the fall doesn't either");
  // the fall holds: the median follows it at most 10% an hour, until the loan passes half the value above the floor
  for (let i = 0; i < 40 && !(await LK("liquidatable", [id])); i++) await snaps(a, 1);
  assert.equal(await LK("liquidatable", [id]), true);
  await send(gina, locks, Locks.abi, "transferFrom", [gina.address, erin.address, id]); // still movable before the auction
  await send(erin, locks, Locks.abi, "transferFrom", [erin.address, gina.address, id]);
  await send(keeper, locks, Locks.abi, "liquidate", [id]);
  await reverts(gina, locks, Locks.abi, "transferFrom", [gina.address, frank.address, id], undefined, "InAuction");
  await reverts(gina, locks, Locks.abi, "borrow", [id, 1n, 0n], undefined, "InAuction");
  const au = await LK("auctions", [id]);
  const high = ((await H("highPrice", [a])) * 100n * M) / E;
  const [owe] = await LK("debts", [id]);
  const vb = (await LK("lockInfo", [id])).valueAtBorrow;
  const startWant = [high, owe * 2n, vb].reduce((m, x) => (x > m ? x : m));
  near(au[2], startWant, startWant / 1000n + 1n, "starts at the highest of: recent value, twice the debt, its value when it borrowed");
  const p0 = await LK("auctionPrice", [id]);
  await tick(12n * HOUR);
  near(await LK("auctionPrice", [id]), au[3] + (au[2] - au[3]) / 2n, (au[2] - au[3]) / 500n + 1n, "half way down after 12 hours");
  const rr = await send(frank, locks, Locks.abi, "buyAuction", [id], p0);
  const ev = events(rr, Locks.abi, "Liquidated")[0].args;
  assert.equal(await LK("ownerOf", [id]), frank.address);
  assert.equal((await LK("debts", [id]))[0], 0n, "lender debt cleared");
  assert.ok(ev.toLender > 0n);
  await pump(frank, a, 60n * E); // the market recovers
  await solvent();
});

test("liquidation: a lender loan still owed a week after the lock ends; repaying cancels the auction", async () => {
  const a = coins.A.token;
  await snaps(a, 6);
  await send(erin, a, ERC20, "approve", [locks, 2n ** 255n]);
  const r = await send(erin, locks, Locks.abi, "lock", [a, 50n * M, 7n * DAY]);
  const id = events(r, Locks.abi, "Locked")[0].args.id;
  const [, ml] = await LK("maxBorrow", [id]);
  assert.ok(ml > 0n);
  await send(erin, locks, Locks.abi, "borrow", [id, 0n, ml / 2n]);
  await tick(14n * DAY + HOUR);
  assert.equal(await LK("liquidatable", [id]), true);
  await reverts(erin, locks, Locks.abi, "withdraw", [id, erin.address], undefined, "TooMuch");
  await send(keeper, locks, Locks.abi, "liquidate", [id]);
  const [owe] = await LK("debts", [id]);
  await send(erin, locks, Locks.abi, "repay", [id], owe + E);
  assert.equal((await LK("auctions", [id]))[1], 0n, "auction over once repaid");
  await send(erin, locks, Locks.abi, "withdraw", [id, erin.address]);
  await solvent();
});

test("lender withdrawals: lenders take their HYPE back with interest", async () => {
  const a = coins.A.token;
  const shares = await LN("sharesOf", [a, dave.address]);
  const h0 = await hype(dave);
  const cash = (await LN("markets", [a]))[1];
  await send(dave, lend, Lend.abi, "withdraw", [a, shares / 2n, 0n, dave.address]);
  const got = (await hype(dave)) - h0;
  assert.ok(got > 0n && got <= cash);
  await solvent();
});

test("alliances: stewards propose and sign; the shared treasury buys back every member hourly; leaving takes your share", async () => {
  const b = coins.B.token, c = coins.C.token, a = coins.A.token;
  await snaps(b, 3); await snaps(c, 3);
  await reverts(bob, all, All.abi, "propose", [[b, c], 5000], undefined, "NotSteward");
  await reverts(creator, all, All.abi, "propose", [[b, b], 5000], undefined, "BadMembers");
  const r = await send(creator, all, All.abi, "propose", [[b, c], 5000]);
  const id = events(r, All.abi, "Proposed")[0].args.id;
  await reverts(creator, all, All.abi, "sign", [id, c], undefined, "NotSteward");
  await send(creator2, all, All.abi, "sign", [id, c]);
  assert.equal(await AL("activeOf", [b]), id);
  await send(creator, hub, Hub.abi, "deposit", [b, 0, 0, 0, 10000], 3n * E);
  await send(creator2, hub, Hub.abi, "deposit", [c, 0, 0, 0, 10000], E);
  assert.equal((await AL("alliance", [id])).treasury, 4n * E);
  const [q, ready] = await AL("runQuote", [id]);
  assert.equal(q, E); assert.ok(ready);
  // C is pumped out of its band: it sits this hour out, B still buys
  await pump(frank, c, 5n * E);
  const rr = await send(keeper, all, All.abi, "run", [id]);
  const gotB = await AL("bought", [id, b]);
  assert.ok(gotB > 0n, "B bought");
  assert.equal(await AL("bought", [id, c]), 0n, "C sat out");
  assert.equal(await AL("burned", [id, b]), gotB / 2n, "half burned");
  assert.equal(await bal(b, all), gotB - gotB / 2n, "half held");
  const ran = events(rr, All.abi, "Ran")[0].args;
  assert.equal(ran.tip, (ran.spent * 50n) / 10000n, "tip on what was spent");
  near((await AL("alliance", [id])).treasury, 4n * E - ran.spent - ran.tip, 1n, "the rest waits");
  await reverts(keeper, all, All.abi, "run", [id], undefined, "TooSoon");
  await reverts(creator, all, All.abi, "propose", [[a, b], 0], undefined, "NotSteward");
  await reverts(creator, all, All.abi, "leave", [id, b], undefined, "TooSoon");
  await tick(31n * DAY);
  const t = (await AL("alliance", [id])).treasury, potB = (await coinOf(b)).buybackPot, potC = (await coinOf(c)).buybackPot;
  await send(creator, all, All.abi, "leave", [id, b]);
  const al = await AL("alliance", [id]);
  assert.ok(al.ended && !al.active);
  near((await coinOf(b)).buybackPot - potB, (t * 3n) / 4n, 2n, "B took back its 3/4 share");
  near((await coinOf(c)).buybackPot - potC, t - (t * 3n) / 4n, 2n, "the rest went to C, the last member");
  assert.equal(await AL("activeOf", [c]), 0n);
  await solvent();
});

test("steward can hand over stewardship", async () => {
  const b = coins.B.token;
  await send(creator, hub, Hub.abi, "setSteward", [b, carol.address]);
  assert.equal(await H("stewardOf", [b]), carol.address);
  await reverts(creator, hub, Hub.abi, "setSteward", [b, creator.address], undefined, "NotAllowed");
});
