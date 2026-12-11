// Latch Hub v2 (LatchHubV2, LatchLocksV2, LatchAlliancesV2) on a private hardhat chain with real Uniswap v3, the
// real v6 launcher and the real vault v2 (signed with LMS keys here), deployed in the order the mainnet script uses:
// the Hub v2 contracts first, then the vault v2 factory and v6, whose launcher exempts the Hub v2 contracts and whose
// vaults point at them. Covers: who can connect what, time-weighted snapshots on v3 pools, curve snapshots and
// curve buybacks for vaults-only coins, locks of vaults-only coins (only vaults hold them, no listing), floor loans,
// a vault redeeming at the floor with HUB_REDEEM, and an alliance of two vaults-only coins.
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

test("connecting: anyone connects a launcher's coin with its own market; other tokens only by their creator; nobody picks a vaults-only coin's pool", async () => {
  const seat = await newVault();
  const vo = await vaultsOnly(seat);
  await send(keeper, hub, HubAbi, "connect", [vo]);
  let c = await H("coin", [vo]);
  assert.equal(c.kind, 3, "a vaults-only coin is connected with its curve");
  assert.equal(lc(c.pool), lc(pad));
  assert.equal(lc(c.steward), lc(creator.address), "its creator is its steward");
  await reverts(keeper, hub, HubAbi, "connect", [vo], undefined, "AlreadyImported");

  const plain = await launch({});
  await send(alice, hub, HubAbi, "connect", [plain]);
  c = await H("coin", [plain]);
  assert.equal(c.kind, 1, "a coin anyone can hold is connected with its launch pool");
  assert.equal(lc(c.pool), lc(await read(plain, TokenAbi, "pool")));

  // a vaults-only coin's creator can't connect it with a pool either (no pool of it holds a price)
  const vo2 = await vaultsOnly(seat);
  const [t0, t1] = lc(vo2) < lc(weth) ? [vo2, weth] : [weth, vo2];
  await send(deployer, factory, Factory.abi, "createPool", [t0, t1, 3000]);
  const thin = await read(factory, Factory.abi, "getPool", [t0, t1, 3000]);
  await send(deployer, thin, PoolArt.abi, "initialize", [2n ** 96n]);
  await reverts(creator, hub, HubAbi, "connectV3", [vo2, thin], undefined, "NotAllowed");

  // an outside token: only its recorded creator connects it, with a pool of their choice; `connect` refuses it
  const out = await outsideCoin(creator2, 100n * M, 100n * E);
  await reverts(keeper, hub, HubAbi, "connect", [out.token], undefined, "NotAllowed");
  await reverts(alice, hub, HubAbi, "connectV3", [out.token, out.pool], undefined, "NotAllowed");
  await send(creator2, hub, HubAbi, "connectV3", [out.token, out.pool]);
  assert.equal((await H("coin", [out.token])).kind, 1);
  assert.ok((await read(out.pool, PoolArt.abi, "slot0"))[4] >= 48, "connecting asked the pool to keep 48 price slots");
});

test("v3 snapshots use the pool's time-weighted average: a pump right before a poke barely moves the snapshot", async () => {
  const out = await outsideCoin(creator2, 100n * M, 100n * E);
  await send(creator2, hub, HubAbi, "connectV3", [out.token, out.pool]);
  assert.equal((await H("coin", [out.token])).snaps, 0, "a pool with under 5 minutes of history gets no snapshot yet");
  await reverts(keeper, hub, HubAbi, "poke", [out.token], undefined, "TooSoon");
  await tick(HOUR + 1n);
  await send(keeper, hub, HubAbi, "poke", [out.token]);
  const p0 = await H("spotPrice", [out.token]);
  near(await H("snapPrice", [out.token]), p0, 10n, "a quiet pool's average is its price");
  await tick(HOUR + 1n);
  await pump(bob, out, 30n * E); // about +69% at the pool
  const p1 = await H("spotPrice", [out.token]);
  assert.ok(p1 * 10n > p0 * 15n, "the pump moved the pool's price");
  near(await H("snapPrice", [out.token]), p0, 50n, "the average hardly moves for a pump seconds old");
  const r = await send(keeper, hub, HubAbi, "poke", [out.token]);
  near(events(r, HubAbi, "Snapshot")[0].args.priceE18, p0, 50n, "the recorded snapshot is the average");
  await tick(31n * 60n); // the pump held for 31 minutes: now the average has it
  near(await H("snapPrice", [out.token]), p1, 50n, "a price held for the whole window is the average");
});

