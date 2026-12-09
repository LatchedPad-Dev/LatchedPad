// Vault v2 (VAULT-V2.md) on a private hardhat chain: LMS and HSS keys, COMMITTED, ROTATE, the hot key's limits,
// watchtower bounties, trades on a v5-style curve and a Uniswap-v3-style pool, launches. Mocks stand in for the pads,
// LatchLocks, the Hub and Uniswap. Run: node --test test/vault-v2.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import {
  createPublicClient, createWalletClient, createTestClient, http, toHex, keccak256, encodeAbiParameters, parseEther,
  stringToHex, zeroAddress, concat, toFunctionSelector,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";
import * as L from "../js/lms.mjs";
import { canaryTarget } from "../js/canary-target.mjs";

const PORT = Number(process.env.PORT || 18575), RPC = `http://127.0.0.1:${PORT}`;
const sha = (b) => new Uint8Array(createHash("sha256").update(b).digest());
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Vault = A("LatchPQVaultV2"), Factory = A("LatchPQVaultFactoryV2"), Canary = A("LatchCanary"), Mock = A("MockLatch");
const Coin = A("MockCoin"), WH = A("MockWHYPE"), Pad = A("MockPadV5"), V3F = A("MockV3Factory"), V3P = A("MockV3Pool"), Rogue = A("RoguePool");
const errs = (...arts) => arts.flatMap((a) => a.abi.filter((e) => e.type === "error"));
const VaultAbi = [...Vault.abi, ...errs(Factory)];
const FactoryAbi = [...Factory.abi, ...errs(Vault)];
const chain = { ...hardhat, id: 31337 };
const pub = createPublicClient({ chain, transport: http(RPC) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const acct = () => privateKeyToAccount(generatePrivateKey());
const [dep, owner, relayer, thief, friend, bob] = Array.from({ length: 6 }, acct);
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC) });
const FEES = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
const H48 = 48 * 3600, H72 = 72 * 3600, DAY = 86400;
const E = parseEther;
let node, mock, canary, factory, impl, whype, coin, quote, pad5, pad6, v3f;
const gas = {};

async function deploy(art, args = [], from = dep) {
  const r = await pub.waitForTransactionReceipt({ hash: await w(from).deployContract({ abi: art.abi, bytecode: art.bytecode, args, ...FEES }) });
  return r.contractAddress;
}
async function send(from, address, abi, functionName, args = [], value) {
  await pub.simulateContract({ account: from, address, abi, functionName, args, value });
  const hash = await w(from).writeContract({ address, abi, functionName, args, value, ...FEES, gas: 15_000_000n });
  const r = await pub.waitForTransactionReceipt({ hash });
  assert.equal(r.status, "success", `${functionName} reverted`);
  return r;
}
const reverts = (p, name) => assert.rejects(p, (e) => { if (name && !String(e.message).includes(name)) { console.error(e.message.slice(0, 600)); return false; } return true; });
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const rv = (v, fn, args) => read(v, VaultAbi, fn, args);
const now = async () => Number((await pub.getBlock()).timestamp);
const warp = async (s) => { await tc.increaseTime({ seconds: s }); await tc.mine({ blocks: 1 }); };
const bal = (a) => pub.getBalance({ address: a });
const erc = (t, a) => read(t, Coin.abi, "balanceOf", [a]);
const fund = (v, amt) => w(dep).sendTransaction({ to: v, value: amt, ...FEES }).then((h) => pub.waitForTransactionReceipt({ hash: h }));

