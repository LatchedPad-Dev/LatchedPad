// The v6 launcher (PLAN-V5-V6.md 3.2 to 3.5) on a private hardhat chain with real Uniswap v3 and the real vault v2
// (pq/contracts/v2, signed with LMS keys here). The vault v2 factory is deployed first with the v6 pad's address
// predicted from the deployer's nonce, as the mainnet script does. Covers: VAULTS_ONLY on every path a coin can
// move (curve, pool, wallet, contract, drop), vault v2 buying and selling on the v6 pad and its pool, fee seats that
// must be vault v2s and collect their fees, pairs, the chosen migration window, migrateIntoNewVault, and claimTo.
// Needs pq/build (node scripts/compile.mjs in pq/). Run from evm/: node --test test/v6.test.mjs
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

const PORT = Number(process.env.PORT || 18583), RPC = `http://127.0.0.1:${PORT}`;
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
const LOCKS = "0x" + "4c".repeat(20); // LatchLocks' place in the exempt list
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
  const timpl = await deploy(TokenArt, [VAULT_HASH, VAULT2_HASH, rules[RULES.indexOf("RuleRedLight")], LOCKS]);
  rules[RULES.indexOf("RuleWalletsOnly")] = await deploy(WalletsOnlyV6, [VAULT_HASH, VAULT2_HASH]); // v6's library swaps v5's WalletsOnly
  const lp = { manager: weth, fee: 3000, tickSpacing: 60, hooks: ZERO }; // old LATCH's Montra pool: never reached on v6
  const common = [timpl, LAUNCH_FEE, weth, latch, treasury.address, ZERO, ZERO, factory, npm, keccak256(PoolArt.bytecode), lp, drop];
  const ext = await deploy(Ext, common);
  pad = await deploy(CoreArt, [...common, rules, [drop, hub, LOCKS], ext, at(6)]);
  assert.equal(pad.toLowerCase(), padAt.toLowerCase(), "the pad landed where the vault factory expects it");
  zap = await deploy(ZapArt, [pad]);
  assert.equal(zap.toLowerCase(), at(6).toLowerCase(), "the zap landed where the pad expects it");
  FEE = await newVault();
});
after(() => { try { process.kill(-node.pid); } catch { node?.kill(); } });

const vaultsOnly = (o = {}) => ({ claims: claims({ flags: VAULTS_ONLY }), payees: [{ to: FEE.v, bps: 10000 }], ...o });

test("a vaults-only coin: plain wallets can't buy it; a vault v2 buys and sells it on the curve with signed actions", async () => {
  const t = tokenOf(await launchR(vaultsOnly()));
  const [cost, fee] = await read(pad, PadAbi, "quoteBuy", [t, 10n * M]);
  await reverts(alice, pad, PadAbi, "buy", [t, 10n * M, cost + fee, await later()], cost + fee);
  const V = await newVault();
  await tc.setBalance({ address: V.v, value: parseEther("10") });
  await vBuy(V, t, 10n * M, cost + fee);
  assert.equal(await bal(t, V.v), 10n * M);
  const h0 = await pub.getBalance({ address: V.v });
  await vSell(V, t, 4n * M);
  assert.equal(await bal(t, V.v), 6n * M);
  assert.ok((await pub.getBalance({ address: V.v })) > h0, "the sale's HYPE stays in the vault");
  assert.equal(await read(t, TokenAbi, "canHold", [alice.address]), false);
  assert.equal(await read(t, TokenAbi, "canHold", [V.v]), true);
});

test("a vaults-only coin moves only between vaults: a vault sends to a vault v2 and a v1 vault, never to a wallet or another contract", async () => {
  const t = tokenOf(await launchR(vaultsOnly()));
  const V = await newVault(), V2 = await newVault();
  await tc.setBalance({ address: V.v, value: parseEther("10") });
  const [cost, fee] = await read(pad, PadAbi, "quoteBuy", [t, 10n * M]);
  await vBuy(V, t, 10n * M, cost + fee);
  await vSend(V, t, V2.v, 1n * M);
  const v1 = "0x" + "71".repeat(20);
  await tc.setCode({ address: v1, bytecode: cloneCode(VAULT_IMPL) });
  await vSend(V, t, v1, 1n * M);
  assert.equal(await bal(t, V2.v), 1n * M);
  assert.equal(await bal(t, v1), 1n * M);
  await vSend(V, t, alice.address, 1n * M, { ok: false });
  await vSend(V, t, weth, 1n * M, { ok: false });
  await vSend(V, t, DEAD, 1n * M); // the burn address can always receive
  assert.equal(await bal(t, V.v), 7n * M); // 10M bought, 1M each to the vault v2, the v1 vault and the burn address
});

