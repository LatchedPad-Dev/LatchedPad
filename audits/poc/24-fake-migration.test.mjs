// Review 24 PoC (audits/24-v2-v6-separate-review.md): H-1 fake migration on the genuine drop, M-2 the reused
// RuleWalletsOnlyV5 refuses vault v2, L-2 COMMITTED trades that can never run, L-3 migrateIntoNewVault front-run. The setup is evm/test/v6.test.mjs's, unchanged (real vault v2,
// real Uniswap v3, the mainnet deploy order). Run from a checkout's evm/ with pq/build present:
//   cp audits/poc/24-fake-migration.test.mjs evm/test/ && cd evm && PORT=18601 node --test test/24-fake-migration.test.mjs
import { test, before, after } from "node:test";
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
import solc from "solc";

const PORT = Number(process.env.PORT || 18601), RPC = `http://127.0.0.1:${PORT}`;
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const PQ = (n) => JSON.parse(fs.readFileSync(new URL(`../../pq/build/${n}.json`, import.meta.url)));
const UNI = process.env.UNI || new URL("../node_modules/@uniswap", import.meta.url).pathname;
const U = (p) => JSON.parse(fs.readFileSync(`${UNI}/${p}`));
const Factory = U("v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json");
const PoolArt = U("v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json");
const NPM = U("v3-periphery/artifacts/contracts/NonfungiblePositionManager.sol/NonfungiblePositionManager.json");
const TokenArt = A("LatchTokenV6"), CoreArt = A("LatchPadV6"), Ext = A("LatchPadV5Ext"), DropArt = A("LatchDropV6"), WalletsOnlyV5 = A("RuleWalletsOnlyV5");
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
let node, pad, weth, latch, factory, npm, drop, hub, vf, impl2, VAULT2_HASH, rules = [];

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
  latch = await deploy(Coin);
  factory = await deploy(Factory);
  npm = await deploy(NPM, [factory, weth, deployer.address]);
  for (const art of ruleArts) rules.push(await deploy(art, art === WalletsOnlyV5 ? [VAULT_HASH] : []));
  hub = await deploy(StewardHub);
  const canary = await deploy(Canary, [canaryTarget().address]), mock = await deploy(PqMock);
  // the order mainnet uses: vault v2 factory (naming the v6 pad ahead), drop, token, ext, pad
  const n = await pub.getTransactionCount({ address: deployer.address });
  const at = (k) => getContractAddress({ from: deployer.address, nonce: BigInt(n + k) });
  const padAt = at(4);
  const launchSel = toFunctionSelector(CoreArt.abi.find((e) => e.name === "launch"));
  vf = await deploy(VF, [{ canary, locks: mock, lend: mock, hub: mock, alliances: mock, whype: weth, padV4: mock, padV5: mock, padV6: padAt,
    launchSelV4: "0x96401e4b", launchSelV5: "0x00000000", launchSelV6: launchSel, v3Factory: factory, v3InitHash: keccak256(PoolArt.bytecode) }]);
  impl2 = await read(vf, VF.abi, "implementation");
  VAULT2_HASH = keccak256(cloneCode(impl2));
  drop = await deploy(DropArt, [hub, vf]);
  const timpl = await deploy(TokenArt, [VAULT_HASH, VAULT2_HASH, rules[RULES.indexOf("RuleRedLight")]]);
  const lp = { manager: weth, fee: 3000, tickSpacing: 60, hooks: ZERO }; // LATCH seeding is never reached on v6 (no LATCH pairs)
  const common = [timpl, LAUNCH_FEE, weth, latch, treasury.address, ZERO, ZERO, factory, npm, keccak256(PoolArt.bytecode), lp, drop];
  const ext = await deploy(Ext, common);
  pad = await deploy(CoreArt, [...common, rules, [drop, hub], ext, ZERO]);
  assert.equal(pad.toLowerCase(), padAt.toLowerCase(), "the pad landed where the vault factory expects it");
  FEE = await newVault();
});
after(() => { try { process.kill(-node.pid); } catch { node?.kill(); } });

