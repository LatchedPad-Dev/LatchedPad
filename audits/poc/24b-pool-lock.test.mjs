// audits/24b PoC: the pool lock of f0551be (review 24a M-1). The setup is evm/test/v6.test.mjs's (at 4d2fa5d, with LatchLocks), copied as is.
// Run from evm/ with this file in evm/test/: PORT=18606 node --test test/24b-pool-lock.test.mjs
// The v6 launcher (PLAN-V5-V6.md 3.2 to 3.5) on a private hardhat chain with real Uniswap v3 and the real vault v2
// (pq/contracts/v2, signed with LMS keys here). The vault v2 factory is deployed first with the v6 pad's address
// predicted from the deployer's nonce, as the mainnet script does. Covers: VAULTS_ONLY on every path a coin can
// move (curve, pool, wallet, contract, drop), vault v2 buying and selling on the v6 pad and its pool, fee seats that
// must be vault v2s and collect their fees, pairs, the chosen migration window, migrateIntoNewVault, and claimTo.
// Needs pq/build (node scripts/compile.mjs in pq/). Run from evm/: node --test test/v6.test.mjs
import { test, before, after } from "node:test";
import solc from "solc";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, decodeEventLog, BaseError, ContractFunctionRevertedError, keccak256, parseAbi,
  encodeAbiParameters, concat, toHex, stringToHex, getContractAddress, toFunctionSelector } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";
import * as L from "../../pq/js/lms.mjs";
import { canaryTarget } from "../../pq/js/canary-target.mjs";

const PORT = Number(process.env.PORT || 18606), RPC = `http://127.0.0.1:${PORT}`;
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const PQ = (n) => JSON.parse(fs.readFileSync(new URL(`../../pq/build/${n}.json`, import.meta.url)));
const UNI = process.env.UNI || new URL("../node_modules/@uniswap", import.meta.url).pathname;
const U = (p) => JSON.parse(fs.readFileSync(`${UNI}/${p}`));
const Factory = U("v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json");
const PoolArt = U("v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json");
const NPM = U("v3-periphery/artifacts/contracts/NonfungiblePositionManager.sol/NonfungiblePositionManager.json");
const TokenArt = A("LatchTokenV6"), CoreArt = A("LatchPadV6"), Ext = A("LatchPadV5Ext"), DropArt = A("LatchDropV6"), WalletsOnlyV5 = A("RuleWalletsOnlyV5"), ZapArt = A("LatchZapV6"), WalletsOnlyV6 = A("RuleWalletsOnlyV6"), FakePad = A("MockFakePadCoin");
const OldCoin = A("MockOldCoin"), StewardHub = A("MockStewardHub"), Weth = A("WHYPE9"), Coin = A("MockCoin");
const VaultArt = PQ("LatchPQVaultV2"), VF = PQ("LatchPQVaultFactoryV2"), Canary = PQ("LatchCanary"), PqMock = PQ("MockLatch");
const RULES = ["RuleFomoBuys", "RuleSellCooldown", "RuleDailySellCap", "RuleAntiBundle", "RuleHolderGated", "RuleBlocklist", "RuleAllowlist", "RuleWalletsOnly", "RuleVenueLock", "RuleNoDust", "RuleRedLight", "RuleLatchOnly"];
const ruleArts = RULES.map((n) => (n === "RuleWalletsOnly" ? WalletsOnlyV5 : A(n)));
const merge = (...abis) => { const out = [], seen = new Set(); for (const e of abis.flat()) { const k = `${e.type}:${e.name}:${(e.inputs || []).map((i) => i.type).join(",")}`; if (e.type === "constructor" || seen.has(k)) continue; seen.add(k); out.push(e); } return out; };
const ERRS = [TokenArt, DropArt, VaultArt, VF, ...ruleArts].flatMap((x) => x.abi.filter((e) => e.type === "error"));
const PadAbi = merge(CoreArt.abi, Ext.abi, ERRS);
const TokenAbi = merge(TokenArt.abi, ERRS);
const DropAbi = merge(DropArt.abi, ERRS);
const VaultAbi = merge(VaultArt.abi, ERRS);
const ZapAbi = merge(ZapArt.abi, CoreArt.abi.filter((e) => e.type === "error"), ERRS);
const ERC20 = parseAbi(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"]);

const acct = () => privateKeyToAccount(generatePrivateKey());
const [deployer, creator, alice, bob, keeper, treasury, owner, relayer] = Array.from({ length: 8 }, acct);
const VAULT_IMPL = "0x" + "5a".repeat(20); // a v1 vault stand-in: the clone code of any fixed implementation
const cloneCode = (impl) => `0x363d3d373d3d3d363d73${impl.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`;
const VAULT_HASH = keccak256(cloneCode(VAULT_IMPL));
const chain = { ...hardhat, id: 31337 };
const pub = createPublicClient({ chain, transport: http(RPC) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC) });
const E = 10n ** 18n, SUPPLY = 1_000_000_000n * E, M = 1_000_000n * E, DEAD = "0x000000000000000000000000000000000000dEaD", ZERO = "0x0000000000000000000000000000000000000000";
const DAY = 86400n, VAULTS_ONLY = 1 << 7, POOL_FEE = 10000;
const LAUNCH_FEE = parseEther("0.1");
const NOFEE = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
let node, pad, zap, weth, latch, factory, npm, drop, hub, vf, impl2, VAULT2_HASH, rules = [];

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
const now = async () => (await pub.getBlock()).timestamp;
const later = async () => (await now()) + 3600n;
const tick = async (s) => { await tc.increaseTime({ seconds: Number(s) }); await tc.mine({ blocks: 1 }); };
const events = (r, abi, name) => r.logs.map((l) => { try { return decodeEventLog({ abi, ...l }); } catch { return null; } }).filter((x) => x?.eventName === name);
const bal = (t, who) => read(t, ERC20, "balanceOf", [who]);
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
async function launchR(o, from = creator) { return send(from, pad, PadAbi, "launch", [base(o)], LAUNCH_FEE); }
const tokenOf = (r) => events(r, PadAbi, "Launched")[0].args.token;