test("a vaults-only coin's pool moves the coin only with the pad (audits/24a M-1): no swaps or positions of anyone else can take it out", async () => {
  const t = tokenOf(await launchR(vaultsOnly()));
  const pool = await read(pad, PadAbi, "poolFor", [t, weth]);
  assert.ok((await pub.getCode({ address: pool }))?.length > 2, "the launch opened the pool");
  assert.ok((await bal(t, pool)) > 0n, "the pool holds coins");
  const V = await newVault();
  await tc.setBalance({ address: V.v, value: parseEther("10") });
  // a vault can't swap on the pool (it trades on the curve); its coin can't go into the pool either
  await cold(V, act(K.SWAP_V3, ["address", "address", "uint24", "uint256", "uint256", "uint256"], [ZERO, t, POOL_FEE, parseEther("0.001"), 1n, await later()]), { ok: false });
  const [cost, fee] = await read(pad, PadAbi, "quoteBuy", [t, 5n * M]);
  await vBuy(V, t, 5n * M, cost + fee);
  await vSend(V, t, pool, 1n * M, { ok: false });
  // the pool paying anyone but the pad is refused: a wallet, a vault (as a collect or swap to it would) or the drop
  const W = await newVault();
  await tc.impersonateAccount({ address: pool });
  await tc.setBalance({ address: pool, value: parseEther("1") });
  await reverts(pool, t, TokenAbi, "transfer", [alice.address, 1n], undefined, "NotAVault");
  await reverts(pool, t, TokenAbi, "transfer", [W.v, 1n], undefined, "NotAVault");
  await send(pool, t, TokenAbi, "transfer", [pad, 1n]); // the pad's own swaps and collects pay the pad
  await tc.stopImpersonatingAccount({ address: pool });
});

test("fee seats: a vaults-only launch refuses a payee that isn't a vault v2; the vault collects its fees with pullFees", async () => {
  await reverts(creator, pad, PadAbi, "launch", [base(vaultsOnly({ payees: [{ to: creator.address, bps: 10000 }] }))], LAUNCH_FEE, "BadSplit");
  const v1 = "0x" + "72".repeat(20);
  await tc.setCode({ address: v1, bytecode: cloneCode(VAULT_IMPL) });
  await reverts(creator, pad, PadAbi, "launch", [base(vaultsOnly({ payees: [{ to: v1, bps: 10000 }] }))], LAUNCH_FEE, "BadSplit"); // a v1 vault can't pull v6 fees
  const seat = await newVault();
  const t = tokenOf(await launchR(vaultsOnly({ payees: [{ to: seat.v, bps: 10000 }] })));
  const V = await newVault();
  await tc.setBalance({ address: V.v, value: parseEther("10") });
  const [cost, fee] = await read(pad, PadAbi, "quoteBuy", [t, 50n * M]);
  await vBuy(V, t, 50n * M, cost + fee);
  const owed = await read(pad, PadAbi, "creatorOwed", [seat.v, weth]);
  assert.ok(owed > 0n);
  const b0 = (await pub.getBalance({ address: seat.v })) + (await bal(weth, seat.v));
  await send(keeper, seat.v, VaultAbi, "pullFees", [6, weth]); // anyone can run it; the fees go to the vault
  assert.equal((await pub.getBalance({ address: seat.v })) + (await bal(weth, seat.v)) - b0, owed);
});

test("pairs: HYPE and a rule-free Latch coin can be pairs; a vaults-only coin and an outside token can't", async () => {
  const vo = tokenOf(await launchR(vaultsOnly()));
  const plain = tokenOf(await launchR());
  assert.equal(await read(pad, PadAbi, "pairable", [weth]), true);
  assert.equal(await read(pad, PadAbi, "pairable", [plain]), true);
  assert.equal(await read(pad, PadAbi, "pairable", [vo]), false);
  assert.equal(await read(pad, PadAbi, "pairable", [latch]), false); // old LATCH isn't a pair on v6 (the new LATCH is: see below)
  await reverts(creator, pad, PadAbi, "launch", [base({ quote: vo })], LAUNCH_FEE, "BadPair");
});

