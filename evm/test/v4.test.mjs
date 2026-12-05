// The v4 launcher end to end on a private hardhat chain with real Uniswap v3: market-cap stages (fee and split per
// stage), rules that switch on and off by stage, up to five payees, referrals, the loyalty fee, the holder drop
// (Merkle claim and sweep), the launch's first pool swap, and launch validation.
// Run: node --test test/v4.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, decodeEventLog, BaseError, ContractFunctionRevertedError, keccak256, parseAbi, encodeAbiParameters, concat } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";

const PORT = 18561, RPC = `http://127.0.0.1:${PORT}`;
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const UNI = process.env.UNI || new URL("../node_modules/@uniswap", import.meta.url).pathname;
const U = (p) => JSON.parse(fs.readFileSync(`${UNI}/${p}`));
const Factory = U("v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json");
const PoolArt = U("v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json");
const NPM = U("v3-periphery/artifacts/contracts/NonfungiblePositionManager.sol/NonfungiblePositionManager.json");
const Token = A("LatchTokenV4"), Core = A("LatchPadV4"), Ext = A("LatchPadV4Ext"), Drop = A("LatchDrop"), Weth = A("WHYPE9"), Coin = A("MockCoin");
const RULES = ["RuleFomoBuys", "RuleSellCooldown", "RuleDailySellCap", "RuleAntiBundle", "RuleHolderGated", "RuleBlocklist", "RuleAllowlist", "RuleWalletsOnly", "RuleVenueLock", "RuleNoDust", "RuleRedLight", "RuleLatchOnly"];
const R = Object.fromEntries(RULES.map((n, i) => [n.replace("Rule", ""), i]));
const ruleArts = RULES.map(A);
const merge = (...abis) => { const out = [], seen = new Set(); for (const e of abis.flat()) { const k = `${e.type}:${e.name}:${(e.inputs || []).map((i) => i.type).join(",")}`; if (e.type === "constructor" || seen.has(k)) continue; seen.add(k); out.push(e); } return out; };
const ERRS = [Token, Drop, ...ruleArts].flatMap((x) => x.abi.filter((e) => e.type === "error"));
const PadAbi = merge(Core.abi, Ext.abi, ERRS);
Token.abi = merge(Token.abi, ERRS);
Drop.abi = merge(Drop.abi, ERRS);
const ERC20 = parseAbi(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"]);
const SwapAbi = parseAbi(["event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)"]);

const acct = () => privateKeyToAccount(generatePrivateKey());
const [deployer, creator, alice, bob, carol, dave, keeper, treasury, p1, p2, p3, p4, p5] = Array.from({ length: 13 }, acct);
const chain = { ...hardhat, id: 31337 };
const pub = createPublicClient({ chain, transport: http(RPC) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC) });
const E = 10n ** 18n, SUPPLY = 1_000_000_000n * E, M = 1_000_000n * E, DEAD = "0x000000000000000000000000000000000000dEaD", ZERO = "0x0000000000000000000000000000000000000000";
const LAUNCH_FEE = parseEther("0.1");
const NOFEE = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
let node, pad, weth, latch, factory, npm, drop, rules = [];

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

function base(o = {}) {
  return {
    name: "Vee", symbol: "V4", uri: "", supply: SUPPLY, claims: claims(), quote: weth, virtualQuote: 30n * E,
    sniperBps: 0, sniperSecs: 0, rules: [], stages: ONE_STAGE, payees: [{ to: creator.address, bps: 10000 }],
    extra: { refBps: 0, loyaltyBps: 0, loyaltySecs: 0 }, dropCfg: noDrop, ...o,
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
  for (const a of [deployer, creator, alice, bob, carol, dave, keeper]) await tc.setBalance({ address: a.address, value: parseEther("1000000") });
  weth = await deploy(Weth);
  latch = await deploy(Coin);
  factory = await deploy(Factory);
  npm = await deploy(NPM, [factory, weth, deployer.address]);
  for (const art of ruleArts) rules.push(await deploy(art));
  drop = await deploy(Drop);
  const impl = await deploy(Token);
  const lp = { manager: weth, fee: 3000, tickSpacing: 60, hooks: ZERO };
  const common = [impl, LAUNCH_FEE, weth, latch, treasury.address, ZERO, ZERO, factory, npm, keccak256(PoolArt.bytecode), lp, drop];
  const ext = await deploy(Ext, common);
  pad = await deploy(Core, [...common, rules, [drop], ext]);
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
