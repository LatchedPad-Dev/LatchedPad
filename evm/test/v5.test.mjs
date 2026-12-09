// The v5 launcher (plan Phase 3) on a private hardhat chain with real Uniswap v3. First every v4 test, ported unchanged
// to the v5 contracts; then what v5 adds: the wallet test (no code, 0xef01 designators and Latch vaults are wallets;
// Stylus code and other contracts are venues), pqCommit at launch, buyFor through the pad's Zap, and LatchLendV2's
// transferShares. Run: node --test test/v5.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, decodeEventLog, BaseError, ContractFunctionRevertedError, keccak256, parseAbi, encodeAbiParameters, concat, getContractAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";

const PORT = 18566, RPC = `http://127.0.0.1:${PORT}`;
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const UNI = process.env.UNI || new URL("../node_modules/@uniswap", import.meta.url).pathname;
const U = (p) => JSON.parse(fs.readFileSync(`${UNI}/${p}`));
const Factory = U("v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json");
const PoolArt = U("v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json");
const NPM = U("v3-periphery/artifacts/contracts/NonfungiblePositionManager.sol/NonfungiblePositionManager.json");
const Token = A("LatchTokenV5"), Core = A("LatchPadV5"), Ext = A("LatchPadV5Ext"), LendV2 = A("LatchLendV2"), WalletsOnlyV5 = A("RuleWalletsOnlyV5"), Drop = A("LatchDropV5"), OldCoin = A("MockOldCoin"), StewardHub = A("MockStewardHub"), Weth = A("WHYPE9"), Coin = A("MockCoin");
const RULES = ["RuleFomoBuys", "RuleSellCooldown", "RuleDailySellCap", "RuleAntiBundle", "RuleHolderGated", "RuleBlocklist", "RuleAllowlist", "RuleWalletsOnly", "RuleVenueLock", "RuleNoDust", "RuleRedLight", "RuleLatchOnly"];
const R = Object.fromEntries(RULES.map((n, i) => [n.replace("Rule", ""), i]));
const ruleArts = RULES.map((n) => (n === "RuleWalletsOnly" ? WalletsOnlyV5 : A(n)));
const merge = (...abis) => { const out = [], seen = new Set(); for (const e of abis.flat()) { const k = `${e.type}:${e.name}:${(e.inputs || []).map((i) => i.type).join(",")}`; if (e.type === "constructor" || seen.has(k)) continue; seen.add(k); out.push(e); } return out; };
const ERRS = [Token, Drop, ...ruleArts].flatMap((x) => x.abi.filter((e) => e.type === "error"));
const PadAbi = merge(Core.abi, Ext.abi, ERRS);
Token.abi = merge(Token.abi, ERRS);
Drop.abi = merge(Drop.abi, ERRS);
const ERC20 = parseAbi(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"]);
const SwapAbi = parseAbi(["event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)"]);

const acct = () => privateKeyToAccount(generatePrivateKey());
const [deployer, creator, alice, bob, carol, dave, keeper, treasury, p1, p2, p3, p4, p5, zapAcct] = Array.from({ length: 14 }, acct);
// a Latch vault's runtime code: an EIP-1167 clone of a vault implementation (any fixed address stands in for it here)
const VAULT_IMPL = "0x" + "5a".repeat(20);
const cloneCode = (impl) => `0x363d3d373d3d3d363d73${impl.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`;
const VAULT_HASH = keccak256(cloneCode(VAULT_IMPL));
const chain = { ...hardhat, id: 31337 };
const pub = createPublicClient({ chain, transport: http(RPC) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC) });
const E = 10n ** 18n, SUPPLY = 1_000_000_000n * E, M = 1_000_000n * E, DEAD = "0x000000000000000000000000000000000000dEaD", ZERO = "0x0000000000000000000000000000000000000000";
const LAUNCH_FEE = parseEther("0.1");
const NOFEE = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
let node, pad, weth, latch, factory, npm, drop, hub, rules = [];

async function send(a, address, abi, functionName, args = [], value) {
  const hash = await w(a).writeContract({ address, abi, functionName, args, value, gas: 15_000_000n, ...NOFEE });
  const r = await pub.waitForTransactionReceipt({ hash });
  assert.equal(r.status, "success", `${functionName} reverted`);
  return r;
}
async function deploy(art, args = []) {
  const r = await pub.waitForTransactionReceipt({ hash: await w(deployer).deployContract({ abi: art.abi, bytecode: art.bytecode, args, ...NOFEE }) });
  assert.ok(r.contractAddress, "deployed");
  return r.contractAddress;
}
async function reverts(a, address, abi, functionName, args, value, name) {
  try { await pub.simulateContract({ account: a, address, abi, functionName, args, value }); }
  catch (e) {
    const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
    const got = r?.data?.errorName ?? r?.reason ?? String(e.shortMessage);
    if (name) assert.equal(got, name);
    return r?.data?.args;
  }
  assert.fail(`${functionName} should revert${name ? ` with ${name}` : ""}`);
}
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const now = async () => (await pub.getBlock()).timestamp;
const later = async () => (await now()) + 3600n;
const tick = async (s) => { await tc.increaseTime({ seconds: Number(s) }); await tc.mine({ blocks: 1 }); };
const events = (r, abi, name) => r.logs.map((l) => { try { return decodeEventLog({ abi, ...l }); } catch { return null; } }).filter((x) => x?.eventName === name);
const bal = (t, who) => read(t, ERC20, "balanceOf", [who]);
const owed = (who) => read(pad, PadAbi, "creatorOwed", [who, weth]);
const curve = (t) => read(pad, PadAbi, "curve", [t]);
const claims = (o = {}) => ({ flags: 0, maxTx: 0n, capStart: 0n, capEnd: 0n, rampSecs: 0, openTs: 0n, unlockTs: 0n, hoursStart: 0, hoursEnd: 0, weekdayMask: 0, lot: 0n, ...o });
const enc = (types, vals) => encodeAbiParameters(types.map((t) => ({ type: t })), vals);
const stage = (mcap, feeBps, creatorBps, rewardsBps, burnBps) => ({ mcap, feeBps, creatorBps, rewardsBps, burnBps });
const ONE_STAGE = [stage(0n, 100, 3000, 4000, 1000)];
const noDrop = { bps: 0, root: "0x" + "00".repeat(32), holdersOf: ZERO, snapshotBlock: 0n };
const noMigrate = { from: ZERO, bps: 0 };

function base(o = {}) {
  return {
    name: "Vee", symbol: "V4", uri: "", supply: SUPPLY, claims: claims(), quote: weth, virtualQuote: 30n * E,
    sniperBps: 0, sniperSecs: 0, rules: [], stages: ONE_STAGE, payees: [{ to: creator.address, bps: 10000 }],
    extra: { refBps: 0, loyaltyBps: 0, loyaltySecs: 0 }, dropCfg: noDrop, pqCommit: "0x" + "00".repeat(32), migrate: noMigrate, ...o,
  };
}
async function launchR(o) { return send(creator, pad, PadAbi, "launch", [base(o)], LAUNCH_FEE); }
async function launch(o) { return events(await launchR(o), PadAbi, "Launched")[0].args.token; }
async function buy(a, t, amount, ref) {
  const [cost, fee] = await read(pad, PadAbi, "quoteBuy", [t, amount]);
  return ref
    ? send(a, pad, PadAbi, "buyRef", [t, amount, cost + fee, await later(), ref], cost + fee)
    : send(a, pad, PadAbi, "buy", [t, amount, cost + fee, await later()], cost + fee);
}
const sell = async (a, t, amount) => send(a, pad, PadAbi, "sell", [t, amount, 0n, a.address, await later()]);
async function buyRefused(a, t, amount) {
  const [cost, fee] = await read(pad, PadAbi, "quoteBuy", [t, amount]);
  return reverts(a, pad, PadAbi, "buy", [t, amount, cost + fee, await later()], cost + fee, "RuleRefused");
}