test("a v6 coin without VAULTS_ONLY trades with plain wallets as on v5", async () => {
  const t = tokenOf(await launchR());
  const [cost, fee] = await read(pad, PadAbi, "quoteBuy", [t, 10n * M]);
  await send(alice, pad, PadAbi, "buy", [t, 10n * M, cost + fee, await later()], cost + fee);
  await send(alice, t, ERC20, "transfer", [bob.address, 1n * M]);
  await send(bob, pad, PadAbi, "sell", [t, 1n * M, 0n, bob.address, await later()]);
  assert.equal(await bal(t, alice.address), 9n * M);
  assert.equal(await read(t, TokenAbi, "canHold", [alice.address]), true);
});

// ── migration (LatchDropV6) ─────────────────────────────────────────────────
async function oldCoin(steward) {
  const o = await deploy(OldCoin, [steward, 0n]);
  await send(deployer, o, OldCoin.abi, "mint", [steward, 500n * M]);
  await send(deployer, o, OldCoin.abi, "mint", [DEAD, 100n * M]);
  await send(deployer, o, OldCoin.abi, "mint", [alice.address, 300n * M]);
  await send(deployer, o, OldCoin.abi, "mint", [bob.address, 100n * M]);
  await send(deployer, hub, StewardHub.abi, "setCoin", [o, steward, (await now()) - 8n * DAY, 6, 10n * E]);
  return o;
}

test("migration window: the launcher picks 90 to 365 days; outside that the launch reverts", async () => {
  const o = await oldCoin(creator.address);
  await reverts(creator, pad, PadAbi, "launch", [base(vaultsOnly({ migrate: { from: o, bps: 6000, windowDays: 89 } }))], LAUNCH_FEE, "BadWindow");
  await reverts(creator, pad, PadAbi, "launch", [base(vaultsOnly({ migrate: { from: o, bps: 6000, windowDays: 366 } }))], LAUNCH_FEE, "BadWindow");
  const r = await launchR(vaultsOnly({ migrate: { from: o, bps: 6000, windowDays: 365 } }));
  const t = tokenOf(r);
  const m = await read(drop, DropAbi, "migrations", [t]);
  assert.equal(m[5], (await pub.getBlock({ blockNumber: r.blockNumber })).timestamp + 365n * DAY);
});

test("migration into vaults: a swap to a wallet is refused; migrateIntoNewVault makes the vault and its coins release there over 30 days", async () => {
  const o = await oldCoin(creator.address);
  const t = tokenOf(await launchR(vaultsOnly({ migrate: { from: o, bps: 6000, windowDays: 180 } })));
  await send(alice, o, OldCoin.abi, "approve", [drop, 300n * M]);
  await reverts(alice, drop, DropAbi, "migrate", [t, 300n * M, 0n, alice.address], undefined, "NotAVault");
  const key = lmsKey(), P = policy(key);
  const predicted = await read(vf, VF.abi, "vaultAddress", [P]);
  assert.equal((await pub.getCode({ address: predicted })) ?? "0x", "0x");
  const r = await send(alice, drop, DropAbi, "migrateIntoNewVault", [t, 300n * M, 1n, P]);
  assert.equal(events(r, DropAbi, "Migrated")[0].args.to.toLowerCase(), predicted.toLowerCase());
  assert.equal(await read(vf, VF.abi, "isVault", [predicted]), true);
  assert.equal(await bal(o, alice.address), 0n);
  await tick(30n * DAY + 1n);
  await send(keeper, drop, DropAbi, "release", [t, predicted]);
  assert.equal(await bal(t, predicted), 200n * M); // 300M of 900M circulating, of 600M set aside
  // the same vault policy again: the vault exists, so the one-step path swaps into it (audits/24 L-3), as the plain path does
  await send(bob, o, OldCoin.abi, "approve", [drop, 100n * M]);
  await send(bob, drop, DropAbi, "migrateIntoNewVault", [t, 50n * M, 1n, P]);
  await send(bob, drop, DropAbi, "migrate", [t, 50n * M, 1n, predicted]);
});