// ── keys: alg 1 = one LMS tree, alg 2 = HSS of two trees ────────────────────────
const u32 = (x) => Buffer.from([x >>> 24, (x >>> 16) & 255, (x >>> 8) & 255, x & 255]);
function lmsKey() { const I = randomBytes(16), SEED = randomBytes(32); return { alg: 1, I, SEED, k: L.keygen(sha, I, SEED), next: 0 }; }
function hssKey() { return { ...lmsKey(), alg: 2, children: {}, topSigs: {} }; }
const kid = (key) => keccak256(concat([toHex(key.alg, { size: 1 }), toHex(key.I), toHex(key.k.root)]));
function sigFor(key, index, m, { child } = {}) {
  if (key.alg === 1) return toHex(L.sign(sha, key.k, key.SEED, index, m, randomBytes(32)));
  const q0 = index >> 10, q1 = index & 1023;
  const c = child ?? (key.children[q0] ??= lmsKey());
  // a real signer signs each child key once per top leaf and keeps that signature
  const top = child ? L.sign(sha, key.k, key.SEED, q0, c.k.pub, randomBytes(32)) : (key.topSigs[q0] ??= L.sign(sha, key.k, key.SEED, q0, c.k.pub, randomBytes(32)));
  return toHex(Buffer.concat([u32(1), top, c.k.pub, L.sign(sha, c.k, c.SEED, q1, m, randomBytes(32))]));
}
const DOMAIN = stringToHex("LATCH-PQVAULT-v2", { size: 32 });
const ACTION = [{ type: "tuple", components: [{ name: "kind", type: "uint8" }, { name: "payload", type: "bytes" }] }];
const actionHash = (a) => keccak256(encodeAbiParameters(ACTION, [a]));
const msgFor = (vault, index, deadline, kind, ph) =>
  sha(Buffer.from(encodeAbiParameters(
    [{ type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "uint32" }, { type: "uint64" }, { type: "uint8" }, { type: "bytes32" }],
    [DOMAIN, 31337n, vault, index, BigInt(deadline), kind, ph]).slice(2), "hex"));
const enc = (types, vals) => encodeAbiParameters(types.map((t) => ({ type: t })), vals);
const act = (kind, types = [], vals = []) => ({ kind, payload: types.length ? enc(types, vals) : "0x" });
const K = { SEND_HYPE: 0, SEND_ERC20: 1, EXIT: 3, LAUNCH: 11, BUY_CURVE: 19, SELL_CURVE: 20, SWAP_V3: 21, ROTATE: 22, SET_HOT: 23, CLEAR_HOT: 24,
  ADD_FREEZE: 25, REMOVE_FREEZE: 26, UNFREEZE: 27, ACK_FREEZE: 28, DISPUTE_FREEZE: 29, BOUNTY_WITHDRAW: 30, VETO: 0xff };
const sendHype = (to, amt) => act(K.SEND_HYPE, ["address", "uint256"], [to, amt]);
const keyArgs = (k) => [k.alg, toHex(k.I), toHex(k.k.root)];

async function cold(vault, key, a, { index = key.next++, deadline, from = relayer, child, tamper } = {}) {
  deadline ??= (await now()) + 3600;
  let sig = sigFor(key, index, msgFor(vault, index, deadline, a.kind, actionHash(a)), { child });
  if (tamper) sig = tamper(sig);
  return send(from, vault, VaultAbi, "executePQ", [a, BigInt(deadline), sig]);
}
async function hotTx(vault, key, a, { index = key.next++, deadline } = {}) {
  deadline ??= (await now()) + 3600;
  return send(relayer, vault, VaultAbi, "executeHot", [a, BigInt(deadline), sigFor(key, index, msgFor(vault, index, deadline, a.kind, actionHash(a)))]);
}
const lastId = async (v) => (await rv(v, "nextId")) - 1n;
const fh = (secret, payee) => keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "address" }], [secret, payee]));

function policy(key, over = {}) {
  return { alg: key.alg, lmsI: toHex(key.I), lmsRoot: toHex(key.k.root), owner: owner.address, delay: H72, startLocked: false,
    lockOnCanary: true, committed: false, bounty: 0n, freezeHashes: [], ...over };
}
async function newVault(P) {
  const predicted = await read(factory, Factory.abi, "vaultAddress", [P]);
  const r = await send(relayer, factory, FactoryAbi, "deploy", [P]);
  gas["factory.deploy"] ??= r.gasUsed;
  return predicted;
}