const vaultsOnly = (o = {}) => ({ claims: claims({ flags: VAULTS_ONLY }), payees: [{ to: FEE.v, bps: 10000 }], ...o });

// One contract that is both the "pad" and the "new coin": pad() returns itself, so the genuine drop accepts its
// openMigration call. It needs no coins: balanceOf is whatever the drop wants to see.
const FAKE_SRC = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
interface IDrop { function openMigration(address token, address from, uint256 amount, address creator, uint256 window) external; }
contract FakePadToken {
    function pad() external view returns (address) { return address(this); }
    function balanceOf(address) external pure returns (uint256) { return 1e36; }
    function transfer(address, uint256) external pure returns (bool) { return true; }
    function canHold(address) external pure returns (bool) { return true; }
    function go(address drop, address oldCoin, address steward, uint256 window) external {
        IDrop(drop).openMigration(address(this), oldCoin, 1e27, steward, window);
    }
}`;
function compileFake() {
  const input = { language: "Solidity", sources: { "Fake.sol": { content: FAKE_SRC } }, settings: { outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } } };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const c = out.contracts["Fake.sol"].FakePadToken;
  return { abi: c.abi, bytecode: "0x" + c.evm.bytecode.object };
}
async function deployAs(a, art, args = []) {
  const r = await pub.waitForTransactionReceipt({ hash: await w(a).deployContract({ abi: art.abi, bytecode: art.bytecode, args, ...NOFEE }) });
  return r.contractAddress;
}
async function oldCoin(steward) {
  const o = await deploy(OldCoin, [steward, 0n]);
  await send(deployer, o, OldCoin.abi, "mint", [steward, 500n * M]);
  await send(deployer, o, OldCoin.abi, "mint", [DEAD, 100n * M]);
  await send(deployer, o, OldCoin.abi, "mint", [alice.address, 300n * M]);
  await send(deployer, o, OldCoin.abi, "mint", [bob.address, 100n * M]);
  await send(deployer, hub, StewardHub.abi, "setCoin", [o, steward, (await now()) - 8n * DAY, 6, 10n * E]);
  return o;
}

test("H-1: anyone opens a migration of the real old coin on the genuine drop, naming its steward; the steward's real launch is refused for 365 days, and holders who use it burn their old coins", async () => {
  const o = await oldCoin(creator.address); // creator is the old coin's Hub steward; the gate is open
  assert.equal(await read(drop, DropAbi, "canMigrate", [o, creator.address]), 0);
  const Fake = compileFake();
  const fake = await deployAs(bob, Fake); // bob: no relation to the old coin
  const r = await send(bob, fake, Fake.abi, "go", [drop, o, creator.address, 365n * DAY]);
  const ev = events(r, DropAbi, "MigrationOpened")[0].args;
  assert.equal(ev.creator.toLowerCase(), creator.address.toLowerCase(), "the genuine drop's event names the real steward as the launcher");
  assert.equal((await read(drop, DropAbi, "migratedTo", [o])).toLowerCase(), fake.toLowerCase());
  assert.equal(await read(drop, DropAbi, "canMigrate", [o, creator.address]), 6);
  // the real launch, by the real steward, reverts
  await reverts(creator, pad, PadAbi, "launch", [base(vaultsOnly({ migrate: { from: o, bps: 6000, windowDays: 180 } }))], LAUNCH_FEE, "CantMigrate");
  await tick(364n * DAY);
  await reverts(creator, pad, PadAbi, "launch", [base(vaultsOnly({ migrate: { from: o, bps: 6000, windowDays: 180 } }))], LAUNCH_FEE, "CantMigrate");
  // a holder sent to the genuine drop (by a page that reads its events) loses real old coins for nothing
  await send(alice, o, OldCoin.abi, "approve", [drop, 300n * M]);
  await send(alice, drop, DropAbi, "migrate", [fake, 300n * M, 0n, alice.address]);
  assert.equal(await bal(o, alice.address), 0n, "alice's old coins went to the burn address");
  // when the year is over, bob does it again in one transaction
  await tick(2n * DAY);
  const fake2 = await deployAs(bob, Fake);
  await send(bob, fake2, Fake.abi, "go", [drop, o, creator.address, 365n * DAY]);
  await reverts(creator, pad, PadAbi, "launch", [base(vaultsOnly({ migrate: { from: o, bps: 6000, windowDays: 180 } }))], LAUNCH_FEE, "CantMigrate");
});

test("L-3: migrateIntoNewVault reverts if anyone deploys the same vault ahead of the holder (the factory's deploy is open)", async () => {
  const o = await oldCoin(creator.address);
  const t = tokenOf(await launchR(vaultsOnly({ migrate: { from: o, bps: 6000, windowDays: 180 } })));
  const P = policy(lmsKey());
  await send(alice, o, OldCoin.abi, "approve", [drop, 300n * M]);
  await send(bob, vf, VF.abi, "deploy", [P]); // seen in the mempool, sent ahead of alice
  await reverts(alice, drop, DropAbi, "migrateIntoNewVault", [t, 300n * M, 1n, P]);
});

test("L-2: under COMMITTED a cold-key buy waits 30 days, so a buy signed with the page's deadline (at most 24 hours) can never run", async () => {
  const t = tokenOf(await launchR(vaultsOnly()));
  const key = lmsKey(), P = policy(key, { committed: true });
  const v = await read(vf, VF.abi, "vaultAddress", [P]);
  await send(relayer, vf, VF.abi, "deploy", [P]);
  const V = { v, key, P };
  await tc.setBalance({ address: v, value: parseEther("10") });
  const [cost, fee] = await read(pad, PadAbi, "quoteBuy", [t, 10n * M]);
  const a = act(K.BUY_CURVE, ["uint8", "address", "address", "uint256", "uint256", "uint256"], [6, t, ZERO, 10n * M, (cost + fee) * 2n, (await now()) + 24n * 3600n]);
  const r = await cold(V, a);
  const id = events(r, VaultAbi, "Requested")[0].args.id;
  await tick(30n * DAY + 1n);
  await reverts(relayer, v, VaultAbi, "executeQueued", [id, a], undefined, "Expired"); // the pad's deadline passed 29 days ago
  assert.equal(await bal(t, v), 0n);
});

test("M-2: the rule library v6 reuses (RuleWalletsOnlyV5) does not count vault v2 as a wallet: a plain wallet buys a WalletsOnly coin, a vault v2 can't; with VAULTS_ONLY too, nobody can buy", async () => {
  const wo = { id: RULES.indexOf("RuleWalletsOnly"), params: "0x", fromStage: 0, untilStage: 0 };
  const t = tokenOf(await launchR({ rules: [wo] }));
  const [cost, fee] = await read(pad, PadAbi, "quoteBuy", [t, 10n * M]);
  await send(alice, pad, PadAbi, "buy", [t, 10n * M, cost + fee, await later()], cost + fee); // a plain wallet: fine
  const V = await newVault();
  await tc.setBalance({ address: V.v, value: parseEther("10") });
  const why = await cold(V, act(K.BUY_CURVE, ["uint8", "address", "address", "uint256", "uint256", "uint256"], [6, t, ZERO, 10n * M, (cost + fee) * 2n, await later()]), { ok: false });
  assert.equal(why, "RuleRefused");
  // VAULTS_ONLY plus WalletsOnly launches, and then no address that can call buy can receive the coin
  const t2 = tokenOf(await launchR(vaultsOnly({ rules: [wo] })));
  const [c2, f2] = await read(pad, PadAbi, "quoteBuy", [t2, 10n * M]);
  await reverts(alice, pad, PadAbi, "buy", [t2, 10n * M, c2 + f2, await later()], c2 + f2, "NotAVault");
  assert.equal(await cold(V, act(K.BUY_CURVE, ["uint8", "address", "address", "uint256", "uint256", "uint256"], [6, t2, ZERO, 10n * M, (c2 + f2) * 2n, await later()]), { ok: false }), "RuleRefused");
});