test("holder drop on a vaults-only coin: a listed wallet takes its share into a vault with claimTo; a claim to the wallet itself fails", async () => {
  const V = await newVault(), V2 = await newVault();
  const list = [[alice.address, 5n * M], [V2.v, 3n * M]];
  const tr = tree(list);
  const t = tokenOf(await launchR(vaultsOnly({ dropCfg: { bps: 100, root: tr.root, holdersOf: latch, snapshotBlock: 1n } })));
  await reverts(keeper, drop, DropAbi, "claim", [t, alice.address, 5n * M, tr.proof(0)]); // the coin refuses a wallet
  await reverts(bob, drop, DropAbi, "claimTo", [t, 5n * M, tr.proof(0), V.v], undefined, "BadProof"); // only the listed wallet
  await reverts(alice, drop, DropAbi, "claimTo", [t, 5n * M, tr.proof(0), bob.address], undefined, "NotAVault");
  await send(alice, drop, DropAbi, "claimTo", [t, 5n * M, tr.proof(0), V.v]);
  await send(keeper, drop, DropAbi, "claim", [t, V2.v, 3n * M, tr.proof(1)]); // a listed vault claims as before
  assert.equal(await bal(t, V.v), 5n * M);
  assert.equal(await bal(t, V2.v), 3n * M);
  await reverts(alice, drop, DropAbi, "claimTo", [t, 5n * M, tr.proof(0), V.v], undefined, "AlreadyClaimed");
});

// ── new LATCH pairs (latchV6, LatchZapV6) ───────────────────────────────────
test("new LATCH pairs: old LATCH's vaults-only migration is latchV6; vaults trade its pairs directly, wallets through the zap", async () => {
  for (const [to, n] of [[creator.address, 500n], [DEAD, 100n], [alice.address, 300n], [bob.address, 100n]]) await send(deployer, latch, OldCoin.abi, "mint", [to, n * M]);
  await send(deployer, hub, StewardHub.abi, "setCoin", [latch, creator.address, (await now()) - 8n * DAY, 6, 10n * E]);
  assert.equal(await read(pad, PadAbi, "latchV6"), ZERO);
  const r6 = await launchR(vaultsOnly({ name: "Latch", symbol: "LATCH", stages: [stage(0n, 100, 3000, 3000, 2000)], migrate: { from: latch, bps: 9000, windowDays: 180 } }));
  const L6 = tokenOf(r6);
  assert.equal(events(r6, PadAbi, "LatchV6")[0].args.token.toLowerCase(), L6.toLowerCase());
  assert.equal((await read(pad, PadAbi, "latchV6")).toLowerCase(), L6.toLowerCase());
  assert.equal(await read(pad, PadAbi, "pairable", [L6]), true);

  // a LATCH-paired coin that wallets can hold: no holder rewards and no loyalty fee
  const VQ = 1_000_000n * E, noRew = [stage(0n, 100, 3000, 0, 1000)];
  await reverts(creator, pad, PadAbi, "launch", [base({ quote: L6, virtualQuote: VQ })], LAUNCH_FEE, "BadSplit");
  await reverts(creator, pad, PadAbi, "launch", [base({ quote: L6, virtualQuote: VQ, stages: noRew, extra: { refBps: 0, loyaltyBps: 100, loyaltySecs: 3600 } })], LAUNCH_FEE, "BadSplit");
  const X = tokenOf(await launchR({ quote: L6, virtualQuote: VQ, stages: noRew }));
  const pool = await read(pad, PadAbi, "poolFor", [X, L6]);
  assert.equal(await read(pad, PadAbi, "latchPairPool", [pool]), true);
  assert.equal(await read(L6, TokenAbi, "canHold", [pool]), true);
  assert.equal(await read(L6, TokenAbi, "canHold", [zap]), true);
  assert.equal(await read(L6, TokenAbi, "canHold", [alice.address]), false);
  const vo = tokenOf(await launchR(vaultsOnly())); // another vaults-only coin: the zap and LATCH's pools can't hold it
  assert.equal(await read(vo, TokenAbi, "canHold", [zap]), false);
  assert.equal(await read(vo, TokenAbi, "canHold", [pool]), false);
  // a vaults-only coin paired with LATCH may keep holder rewards (its holders are vaults)
  tokenOf(await launchR(vaultsOnly({ quote: L6, virtualQuote: VQ })));

  // a wallet buys with HYPE through the zap: exactly the LATCH the coin needs is bought, the rest of the HYPE comes back
  const [cost, fee] = await read(pad, PadAbi, "quoteBuy", [X, 10n * M]);
  const [lc, lf] = await read(pad, PadAbi, "quoteBuy", [L6, cost + fee]);
  const h0 = await pub.getBalance({ address: alice.address });
  const rb = await send(alice, zap, ZapAbi, "buy", [X, 10n * M, await later(), ZERO], parseEther("1"));
  assert.equal(await bal(X, alice.address), 10n * M);
  assert.equal(h0 - (await pub.getBalance({ address: alice.address })), lc + lf);
  assert.equal(events(rb, ZapAbi, "ZapBuy")[0].args.latchUsed, cost + fee);
  assert.equal(await bal(L6, zap), 0n);
  await reverts(alice, zap, ZapAbi, "buy", [X, 10n * M, await later(), ZERO], 1n, "Slippage"); // too little HYPE
  await reverts(alice, zap, ZapAbi, "buy", [vo, 10n * M, await later(), ZERO], parseEther("1"), "BadCoin"); // not LATCH-paired

  // a wallet can't sell straight to the curve (it would be paid LATCH); through the zap it gets HYPE, no approval
  await reverts(alice, pad, PadAbi, "sell", [X, 1n * M, 0n, alice.address, await later()], undefined, "PayFailed");
  await reverts(bob, pad, PadAbi, "sellFor", [X, alice.address, 1n * M, 0n, bob.address, await later(), ZERO], undefined, "BadAmount");
  await reverts(alice, zap, ZapAbi, "sell", [X, 1n * M, parseEther("100"), await later(), ZERO], undefined, "Slippage");
  const h1 = await pub.getBalance({ address: alice.address });
  const rs = await send(alice, zap, ZapAbi, "sell", [X, 4n * M, 1n, await later(), ZERO]);
  assert.equal(await bal(X, alice.address), 6n * M);
  assert.ok((await pub.getBalance({ address: alice.address })) > h1);
  assert.ok(events(rs, ZapAbi, "ZapSell")[0].args.latchGot > 0n);
  assert.equal(events(rs, PadAbi, "Trade").find((e) => e.args.token.toLowerCase() === X.toLowerCase()).args.trader.toLowerCase(), alice.address.toLowerCase());
  assert.equal(await bal(L6, zap), 0n);

  // a vault trades the pair directly: HYPE for LATCH, LATCH for the coin, and back
  const V = await newVault();
  await tc.setBalance({ address: V.v, value: parseEther("10") });
  await vBuy(V, L6, 1n * M, parseEther("1"));
  await cold(V, act(K.BUY_CURVE, ["uint8", "address", "address", "uint256", "uint256", "uint256"], [6, X, L6, 1n * M, 1n * M, await later()]));
  assert.equal(await bal(X, V.v), 1n * M);
  const l0 = await bal(L6, V.v);
  await vSell(V, X, 1n * M);
  assert.ok((await bal(L6, V.v)) > l0);

  // keepers: a wallet's roll fails on its LATCH tip; the zap runs it, adds LATCH to the coin's pool, and pays the tip as HYPE
  await tick(3601n);
  assert.equal((await read(pad, PadAbi, "rollQuote", [X]))[1], true);
  await reverts(keeper, pad, PadAbi, "roll", [X], undefined, "PayFailed");
  await reverts(keeper, zap, ZapAbi, "keep", [X, 3]);
  const k0 = await pub.getBalance({ address: keeper.address });
  const rk = await send(keeper, zap, ZapAbi, "keep", [X, 0]);
  assert.ok(events(rk, ZapAbi, "ZapKeep")[0].args.latchTip > 0n);
  assert.ok((await pub.getBalance({ address: keeper.address })) > k0);
  assert.ok((await bal(L6, pool)) > 0n);
  assert.equal(await bal(L6, zap), 0n);
  const bq = await read(pad, PadAbi, "burnQuote", [X]);
  if (bq[1]) await send(keeper, zap, ZapAbi, "keep", [X, 1]);
});