let K1, K2, K3, KH, KH2, KHot, KHot2;
before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  for (const a of [dep, owner, relayer, thief, friend, bob]) await tc.setBalance({ address: a.address, value: E("1000") });
  [K1, K2, K3, KHot, KHot2] = Array.from({ length: 5 }, lmsKey);
  KH = hssKey(); KH2 = hssKey();
  mock = await deploy(Mock);
  coin = await deploy(Coin);
  quote = await deploy(Coin);
  whype = await deploy(WH);
  pad5 = await deploy(Pad);
  pad6 = await deploy(Pad);
  v3f = await deploy(V3F);
  canary = await deploy(Canary, [canaryTarget().address]);
  const launchSel = toFunctionSelector("launchMock(bytes32)");
  factory = await deploy(Factory, [{
    canary, locks: mock, lend: mock, hub: mock, alliances: mock, whype, padV4: mock, padV5: pad5, padV6: pad6,
    launchSelV4: "0x96401e4b", launchSelV5: launchSel, launchSelV6: launchSel, v3Factory: v3f, v3InitHash: keccak256(V3P.bytecode),
  }]);
  impl = await read(factory, Factory.abi, "implementation");
  // a coin/WHYPE pool at fee 3000 with liquidity on both sides
  await send(dep, v3f, V3F.abi, "createPool", [coin, whype, 3000]);
});
after(() => { try { process.kill(-node.pid); } catch {} });

async function poolAddr(a, b, fee) {
  const [t0, t1] = a.toLowerCase() < b.toLowerCase() ? [a, b] : [b, a];
  const salt = keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }], [t0, t1, fee]));
  return ("0x" + keccak256(concat(["0xff", v3f, salt, keccak256(V3P.bytecode)])).slice(26));
}

// ── factory and policies ─────────────────────────────────────────────────────
test("factory: predicted address, key id, bad policies, inert implementation", async () => {
  const v = await newVault(policy(K1));
  assert.equal((await rv(v, "cold"))[2], toHex(K1.k.root));
  assert.equal(await read(factory, Factory.abi, "keyOf", [v]), kid(K1));
  assert.equal(await read(factory, Factory.abi, "isVault", [v]), true);
  await reverts(send(relayer, factory, FactoryAbi, "deploy", [policy(K1)]));
  for (const bad of [
    policy(K1, { alg: 3 }), policy(K1, { alg: 0 }), policy(K1, { delay: H48 - 1 }), policy(K1, { delay: 30 * DAY + 1 }),
    policy(K1, { startLocked: true }), policy(K1, { owner: zeroAddress }), policy(K1, { owner: zeroAddress, startLocked: true, delay: 30 * DAY + 1 }),
    policy(K1, { freezeHashes: Array.from({ length: 65 }, () => toHex(randomBytes(32))) }),
  ]) await reverts(send(relayer, factory, FactoryAbi, "deploy", [bad]), "BadPolicy");
  await newVault(policy(K1, { owner: zeroAddress, startLocked: true, delay: 0 }));
  await reverts(send(relayer, impl, VaultAbi, "init", [policy(K1)]), "NotFactory");
  await reverts(send(thief, factory, FactoryAbi, "consumeLeaf", [kid(K1), 0, "0x" + "00".repeat(32)]), "NotVault");
  await reverts(send(thief, factory, FactoryAbi, "rotated", [kid(K1)]), "NotVault");
  assert.equal(await read(impl, VaultAbi, "exitDelay").catch(() => 0n), 0n);
});

