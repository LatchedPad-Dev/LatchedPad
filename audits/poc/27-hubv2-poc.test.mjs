// Review 27 PoCs (Hub v2 separate review). Setup copied from evm/test/hubv2.test.mjs (same deploy order as mainnet).
// Copy into evm/test/ and run from evm/: PORT=<free port> node --test test/27-hubv2-poc.test.mjs
// Needs pq/build (node scripts/compile.mjs in pq/). Run from evm/: node --test test/hubv2.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, decodeEventLog, BaseError, ContractFunctionRevertedError, keccak256, parseAbi,
  encodeAbiParameters, toHex, stringToHex, getContractAddress, toFunctionSelector } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";
import * as L from "../../pq/js/lms.mjs";
import { canaryTarget } from "../../pq/js/canary-target.mjs";

const PORT = Number(process.env.PORT || 18587), RPC = `http://127.0.0.1:${PORT}`;
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const PQ = (n) => JSON.parse(fs.readFileSync(new URL(`../../pq/build/${n}.json`, import.meta.url)));
const UNI = process.env.UNI || new URL("../node_modules/@uniswap", import.meta.url).pathname;
const U = (p) => JSON.parse(fs.readFileSync(`${UNI}/${p}`));
const Factory = U("v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json");
const PoolArt = U("v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json");
const NPM = U("v3-periphery/artifacts/contracts/NonfungiblePositionManager.sol/NonfungiblePositionManager.json");
const TokenArt = A("LatchTokenV6"), CoreArt = A("LatchPadV6"), Ext = A("LatchPadV5Ext"), DropArt = A("LatchDropV6"), WalletsOnlyV5 = A("RuleWalletsOnlyV5"), ZapArt = A("LatchZapV6"), WalletsOnlyV6 = A("RuleWalletsOnlyV6");
const Hub2 = A("LatchHubV2"), Locks2 = A("LatchLocksV2"), All2 = A("LatchAlliancesV2");
const OldCoin = A("MockOldCoin"), StewardHub = A("MockStewardHub"), Weth = A("WHYPE9"), CCoin = A("MockCreatorCoin"), Trader = A("MockV3Trader");
const VaultArt = PQ("LatchPQVaultV2"), VF = PQ("LatchPQVaultFactoryV2"), Canary = PQ("LatchCanary"), PqMock = PQ("MockLatch");
const RULES = ["RuleFomoBuys", "RuleSellCooldown", "RuleDailySellCap", "RuleAntiBundle", "RuleHolderGated", "RuleBlocklist", "RuleAllowlist", "RuleWalletsOnly", "RuleVenueLock", "RuleNoDust", "RuleRedLight", "RuleLatchOnly"];
const ruleArts = RULES.map((n) => (n === "RuleWalletsOnly" ? WalletsOnlyV5 : A(n)));
const merge = (...abis) => { const out = [], seen = new Set(); for (const e of abis.flat()) { const k = `${e.type}:${e.name}:${(e.inputs || []).map((i) => i.type).join(",")}`; if (e.type === "constructor" || seen.has(k)) continue; seen.add(k); out.push(e); } return out; };
const ERRS = [TokenArt, DropArt, VaultArt, VF, Hub2, Locks2, All2, ...ruleArts].flatMap((x) => x.abi.filter((e) => e.type === "error"));
const PadAbi = merge(CoreArt.abi, Ext.abi, ERRS), TokenAbi = merge(TokenArt.abi, ERRS), VaultAbi = merge(VaultArt.abi, ERRS);
const HubAbi = merge(Hub2.abi, ERRS), LocksAbi = merge(Locks2.abi, ERRS), AllAbi = merge(All2.abi, ERRS);
const ERC20 = parseAbi(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)", "function totalSupply() view returns (uint256)"]);