// ── review 24 fixes ─────────────────────────────────────────────────────────
test("audits/24 H-1: a contract posing as both pad and coin can't take an old coin's migration slot on the drop", async () => {
  const o = await oldCoin(creator.address);
  const fake = await deploy(FakePad), FA = [...FakePad.abi, ...DropAbi.filter((e) => e.type === "error")];
  await reverts(keeper, fake, FA, "attackV6", [drop, o, creator.address], undefined, "NotPad");
  await reverts(keeper, fake, FA, "attackOpen", [drop], undefined, "NotPad");
  assert.equal(await read(drop, DropAbi, "canMigrate", [o, creator.address]), 0);
  tokenOf(await launchR(vaultsOnly({ migrate: { from: o, bps: 6000, windowDays: 90 } }))); // the steward's launch goes through
});

test("audits/24 M-2: WalletsOnly on v6 counts vault v2 as a wallet, with or without VAULTS_ONLY", async () => {
  const WO = RULES.indexOf("RuleWalletsOnly");
  const rule = { id: WO, params: "0x", fromStage: 0, untilStage: 0 };
  for (const t of [tokenOf(await launchR({ rules: [rule] })), tokenOf(await launchR(vaultsOnly({ rules: [rule] })))]) {
    const V = await newVault();
    await tc.setBalance({ address: V.v, value: parseEther("10") });
    const [cost, fee] = await read(pad, PadAbi, "quoteBuy", [t, M]);
    await vBuy(V, t, M, cost + fee);
    assert.equal(await bal(t, V.v), M);
  }
});