// ── cold key: LMS ────────────────────────────────────────────────────────────
test("cold LMS key: runs at once, indexes only move forward, tampered and far deadlines refused", async () => {
  const v = await newVault(policy(K2));
  await fund(v, E("3"));
  const b0 = await bal(bob.address);
  const r = await cold(v, K2, sendHype(bob.address, E("1")));
  gas["executePQ LMS send"] = r.gasUsed;
  assert.equal(await bal(bob.address) - b0, E("1"));
  await reverts(cold(v, K2, sendHype(bob.address, 1n), { index: 0 }), "LeafSpent");
  await cold(v, K2, sendHype(bob.address, 1n), { index: 5 });
  K2.next = 6;
  await reverts(cold(v, K2, sendHype(bob.address, 1n), { index: 3 }), "LeafSpent");
  await reverts(cold(v, K2, sendHype(bob.address, 1n), { tamper: (s) => s.slice(0, -2) + (s.endsWith("00") ? "01" : "00") }), "BadSignature");
  await reverts(cold(v, K2, sendHype(bob.address, 1n), { deadline: (await now()) + 31 * DAY }), "BadDeadline");
  await reverts(hotTx(v, K2, sendHype(bob.address, 1n)), "NoHot");
  // an expired signature's index can be burned, a live one can't
  const dl = (await now()) - 1, i = K2.next++;
  const ph = actionHash(sendHype(bob.address, 1n));
  const s = sigFor(K2, i, msgFor(v, i, dl, 0, ph));
  await send(thief, v, VaultAbi, "burnLeaf", [false, 0, ph, BigInt(dl), s]);
  assert.equal(await read(factory, Factory.abi, "nextLeaf", [kid(K2)]), i + 1);
});

// ── cold key: HSS ────────────────────────────────────────────────────────────
test("cold HSS key: signatures across two top leaves; a second child under one top leaf is refused", async () => {
  const v = await newVault(policy(KH));
  await fund(v, E("3"));
  const r = await cold(v, KH, sendHype(bob.address, 1n), { index: 0 });
  gas["executePQ HSS send"] = r.gasUsed;
  await cold(v, KH, sendHype(bob.address, 1n), { index: 1 });
  await cold(v, KH, sendHype(bob.address, 1n), { index: 1024 }); // top leaf 1, a new child tree
  assert.equal(await read(factory, Factory.abi, "nextLeaf", [kid(KH)]), 1025);
  // a valid top signature on a different child key under top leaf 1: refused
  await reverts(cold(v, KH, sendHype(bob.address, 1n), { index: 1030, child: lmsKey() }), "ChildMismatch");
  // the same child continues
  await cold(v, KH, sendHype(bob.address, 1n), { index: 1031 });
  // an LMS-length signature on an HSS vault is malformed
  await reverts(send(relayer, v, VaultAbi, "executePQ", [sendHype(bob.address, 1n), BigInt((await now()) + 600), sigFor(K1, 0, new Uint8Array(32))]));
});

// ── COMMITTED ────────────────────────────────────────────────────────────────
test("COMMITTED: every value-moving action waits 30 days, ECDSA or cold; safety actions don't; freeze voids the queue", async () => {
  const s1 = toHex(randomBytes(32));
  const v = await newVault(policy(K3, { committed: true, freezeHashes: [fh(s1, friend.address)] }));
  await fund(v, E("5"));
  assert.equal(await rv(v, "exitDelay"), BigInt(30 * DAY));
  const a = sendHype(bob.address, E("1"));
  await cold(v, K3, a);
  const id = await lastId(v);
  assert.equal(await rv(v, "exitPending"), true);
  assert.equal(await bal(v), E("5"));
  await reverts(send(thief, v, VaultAbi, "executeQueued", [id, a]), "NotReady");
  await warp(30 * DAY - 120);
  await reverts(send(thief, v, VaultAbi, "executeQueued", [id, a]), "NotReady");
  await warp(240);
  const b0 = await bal(bob.address);
  await send(thief, v, VaultAbi, "executeQueued", [id, a]);
  assert.equal(await bal(bob.address) - b0, E("1"));
  assert.equal(await rv(v, "exitPending"), false);
  await reverts(send(thief, v, VaultAbi, "executeQueued", [id, a]), "NotPending");
  // the ECDSA path waits the longer of its delay and 30 days
  await send(owner, v, VaultAbi, "request", [a]);
  const p = await rv(v, "pending", [await lastId(v)]);
  assert.equal(Number(p[1]) - (await now()), 30 * DAY);
  // a safety action runs at once
  const before = await rv(v, "nextId");
  await cold(v, K3, act(K.CLEAR_HOT));
  assert.equal(await rv(v, "nextId"), before);
  // a cold request, then a freeze: void
  await cold(v, K3, a);
  const id2 = await lastId(v);
  await reverts(send(owner, v, VaultAbi, "cancel", [id2]), "NotPending"); // the ECDSA owner can't cancel a cold-key request
  await send(friend, v, VaultAbi, "freeze", [s1, friend.address]);
  assert.equal(await rv(v, "exitPending"), false);
  await warp(30 * DAY + 60);
  await reverts(send(thief, v, VaultAbi, "executeQueued", [id2, a]), "StaleEpoch");
});