const acct = () => privateKeyToAccount(generatePrivateKey());
const [deployer, creator, creator2, alice, bob, keeper, treasury, owner, relayer, lp] = Array.from({ length: 10 }, acct);
const VAULT_IMPL = "0x" + "5a".repeat(20);
const cloneCode = (impl) => `0x363d3d373d3d3d363d73${impl.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`;
const VAULT_HASH = keccak256(cloneCode(VAULT_IMPL));
const chain = { ...hardhat, id: 31337 };
const pub = createPublicClient({ chain, transport: http(RPC) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC) });
const E = 10n ** 18n, SUPPLY = 1_000_000_000n * E, M = 1_000_000n * E, DEAD = "0x000000000000000000000000000000000000dEaD", ZERO = "0x0000000000000000000000000000000000000000";
const LOCKS_V1 = "0x" + "4c".repeat(20); // the first LatchLocks: a vaults-only coin refuses it (LatchTokenV6.LOCKS)
const DAY = 86400n, HOUR = 3600n, VAULTS_ONLY = 1 << 7;
const LAUNCH_FEE = parseEther("0.1");
const NOFEE = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
let node, pad, weth, latch, factory, npm, trader, drop, oldHub, vf, impl2, VAULT2_HASH, hub, locks, all, rules = [];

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
  try { await pub.simulateContract({ account: a, address, abi, functionName, args, value, gas: 15_000_000n }); }
  catch (e) {
    const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
    const got = r?.data?.errorName ?? r?.reason ?? String(e.shortMessage);
    if (name) assert.equal(got, name);
    return got;
  }
  assert.fail(`${functionName} should revert${name ? ` with ${name}` : ""}`);
}
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const H = (fn, args) => read(hub, HubAbi, fn, args), LK = (fn, args) => read(locks, LocksAbi, fn, args);
const now = async () => (await pub.getBlock()).timestamp;
const later = async () => (await now()) + 3600n;
const tick = async (s) => { await tc.increaseTime({ seconds: Number(s) }); await tc.mine({ blocks: 1 }); };
const events = (r, abi, name) => r.logs.map((l) => { try { return decodeEventLog({ abi, ...l }); } catch { return null; } }).filter((x) => x?.eventName === name);
const bal = (t, who) => read(t, ERC20, "balanceOf", [who]);
const hype = (a) => pub.getBalance({ address: a.address ?? a });
const near = (a, b, tolBps, msg) => { const d = a > b ? a - b : b - a; assert.ok(d * 10_000n <= b * tolBps, `${msg}: ${a} vs ${b}`); };
const lc = (x) => x.toLowerCase();
const isqrt = (n) => { if (n < 2n) return n; let x = n, y = (x + 1n) / 2n; while (y < x) { x = y; y = (x + n / x) / 2n; } return x; };
const claims = (o = {}) => ({ flags: 0, maxTx: 0n, capStart: 0n, capEnd: 0n, rampSecs: 0, openTs: 0n, unlockTs: 0n, hoursStart: 0, hoursEnd: 0, weekdayMask: 0, lot: 0n, ...o });
const enc = (types, vals) => encodeAbiParameters(types.map((t) => ({ type: t })), vals);
const stage = (mcap, feeBps, creatorBps, rewardsBps, burnBps) => ({ mcap, feeBps, creatorBps, rewardsBps, burnBps });
const noDrop = { bps: 0, root: "0x" + "00".repeat(32), holdersOf: ZERO, snapshotBlock: 0n };
const noMigrate = { from: ZERO, bps: 0, windowDays: 0 };
function base(o = {}) {
  return {
    name: "Vee", symbol: "V6", uri: "", supply: SUPPLY, claims: claims(), quote: weth, virtualQuote: 30n * E,
    sniperBps: 0, sniperSecs: 0, rules: [], stages: [stage(0n, 100, 3000, 4000, 1000)], payees: [{ to: creator.address, bps: 10000 }],
    extra: { refBps: 0, loyaltyBps: 0, loyaltySecs: 0 }, dropCfg: noDrop, pqCommit: "0x" + "00".repeat(32), migrate: noMigrate, ...o,
  };
}
const tokenOf = (r) => events(r, PadAbi, "Launched")[0].args.token;
async function launch(o, from = creator) { return tokenOf(await send(from, pad, PadAbi, "launch", [base(o)], LAUNCH_FEE)); }

// ── vault v2 with one LMS key; cold-key actions run at once in a vault that isn't COMMITTED ──────────────────────
const sha = (b) => new Uint8Array(createHash("sha256").update(b).digest());
function lmsKey() { const I = randomBytes(16), SEED = randomBytes(32); return { alg: 1, I, SEED, k: L.keygen(sha, I, SEED), next: 0 }; }
const DOMAIN = stringToHex("LATCH-PQVAULT-v2", { size: 32 });
const ACTION = [{ type: "tuple", components: [{ name: "kind", type: "uint8" }, { name: "payload", type: "bytes" }] }];
const msgFor = (vault, index, deadline, kind, ph) => sha(Buffer.from(encodeAbiParameters(
  [{ type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "uint32" }, { type: "uint64" }, { type: "uint8" }, { type: "bytes32" }],
  [DOMAIN, 31337n, vault, index, BigInt(deadline), kind, ph]).slice(2), "hex"));