test("curve coins: buybacks buy on the launcher's curve, at most 0.5% of its depth, and burn what they buy", async () => {
  const seat = await newVault();
  const t = await vaultsOnly(seat);
  const V = await newVault("100");
  await vBuy(V, t, 50n * M);
  await tick(301n); // a curve price is recorded once the curve has been quiet for 5 minutes
  await send(keeper, hub, HubAbi, "connect", [t]);
  assert.equal((await H("coin", [t])).snaps, 1, "the curve's price is recorded at once");
  await send(alice, hub, HubAbi, "deposit", [t, 0, 10000, 0, 0], parseEther("40"));
  await reverts(keeper, hub, HubAbi, "buyback", [t], undefined, "TooSoon"); // three hourly prices first
  await snaps(t, 2);
  const [vq, qr] = (await read(pad, PadAbi, "curves", [t])).slice(2, 4);
  const dead0 = await bal(t, DEAD), k0 = await hype(keeper);
  const r = await send(keeper, hub, HubAbi, "buyback", [t]);
  const ev = events(r, HubAbi, "BoughtBack")[0].args;
  assert.ok(ev.tokensBurned > 0n && ev.tokensBurned === ev.tokensBought, "everything bought is burned");
  assert.equal((await bal(t, DEAD)) - dead0, ev.tokensBurned);
  assert.ok(ev.hypeSpent <= ((vq + qr) * 50n) / 10000n, "one buy spends at most 0.5% of the curve's depth");
  assert.ok(ev.hypeSpent < parseEther("10"), "less than the quarter of the pot it could have spent");
  assert.equal((await hype(keeper)) - k0, ev.tip, "the caller gets the tip");
  assert.equal(await bal(t, hub), 0n, "the Hub keeps none of the coin");
  // the Hub's HYPE is exactly the pot: what wasn't spent went back to it
  assert.equal(await hype(hub), (await H("coin", [t])).buybackPot);
});

test("locks of a vaults-only coin: only vaults hold the NFT, it can't be listed; floor loans; a vault redeems at the floor with HUB_REDEEM", async () => {
  const seat = await newVault();
  const t = await vaultsOnly(seat);
  const V = await newVault("100"), V2 = await newVault();
  await vBuy(V, t, 100n * M);
  await tick(301n);
  await send(keeper, hub, HubAbi, "connect", [t]);
  await send(alice, hub, HubAbi, "deposit", [t, 0, 0, 10000, 0], parseEther("20")); // all to the floor
  const fpt = await H("floorPrice", [t]);
  assert.ok(fpt > 0n);

  // lock 40M for 30 days from the vault
  await cold(V, act(K.LOCK, ["address", "uint256", "uint256"], [t, 40n * M, 30n * DAY]));
  const id = (await LK("nextId")) - 1n;
  assert.equal(lc(await read(locks, LocksAbi, "ownerOf", [id])), lc(V.v));
  assert.equal(await bal(t, locks), 40n * M);
  // the NFT can't go to a wallet, but can go to another vault; it can't be listed
  await cold(V, act(K.SEND_NFT, ["address", "uint256", "address"], [locks, id, alice.address]), { ok: false });
  await cold(V, act(K.LOCK_LIST, ["uint256", "uint256", "uint256", "uint64"], [id, parseEther("1"), parseEther("1"), 0n]), { ok: false });
  await cold(V, act(K.SEND_NFT, ["address", "uint256", "address"], [locks, id, V2.v]));
  assert.equal(lc(await read(locks, LocksAbi, "ownerOf", [id])), lc(V2.v));

  // a floor loan: up to half the locked tokens' floor value; lender loans don't exist
  const [maxF, maxL] = await LK("maxBorrow", [id]);
  assert.equal(maxL, 0n);
  assert.ok(maxF > 0n && maxF <= (40n * M * fpt) / E / 2n);
  await cold(V2, act(K.LOCK_BORROW, ["uint256", "uint256", "uint256"], [id, maxF, 1n]), { ok: false });
  const h0 = await hype(V2.v);
  await cold(V2, act(K.LOCK_BORROW, ["uint256", "uint256", "uint256"], [id, maxF, 0n]));
  assert.equal((await hype(V2.v)) - h0, maxF - (maxF * 50n) / 10000n, "the loan less its 0.5% fee goes to the vault");
  near(await H("floorPrice", [t]), fpt, 1n, "lending doesn't lower the floor per token");

  // redeem 10M at the floor from the first vault: its HYPE comes back to the vault, the coins are burned
  const before = await hype(V.v), dead0 = await bal(t, DEAD), f = await H("floorPrice", [t]);
  await cold(V, act(K.HUB_REDEEM, ["address", "uint256", "uint256"], [t, 10n * M, 1n]));
  assert.equal((await bal(t, DEAD)) - dead0, 10n * M);
  near((await hype(V.v)) - before, (10n * M * f) / E, 1n, "paid at the floor price");
  near(await H("floorPrice", [t]), f, 1n, "redeeming leaves the floor per token where it was");
  assert.equal(await read(t, ERC20, "balanceOf", [V.v]), 50n * M);

  // after the lock ends the vault withdraws: the floor loan is settled from the locked coins, the rest comes back
  await tick(31n * DAY);
  await send(relayer, locks, LocksAbi, "expire", [id]);
  await cold(V2, act(4, ["uint256", "address"], [id, V2.v])); // LOCK_WITHDRAW
  const left = await bal(t, V2.v);
  assert.ok(left > 0n && left < 40n * M, "the loan took some of the locked coins");
  assert.equal(await bal(t, locks), 0n);
});