// ── ROTATE ───────────────────────────────────────────────────────────────────
test("ROTATE: queued for max(delay, 7 days); the old key works until then and not after; a freeze voids it", async () => {
  const k = lmsKey(), nk = lmsKey();
  const v = await newVault(policy(k));
  await fund(v, E("2"));
  await reverts(send(owner, v, VaultAbi, "request", [act(K.ROTATE, ["uint8", "bytes16", "bytes32"], keyArgs(nk))]), "BadKind");
  const rot = act(K.ROTATE, ["uint8", "bytes16", "bytes32"], keyArgs(nk));
  await cold(v, k, rot);
  const id = await lastId(v);
  assert.equal(Number((await rv(v, "pending", [id]))[1]) - (await now()), 7 * DAY);
  assert.equal(await rv(v, "exitPending"), false); // a rotation isn't an exit
  await cold(v, k, sendHype(bob.address, 1n)); // old key still good
  await warp(7 * DAY + 1);
  await send(thief, v, VaultAbi, "executeQueued", [id, rot]);
  assert.equal((await rv(v, "cold"))[2], toHex(nk.k.root));
  assert.equal(await read(factory, Factory.abi, "keyOf", [v]), kid(nk));
  await reverts(cold(v, k, sendHype(bob.address, 1n)), "BadSignature");
  await cold(v, nk, sendHype(bob.address, 1n));
  // a second vault: a watchtower freezes the rotation
  const s = toHex(randomBytes(32)), k2 = lmsKey();
  const v2 = await newVault(policy(k2, { freezeHashes: [fh(s, friend.address)] }));
  const rot2 = act(K.ROTATE, ["uint8", "bytes16", "bytes32"], keyArgs(lmsKey()));
  await cold(v2, k2, rot2);
  const id2 = await lastId(v2);
  await send(friend, v2, VaultAbi, "freeze", [s, friend.address]);
  await warp(7 * DAY + 1);
  await reverts(send(thief, v2, VaultAbi, "executeQueued", [id2, rot2]), "StaleEpoch");
});

