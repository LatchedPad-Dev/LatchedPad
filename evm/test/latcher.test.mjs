// Latchers (scan/latcher.mjs, PLAN-LATCHERS.md) against the v5 launcher on a private hardhat chain: the Latcher keys,
// one pass that runs a coin's routines from its own gas wallet (stage move, holder payout, Snowball roll, buy-and-burn),
// signed reports checked with release/release.mjs verify-doc, a Latcher with no gas, and --dry.
// The v5 setup is v5.test.mjs's. Needs scan/ and release/ with their packages installed. Run from evm/: node --test test/latcher.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, decodeEventLog, BaseError, ContractFunctionRevertedError, keccak256, parseAbi, encodeAbiParameters, concat, getContractAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";

const PORT = 18592, RPC = `http://127.0.0.1:${PORT}`;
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
// KEEP_CHAIN=1 leaves the chain running and writes its addresses to /tmp/latcher-chain.json (to look at the coin page against it)
after(() => { if (process.env.KEEP_CHAIN) { fs.writeFileSync("/tmp/latcher-chain.json", JSON.stringify({ RPC, pad, weth, hub, drop, OUTDIR, KEYDIR })); node.unref(); return; } try { process.kill(-node.pid); } catch { node?.kill(); } });

// ── Latchers ─────────────────────────────────────────────────────────────────
const SCAN = new URL("../../scan/", import.meta.url).pathname;
const RELEASE = new URL("../../release/release.mjs", import.meta.url).pathname;
const KEYDIR = fs.mkdtempSync("/tmp/latcher-keys-") + "/k", OUTDIR = fs.mkdtempSync("/tmp/latcher-out-");
const latcher = (args, extra = {}) => spawnSync(process.execPath, ["latcher.mjs", ...args], { cwd: SCAN, encoding: "utf8", env: { ...process.env, RPC, CHAIN_ID: "31337", V5: pad, HUB: hub, WHYPE: weth, LATCHER_KEYS: KEYDIR, OUT: OUTDIR, START_BLOCKS: "100000", DAILY_GAS_HYPE: "1", ...extra } });
const outOf = (t) => JSON.parse(fs.readFileSync(`${OUTDIR}/${t.toLowerCase()}.json`, "utf8"));
const verify = (doc) => { const f = `${OUTDIR}/check-${Date.now()}.json`; fs.writeFileSync(f, JSON.stringify(doc)); return spawnSync(process.execPath, [RELEASE, "verify-doc", f, `${KEYDIR}/pub.json`], { encoding: "utf8" }); };
let PUB;

test("Latcher keys: three fresh seeds, made once and never overwritten; the report keys print", () => {
  const r = latcher(["keys", KEYDIR]);
  assert.equal(r.status, 0, r.stderr);
  PUB = JSON.parse(r.stdout);
  assert.equal(PUB.domain, "latchedpad/latcher/v1");
  assert.match(PUB.ed25519, /^[0-9a-f]{64}$/);
  for (const f of ["ed25519.seed", "mldsa65.seed", "gas.seed"]) assert.equal(fs.statSync(`${KEYDIR}/${f}`).mode & 0o777, 0o600, f);
  const again = latcher(["keys", KEYDIR]);
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /refusing to overwrite/);
  assert.deepEqual(JSON.parse(latcher(["pubkeys"]).stdout), PUB);
  fs.writeFileSync(`${KEYDIR}/pub.json`, JSON.stringify(PUB));
});