const K = { SEND_NFT: 2, LOCK: 5, LOCK_BORROW: 6, LOCK_LIST: 7, BUY_CURVE: 19, HUB_REDEEM: 31 };
const act = (kind, types, vals) => ({ kind, payload: enc(types, vals) });
const policy = (key) => ({ alg: 1, lmsI: toHex(key.I), lmsRoot: toHex(key.k.root), owner: owner.address, delay: 48 * 3600, startLocked: false,
  lockOnCanary: false, committed: false, bounty: 0n, freezeHashes: [] });
async function newVault(hypeAmt = "10") {
  const key = lmsKey(), P = policy(key);
  const v = await read(vf, VF.abi, "vaultAddress", [P]);
  await send(relayer, vf, VF.abi, "deploy", [P]);
  await tc.setBalance({ address: v, value: parseEther(hypeAmt) });
  return { v, key };
}
async function cold(V, a, { ok = true } = {}) {
  const deadline = Number(await now()) + 3600, index = V.key.next++;
  const ph = keccak256(encodeAbiParameters(ACTION, [a]));
  const sig = toHex(L.sign(sha, V.key.k, V.key.SEED, index, msgFor(V.v, index, deadline, a.kind, ph), randomBytes(32)));
  const args = [a, BigInt(deadline), sig];
  if (!ok) { V.key.next--; return reverts(relayer, V.v, VaultAbi, "executePQ", args); }
  return send(relayer, V.v, VaultAbi, "executePQ", args);
}
async function vBuy(V, t, out) {
  const [cost, fee] = await read(pad, PadAbi, "quoteBuy", [t, out]);
  return cold(V, act(K.BUY_CURVE, ["uint8", "address", "address", "uint256", "uint256", "uint256"], [6, t, ZERO, out, cost + fee, await later()]));
}