test("alliances: two vaults-only coins' stewards form one; a run buys both on their curves and burns the agreed share", async () => {
  const seat = await newVault();
  const a = await vaultsOnly(seat), b = await launch({ claims: claims({ flags: VAULTS_ONLY }), payees: [{ to: seat.v, bps: 10000 }] }, creator2);
  const V = await newVault("100");
  await vBuy(V, a, 20n * M);
  await vBuy(V, b, 20n * M);
  await tick(301n);
  for (const t of [a, b]) await send(keeper, hub, HubAbi, "connect", [t]);
  const r = await send(creator, all, AllAbi, "propose", [[a, b], 5000]);
  const id = events(r, AllAbi, "Proposed")[0].args.id;
  await send(creator2, all, AllAbi, "sign", [id, b]);
  for (const t of [a, b]) await send(alice, hub, HubAbi, "deposit", [t, 0, 0, 0, 10000], parseEther("4"));
  for (let i = 0; i < 2; i++) { await tick(HOUR + 1n); for (const t of [a, b]) await send(keeper, hub, HubAbi, "poke", [t]); }
  const run = await send(keeper, all, AllAbi, "run", [id]);
  const bought = events(run, AllAbi, "BoughtFor");
  assert.equal(bought.length, 2, "both members were bought");
  for (const e of bought) {
    assert.ok(e.args.tokens > 0n);
    assert.equal(e.args.burned, e.args.tokens / 2n);
    assert.equal(await bal(e.args.token, all), e.args.tokens - e.args.burned, "the rest is held by the alliance");
  }
});

test("the Hub buys a vaults-only coin only for Alliances v2 (not for a wallet or a vault), and the Hub refuses HYPE from anyone but WHYPE, v4 and the v6 launcher", async () => {
  const seat = await newVault();
  const t = await vaultsOnly(seat);
  const V = await newVault("100");
  await vBuy(V, t, 20n * M);
  await send(keeper, hub, HubAbi, "connect", [t]);
  await snaps(t, 2);
  await reverts(alice, hub, HubAbi, "buyFor", [t, alice.address], parseEther("0.01"), "NotAllowed");
  await reverts(alice, hub, HubAbi, "buyFor", [t, V.v], parseEther("0.01"), "NotAllowed"); // review 27 M-1: past the coin's buy rules
  await assert.rejects(w(alice).sendTransaction({ to: hub, value: 1n, ...NOFEE }));
});