test("one pass: the stage moves, holders are paid, the Snowball rolls and the burn pot burns, all from the coin's own gas wallet", async () => {
  const stages = [stage(0n, 100, 2000, 4000, 1000), stage(40n * E, 100, 2000, 4000, 1000)];
  const t = await launch({ stages, name: "Watched", symbol: "WAT" });
  await buy(alice, t, M);
  await buy(bob, t, 150n * M); // past the stage mark; 15% of the supply in one move
  await tick(3700); // the stage hold, a finished payout half hour and the roll interval have all passed
  const gas = latcher(["gas", t]).stdout.trim();
  assert.match(gas, /^0x[0-9a-fA-F]{40}$/);
  assert.notEqual(gas.toLowerCase(), latcher(["gas", alice.address]).stdout.trim().toLowerCase(), "each coin has its own wallet");
  await tc.setBalance({ address: gas, value: parseEther("1") });
  const b = await curve(t);
  assert.equal(b.stage, 0);
  const r = latcher(["--once"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const a = await curve(t);
  assert.equal(a.stage, 1, `moved up a stage\n${r.stdout}`);
  assert.ok(a.rewardsPaid > b.rewardsPaid, `paid holders\n${r.stdout}`);
  assert.ok(a.rolled > b.rolled, `rolled\n${r.stdout}`);
  assert.ok(a.burned > b.burned, `bought back and burned\n${r.stdout}`);
  assert.equal(await pub.getTransactionCount({ address: gas }), 4, `four routines, all from the coin's gas wallet
${r.stdout}`);
  assert.ok((await pub.getBalance({ address: gas })) > 0n);
  const o = outOf(t);
  assert.equal(o.status.gasWallet.toLowerCase(), gas.toLowerCase());
  assert.equal(o.status.launcher, "v5");
  assert.equal(o.status.runsRoutines, true);
  for (const k of ["advanceStage", "payout", "roll", "buyBurn"]) assert.equal(o.status.routines[k]?.ok, true, k);
  const move = o.reports.find((x) => x.type === "move");
  assert.ok(move, "the 15% buy is reported");
  assert.match(move.detail, /received 15(\.\d+)?% of the supply/);
  // a second pass sees the stage change the first one made
  assert.equal(latcher(["--once"]).status, 0);
  const st = outOf(t).reports.find((x) => x.type === "stage");
  assert.ok(st, "the stage change is reported");
  assert.equal(st.title, "Moved to stage 2");
  // every report is signed for its coin, and checks with release.mjs verify-doc
  for (const x of outOf(t).reports) {
    assert.equal(x.coin.toLowerCase(), t.toLowerCase());
    assert.equal(x.chainId, 31337);
    const v = verify(x);
    assert.equal(v.status, 0, v.stdout + v.stderr);
  }
  const forged = { ...st, coin: alice.address };
  assert.notEqual(verify(forged).status, 0, "a report moved to another coin fails");
  assert.notEqual(verify({ ...st, title: "Moved to stage 3" }).status, 0, "an edited report fails");
});

test("a Latcher with no gas sends nothing and says so once a day, naming the wallet anyone can top up", async () => {
  const t = await launch({ name: "Dry", symbol: "DRY" });
  await buy(alice, t, 20n * M);
  await tick(3700);
  const b = await curve(t);
  const gas = latcher(["gas", t]).stdout.trim();
  assert.equal(latcher(["--once"]).status, 0);
  assert.equal(latcher(["--once"]).status, 0);
  const a = await curve(t);
  assert.equal(a.rolled, b.rolled);
  assert.equal(a.rewardsPaid, b.rewardsPaid);
  assert.equal(await pub.getTransactionCount({ address: gas }), 0);
  const low = outOf(t).reports.filter((x) => x.type === "gas");
  assert.equal(low.length, 1, "one report a day");
  assert.ok(low[0].detail.includes(gas), "names the gas wallet");
});

test("--dry signs nothing and sends nothing", async () => {
  const t = await launch({ name: "Quiet", symbol: "QT" });
  await buy(bob, t, 200n * M);
  await tick(3700);
  const gas = latcher(["gas", t]).stdout.trim();
  await tc.setBalance({ address: gas, value: parseEther("1") });
  const b = await curve(t);
  const r = latcher(["--once", "--dry"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /would roll the Snowball/);
  assert.equal((await curve(t)).rolled, b.rolled);
  assert.equal(fs.existsSync(`${OUTDIR}/${t.toLowerCase()}.json`), false);
});