// an outside token (it records its creator) with a 1% pool against WHYPE: `coinAmt` coins and `hypeAmt` HYPE, full range
async function outsideCoin(who, coinAmt, hypeAmt) {
  const token = await deploy(CCoin, [who.address]);
  await send(deployer, token, CCoin.abi, "mint", [lp.address, 1_000_000_000n * E]);
  await send(deployer, token, CCoin.abi, "mint", [alice.address, 300_000_000n * E]);
  const [t0, t1] = lc(token) < lc(weth) ? [token, weth] : [weth, token];
  const amt = (t) => (t === token ? coinAmt : hypeAmt);
  await send(deployer, factory, Factory.abi, "createPool", [t0, t1, 10000]);
  const pool = await read(factory, Factory.abi, "getPool", [t0, t1, 10000]);
  await send(deployer, pool, PoolArt.abi, "initialize", [isqrt((amt(t1) << 192n) / amt(t0))]);
  await send(lp, weth, Weth.abi, "deposit", [], hypeAmt);
  await send(lp, token, ERC20, "approve", [npm, 2n ** 255n]);
  await send(lp, weth, ERC20, "approve", [npm, 2n ** 255n]);
  const lo = -Math.floor(887272 / 200) * 200;
  await send(lp, npm, NPM.abi, "mint", [{ token0: t0, token1: t1, fee: 10000, tickLower: lo, tickUpper: -lo, amount0Desired: amt(t0), amount1Desired: amt(t1), amount0Min: 0n, amount1Min: 0n, recipient: lp.address, deadline: await later() }]);
  return { token, pool };
}
async function pump(who, c, hypeIn) {
  await send(who, weth, Weth.abi, "deposit", [], hypeIn);
  await send(who, weth, ERC20, "approve", [trader, 2n ** 255n]);
  await send(who, trader, Trader.abi, "trade", [c.pool, lc(weth) < lc(c.token), hypeIn]);
}
async function snaps(t, n) { for (let i = 0; i < n; i++) { await tick(HOUR + 1n); await send(keeper, hub, HubAbi, "poke", [t]); } }

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", env: { ...process.env, FORK_URL: "" }, detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  for (const a of [deployer, creator, creator2, alice, bob, keeper, owner, relayer, lp]) await tc.setBalance({ address: a.address, value: parseEther("1000000") });
  weth = await deploy(Weth);
  latch = await deploy(OldCoin, [creator.address, 0n]);
  factory = await deploy(Factory);
  npm = await deploy(NPM, [factory, weth, deployer.address]);
  trader = await deploy(Trader);
  for (const art of ruleArts) rules.push(await deploy(art, art === WalletsOnlyV5 ? [VAULT_HASH] : []));
  oldHub = await deploy(StewardHub); // the first Hub, which the v6 drop's migration gate reads
  const canary = await deploy(Canary, [canaryTarget().address]), mock = await deploy(PqMock);
  // mainnet order: Hub v2, Locks v2, Alliances v2, vault v2 factory, drop, token, RuleWalletsOnlyV6, ext, pad, zap
  const n = await pub.getTransactionCount({ address: deployer.address });
  const at = (k) => getContractAddress({ from: deployer.address, nonce: BigInt(n + k) });
  const padAt = at(8);
  hub = await deploy(Hub2, [weth, factory, treasury.address /* no v4 locally */, ZERO, at(1), at(2), mock, mock, padAt]);
  locks = await deploy(Locks2, [hub, treasury.address]);
  all = await deploy(All2, [hub]);
  const launchSel = toFunctionSelector(CoreArt.abi.find((e) => e.name === "launch"));
  vf = await deploy(VF, [{ canary, locks, lend: mock, hub, alliances: all, whype: weth, padV4: mock, padV5: mock, padV6: padAt,
    launchSelV4: "0x96401e4b", launchSelV5: "0x00000000", launchSelV6: launchSel, v3Factory: factory, v3InitHash: keccak256(PoolArt.bytecode) }]);
  impl2 = await read(vf, VF.abi, "implementation");
  VAULT2_HASH = keccak256(cloneCode(impl2));
  drop = await deploy(DropArt, [oldHub, vf, padAt]);
  const timpl = await deploy(TokenArt, [VAULT_HASH, VAULT2_HASH, rules[RULES.indexOf("RuleRedLight")], LOCKS_V1]);
  rules[RULES.indexOf("RuleWalletsOnly")] = await deploy(WalletsOnlyV6, [VAULT_HASH, VAULT2_HASH]);
  const lpk = { manager: weth, fee: 3000, tickSpacing: 60, hooks: ZERO };
  const common = [timpl, LAUNCH_FEE, weth, latch, treasury.address, ZERO, ZERO, factory, npm, keccak256(PoolArt.bytecode), lpk, drop];
  const ext = await deploy(Ext, common);
  pad = await deploy(CoreArt, [...common, rules, [drop, hub, locks, all], ext, at(9)]);
  assert.equal(lc(pad), lc(padAt), "the pad landed where Hub v2 and the vault factory expect it");
  await deploy(ZapArt, [pad]);
});
after(() => { try { process.kill(-node.pid); } catch { node?.kill(); } });

const vaultsOnly = async (seat) => launch({ claims: claims({ flags: VAULTS_ONLY }), payees: [{ to: seat.v, bps: 10000 }] });

// ── review 27 ────────────────────────────────────────────────────────────────
const SELL = 20;
const vSell = async (V, t, amt) => cold(V, act(SELL, ["uint8", "address", "uint256", "uint256", "uint256"], [6, t, amt, 0n, await later()]));
const padPrice = (t) => read(pad, PadAbi, "priceE18", [t]);
async function fullRange(who, token, pool, coinAmt, hypeAmt) {
  const t0 = await read(pool, PoolArt.abi, "token0"), fee = await read(pool, PoolArt.abi, "fee");
  const sp = { 500: 10, 3000: 60, 10000: 200 }[Number(fee)];
  const lo = -Math.floor(887272 / sp) * sp;
  await send(who, weth, Weth.abi, "deposit", [], hypeAmt);
  await send(who, token, ERC20, "approve", [npm, 2n ** 255n]);
  await send(who, weth, ERC20, "approve", [npm, 2n ** 255n]);
  const t1 = lc(t0) === lc(token) ? weth : token;
  const amt = (x) => (lc(x) === lc(token) ? coinAmt : hypeAmt);
  await send(who, npm, NPM.abi, "mint", [{ token0: t0, token1: t1, fee, tickLower: lo, tickUpper: -lo, amount0Desired: amt(t0), amount1Desired: amt(t1), amount0Min: 0n, amount1Min: 0n, recipient: who.address, deadline: await later() }]);
}
async function walletBuy(who, t, out) {
  const [cost, fee] = await read(pad, PadAbi, "quoteBuy", [t, out]);
  await send(who, pad, PadAbi, "buy", [t, out, cost + fee, await later()], cost + fee);
}