// OpenZeppelin StandardMerkleTree-compatible tree over (address, uint256): double-hashed leaves, sorted pairs.
const leafOf = (who, amt) => keccak256(keccak256(enc(["address", "uint256"], [who, amt])));
const hashPair = (a, b) => (BigInt(a) < BigInt(b) ? keccak256(concat([a, b])) : keccak256(concat([b, a])));
function tree(entries) {
  const layers = [entries.map(([a, n]) => leafOf(a, n))];
  while (layers.at(-1).length > 1) {
    const l = layers.at(-1), next = [];
    for (let i = 0; i < l.length; i += 2) next.push(i + 1 < l.length ? hashPair(l[i], l[i + 1]) : l[i]);
    layers.push(next);
  }
  const proof = (i) => { const p = []; for (const l of layers.slice(0, -1)) { const s = i ^ 1; if (s < l.length) p.push(l[s]); i >>= 1; } return p; };
  return { root: layers.at(-1)[0], proof };
}

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", env: { ...process.env, FORK_URL: "" }, detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  for (const a of [deployer, creator, alice, bob, carol, dave, keeper, zapAcct]) await tc.setBalance({ address: a.address, value: parseEther("1000000") });
  weth = await deploy(Weth);
  latch = await deploy(Coin);
  factory = await deploy(Factory);
  npm = await deploy(NPM, [factory, weth, deployer.address]);
  for (const art of ruleArts) rules.push(await deploy(art, art === WalletsOnlyV5 ? [VAULT_HASH] : []));
  hub = await deploy(StewardHub);
  const n = await pub.getTransactionCount({ address: deployer.address });
  const padAt = getContractAddress({ from: deployer.address, nonce: BigInt(n + 3) }); // drop, impl, ext, then the pad
  drop = await deploy({ ...Drop, abi: A("LatchDropV5").abi }, [hub, padAt]); // Drop.abi had its constructor merged away
  const impl = await deploy({ ...Token, abi: A("LatchTokenV5").abi }, [VAULT_HASH, rules[RULES.indexOf("RuleRedLight")]]); // Token.abi had its constructor merged away
  const lp = { manager: weth, fee: 3000, tickSpacing: 60, hooks: ZERO };
  const common = [impl, LAUNCH_FEE, weth, latch, treasury.address, ZERO, ZERO, factory, npm, keccak256(PoolArt.bytecode), lp, drop];
  const ext = await deploy(Ext, common);
  pad = await deploy(Core, [...common, rules, [drop], ext, zapAcct.address]);
  assert.equal(pad.toLowerCase(), padAt.toLowerCase(), "the pad landed where the drop expects it");
});
after(() => { try { process.kill(-node.pid); } catch { node?.kill(); } });

test("launch opens the pool and makes a first swap there, so charts have a price from block one", async () => {
  const r = await launchR();
  const t = events(r, PadAbi, "Launched")[0].args.token;
  const pool = await read(pad, PadAbi, "poolFor", [t, weth]);
  assert.equal(events(r, PadAbi, "ChartSwap").length, 1, "ChartSwap emitted");
  assert.equal(events(r, PadAbi, "Rolled").length, 1, "the launch fee rolled into the pool");
  const swaps = r.logs.filter((l) => l.address.toLowerCase() === pool.toLowerCase()).map((l) => { try { return decodeEventLog({ abi: SwapAbi, ...l }); } catch { return null; } }).filter(Boolean);
  assert.equal(swaps.length, 1, "one Swap in the coin's pool");
  assert.equal(await read(pad, PadAbi, "tokenCount"), 1n);
  assert.deepEqual((await read(pad, PadAbi, "tokensPage", [0n, 5n])).map((x) => x.toLowerCase()), [t.toLowerCase()]);
  await buy(alice, t, 10n * M);
  await sell(alice, t, 5n * M);
});

const poke = (t) => send(keeper, pad, PadAbi, "advanceStage", [t]);

test("stages: the coin moves up once its market cap has held the next mark for 10 minutes; the fee and split follow", async () => {
  const stages = [stage(0n, 100, 10000, 0, 0), stage(40n * E, 200, 0, 0, 10000)];
  const t = await launch({ stages });
  assert.equal(await read(pad, PadAbi, "stageOf", [t]), 0);
  assert.equal(await read(pad, PadAbi, "feeNow", [t]), 100n);
  const o0 = await owed(creator.address);
  await buy(alice, t, M);
  assert.ok((await owed(creator.address)) > o0, "stage 0: the creator gets the fee");
  let r = await buy(bob, t, 150n * M); // pushes the market cap past 40 HYPE: the clock starts
  assert.equal(events(r, PadAbi, "StageReached").length, 0);
  const pend = events(r, PadAbi, "StagePending");
  assert.equal(pend.length, 1);
  assert.equal(pend[0].args.stage, 1);
  assert.equal(await read(pad, PadAbi, "stageOf", [t]), 0, "not yet");
  await tick(300);
  await poke(t);
  assert.equal(await read(pad, PadAbi, "stageOf", [t]), 0, "five minutes isn't enough");
  await tick(300);
  r = await poke(t);
  const ev = events(r, PadAbi, "StageReached");
  assert.equal(ev.length, 1);
  assert.equal(ev[0].args.stage, 1);
  assert.ok(ev[0].args.mcap >= 40n * E);
  assert.equal(await read(pad, PadAbi, "stageOf", [t]), 1);
  assert.equal(await read(pad, PadAbi, "feeNow", [t]), 200n);
  const o1 = await owed(creator.address), b1 = (await curve(t)).burnPot;
  const [cost, fee] = await read(pad, PadAbi, "quoteBuy", [t, M]);
  assert.equal(fee, (cost * 200n + 9999n) / 10000n, "2% at stage 1");
  await buy(carol, t, M);
  assert.equal(await owed(creator.address), o1, "stage 1: the creator gets nothing");
  const cut = (cost * 10n) / 10000n;
  assert.equal((await curve(t)).burnPot - b1, fee - cut, "stage 1: all of it (less the Latch 0.1%) to buy-and-burn");
  await sell(bob, t, 140n * M); // the market cap falls back; the stage never does
  assert.equal(await read(pad, PadAbi, "stageOf", [t]), 1);
  const st = await read(pad, PadAbi, "stagesOf", [t]);
  assert.equal(st.length, 2);
  assert.equal(st[1].feeBps, 200);
});

test("stages: a buy-and-sell (a flash loan) can't move a stage; a dip below the mark restarts the clock", async () => {
  const stages = [stage(0n, 100, 3000, 4000, 1000), stage(40n * E, 250, 3000, 4000, 1000)];
  const t = await launch({ stages });
  await buy(bob, t, 150n * M);
  assert.ok((await curve(t)).crossedAt > 0n);
  await sell(bob, t, 150n * M); // back below the mark
  assert.equal((await curve(t)).crossedAt, 0n, "clock stopped");
  await tick(700);
  await poke(t);
  assert.equal(await read(pad, PadAbi, "stageOf", [t]), 0);
  await buy(bob, t, 150n * M);
  await tick(400);
  await sell(bob, t, 100n * M); // dips below
  await buy(bob, t, 100n * M); // and back: the clock restarts here
  await tick(400);
  await poke(t);
  assert.equal(await read(pad, PadAbi, "stageOf", [t]), 0, "only 400s since the restart");
  await tick(200);
  await poke(t);
  assert.equal(await read(pad, PadAbi, "stageOf", [t]), 1);
});

test("stages: one stage per hold, even when the market cap jumps past several marks", async () => {
  const stages = [stage(0n, 100, 3000, 4000, 1000), stage(35n * E, 150, 3000, 4000, 1000), stage(38n * E, 200, 3000, 4000, 1000), stage(45n * E, 250, 3000, 4000, 1000)];
  const t = await launch({ stages });
  await buy(alice, t, 150n * M); // ≈41.5 HYPE: past the 35 and 38 marks
  await tick(600); await poke(t);
  assert.equal(await read(pad, PadAbi, "stageOf", [t]), 1);
  await poke(t); // starts stage 2's clock
  await tick(600); await poke(t);
  assert.equal(await read(pad, PadAbi, "stageOf", [t]), 2);
  assert.equal(await read(pad, PadAbi, "feeNow", [t]), 200n);
  await poke(t); await tick(600); await poke(t);
  assert.equal(await read(pad, PadAbi, "stageOf", [t]), 2, "never at the 45 mark");
  await reverts(keeper, pad, PadAbi, "advanceStage", [keeper.address], undefined, "UnknownToken");
});