// ── vault v2 with one LMS key (alg 1); cold-key actions run at once in a vault that isn't COMMITTED ──────────────
const sha = (b) => new Uint8Array(createHash("sha256").update(b).digest());
function lmsKey() { const I = randomBytes(16), SEED = randomBytes(32); return { alg: 1, I, SEED, k: L.keygen(sha, I, SEED), next: 0 }; }
const DOMAIN = stringToHex("LATCH-PQVAULT-v2", { size: 32 });
const ACTION = [{ type: "tuple", components: [{ name: "kind", type: "uint8" }, { name: "payload", type: "bytes" }] }];
const msgFor = (vault, index, deadline, kind, ph) => sha(Buffer.from(encodeAbiParameters(
  [{ type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "uint32" }, { type: "uint64" }, { type: "uint8" }, { type: "bytes32" }],
  [DOMAIN, 31337n, vault, index, BigInt(deadline), kind, ph]).slice(2), "hex"));
const K = { SEND_ERC20: 1, BUY_CURVE: 19, SELL_CURVE: 20, SWAP_V3: 21 };
const act = (kind, types, vals) => ({ kind, payload: enc(types, vals) });
const policy = (key, over = {}) => ({ alg: 1, lmsI: toHex(key.I), lmsRoot: toHex(key.k.root), owner: owner.address, delay: 48 * 3600, startLocked: false,
  lockOnCanary: false, committed: false, bounty: 0n, freezeHashes: [], ...over });
async function newVault(key = lmsKey()) {
  const P = policy(key);
  const v = await read(vf, VF.abi, "vaultAddress", [P]);
  await send(relayer, vf, VF.abi, "deploy", [P]);
  return { v, key, P };
}
async function cold(V, a, { ok = true } = {}) {
  const deadline = Number(await now()) + 3600, index = V.key.next++;
  const ph = keccak256(encodeAbiParameters(ACTION, [a]));
  const sig = toHex(L.sign(sha, V.key.k, V.key.SEED, index, msgFor(V.v, index, deadline, a.kind, ph), randomBytes(32)));
  const args = [a, BigInt(deadline), sig];
  if (!ok) { V.key.next--; return reverts(relayer, V.v, VaultAbi, "executePQ", args); } // a reverted call spends no leaf
  return send(relayer, V.v, VaultAbi, "executePQ", args);
}
const vBuy = async (V, t, out, maxIn) => cold(V, act(K.BUY_CURVE, ["uint8", "address", "address", "uint256", "uint256", "uint256"], [6, t, ZERO, out, maxIn, await later()]));
const vSell = async (V, t, amt) => cold(V, act(K.SELL_CURVE, ["uint8", "address", "uint256", "uint256", "uint256"], [6, t, amt, 0n, await later()]));
const vSend = (V, t, to, amt, o) => cold(V, act(K.SEND_ERC20, ["address", "address", "uint256"], [t, to, amt]), o);