test("audits/24 L-3 and N-5: migrateIntoNewVault swaps into a vault someone deployed first; the drop and pad aren't targets", async () => {
  const o = await oldCoin(creator.address);
  const t = tokenOf(await launchR(vaultsOnly({ migrate: { from: o, bps: 6000, windowDays: 90 } })));
  const P = policy(lmsKey());
  const v = await read(vf, VF.abi, "vaultAddress", [P]);
  await send(relayer, vf, VF.abi, "deploy", [P]); // a stranger front-runs it
  await send(alice, o, OldCoin.abi, "approve", [drop, 300n * M]);
  await reverts(alice, drop, DropAbi, "migrate", [t, 1n * M, 1n, drop], undefined, "NotAVault");
  await reverts(alice, drop, DropAbi, "migrate", [t, 1n * M, 1n, pad], undefined, "NotAVault");
  const r = await send(alice, drop, DropAbi, "migrateIntoNewVault", [t, 300n * M, 1n, P]);
  assert.equal(events(r, DropAbi, "Migrated")[0].args.to.toLowerCase(), v.toLowerCase());
});

test("audits/24 N-6: a bare vault v2 clone the factory didn't make can't be a vaults-only coin's fee seat", async () => {
  const bare = getContractAddress({ from: deployer.address, nonce: BigInt(await pub.getTransactionCount({ address: deployer.address })) });
  await tc.setCode({ address: bare, bytecode: cloneCode(impl2) });
  await reverts(creator, pad, PadAbi, "launch", [base(vaultsOnly({ payees: [{ to: bare, bps: 10000 }] }))], LAUNCH_FEE, "BadSplit");
});

test("audits/24 M-1: LatchLocks is exempt but can't hold a vaults-only coin; it still holds ordinary v6 coins", async () => {
  const vo = tokenOf(await launchR(vaultsOnly()));
  const plain = tokenOf(await launchR());
  assert.equal(await read(vo, TokenAbi, "canHold", [LOCKS]), false);
  assert.equal(await read(vo, TokenAbi, "canHold", [hub]), true);
  assert.equal(await read(vo, TokenAbi, "canHold", [DEAD]), true);
  assert.equal(await read(plain, TokenAbi, "canHold", [LOCKS]), true);
});

test("G-2: burnLatch buys the new LATCH with the HYPE sent and sends it to the burn address; a stale minimum reverts", async () => {
  const L6 = await read(pad, PadAbi, "latchV6");
  const out = await read(pad, PadAbi, "tokensForQuote", [L6, parseEther("0.5")]);
  const d0 = await bal(L6, DEAD);
  const r = await send(bob, zap, ZapAbi, "burnLatch", [out, await later()], parseEther("0.5"));
  assert.equal((await bal(L6, DEAD)) - d0, out);
  assert.equal(events(r, ZapAbi, "LatchBurned")[0].args.latchBurned, out);
  assert.equal(await bal(L6, zap), 0n);
  await reverts(bob, zap, ZapAbi, "burnLatch", [out, await later()], parseEther("0.5"), "Slippage"); // the price moved up
});

test("audits/24a N-3 and N-7: a LATCH pair must charge more than Latch's 0.1%; HYPE forced into the zap doesn't block burnLatch", async () => {
  const L6 = await read(pad, PadAbi, "latchV6");
  await reverts(creator, pad, PadAbi, "launch", [base({ quote: L6, virtualQuote: 1_000_000n * E, stages: [stage(0n, 10, 3000, 0, 1000)] })], LAUNCH_FEE, "BadSplit");
  await tc.setBalance({ address: zap, value: parseEther("10") }); // as a selfdestruct would
  const out = await read(pad, PadAbi, "tokensForQuote", [L6, parseEther("0.2")]);
  const h0 = await pub.getBalance({ address: bob.address });
  await send(bob, zap, ZapAbi, "burnLatch", [out, await later()], parseEther("0.2"));
  assert.ok(h0 - (await pub.getBalance({ address: bob.address })) >= 0n, "the burner is never paid the forced HYPE");
  assert.ok((await pub.getBalance({ address: zap })) >= parseEther("10"));
});