// Review 19 L-2: a buy just before trading closes must not wait out the hold while nobody can sell.
const HOURS = 1 << 3;
const toHour = async (h, m = 0) => { const now = Number((await pub.getBlock()).timestamp); const day = now - (now % 86400); let at = day + h * 3600 + m * 60; if (at <= now) at += 86400; await tc.setNextBlockTimestamp({ timestamp: at }); await tc.mine({ blocks: 1 }); };
test("stages: closed trading hours don't count toward the hold; it completes after 10 minutes of open trading (review 19, L-2)", async () => {
  const stages = [stage(0n, 300, 3000, 4000, 1000), stage(40n * E, 10, 3000, 4000, 1000)];
  const t = await launch({ stages, claims: claims({ flags: HOURS, hoursStart: 13, hoursEnd: 14 }) });
  await toHour(13, 58);
  await buy(alice, t, 150n * M); // crosses the mark two minutes before trading closes
  assert.ok((await curve(t)).crossedAt > 0n);
  assert.equal(await read(t, Token.abi, "sellsOpenSince", [(await pub.getBlock()).timestamp - 60n]), true);
  await toHour(14, 30); // closed: nobody can sell
  await reverts(alice, pad, PadAbi, "sell", [t, M, 0n, alice.address, await later()], undefined, "OutsideHours");
  await poke(t);
  assert.equal(await read(pad, PadAbi, "stageOf", [t]), 0, "the hold passed while trading was closed: no stage");
  await toHour(13, 5); // open again, five minutes in
  await poke(t);
  assert.equal(await read(pad, PadAbi, "stageOf", [t]), 0, "only five minutes of open trading");
  assert.ok((await curve(t)).crossedAt > 0n, "the clock still runs: the mark is still held");
  await toHour(13, 10);
  await poke(t);
  assert.equal(await read(pad, PadAbi, "stageOf", [t]), 1, "ten open minutes at the mark");
  // the attack in the review: a seller at reopening stops it
  const t2 = await launch({ stages, claims: claims({ flags: HOURS, hoursStart: 13, hoursEnd: 14 }) });
  await toHour(13, 59);
  await buy(alice, t2, 150n * M);
  await toHour(14, 10); await poke(t2);
  await toHour(13, 0); await sell(alice, t2, 150n * M); // sold back at reopening: below the mark, the clock stops
  await toHour(13, 30); await poke(t2);
  assert.equal(await read(pad, PadAbi, "stageOf", [t2]), 0);
});