// OpenZeppelin StandardMerkleTree-compatible tree over (address, uint256)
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

let FEE; // the fee seat every vaults-only launch here uses: a vault v2
before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", env: { ...process.env, FORK_URL: "" }, detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  for (const a of [deployer, creator, alice, bob, keeper, owner, relayer]) await tc.setBalance({ address: a.address, value: parseEther("1000000") });
  weth = await deploy(Weth);
  latch = await deploy(OldCoin, [creator.address, 0n]); // old LATCH: creator is its steward (see the LATCH pairs test)
  factory = await deploy(Factory);
  npm = await deploy(NPM, [factory, weth, deployer.address]);
  for (const art of ruleArts) rules.push(await deploy(art, art === WalletsOnlyV5 ? [VAULT_HASH] : []));
  hub = await deploy(StewardHub);
  const canary = await deploy(Canary, [canaryTarget().address]), mock = await deploy(PqMock);
  // the order mainnet uses: vault v2 factory (naming the v6 pad ahead), drop (naming it too), token, RuleWalletsOnlyV6, ext, pad, zap
  const n = await pub.getTransactionCount({ address: deployer.address });
  const at = (k) => getContractAddress({ from: deployer.address, nonce: BigInt(n + k) });
  const padAt = at(5);
  const launchSel = toFunctionSelector(CoreArt.abi.find((e) => e.name === "launch"));
  vf = await deploy(VF, [{ canary, locks: mock, lend: mock, hub: mock, alliances: mock, whype: weth, padV4: mock, padV5: mock, padV6: padAt,
    launchSelV4: "0x96401e4b", launchSelV5: "0x00000000", launchSelV6: launchSel, v3Factory: factory, v3InitHash: keccak256(PoolArt.bytecode) }]);
  impl2 = await read(vf, VF.abi, "implementation");
  VAULT2_HASH = keccak256(cloneCode(impl2));
  drop = await deploy(DropArt, [hub, vf, padAt]);
  // 4d2fa5d's token takes three arguments; the author's later fix for 24 M-1 adds LatchLocks (a stand-in address here)
  const tArgs = [VAULT_HASH, VAULT2_HASH, rules[RULES.indexOf("RuleRedLight")]];
  if (TokenArt.abi.find((e) => e.type === "constructor").inputs.length === 4) tArgs.push("0x" + "10c5".repeat(10));
  const timpl = await deploy(TokenArt, tArgs);
  rules[RULES.indexOf("RuleWalletsOnly")] = await deploy(WalletsOnlyV6, [VAULT_HASH, VAULT2_HASH]); // v6's library swaps v5's WalletsOnly
  const lp = { manager: weth, fee: 3000, tickSpacing: 60, hooks: ZERO }; // old LATCH's Montra pool: never reached on v6
  const common = [timpl, LAUNCH_FEE, weth, latch, treasury.address, ZERO, ZERO, factory, npm, keccak256(PoolArt.bytecode), lp, drop];
  const ext = await deploy(Ext, common);
  pad = await deploy(CoreArt, [...common, rules, [drop, hub], ext, at(6)]);
  assert.equal(pad.toLowerCase(), padAt.toLowerCase(), "the pad landed where the vault factory expects it");
  zap = await deploy(ZapArt, [pad]);
  assert.equal(zap.toLowerCase(), at(6).toLowerCase(), "the zap landed where the pad expects it");
  FEE = await newVault();
});
after(() => { try { process.kill(-node.pid); } catch { node?.kill(); } });

const vaultsOnly = (o = {}) => ({ claims: claims({ flags: VAULTS_ONLY }), payees: [{ to: FEE.v, bps: 10000 }], ...o });