test("PoC 27-1: buyFor hands a vaults-only coin to a vault past its wallet cap and max-tx, and skips the loyalty clock", async () => {
  const seat = await newVault();
  const CAP = 1n * M; // 0.1% of the supply, for every holder
  const t = await launch({ claims: claims({ flags: VAULTS_ONLY | 1 | 2, maxTx: CAP, capStart: CAP, capEnd: CAP }), payees: [{ to: seat.v, bps: 10000 }],
    extra: { refBps: 0, loyaltyBps: 500, loyaltySecs: 86400 } });
  const V = await newVault("100"), V2 = await newVault("100");
  // the coin's own rules: a direct buy of 2M (twice the cap) is refused
  const [cost, fee] = await read(pad, PadAbi, "quoteBuy", [t, 2n * CAP]);
  const why = await cold(V, act(K.BUY_CURVE, ["uint8", "address", "address", "uint256", "uint256", "uint256"], [6, t, ZERO, 2n * CAP, cost + fee, await later()]), { ok: false });
  console.log("      direct 2M buy from a vault:", why);
  await send(keeper, hub, HubAbi, "connect", [t]);
  await snaps(t, 2); // three hourly prices: buyFor is open
  for (let i = 0; i < 3; i++) await send(alice, hub, HubAbi, "buyFor", [t, V.v], parseEther("1"));
  const got = await bal(t, V.v);
  console.log(`      after three Hub buyFor calls the vault holds ${got / E} coins; cap and max-tx are ${CAP / E}`);
  assert.ok(got > 5n * CAP, "the vault holds over five times the wallet cap");
  // the loyalty fee: a direct buy starts the clock, a Hub buy doesn't
  await vBuy(V2, t, CAP / 2n);
  assert.ok((await read(pad, PadAbi, "loyaltyFee", [t, V2.v, parseEther("1")])) > 0n, "a direct buyer pays the loyalty fee on a quick sale");
  assert.equal(await read(pad, PadAbi, "lastBuyAt", [t, V.v]), 0n);
  assert.equal(await read(pad, PadAbi, "loyaltyFee", [t, V.v, parseEther("1")]), 0n, "the Hub buyer sells at once with no loyalty fee");
  const b0 = await hype(V.v);
  await vSell(V, t, CAP); // and sells at once (each sale within max-tx, which applies to sales)
  assert.ok((await hype(V.v)) > b0, "sold straight away");
});

test("PoC 27-2: a coin whose exempt list lacks Hub v2 (every v4 and v5 coin) can't be bought back: the pot is stuck", async () => {
  // a second Hub v2 stands for Hub v2 as v4/v5 coins see it: a contract their exempt list (fixed at launch) doesn't name
  const hubB = await deploy(Hub2, [weth, factory, treasury.address, ZERO, locks, all, treasury.address, treasury.address, pad]);
  const t = await launch({ rules: [{ id: RULES.indexOf("RuleWalletsOnly"), params: "0x", fromStage: 0, untilStage: 0 }] });
  const pool = await read(t, TokenAbi, "pool");
  await walletBuy(lp, t, 50n * M);
  await fullRange(lp, t, pool, 50n * M, parseEther("20"));
  for (const h of [hub, hubB]) await send(keeper, h, HubAbi, "connect", [t]);
  for (let i = 0; i < 3; i++) { await tick(HOUR + 1n); for (const h of [hub, hubB]) await send(keeper, h, HubAbi, "poke", [t]); }
  for (const h of [hub, hubB]) await send(alice, h, HubAbi, "deposit", [t, 0, 10000, 0, 0], parseEther("1"));
  const r = await send(keeper, hub, HubAbi, "buyback", [t]);
  assert.ok(events(r, HubAbi, "BoughtBack")[0].args.tokensBurned > 0n, "the Hub the coin exempts buys back");
  let why;
  try { await pub.simulateContract({ account: keeper, address: hubB, abi: HubAbi, functionName: "buyback", args: [t], gas: 15_000_000n }); }
  catch (e) { const r = e.walk((x) => x instanceof ContractFunctionRevertedError); why = `${r?.data?.errorName}(${(r?.data?.args || []).join(",")})`; }
  assert.ok(why, "the buyback reverts");
  console.log("      buyback on the Hub the coin doesn't exempt reverts:", why, "(the pool's transfer to the Hub fails: RuleWalletsOnly refuses a contract buyer)");
  // the same transfer as the token sees it: from the pool to hubB is a BUY by a contract
  assert.equal(await read(t, TokenAbi, "wouldRefuseRule", [pool, hubB, 1000n * E]), 1, "rule 1 (WalletsOnly) refuses the pool paying hubB");
  assert.equal(await read(t, TokenAbi, "wouldRefuseRule", [pool, hub, 1000n * E]), 0, "and lets the pool pay the Hub it exempts");
  assert.equal((await read(hubB, HubAbi, "coin", [t])).buybackPot, parseEther("1"), "the pot stays, and no other function spends it");
});