test("stages: a red light phase doesn't count toward the hold (review 19, L-2)", async () => {
  const stages = [stage(0n, 100, 3000, 4000, 1000), stage(40n * E, 100, 3000, 4000, 1000)];
  const rs = [{ id: R.RedLight, params: enc(["uint32", "uint32"], [900, 3600]), fromStage: 0, untilStage: 0 }]; // 15 min green, 1 h red
  const t = await launch({ stages, rules: rs });
  const [L] = await read(rules[R.RedLight], [{ type: "function", name: "cfg", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint64" }, { type: "uint32" }, { type: "uint32" }] }], "cfg", [t]);
  const goTo = async (ts) => { await tc.setNextBlockTimestamp({ timestamp: Number(L) + ts }); await tc.mine({ blocks: 1 }); };
  await goTo(600);
  await buy(alice, t, 150n * M); // crosses the mark 10 minutes into green; red starts 5 minutes later
  await goTo(1500); // red for 10 minutes
  await reverts(alice, pad, PadAbi, "sell", [t, M, 0n, alice.address, await later()], undefined, "RuleRefused");
  await poke(t);
  assert.equal(await read(pad, PadAbi, "stageOf", [t]), 0, "the hold passed during the red light: no stage");
  await goTo(4500 + 300); // green again, five minutes in
  await poke(t);
  assert.equal(await read(pad, PadAbi, "stageOf", [t]), 0, "five minutes of green is not a hold");
  await goTo(4500 + 600);
  await poke(t);
  assert.equal(await read(pad, PadAbi, "stageOf", [t]), 1, "ten minutes of green at the mark");
});


test("pairs: a Latch coin with trading hours or weekdays can't be a pair (review 19, N-5)", async () => {
  const plain = await launch({});
  assert.equal(await read(pad, PadAbi, "pairable", [plain]), true);
  const hours = await launch({ claims: claims({ flags: 1 << 3, hoursStart: 0, hoursEnd: 23 }) });
  assert.equal(await read(pad, PadAbi, "pairable", [hours]), false);
  const days = await launch({ claims: claims({ flags: 1 << 4, weekdayMask: 0x3f }) });
  assert.equal(await read(pad, PadAbi, "pairable", [days]), false);
});

test("rules switch on and off by stage", async () => {
  const stages = [stage(0n, 100, 3000, 4000, 1000), stage(40n * E, 100, 3000, 4000, 1000)];
  const rs = [
    { id: R.AntiBundle, params: enc(["uint32"], [600]), fromStage: 0, untilStage: 1 }, // only in stage 0
    { id: R.Blocklist, params: enc(["address[]"], [[dave.address]]), fromStage: 1, untilStage: 0 }, // from stage 1 on
  ];
  const t = await launch({ stages, rules: rs });
  assert.deepEqual(await read(t, Token.abi, "ruleWindows"), [1, 256]);
  assert.equal(await read(t, Token.abi, "ruleActive", [0n]), true);
  assert.equal(await read(t, Token.abi, "ruleActive", [1n]), false);
  await buy(alice, t, M);
  await buyRefused(alice, t, M); // one buy per window in stage 0
  await buy(dave, t, M); // not blocked yet
  await buy(bob, t, 150n * M);
  await tick(600); await poke(t); // stage 1
  assert.equal(await read(pad, PadAbi, "stageOf", [t]), 1);
  assert.equal(await read(t, Token.abi, "ruleActive", [0n]), false);
  assert.equal(await read(t, Token.abi, "ruleActive", [1n]), true);
  await buy(alice, t, M);
  await buy(alice, t, M); // anti-bundle is off now
  await buyRefused(dave, t, M); // the blocklist is on now
  await reverts(dave, t, Token.abi, "transfer", [bob.address, 1n], undefined, "RuleRefused");
});

test("payees: the creator's part splits across up to five wallets; anyone can claim their own", async () => {
  const payees = [{ to: p1.address, bps: 4000 }, { to: p2.address, bps: 3000 }, { to: p3.address, bps: 1500 }, { to: p4.address, bps: 1000 }, { to: p5.address, bps: 500 }];
  const stages = [stage(0n, 300, 10000, 0, 0)];
  const t = await launch({ stages, payees });
  const [cost, fee] = await read(pad, PadAbi, "quoteBuy", [t, 10n * M]);
  const c0 = await owed(creator.address);
  await buy(alice, t, 10n * M);
  const toCreator = fee - (cost * 10n) / 10000n;
  const got = await Promise.all([p1, p2, p3, p4, p5].map((p) => owed(p.address)));
  assert.equal(got.reduce((a, b) => a + b, 0n), toCreator, "nothing lost");
  for (const [i, bps] of [4000n, 3000n, 1500n, 1000n].entries()) assert.equal(got[i], (toCreator * bps) / 10000n);
  assert.equal(await owed(creator.address), c0, "the creator wallet is not a payee here");
  await tc.setBalance({ address: p2.address, value: parseEther("1") });
  const before = await pub.getBalance({ address: keeper.address });
  await send(p2, pad, PadAbi, "claimCreatorFees", [weth, keeper.address]);
  assert.equal((await pub.getBalance({ address: keeper.address })) - before, got[1]);
  assert.equal(await owed(p2.address), 0n);
});

test("referrals: a named referrer earns the coin's share of the creator's part; self-referral earns nothing", async () => {
  const stages = [stage(0n, 200, 5000, 5000, 0)];
  const t = await launch({ stages, extra: { refBps: 2000, loyaltyBps: 0, loyaltySecs: 0 } });
  const [cost, fee] = await read(pad, PadAbi, "quoteBuy", [t, 10n * M]);
  const c0 = await owed(creator.address);
  const r = await buy(alice, t, 10n * M, bob.address);
  const rest = fee - (cost * 10n) / 10000n;
  const toCreator = (rest * 5000n) / 10000n;
  const refCut = (toCreator * 2000n) / 10000n;
  assert.equal(await owed(bob.address), refCut);
  assert.equal((await owed(creator.address)) - c0, toCreator - refCut);
  const ev = events(r, PadAbi, "Referred");
  assert.equal(ev[0].args.referrer, bob.address);
  assert.equal(ev[0].args.amount, refCut);
  const b0 = await owed(alice.address);
  await buy(alice, t, M, alice.address);
  assert.equal(await owed(alice.address), b0, "no self-referral");
  await send(alice, pad, PadAbi, "sellRef", [t, M, 0n, alice.address, await later(), carol.address]);
  assert.ok((await owed(carol.address)) > 0n, "sells can name a referrer too");
});

test("loyalty fee: a quick sell after a buy pays extra to holder rewards; after the window it is gone", async () => {
  const t = await launch({ extra: { refBps: 0, loyaltyBps: 300, loyaltySecs: 3600 } });
  await buy(alice, t, 10n * M);
  const [gross, fee] = await read(pad, PadAbi, "quoteSell", [t, M]);
  const loyal = await read(pad, PadAbi, "loyaltyFee", [t, alice.address, gross]);
  assert.equal(loyal, (gross * 300n + 9999n) / 10000n);
  const r0 = (await curve(t)).rewardPot;
  const h0 = await pub.getBalance({ address: alice.address });
  await sell(alice, t, M);
  const r1 = (await curve(t)).rewardPot;
  const rest = fee - (gross * 10n) / 10000n;
  assert.equal(r1 - r0, loyal + (rest * 4000n) / 10000n, "the loyalty fee went to holder rewards");
  assert.equal((await pub.getBalance({ address: alice.address })) - h0, gross - fee - loyal);
  await tick(3600);
  assert.equal(await read(pad, PadAbi, "loyaltyFee", [t, alice.address, gross]), 0n);
  assert.equal(await read(pad, PadAbi, "loyaltyFee", [t, bob.address, gross]), 0n, "never bought: no loyalty fee");
});

test("holder drop: set aside at launch, claimed with a Merkle proof by anyone for the wallet, the rest burned after 30 days", async () => {
  const list = [[alice.address, 10n * M], [bob.address, 20n * M], [carol.address, 15n * M], [dave.address, 5n * M]];
  const { root, proof } = tree(list);
  const r = await launchR({ dropCfg: { bps: 500, root, holdersOf: latch, snapshotBlock: 123n } });
  const t = events(r, PadAbi, "Launched")[0].args.token;
  assert.equal(events(r, PadAbi, "DropOpened")[0].args.amount, 50n * M);
  assert.equal(await bal(t, drop), 50n * M);
  assert.equal((await curve(t)).tokenReserve < 950n * M + 1n, true, "the drop is not on the curve");
  assert.equal(await read(drop, Drop.abi, "canClaim", [t, alice.address, 10n * M, proof(0)]), true);
  await send(keeper, drop, Drop.abi, "claim", [t, alice.address, 10n * M, proof(0)]); // a keeper claims for alice
  assert.equal(await bal(t, alice.address), 10n * M);
  assert.equal(await bal(t, keeper.address), 0n);
  await reverts(alice, drop, Drop.abi, "claim", [t, alice.address, 10n * M, proof(0)], undefined, "AlreadyClaimed");
  await reverts(bob, drop, Drop.abi, "claim", [t, bob.address, 30n * M, proof(1)], undefined, "BadProof");
  await reverts(bob, drop, Drop.abi, "claim", [t, keeper.address, 20n * M, proof(1)], undefined, "BadProof");
  await send(bob, drop, Drop.abi, "claim", [t, bob.address, 20n * M, proof(1)]);
  await sell(bob, t, 5n * M); // dropped coins trade like any others
  await reverts(keeper, drop, Drop.abi, "sweep", [t], undefined, "StillOpen");
  await reverts(keeper, drop, Drop.abi, "open", [t, root, 1n], undefined, "NotPad");
  await tick(30 * 86400 + 1);
  await reverts(carol, drop, Drop.abi, "claim", [t, carol.address, 15n * M, proof(2)], undefined, "Closed");
  const d0 = await bal(t, DEAD);
  await send(keeper, drop, Drop.abi, "sweep", [t]);
  assert.equal((await bal(t, DEAD)) - d0, 20n * M);
  await reverts(keeper, drop, Drop.abi, "sweep", [t], undefined, "Closed");
});

test("holder drop works under the strictest rules (the drop is exempt)", async () => {
  const list = [[alice.address, 5n * M], [bob.address, 5n * M]];
  const { root, proof } = tree(list);
  const rs = [{ id: R.VenueLock, params: "0x", fromStage: 0, untilStage: 0 }];
  const t = await launch({ rules: rs, dropCfg: { bps: 100, root, holdersOf: latch, snapshotBlock: 1n } });
  await send(alice, drop, Drop.abi, "claim", [t, alice.address, 5n * M, proof(0)]);
  assert.equal(await bal(t, alice.address), 5n * M);
  await reverts(alice, t, Token.abi, "transfer", [bob.address, M], undefined, "RuleRefused");
  await sell(alice, t, M);
});

test("holder drop: claims pass a lock-up, an opening time and the allowlist / no-dust modules; the rules still bind the coins after", async () => {
  const list = [[alice.address, 5n * M], [bob.address, 3n], [carol.address, 5n * M - 3n]];
  const { root, proof } = tree(list);
  const nowS = await now();
  const rs = [
    { id: R.Allowlist, params: enc(["address[]"], [[dave.address]]), fromStage: 0, untilStage: 0 },
    { id: R.NoDust, params: enc(["uint256"], [1000n * E]), fromStage: 0, untilStage: 0 },
  ];
  const c = claims({ flags: 32, unlockTs: nowS + 60n * 86400n });
  const t = await launch({ claims: c, rules: rs, dropCfg: { bps: 100, root, holdersOf: latch, snapshotBlock: 1n } });
  await send(keeper, drop, Drop.abi, "claim", [t, alice.address, 5n * M, proof(0)]); // not on the allowlist, during the lock-up
  await send(keeper, drop, Drop.abi, "claim", [t, bob.address, 3n, proof(1)]); // dust
  assert.equal(await bal(t, alice.address), 5n * M);
  assert.equal(await bal(t, bob.address), 3n);
  await reverts(alice, pad, PadAbi, "sell", [t, M, 0n, alice.address, await later()], undefined, "LockedUp");
  await reverts(alice, t, Token.abi, "transfer", [carol.address, M], undefined, "LockedUp");
  const o = claims({ flags: 4, openTs: nowS + 20n * 86400n });
  const t2 = await launch({ claims: o, dropCfg: { bps: 100, root, holdersOf: latch, snapshotBlock: 1n } });
  await send(keeper, drop, Drop.abi, "claim", [t2, carol.address, 5n * M - 3n, proof(2)]); // before the coin opens
  await reverts(carol, t2, Token.abi, "transfer", [alice.address, 1n], undefined, "NotOpenYet");
});

test("loyalty clock is blended by amount: a speck bought later barely moves it", async () => {
  const t = await launch({ extra: { refBps: 0, loyaltyBps: 300, loyaltySecs: 3600 } });
  await buy(alice, t, 10n * M);
  await tick(3600);
  await buy(alice, t, 1n * E);
  assert.equal(await read(pad, PadAbi, "loyaltyFee", [t, alice.address, E]), 0n, "still out of the window");
  await buy(alice, t, 10n * M); // a buy as big as the holding: the clock lands half-way back
  const at = await read(pad, PadAbi, "lastBuyAt", [t, alice.address]);
  const n = await now();
  assert.ok(n - at >= 1790n && n - at <= 1810n, `about 30 min back (${n - at}s)`);
});

test("the pad refuses an extension deployed with other settings", async () => {
  const lp = { manager: weth, fee: 3000, tickSpacing: 60, hooks: ZERO };
  const impl = await read(pad, PadAbi, "tokenImplementation");
  const wrong = await deploy(Ext, [impl, LAUNCH_FEE, weth, latch, dave.address, ZERO, ZERO, factory, npm, keccak256(PoolArt.bytecode), lp, drop]);
  let failed = false;
  try { await deploy(Core, [impl, LAUNCH_FEE, weth, latch, treasury.address, ZERO, ZERO, factory, npm, keccak256(PoolArt.bytecode), lp, drop, rules, [drop], wrong]); } catch { failed = true; }
  assert.ok(failed, "deploy with a mismatched ext must fail");
});

test("sniper fee still falls to the stage-0 fee, and its premium still buys back and burns", async () => {
  const t = await launch({ sniperBps: 2000, sniperSecs: 600 });
  assert.equal(await read(pad, PadAbi, "feeNow", [t]), 2000n);
  const b0 = (await curve(t)).burnPot;
  const [cost, fee] = await read(pad, PadAbi, "quoteBuy", [t, M]);
  await buy(alice, t, M);
  assert.ok((await curve(t)).burnPot - b0 >= fee - (cost * 100n) / 10000n - 2n);
  await tick(600);
  assert.equal(await read(pad, PadAbi, "feeNow", [t]), 100n);
});

test("launch validation: stages, payees, extras, drop and rule windows", async () => {
  const bad = async (o, err) => reverts(creator, pad, PadAbi, "launch", [base(o)], LAUNCH_FEE, err);
  await bad({ stages: [] }, "BadStages");
  await bad({ stages: [stage(1n, 100, 0, 0, 0)] }, "BadStages");
  await bad({ stages: [stage(0n, 100, 0, 0, 0), stage(5n * E, 100, 0, 0, 0), stage(5n * E, 100, 0, 0, 0)] }, "BadStages");
  await bad({ stages: Array.from({ length: 6 }, (_, i) => stage(BigInt(i) * E, 100, 0, 0, 0)) }, "BadStages");
  await bad({ stages: [stage(0n, 5, 0, 0, 0)] }, "BadSplit");
  await bad({ stages: [stage(0n, 301, 0, 0, 0)] }, "BadSplit");
  await bad({ stages: [stage(0n, 100, 5000, 5000, 1)] }, "BadSplit");
  await bad({ sniperBps: 100, sniperSecs: 60 }, "BadSplit"); // not above the stage-0 fee
  await bad({ payees: [] }, "BadSplit");
  await bad({ payees: [{ to: p1.address, bps: 5000 }, { to: p2.address, bps: 4000 }] }, "BadSplit");
  await bad({ payees: [{ to: ZERO, bps: 10000 }] }, "BadSplit");
  await bad({ payees: [{ to: p1.address, bps: 10000 }, { to: p2.address, bps: 0 }] }, "BadSplit");
  await bad({ payees: Array.from({ length: 6 }, (_, i) => ({ to: [p1, p2, p3, p4, p5, bob][i].address, bps: i ? 2000 : 0 })) }, "BadSplit");
  await bad({ extra: { refBps: 5001, loyaltyBps: 0, loyaltySecs: 0 } }, "BadSplit");
  await bad({ extra: { refBps: 0, loyaltyBps: 501, loyaltySecs: 60 } }, "BadSplit");
  await bad({ extra: { refBps: 0, loyaltyBps: 100, loyaltySecs: 0 } }, "BadSplit");
  await bad({ extra: { refBps: 0, loyaltyBps: 0, loyaltySecs: 60 } }, "BadSplit");
  await bad({ extra: { refBps: 0, loyaltyBps: 100, loyaltySecs: 7 * 86400 + 1 } }, "BadSplit");
  await bad({ dropCfg: { ...noDrop, bps: 1001, root: keccak256("0x01"), holdersOf: latch } }, "BadDrop");
  await bad({ dropCfg: { ...noDrop, bps: 100, holdersOf: latch } }, "BadDrop");
  await bad({ dropCfg: { ...noDrop, bps: 100, root: keccak256("0x01") } }, "BadDrop");
  await bad({ rules: [{ id: R.VenueLock, params: "0x", fromStage: 1, untilStage: 0 }] }, "BadStages"); // one stage only
  const two = [stage(0n, 100, 0, 0, 0), stage(50n * E, 100, 0, 0, 0)];
  await bad({ stages: two, rules: [{ id: R.VenueLock, params: "0x", fromStage: 1, untilStage: 1 }] }, "BadStages");
  await bad({ stages: two, rules: [{ id: R.VenueLock, params: "0x", fromStage: 0, untilStage: 2 }] }, "BadStages");
  await bad({ rules: [{ id: 99, params: "0x", fromStage: 0, untilStage: 0 }] }, "BadSplit");
  await reverts(creator, pad, PadAbi, "launch", [base()], 0n, "BadAmount");
});

test("the extension can't be driven directly, and openPool is self-call only", async () => {
  const t = await launch();
  await reverts(alice, pad, PadAbi, "openPool", [t], undefined, "NotPool");
  await reverts(alice, pad, PadAbi, "buyFor", [t, M, parseEther("1"), bob.address, await later()], parseEther("1"), "BadAmount");
  assert.deepEqual((await read(pad, PadAbi, "exemptList")).map((x) => x.toLowerCase()), [drop.toLowerCase()]);
  assert.equal((await read(pad, PadAbi, "ruleLibraryList")).length, RULES.length);
});

// ── what v5 adds ────────────────────────────────────────────────────────────
const at = (n) => "0x" + n.toString(16).padStart(40, "0");
async function withCode(n, code) { const a = at(n); await tc.setCode({ address: a, bytecode: code }); return a; }

test("v5 wallet test: no code, 0xef01 designators and Latch vaults are wallets; Stylus code, other clones and contracts are venues", async () => {
  const t = await launch({ rules: [{ id: R.WalletsOnly, params: "0x", fromStage: 0, untilStage: 0 }] });
  await buy(alice, t, 50n * M);
  const cases = [
    ["a plain wallet", bob.address, true],
    ["a Latch vault (clone of the vault implementation)", await withCode(0xa001n, cloneCode(VAULT_IMPL)), true],
    ["an EIP-7702 wallet (0xef0100 + address)", await withCode(0xa002n, "0xef0100" + "11".repeat(20)), true],
    ["a 0xef0101 designator (EIP-7851/8164 drafts)", await withCode(0xa003n, "0xef0101" + "22".repeat(20)), true],
    ["Stylus code (0xeff00000...)", await withCode(0xa004n, "0xeff00000" + "33".repeat(40)), false],
    ["a clone of some other implementation", await withCode(0xa005n, cloneCode("0x" + "77".repeat(20))), false],
    ["an ordinary contract", await withCode(0xa006n, "0x6080604052"), false],
  ];
  for (const [what, to, ok] of cases) {
    if (ok) await send(alice, t, Token.abi, "transfer", [to, M]);
    else await reverts(alice, t, Token.abi, "transfer", [to, M], undefined, "RuleRefused");
    assert.equal(await bal(t, to), ok ? M : 0n, what);
  }
});

test("v5: a Latch vault earns holder rewards like a wallet; an ordinary contract never joins", async () => {
  const t = await launch({ stages: [stage(0n, 300, 0, 10000, 0)] });
  const vault = await withCode(0xb001n, cloneCode(VAULT_IMPL)), box = await withCode(0xb002n, "0x6080604052");
  await buy(alice, t, 120n * M);
  await send(alice, t, Token.abi, "transfer", [vault, 40n * M]);
  await send(alice, t, Token.abi, "transfer", [box, 40n * M]);
  await buy(bob, t, M); // any transfer updates membership
  const members = (await read(t, Token.abi, "members")).map((x) => x.toLowerCase());
  assert.ok(members.includes(vault.toLowerCase()), "the vault is a holder");
  assert.ok(!members.includes(box.toLowerCase()), "a contract is not");
});

test("v5: pqCommit is emitted at launch when set, and not when zero", async () => {
  const commit = keccak256("0x1234");
  let r = await launchR({ pqCommit: commit });
  const ev = events(r, PadAbi, "PQCommit");
  assert.equal(ev.length, 1);
  assert.equal(ev[0].args.commit, commit);
  assert.equal(ev[0].args.token, events(r, PadAbi, "Launched")[0].args.token);
  r = await launchR();
  assert.equal(events(r, PadAbi, "PQCommit").length, 0);
});

test("v5: the pad's Zap may buy for any address (a buyer's vault); anyone else only for the signer", async () => {
  const t = await launch();
  const vault = await withCode(0xc001n, cloneCode(VAULT_IMPL));
  const [cost, fee] = await read(pad, PadAbi, "quoteBuy", [t, M]);
  await send(zapAcct, pad, PadAbi, "buyFor", [t, M, cost + fee, vault, await later()], cost + fee);
  assert.equal(await bal(t, vault), M);
  await reverts(alice, pad, PadAbi, "buyFor", [t, M, cost + fee, vault, await later()], cost + fee, "BadAmount");
  await send(alice, pad, PadAbi, "buyFor", [t, M, (cost + fee) * 2n, alice.address, await later()], (cost + fee) * 2n);
  assert.equal(await read(pad, PadAbi, "zap"), zapAcct.address);
});

test("LatchLendV2: shares move to another address without withdrawing; a vault's shares come out to the vault (review 18 M-1, review 19 M-1)", async () => {
  const lend = await deploy(LendV2, [keeper.address, VAULT_HASH]);
  const tok = latch;
  await send(alice, lend, LendV2.abi, "deposit", [tok], parseEther("5"));
  const shares = await read(lend, LendV2.abi, "sharesOf", [tok, alice.address]);
  await reverts(bob, lend, LendV2.abi, "transferShares", [tok, carol.address, 1n], undefined, "BadAmount"); // bob has none
  await reverts(alice, lend, LendV2.abi, "transferShares", [tok, alice.address, 1n], undefined, "BadAmount");
  // a vault's address before it is deployed (review 19 M-1): the shares can land there ...
  const vault = "0x000000000000000000000000000000000000d001";
  assert.equal(await pub.getCode({ address: vault }), undefined);
  const third = shares / 3n;
  await send(alice, lend, LendV2.abi, "transferShares", [tok, vault, third]);
  // ... nobody can pay them out while it has no vault code, and never to anyone but the vault
  await reverts(bob, lend, LendV2.abi, "withdrawFor", [tok, vault, third, 0n], undefined, "NotVault");
  await reverts(bob, lend, LendV2.abi, "withdrawFor", [tok, alice.address, 1n, 0n], undefined, "NotVault");
  // the vault is deployed (here: its clone code put at the address); now anyone pays the shares out to it
  await withCode(0xd001n, cloneCode(VAULT_IMPL));
  await reverts(bob, lend, LendV2.abi, "withdrawFor", [tok, vault, third + 1n, 0n], undefined, "BadAmount");
  const owed = await read(lend, LendV2.abi, "balanceOf", [tok, vault]);
  await reverts(bob, lend, LendV2.abi, "withdrawFor", [tok, vault, third, owed + 1n], undefined, "BadAmount");
  const v0 = await pub.getBalance({ address: vault });
  const w = await send(bob, lend, LendV2.abi, "withdrawFor", [tok, vault, third, owed]);
  const ev = events(w, LendV2.abi, "Withdrawn")[0].args;
  assert.equal(ev.who.toLowerCase(), vault); assert.equal(ev.to.toLowerCase(), vault);
  assert.equal((await pub.getBalance({ address: vault })) - v0, owed, "the HYPE went to the vault");
  assert.equal(await read(lend, LendV2.abi, "sharesOf", [tok, vault]), 0n);
  // a plain wallet takes shares and withdraws them itself
  const rest = shares - third;
  const r = await send(alice, lend, LendV2.abi, "transferShares", [tok, bob.address, rest]);
  assert.equal(events(r, LendV2.abi, "SharesTransferred").length, 1);
  assert.equal(await read(lend, LendV2.abi, "sharesOf", [tok, alice.address]), 0n);
  const bobOwed = await read(lend, LendV2.abi, "balanceOf", [tok, bob.address]);
  assert.ok(bobOwed >= parseEther("5") - owed - 2n, "the value moved with the shares");
  const before = await pub.getBalance({ address: carol.address });
  await send(bob, lend, LendV2.abi, "withdraw", [tok, rest, 0n, carol.address]);
  assert.equal((await pub.getBalance({ address: carol.address })) - before, bobOwed);
});

// ── INV-13: a vault and a wallet with the same balance history ──────────────
// Twin histories: every action by the wallet E has a mirror by the vault V in the SAME block (automine off), so
// time-based rules see the same clock. Each twin has its own source (S1, S2) and sink (K1, K2), which are twins too.
// After every step: the same verdict (both mined or both reverted), the same balance, the same holder membership;
// after every payout: the same reward. PARITY_SEED and PARITY_STEPS change the run.
test("INV-13 parity fuzz: a vault and a wallet with the same history get the same verdicts, balances, membership and rewards", async () => {
  const STEPS = Number(process.env.PARITY_STEPS || 60);
  let seed = BigInt(process.env.PARITY_SEED || 20261204);
  const rnd = (n) => { seed = (seed * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n); return Number((seed >> 33n) % BigInt(n)); };
  const t = await launch({
    stages: [stage(0n, 300, 2000, 6000, 1000)],
    rules: [
      { id: R.WalletsOnly, params: "0x", fromStage: 0, untilStage: 0 },
      { id: R.SellCooldown, params: enc(["uint32"], [600]), fromStage: 0, untilStage: 0 },
      { id: R.DailySellCap, params: enc(["uint16"], [2000]), fromStage: 0, untilStage: 0 },
      { id: R.AntiBundle, params: enc(["uint32"], [60]), fromStage: 0, untilStage: 0 },
      { id: R.NoDust, params: enc(["uint256"], [1000n * E]), fromStage: 0, untilStage: 0 },
    ],
  });
  const [Ew, S1, S2, K1, K2] = Array.from({ length: 5 }, acct);
  for (const a of [Ew, S1, S2]) await tc.setBalance({ address: a.address, value: parseEther("1000000") });
  const V = await withCode(0xe001n, cloneCode(VAULT_IMPL));
  await tc.impersonateAccount({ address: V });
  await tc.setBalance({ address: V, value: parseEther("1") });
  const wE = w(Ew), wV = createWalletClient({ account: V, chain, transport: http(RPC) });
  const tx = (c, address, abi, functionName, args, value) => c.writeContract({ address, abi, functionName, args, value, gas: 8_000_000n, ...NOFEE });
  async function twin(fE, fV) {
    await tc.setAutomine(false);
    try {
      const hE = await fE(), hV = await fV();
      await tc.mine({ blocks: 1 });
      const [rE, rV] = await Promise.all([hE, hV].map((hash) => pub.waitForTransactionReceipt({ hash })));
      assert.equal(rE.blockNumber, rV.blockNumber, "twins share a block");
      return [rE.status, rV.status];
    } finally { await tc.setAutomine(true); }
  }
  const buyArgs = async (amount) => { const [c, f] = await read(pad, PadAbi, "quoteBuy", [t, amount]); return { max: (c + f) * 3n, dl: await later() }; };
  // the sources start as twins: each buys the same amount in the same block
  { const { max, dl } = await buyArgs(150n * M); assert.deepEqual(await twin(() => tx(w(S1), pad, PadAbi, "buy", [t, 150n * M, max, dl], max), () => tx(w(S2), pad, PadAbi, "buy", [t, 150n * M, max, dl], max)), ["success", "success"]); }
  const seen = { success: 0, reverted: 0, payouts: 0 };
  for (let step = 0; step < STEPS; step++) {
    const op = rnd(6), bE = await bal(t, Ew.address);
    let s;
    if (op === 0) { // in: from each twin's source
      const a = BigInt(1 + rnd(20)) * M / 2n;
      s = await twin(() => tx(w(S1), t, Token.abi, "transfer", [Ew.address, a]), () => tx(w(S2), t, Token.abi, "transfer", [V, a]));
    } else if (op === 1) { // out: to each twin's sink, sometimes everything, sometimes leaving dust
      const pick = rnd(4), a = pick === 0 ? bE : pick === 1 && bE > 500n * E ? bE - 500n * E : (bE * BigInt(1 + rnd(99))) / 100n;
      s = await twin(() => tx(wE, t, Token.abi, "transfer", [K1.address, a]), () => tx(wV, t, Token.abi, "transfer", [K2.address, a]));
    } else if (op === 2) { // buy: the wallet for itself, the vault through the address the pad lets name any buyer (a stand-in here)
      const a = BigInt(1 + rnd(10)) * M, { max, dl } = await buyArgs(a);
      s = await twin(() => tx(wE, pad, PadAbi, "buy", [t, a, max, dl], max), () => tx(w(zapAcct), pad, PadAbi, "buyFor", [t, a, max, V, dl], max));
    } else if (op === 3) { // sell to itself
      const a = bE === 0n ? M : (bE * BigInt(1 + rnd(60))) / 100n, dl = await later();
      s = await twin(() => tx(wE, pad, PadAbi, "sell", [t, a, 0n, Ew.address, dl]), () => tx(wV, pad, PadAbi, "sell", [t, a, 0n, V, dl]));
    } else if (op === 4) { // time passes
      await tick([30, 700, 1900, 86400][rnd(4)]);
    } else { // a holder payout by a third party, alone in its block
      const before = [await pub.getBalance({ address: Ew.address }), await pub.getBalance({ address: V })];
      // with automine on, the chain answers a reverting send with an error; NothingToSettle just means no pot yet
      const hash = await tx(w(carol), pad, PadAbi, "payout", [t]).catch((e) => { if (/NothingToSettle/.test(e.message)) return null; throw e; });
      const r = hash && (await pub.waitForTransactionReceipt({ hash }));
      if (r?.status === "success") {
        const dE = (await pub.getBalance({ address: Ew.address })) - before[0], dV = (await pub.getBalance({ address: V })) - before[1];
        assert.equal(dE, dV, `step ${step}: rewards differ (wallet ${dE}, vault ${dV})`);
        if (dE > 0n) seen.payouts++;
      }
    }
    if (s) { assert.equal(s[0], s[1], `step ${step} op ${op}: wallet ${s[0]}, vault ${s[1]}`); seen[s[0]]++; }
    assert.equal(await bal(t, Ew.address), await bal(t, V), `step ${step}: balances differ`);
    const mem = (await read(t, Token.abi, "members")).map((x) => x.toLowerCase());
    assert.equal(mem.includes(Ew.address.toLowerCase()), mem.includes(V.toLowerCase()), `step ${step}: membership differs`);
  }
  console.log(`parity: ${STEPS} steps, ${seen.success} mined and ${seen.reverted} refused twin pairs, ${seen.payouts} payouts with a reward`);
  assert.ok(seen.success > 0 && seen.reverted > 0, "the run exercised both outcomes");
});

// ── migration (LatchDropV5) ─────────────────────────────────────────────────
// An old coin: 1,000M minted, 100M burned, so 900M circulate. alice holds 300M, bob 100M. On the (mock) Hub it has been
// connected 8 days, with six snapshots and 10 HYPE of depth, and `owner` is its steward.
const DAY = 86400n, RELEASE = 30n * DAY;
async function oldCoin(owner, feeBps = 0n) {
  const o = await deploy(OldCoin, [owner, feeBps]);
  await send(deployer, o, OldCoin.abi, "mint", [owner, 500n * M]);
  await send(deployer, o, OldCoin.abi, "mint", [DEAD, 100n * M]);
  await send(deployer, o, OldCoin.abi, "mint", [alice.address, 300n * M]);
  await send(deployer, o, OldCoin.abi, "mint", [bob.address, 100n * M]);
  await send(deployer, hub, StewardHub.abi, "setCoin", [o, owner, (await now()) - 8n * DAY, 6, 10n * E]);
  return o;
}
const swapIn = async (a, t, o, amount, minOut = 0n, to = a.address) => {
  await send(a, o, OldCoin.abi, "approve", [drop, amount]);
  return send(a, drop, Drop.abi, "migrate", [t, amount, minOut, to]);
};
const release = (t, who) => send(keeper, drop, Drop.abi, "release", [t, who]); // anyone can release for a wallet
const near = (a, b, tol, msg) => assert.ok((a > b ? a - b : b - a) <= tol, `${msg}: ${a} vs ${b}`);

test("migration: set aside at launch at a fixed rate, old coins burned, new coins released over 30 days, the rest burned after 90 days", async () => {
  const o = await oldCoin(creator.address);
  const r = await launchR({ migrate: { from: o, bps: 6000 } });
  const t = events(r, PadAbi, "Launched")[0].args.token;
  assert.equal(events(r, PadAbi, "MigrationOpened")[0].args.amount, 600n * M);
  const m = await read(drop, Drop.abi, "migrations", [t]);
  assert.equal(m[0].toLowerCase(), o.toLowerCase());
  assert.equal(m[2], 900n * M, "rate base: circulating supply of the old coin at launch");
  assert.equal(m[7], 500n * M, "what the launcher's wallet held of the old coin at launch is recorded");
  assert.equal(await bal(t, drop), 600n * M);
  assert.equal((await curve(t)).tokenReserve <= 400n * M, true, "the set-aside is not on the curve");
  const mcap = await read(pad, PadAbi, "mcapOf", [t]);
  assert.ok(mcap > 74n * E && mcap < 76n * E, `opening cap ≈ virtual ÷ (1 − 60%) = 75 HYPE, got ${mcap}`);
  assert.equal(await read(drop, Drop.abi, "quoteMigrate", [t, 300n * M]), 200n * M);
  const d0 = await bal(o, DEAD);
  await swapIn(alice, t, o, 300n * M);
  assert.equal(await bal(t, alice.address), 0n, "nothing arrives at once");
  assert.equal((await read(drop, Drop.abi, "vests", [t, alice.address]))[0], 200n * M);
  assert.equal(await bal(o, alice.address), 0n);
  assert.equal((await bal(o, DEAD)) - d0, 300n * M, "old coins went to the burn address");
  await tick(15n * DAY);
  near(await read(drop, Drop.abi, "releasable", [t, alice.address]), 100n * M, M / 100n, "half after 15 days");
  await release(t, alice.address);
  near(await bal(t, alice.address), 100n * M, M / 100n, "released to alice, by anyone");
  await send(bob, o, OldCoin.abi, "approve", [drop, 100n * M]);
  await reverts(bob, drop, Drop.abi, "migrate", [t, 100n * M, 70n * M, bob.address], undefined, "NothingIn"); // minOut
  await swapIn(bob, t, o, 100n * M, 66n * M, carol.address); // to another wallet
  await tick(RELEASE);
  await release(t, alice.address);
  await release(t, carol.address);
  assert.equal(await bal(t, alice.address), 200n * M, "all of it after 30 days");
  assert.equal(await bal(t, carol.address), (100n * M * 600n) / 900n);
  await reverts(keeper, drop, Drop.abi, "release", [t, carol.address], undefined, "NothingIn");
  await sell(carol, t, M); // migrated coins trade like any others
  await reverts(keeper, drop, Drop.abi, "sweepMigration", [t], undefined, "StillOpen");
  await reverts(keeper, drop, Drop.abi, "openMigration", [t, o, 1n, creator.address], undefined, "NotPad");
  await send(creator, o, OldCoin.abi, "transfer", [dave.address, 30n * M]);
  await swapIn(dave, t, o, 30n * M); // a late swap: still releasing when the window closes
  await tick(90n * DAY);
  await send(creator, o, OldCoin.abi, "approve", [drop, M]);
  await reverts(creator, drop, Drop.abi, "migrate", [t, M, 0n, creator.address], undefined, "Closed");
  const left = await read(drop, Drop.abi, "migrationLeft", [t]);
  const n0 = await bal(t, DEAD);
  await send(keeper, drop, Drop.abi, "sweepMigration", [t]);
  assert.equal((await bal(t, DEAD)) - n0, left, "the sweep burns only what nobody swapped for");
  await release(t, dave.address);
  assert.equal(await bal(t, dave.address), 20n * M, "coins already swapped are still paid after the sweep");
  assert.equal(await bal(t, drop), 0n);
  await reverts(keeper, drop, Drop.abi, "sweepMigration", [t], undefined, "Closed");
});

test("migration: two swaps to one wallet join, ending at the amount-weighted end; a dust swap barely moves it", async () => {
  const o = await oldCoin(creator.address);
  const t = await launch({ migrate: { from: o, bps: 9000 } }); // 900M for 900M: one for one
  await swapIn(alice, t, o, 150n * M);
  await tick(15n * DAY);
  await swapIn(alice, t, o, 150n * M); // pays the first half of the first swap, then joins
  near(await bal(t, alice.address), 75n * M, M / 100n, "the first swap's released half is paid on the second swap");
  const v = await read(drop, Drop.abi, "vests", [t, alice.address]);
  const at = await now();
  near(v[2] - at, (75n * 15n * DAY + 150n * 30n * DAY) / 225n, 5n, "end = weighted average of 15 and 30 days ahead");
  await swapIn(bob, t, o, 1n * E, 0n, alice.address); // someone else adds dust
  const v2 = await read(drop, Drop.abi, "vests", [t, alice.address]);
  assert.ok(v2[2] - v[2] < 60n, "dust moves alice's end by under a minute");
  await tick(30n * DAY);
  await release(t, alice.address);
  assert.equal(await bal(t, alice.address), 300n * M + 1n * E, "everything swapped is paid in the end");
});

test("migration: only the old coin's Hub steward can launch it, for a coin 7 days on the Hub with six snapshots and 5 HYPE of depth, one at a time", async () => {
  const o = await oldCoin(dave.address); // dave is its steward, creator launches
  const L = (from = o) => [base({ migrate: { from, bps: 5000 } })];
  const why = (from, who) => read(drop, Drop.abi, "canMigrate", [from, who]);
  assert.equal(await why(o, creator.address), 5);
  await reverts(creator, pad, PadAbi, "launch", L(), LAUNCH_FEE, "CantMigrate");
  const set = async (imported, snaps, depth) => send(deployer, hub, StewardHub.abi, "setCoin", [o, creator.address, imported, snaps, depth]);
  const t0 = await now();
  await set(0n, 6, 10n * E);
  assert.equal(await why(o, creator.address), 1, "not on the Hub");
  await set(t0 - 6n * DAY, 6, 10n * E);
  assert.equal(await why(o, creator.address), 2, "on the Hub under 7 days");
  await set(t0 - 8n * DAY, 5, 10n * E);
  assert.equal(await why(o, creator.address), 3, "fewer than six snapshots");
  await set(t0 - 8n * DAY, 6, 5n * E - 1n);
  assert.equal(await why(o, creator.address), 4, "under 5 HYPE in its pool");
  await reverts(creator, pad, PadAbi, "launch", L(), LAUNCH_FEE, "CantMigrate");
  await set(t0 - 8n * DAY, 6, 5n * E);
  assert.equal(await why(o, creator.address), 0);
  await send(creator, pad, PadAbi, "launch", L(), LAUNCH_FEE);
  assert.equal(await why(o, creator.address), 6, "already migrating");
  await reverts(creator, pad, PadAbi, "launch", L(), LAUNCH_FEE, "CantMigrate");
  await tick(90n * DAY + 1n);
  assert.equal(await why(o, creator.address), 0, "free again once that migration has closed");
  await reverts(creator, pad, PadAbi, "launch", [base({ migrate: { from: alice.address, bps: 5000 } })], LAUNCH_FEE, "BadOldCoin"); // not a contract
});

test("migration: settings the pad refuses", async () => {
  const o = await oldCoin(creator.address);
  const bad = (x) => reverts(creator, pad, PadAbi, "launch", [base(x)], LAUNCH_FEE, "BadDrop");
  await bad({ migrate: { from: o, bps: 0 } });
  await bad({ migrate: { from: ZERO, bps: 1000 } });
  await bad({ migrate: { from: o, bps: 9001 } });
  const { root } = tree([[alice.address, M], [bob.address, M]]);
  await bad({ migrate: { from: o, bps: 8600 }, dropCfg: { bps: 500, root, holdersOf: latch, snapshotBlock: 1n } });
  await send(creator, pad, PadAbi, "launch", [base({ migrate: { from: o, bps: 8500 }, dropCfg: { bps: 500, root, holdersOf: latch, snapshotBlock: 1n } })], LAUNCH_FEE);
});

test("migration with a holder drop: each pays from its own share", async () => {
  const o = await oldCoin(creator.address);
  const list = [[alice.address, 10n * M], [bob.address, 40n * M]];
  const { root, proof } = tree(list);
  const t = await launch({ migrate: { from: o, bps: 4500 }, dropCfg: { bps: 500, root, holdersOf: latch, snapshotBlock: 1n } });
  assert.equal(await bal(t, drop), 500n * M);
  await send(keeper, drop, Drop.abi, "claim", [t, bob.address, 40n * M, proof(1)]);
  await swapIn(alice, t, o, 300n * M);
  await tick(RELEASE + 1n);
  await release(t, alice.address);
  assert.equal(await bal(t, alice.address), 150n * M);
  const n0 = await bal(t, DEAD);
  await send(keeper, drop, Drop.abi, "sweep", [t]); // the drop's leftover only
  assert.equal((await bal(t, DEAD)) - n0, 10n * M);
  assert.equal(await read(drop, Drop.abi, "migrationLeft", [t]), 300n * M);
  await swapIn(bob, t, o, 100n * M); // the migration is still open and still funded
  await tick(RELEASE);
  await release(t, bob.address);
  assert.equal(await bal(t, bob.address), 40n * M + 50n * M);
});

test("migration releases pass a lock-up, an opening time, a wallet cap and the venue lock; the rules bind the coins after", async () => {
  const o = await oldCoin(creator.address);
  const nowS = await now();
  const c = claims({ flags: 32 | 4 | 2, unlockTs: nowS + 30n * 86400n, openTs: nowS + 10n * 86400n, capStart: 10n * M, capEnd: 10n * M });
  const t = await launch({ claims: c, rules: [{ id: R.VenueLock, params: "0x", fromStage: 0, untilStage: 0 }], migrate: { from: o, bps: 6000 } });
  await swapIn(alice, t, o, 300n * M);
  await tick(5n * DAY);
  await release(t, alice.address); // about 33M: over three times the wallet cap, before opening, during the lock-up
  assert.ok((await bal(t, alice.address)) > 30n * M);
  await reverts(alice, t, Token.abi, "transfer", [bob.address, M], undefined, "NotOpenYet");
});

test("migration: a fee-taking old coin pays on what reached the burn address, a coin that adds to the burn address pays on what left the sender, a supply that grew runs out first-come", async () => {
  const f = await oldCoin(creator.address, 200n); // 2% fee on each transfer (the mints skip it)
  const t = await launch({ migrate: { from: f, bps: 6000 } });
  await swapIn(alice, t, f, 300n * M);
  assert.equal((await read(drop, Drop.abi, "vests", [t, alice.address]))[0], (294n * M * 600n) / 900n);
  const g = await oldCoin(creator.address);
  const tg = await launch({ migrate: { from: g, bps: 6000 } });
  await send(deployer, g, OldCoin.abi, "setDeadBonus", [1000n]); // each transfer also mints 10% more to the burn address
  await swapIn(alice, tg, g, 300n * M);
  assert.equal((await read(drop, Drop.abi, "vests", [tg, alice.address]))[0], 200n * M, "paid on the 300M that left alice, not the 330M that arrived");
  const o = await oldCoin(creator.address);
  const t2 = await launch({ migrate: { from: o, bps: 6000 } });
  await send(deployer, o, OldCoin.abi, "mint", [carol.address, 900n * M]); // the old supply doubles after launch
  await send(creator, o, OldCoin.abi, "transfer", [carol.address, 500n * M]);
  await swapIn(carol, t2, o, 900n * M); // 600M new: the whole set-aside
  await send(alice, o, OldCoin.abi, "approve", [drop, 300n * M]);
  await reverts(alice, drop, Drop.abi, "migrate", [t2, 300n * M, 0n, alice.address], undefined, "Overdrawn");
});

test("audits/24 H-1: a contract posing as both pad and coin can't open a migration or a drop on the drop; the steward's launch still works", async () => {
  const Fake = A("MockFakePadCoin");
  const o = await oldCoin(creator.address);
  const fake = await deploy(Fake), FA = [...Fake.abi, ...Drop.abi.filter((e) => e.type === "error")];
  await reverts(keeper, fake, FA, "attackV5", [drop, o, creator.address], undefined, "NotPad");
  await reverts(keeper, fake, FA, "attackOpen", [drop], undefined, "NotPad");
  assert.equal(await read(drop, Drop.abi, "canMigrate", [o, creator.address]), 0);
  assert.equal((await read(drop, Drop.abi, "pad")).toLowerCase(), pad.toLowerCase());
});