// ── audits/24b: the pool lock (f0551be) ─────────────────────────────────────
const MAX128 = 2n ** 128n - 1n;
// A plain contract that swaps on and borrows from a Uniswap v3 pool directly, paying from its own balance.
const PUSH_SRC = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
interface IPool { function swap(address r, bool z, int256 a, uint160 l, bytes calldata d) external returns (int256, int256); function flash(address r, uint256 a0, uint256 a1, bytes calldata d) external; function token0() external view returns (address); function token1() external view returns (address); }
interface IERC20 { function transfer(address, uint256) external returns (bool); }
contract Push {
  function swap(address pool, bool z, int256 a, uint160 l, address r) external { IPool(pool).swap(r, z, a, l, abi.encode(pool)); }
  function uniswapV3SwapCallback(int256 a0, int256 a1, bytes calldata d) external {
    address pool = abi.decode(d, (address));
    if (a0 > 0) IERC20(IPool(pool).token0()).transfer(msg.sender, uint256(a0));
    if (a1 > 0) IERC20(IPool(pool).token1()).transfer(msg.sender, uint256(a1));
  }
  function flash(address pool, uint256 a0, uint256 a1, address r) external { IPool(pool).flash(r, a0, a1, ""); }
  function uniswapV3FlashCallback(uint256, uint256, bytes calldata) external pure { revert("cannot repay"); }
}`;
function compilePush() {
  const out = JSON.parse(solc.compile(JSON.stringify({ language: "Solidity", sources: { "P.sol": { content: PUSH_SRC } }, settings: { outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } } })));
  const bad = (out.errors || []).filter((e) => e.severity === "error");
  if (bad.length) throw new Error(bad.map((e) => e.formattedMessage).join("\n"));
  const c = out.contracts["P.sol"].Push;
  return { abi: c.abi, bytecode: "0x" + c.evm.bytecode.object };
}
async function oneSided(who, pl, Q, T, qAmt) {
  const slot = await read(pl, PoolArt.abi, "slot0");
  const qFirst = Q.toLowerCase() < T.toLowerCase(), S = 200, cur = Number(slot[1]), fl = (t) => Math.floor(t / S) * S;
  const [lo, hi] = qFirst ? [fl(cur) + S, fl(cur) + 3 * S] : [fl(cur) - 2 * S, fl(cur)];
  await send(who, Q, ERC20, "approve", [npm, qAmt]);
  const rm = await send(who, npm, NPM.abi, "mint", [{ token0: qFirst ? Q : T, token1: qFirst ? T : Q, fee: POOL_FEE, tickLower: lo, tickUpper: hi,
    amount0Desired: qFirst ? qAmt : 0n, amount1Desired: qFirst ? 0n : qAmt, amount0Min: 0n, amount1Min: 0n, recipient: who.address, deadline: await later() }]);
  return { id: events(rm, NPM.abi, "IncreaseLiquidity")[0].args.tokenId, qFirst };
}
const collectTo = (id, to) => [{ tokenId: id, recipient: to, amount0Max: MAX128, amount1Max: MAX128 }];

let L6, X2, pool6, pairPool, PushArt, push;
test("24b setup: the new LATCH (as latch-v6-launch.json: vaults-only, no loyalty fee) and a 1% LATCH pair; the zap's roll opens the pair's pool through the lock", async () => {
  for (const [to, n] of [[creator.address, 500n], [DEAD, 100n], [alice.address, 300n], [bob.address, 100n]]) await send(deployer, latch, OldCoin.abi, "mint", [to, n * M]);
  await send(deployer, hub, StewardHub.abi, "setCoin", [latch, creator.address, (await now()) - 8n * DAY, 6, 10n * E]);
  L6 = tokenOf(await launchR(vaultsOnly({ name: "Latch", symbol: "LATCH", stages: [stage(0n, 100, 3000, 3000, 2000)], migrate: { from: latch, bps: 9000, windowDays: 180 } })));
  pool6 = await read(pad, PadAbi, "poolFor", [L6, weth]);
  assert.ok((await bal(L6, pool6)) > 0n, "the launch opened LATCH's pool");
  X2 = tokenOf(await launchR({ quote: L6, virtualQuote: 1_000_000n * E, stages: [stage(0n, 100, 3000, 0, 1000)] }));
  pairPool = await read(pad, PadAbi, "poolFor", [X2, L6]);
  await send(alice, zap, ZapAbi, "buy", [X2, 20n * M, await later(), ZERO], parseEther("10"));
  await tick(3601n);
  await send(keeper, zap, ZapAbi, "keep", [X2, 0]);
  assert.ok((await bal(L6, pairPool)) > 0n, "the roll put LATCH into the pair's pool");
  // the zap's other paths still run: a sale and a burn
  await send(alice, zap, ZapAbi, "sell", [X2, 1n * M, 1n, await later(), ZERO]);
  await send(bob, zap, ZapAbi, "burnLatch", [await read(pad, PadAbi, "tokensForQuote", [L6, parseEther("0.1")]), await later()], parseEther("0.1"));
  assert.equal(await bal(L6, zap), 0n);
});

test("24b: the 24a M-1 routes are closed: a vault can't swap on, or send LATCH into, LATCH's pool or a LATCH pair pool", async () => {
  const V = await newVault();
  await tc.setBalance({ address: V.v, value: parseEther("100") });
  const [c, f] = await read(pad, PadAbi, "quoteBuy", [L6, 2n * M]);
  await vBuy(V, L6, 2n * M, c + f);
  const SW = ["address", "address", "uint24", "uint256", "uint256", "uint256"];
  await cold(V, act(K.SWAP_V3, SW, [L6, X2, POOL_FEE, 1n * M, 1n, await later()]), { ok: false });
  await cold(V, act(K.SWAP_V3, SW, [L6, ZERO, POOL_FEE, 1n * M, 1n, await later()]), { ok: false });
  await cold(V, act(K.SWAP_V3, SW, [ZERO, L6, POOL_FEE, parseEther("0.001"), 1n, await later()]), { ok: false });
  await vSend(V, L6, pool6, 1n, { ok: false });
  await vSend(V, L6, pairPool, 1n, { ok: false });
});

test("24b L-1, N-1, N-2: anyone can push LATCH's pool price up with the pad as the swap's recipient; a wallet's position then fills in the pad's correction, and only the pad can collect it", async () => {
  PushArt = compilePush();
  push = await deploy(PushArt);
  const wFirst = weth.toLowerCase() < L6.toLowerCase();
  await send(bob, weth, Weth.abi, "deposit", [], parseEther("5"));
  await send(bob, weth, ERC20, "transfer", [push, parseEther("5")]);
  const s0 = (await read(pool6, PoolArt.abi, "slot0"))[0];
  const lim = wFirst ? (s0 * 9n) / 10n : (s0 * 11n) / 10n; // LATCH about 23% dearer in the pool
  const V = await newVault();
  await reverts(bob, push, PushArt.abi, "swap", [pool6, wFirst, parseEther("5"), lim, V.v]); // the pool can't pay a vault
  const p0 = await bal(L6, pad);
  await send(bob, push, PushArt.abi, "swap", [pool6, wFirst, parseEther("5"), lim, pad]);
  const gift = (await bal(L6, pad)) - p0, spent = parseEther("5") - (await bal(weth, push));
  console.log(`      the push paid ${Number(spent) / 1e18} WHYPE into LATCH's pool; the pad received ${Number(gift) / 1e18} LATCH outside its books`);
  assert.ok(gift > 0n);
  // alice's WHYPE-only position next to the pushed price, on the side the pad's correction will cross
  await send(alice, weth, Weth.abi, "deposit", [], parseEther("0.01"));
  const P = await oneSided(alice, pool6, weth, L6, parseEther("0.01"));
  await tick(3601n);
  assert.equal((await read(pad, PadAbi, "rollQuote", [L6]))[1], true, "a roll is due");
  await send(keeper, pad, PadAbi, "roll", [L6]);
  const liq = (await read(npm, NPM.abi, "positions", [P.id]))[7];
  await send(alice, npm, NPM.abi, "decreaseLiquidity", [{ tokenId: P.id, liquidity: liq, amount0Min: 0n, amount1Min: 0n, deadline: await later() }]);
  const pos = await read(npm, NPM.abi, "positions", [P.id]);
  const owedT = P.qFirst ? pos[11] : pos[10];
  console.log(`      after the pad's roll, alice's position owes ${Number(owedT) / 1e18} LATCH`);
  assert.ok(owedT > 0n, "the position filled with LATCH");
  const W = await newVault();
  await reverts(alice, npm, NPM.abi, "collect", collectTo(P.id, alice.address));
  await reverts(alice, npm, NPM.abi, "collect", collectTo(P.id, W.v));
  const q0 = await bal(L6, pad);
  await send(alice, npm, NPM.abi, "collect", collectTo(P.id, pad));
  assert.equal((await bal(L6, pad)) - q0, owedT, "collected to the pad only");
});

test("24b: a flash loan of LATCH can't go to a vault, and with the pad as recipient nobody but the pad could repay it", async () => {
  const tFirst = L6.toLowerCase() < weth.toLowerCase(), amt = (await bal(L6, pool6)) / 10n;
  const V = await newVault();
  const a = await reverts(bob, push, PushArt.abi, "flash", [pool6, tFirst ? amt : 0n, tFirst ? 0n : amt, V.v]);
  const b = await reverts(bob, push, PushArt.abi, "flash", [pool6, tFirst ? amt : 0n, tFirst ? 0n : amt, pad]);
  console.log(`      flash to a vault: ${a}; flash to the pad: ${b}`);
});