// ── hot key ──────────────────────────────────────────────────────────────────
test("hot key: trades only, proceeds stay in the vault, daily HYPE limit and per-token sell share", async () => {
  const k = lmsKey();
  const v = await newVault(policy(k));
  await fund(v, E("10"));
  const setHot = (key, daily, bps) => act(K.SET_HOT, ["uint8", "bytes16", "bytes32", "uint128", "uint16"], [...keyArgs(key), daily, bps]);
  await reverts(cold(v, k, setHot(k, E("1"), 2000)), "BadKey"); // the hot key can't be the cold key
  await cold(v, k, setHot(KHot, E("1"), 2000));
  const dl = async () => BigInt((await now()) + 3600);
  const buy = async (tokens, maxIn) => act(K.BUY_CURVE, ["uint8", "address", "address", "uint256", "uint256", "uint256"], [5, coin, zeroAddress, tokens, maxIn, await dl()]);
  const sell = async (tokens) => act(K.SELL_CURVE, ["uint8", "address", "uint256", "uint256", "uint256"], [5, coin, tokens, 0n, await dl()]);
  const r = await hotTx(v, KHot, await buy(E("500"), E("0.6"))); // costs 0.5 HYPE, 0.1 refunded
  gas["executeHot LMS buy"] = r.gasUsed;
  assert.equal(await erc(coin, v), E("500"));
  assert.equal(await rv(v, "hotSpent"), E("0.5"));
  await reverts(hotTx(v, KHot, await buy(E("600"), E("0.6"))), "OverLimit");
  await warp(DAY);
  await hotTx(v, KHot, await buy(E("600"), E("0.6")));
  assert.equal(await erc(coin, v), E("1100"));
  // sells: at most 20% of the day's starting balance of the coin
  await hotTx(v, KHot, await sell(E("200")));
  await reverts(hotTx(v, KHot, await sell(E("30"))), "OverLimit");
  await hotTx(v, KHot, await sell(E("20")));
  // only trades; a cold signature isn't a hot one
  await reverts(hotTx(v, KHot, sendHype(thief.address, 1n)), "BadKind");
  await reverts(hotTx(v, k, await buy(E("1"), E("1"))), "BadSignature");
  // the owner can clear it at once
  await send(owner, v, VaultAbi, "clearHot");
  await reverts(hotTx(v, KHot, await buy(E("1"), E("1"))), "NoHot");
  // a LATCH-style quote token: the spend counts as a sell of that token
  await cold(v, k, setHot(KHot2, E("1"), 5000));
  await send(dep, pad5, Pad.abi, "setQuote", [coin, quote]);
  await send(dep, quote, Coin.abi, "mint", [v, E("10")]);
  const qbuy = act(K.BUY_CURVE, ["uint8", "address", "address", "uint256", "uint256", "uint256"], [5, coin, quote, E("4000"), E("4"), await dl()]);
  await hotTx(v, KHot2, qbuy);
  assert.equal(await erc(quote, v), E("6"));
  await reverts(hotTx(v, KHot2, act(K.BUY_CURVE, ["uint8", "address", "address", "uint256", "uint256", "uint256"], [5, coin, quote, E("2000"), E("2"), await dl()])), "OverLimit");
  assert.equal((await read(pad5, Pad.abi, "quoteOf", [coin])).toLowerCase(), quote.toLowerCase());
  await send(dep, pad5, Pad.abi, "setQuote", [coin, zeroAddress]);
});

test("COMMITTED (audits/23): no hot key at all; adding a freeze hash waits 30 days like any other change", async () => {
  const k = lmsKey(), hk = lmsKey();
  const v = await newVault(policy(k, { committed: true }));
  await fund(v, E("5"));
  const sh = act(K.SET_HOT, ["uint8", "bytes16", "bytes32", "uint128", "uint16"], [...keyArgs(hk), E("1"), 10000]);
  await cold(v, k, sh);
  const id = await lastId(v);
  await warp(30 * DAY + 1);
  await reverts(send(thief, v, VaultAbi, "executeQueued", [id, sh]), "IsLocked");
  // a stolen leaf can't add its own watcher, freeze and confirm at once
  const s = toHex(randomBytes(32));
  const before = await rv(v, "nextId");
  await cold(v, k, act(K.ADD_FREEZE, ["bytes32[]"], [[fh(s, thief.address)]]));
  assert.equal(await rv(v, "nextId"), before + 1n); // queued
  await reverts(send(thief, v, VaultAbi, "freeze", [s, thief.address]), "BadPreimage");
});