test("PoC 27-3: a v6 coin's creator connects it with a pool of their own at 10x the launch price; buybacks pay that price", async () => {
  const t = await launch({});
  const launchPool = await read(t, TokenAbi, "pool");
  await walletBuy(creator, t, 20n * M);
  const [t0, t1] = lc(t) < lc(weth) ? [t, weth] : [weth, t];
  await send(creator, factory, Factory.abi, "createPool", [t0, t1, 3000]);
  const mine = await read(factory, Factory.abi, "getPool", [t0, t1, 3000]);
  const sp = (await read(launchPool, PoolArt.abi, "slot0"))[0];
  const tenX = lc(t0) === lc(t) ? (sp * 31623n) / 10000n : (sp * 10000n) / 31623n; // sqrt(10)
  await send(creator, mine, PoolArt.abi, "initialize", [tenX]);
  await fullRange(creator, t, mine, 20n * M, parseEther("20"));
  await send(creator, hub, HubAbi, "connectV3", [t, mine]);
  await reverts(keeper, hub, HubAbi, "connect", [t], undefined, "AlreadyImported");
  for (let i = 0; i < 3; i++) { await tick(HOUR + 1n); await send(keeper, hub, HubAbi, "poke", [t]); }
  const med = await H("medianPrice", [t]), curve = await padPrice(t);
  console.log(`      median ${Number(med) / 1e18} vs the launcher's price ${Number(curve) / 1e18}`);
  assert.ok(med > curve * 9n, "the recorded price is about ten times the coin's own market");
  await send(alice, hub, HubAbi, "deposit", [t, 0, 10000, 0, 0], parseEther("4"));
  const ev = events(await send(keeper, hub, HubAbi, "buyback", [t]), HubAbi, "BoughtBack")[0].args;
  const paid = (ev.hypeSpent * E) / ev.tokensBought;
  console.log(`      the buyback paid ${Number(paid) / 1e18} HYPE per coin; the launcher sells at ${Number(curve) / 1e18}`);
  assert.ok(paid > curve * 9n, "the pot paid about ten times the coin's price, into the creator's position");
});

test("PoC 27-4: a vault drags a curve coin's median down 10% an hour (sell, poke next block, buy back) and stops its buybacks", async () => {
  const seat = await newVault();
  const t = await vaultsOnly(seat);
  const V = await newVault("100");
  await vBuy(V, t, 200n * M);
  await send(keeper, hub, HubAbi, "connect", [t]);
  await snaps(t, 2);
  await send(alice, hub, HubAbi, "deposit", [t, 0, 10000, 0, 0], parseEther("4"));
  assert.equal((await H("buyQuote", [t]))[1], true, "buybacks are ready before");
  const m0 = await H("medianPrice", [t]), h0 = await hype(V.v);
  for (let i = 0; i < 4; i++) {
    await tick(HOUR);
    await vSell(V, t, 100n * M);
    await send(keeper, hub, HubAbi, "poke", [t]); // the next block: the curve didn't trade in it
    await vBuy(V, t, 100n * M);
  }
  const m1 = await H("medianPrice", [t]), spot = await H("spotPrice", [t]);
  console.log(`      median ${Number(m0) / 1e18} -> ${Number(m1) / 1e18}, spot ${Number(spot) / 1e18}; the vault spent ${Number(h0 - (await hype(V.v))) / 1e18} HYPE on fees`);
  assert.ok(m1 * 100n < m0 * 90n && spot * 100n > m0 * 99n, "the median fell over 10% while the price came back");
  assert.equal((await H("buyQuote", [t]))[1], false, "buybacks are out of band");
  await reverts(keeper, hub, HubAbi, "buyback", [t], undefined, "TooSoon");
  const a0 = await hype(alice);
  const r = await send(alice, hub, HubAbi, "buyFor", [t, V.v], parseEther("1"));
  assert.equal(await hype(alice), a0, "buyFor (and so every alliance run) spends nothing and refunds");
});