// ── watchtowers ──────────────────────────────────────────────────────────────
test("watchtowers: freeze, escrow kept out of EXIT, release after 14 days, dispute, ack, add and remove, withdraw", async () => {
  const k = lmsKey();
  const [s1, s2, s3, s4] = Array.from({ length: 4 }, () => toHex(randomBytes(32)));
  const v = await newVault(policy(k, { bounty: E("0.1"), freezeHashes: [fh(s1, friend.address), fh(s2, friend.address), fh(s3, friend.address)] }));
  await send(dep, v, VaultAbi, "fundBounty", [], E("0.25"));
  await fund(v, E("2"));
  assert.equal(await rv(v, "freeHype"), E("2"));
  await send(owner, v, VaultAbi, "request", [sendHype(owner.address, E("2"))]);
  const rid = await lastId(v);
  await reverts(send(thief, v, VaultAbi, "freeze", [s1, thief.address]), "BadPreimage"); // the payee is bound
  await send(thief, v, VaultAbi, "freeze", [s1, friend.address]); // anyone may submit; the payee is fixed
  assert.equal(await rv(v, "frozen"), true);
  assert.equal(await rv(v, "escrow"), E("0.15"));
  assert.equal(await rv(v, "claimsOpen"), E("0.1"));
  await warp(H72 + 1);
  await reverts(send(owner, v, VaultAbi, "execute", [rid, sendHype(owner.address, E("2"))]), "IsFrozen");
  await reverts(send(owner, v, VaultAbi, "request", [sendHype(owner.address, 1n)]), "IsFrozen");
  // EXIT by the cold key moves only free HYPE
  const b0 = await bal(bob.address);
  await cold(v, k, act(K.EXIT, ["address", "address[]", "uint256[]"], [bob.address, [], []]));
  assert.equal(await bal(bob.address) - b0, E("2"));
  assert.equal(await bal(v), E("0.25"));
  await reverts(cold(v, k, sendHype(bob.address, 1n)), "Reserved");
  // release after 14 days
  await reverts(send(thief, v, VaultAbi, "releaseBounty", [1n]), "BadClaim");
  await warp(14 * DAY);
  const f0 = await bal(friend.address);
  await send(thief, v, VaultAbi, "releaseBounty", [1n]);
  assert.equal(await bal(friend.address) - f0, E("0.1"));
  await reverts(send(thief, v, VaultAbi, "releaseBounty", [1n]), "BadClaim");
  // dispute: back to the escrow
  await send(friend, v, VaultAbi, "freeze", [s2, friend.address]);
  await cold(v, k, act(K.DISPUTE_FREEZE, ["uint256"], [2n]));
  assert.equal(await rv(v, "escrow"), E("0.15"));
  await warp(14 * DAY);
  await reverts(send(thief, v, VaultAbi, "releaseBounty", [2n]), "BadClaim");
  // ack by the owner pays at once
  await send(friend, v, VaultAbi, "freeze", [s3, friend.address]);
  const f1 = await bal(friend.address);
  await send(owner, v, VaultAbi, "ackFreeze", [3n]);
  assert.equal(await bal(friend.address) - f1, E("0.1"));
  await reverts(send(friend, v, VaultAbi, "freeze", [s3, friend.address]), "BadPreimage");
  // the cold key unfreezes, adds and removes hashes, withdraws the escrow
  await cold(v, k, act(K.UNFREEZE));
  assert.equal(await rv(v, "frozen"), false);
  await cold(v, k, act(K.ADD_FREEZE, ["bytes32[]"], [[fh(s4, friend.address)]]));
  assert.equal(await rv(v, "liveFreezes"), 1);
  await cold(v, k, act(K.REMOVE_FREEZE, ["bytes32[]"], [[fh(s4, friend.address)]]));
  await reverts(send(friend, v, VaultAbi, "freeze", [s4, friend.address]), "BadPreimage");
  await cold(v, k, act(K.ADD_FREEZE, ["bytes32[]"], [[fh(s4, friend.address)]])); // a removed hash never comes back
  assert.equal(await rv(v, "liveFreezes"), 0);
  await reverts(cold(v, k, act(K.BOUNTY_WITHDRAW, ["address", "uint256"], [bob.address, E("0.06")])), "Reserved");
  await cold(v, k, act(K.BOUNTY_WITHDRAW, ["address", "uint256"], [bob.address, E("0.05")]));
  assert.equal(await bal(v), 0n);
  // the ECDSA owner can't touch watchtower settings
  await reverts(send(owner, v, VaultAbi, "request", [act(K.REMOVE_FREEZE, ["bytes32[]"], [[]])]), "BadKind");
});

// ── trades on a Uniswap-v3-style pool ────────────────────────────────────────
test("SWAP_V3: HYPE in and out through WHYPE, against the factory's pool only, with a minimum out", async () => {
  const k = lmsKey();
  const v = await newVault(policy(k));
  await fund(v, E("4"));
  const pool = await poolAddr(coin, whype, 3000);
  await send(dep, coin, Coin.abi, "mint", [pool, E("100")]);
  await send(dep, whype, WH.abi, "deposit", [], E("50"));
  await send(dep, whype, WH.abi, "transfer", [pool, E("50")]);
  const coinIs0 = coin.toLowerCase() < whype.toLowerCase();
  const dl = BigInt((await now()) + 3600);
  const swap = (tin, tout, amt, min, fee = 3000) => act(K.SWAP_V3, ["address", "address", "uint24", "uint256", "uint256", "uint256"], [tin, tout, fee, amt, min, dl]);
  const r = await cold(v, k, swap(zeroAddress, coin, E("1"), 0n));
  gas["executePQ swapV3"] = r.gasUsed;
  const got = coinIs0 ? E("0.5") : E("2"); // WHYPE -> coin
  assert.equal(await erc(coin, v), got);
  assert.equal(await bal(v), E("3"));
  const h0 = await bal(v);
  await cold(v, k, swap(coin, zeroAddress, got, 0n));
  assert.equal(await bal(v) - h0, coinIs0 ? got * 2n : got / 2n);
  await reverts(cold(v, k, swap(zeroAddress, coin, E("1"), E("100"))), "Slippage");
  await reverts(cold(v, k, swap(zeroAddress, coin, E("1"), 0n, 500)), "NotPool"); // no pool at that fee
  const rogue = await deploy(Rogue);
  await reverts(send(thief, rogue, Rogue.abi, "poke", [v, coin])); // NotPool, raised inside the vault
});

// ── launches, pulls, veto ────────────────────────────────────────────────────
test("LAUNCH on v5 and v6 with their fixed selectors; unknown versions refused; pullFees; vetoAll", async () => {
  const k = lmsKey();
  const v = await newVault(policy(k));
  await fund(v, E("2"));
  const x = toHex(randomBytes(32));
  await cold(v, k, act(K.LAUNCH, ["uint8", "uint256", "bytes"], [5, E("0.3"), enc(["bytes32"], [x])]));
  assert.equal(await read(pad5, Pad.abi, "lastLaunch"), x);
  assert.equal(await read(pad5, Pad.abi, "lastValue"), E("0.3"));
  assert.equal((await read(pad5, Pad.abi, "lastSender")).toLowerCase(), v.toLowerCase());
  await cold(v, k, act(K.LAUNCH, ["uint8", "uint256", "bytes"], [6, 0n, enc(["bytes32"], [x])]));
  assert.equal(await read(pad6, Pad.abi, "lastLaunch"), x);
  await reverts(cold(v, k, act(K.LAUNCH, ["uint8", "uint256", "bytes"], [7, 0n, "0x"])), "BadVersion");
  await reverts(cold(v, k, act(K.BUY_CURVE, ["uint8", "address", "address", "uint256", "uint256", "uint256"], [4, coin, zeroAddress, 1n, 1n, 1n])), "BadVersion");
  await send(dep, mock, Mock.abi, "owe", [v], E("1"));
  await send(thief, v, VaultAbi, "pullFees", [4, zeroAddress]);
  assert.equal(await bal(v), E("2.7"));
  // ECDSA request, then a veto: void and LOCKED
  await send(owner, v, VaultAbi, "request", [sendHype(owner.address, E("1"))]);
  const id = await lastId(v);
  const dl = (await now()) + 600, i = k.next++;
  await send(relayer, v, VaultAbi, "vetoAll", [BigInt(dl), sigFor(k, i, msgFor(v, i, dl, 0xff, "0x" + "00".repeat(32)))]);
  assert.equal(await rv(v, "locked"), true);
  await warp(H72 + 1);
  await reverts(send(owner, v, VaultAbi, "execute", [id, sendHype(owner.address, E("1"))]), "IsLocked");
  await reverts(send(owner, v, VaultAbi, "clearHot"), "IsLocked");
});

test("gas", () => { console.log(gas); for (const [k, g] of Object.entries(gas)) assert.ok(g < 3_000_000n, k); });
