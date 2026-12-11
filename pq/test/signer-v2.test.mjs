// The v2 signers' core (js/signer-v2.mjs) against the vault v2 contracts: the same salt, address and key id as the
// factory, HSS signatures the vault accepts (across a child-tree boundary), deterministic top signatures, freeze codes,
// rotation, burning, and the hot key's trades. Run: node --test test/signer-v2.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, keccak256, toFunctionSelector, zeroAddress, encodeFunctionData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";
import * as S from "../js/signer-v2.mjs";
import { canaryTarget } from "../js/canary-target.mjs";

const PORT = Number(process.env.PORT || 18579), RPC = `http://127.0.0.1:${PORT}`;
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Vault = A("LatchPQVaultV2"), Factory = A("LatchPQVaultFactoryV2"), Canary = A("LatchCanary"), Mock = A("MockLatch");
const Coin = A("MockCoin"), WH = A("MockWHYPE"), Pad = A("MockPadV5"), V3F = A("MockV3Factory"), V3P = A("MockV3Pool");
const errs = (...a) => a.flatMap((x) => x.abi.filter((e) => e.type === "error"));
const VaultAbi = [...Vault.abi, ...errs(Factory)];
const chain = { ...hardhat, id: 31337 };
const pub = createPublicClient({ chain, transport: http(RPC) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const acct = () => privateKeyToAccount(generatePrivateKey());
const [dep, owner, relayer, bob, watcher] = Array.from({ length: 5 }, acct);
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC) });
const FEES = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
const E = parseEther;
const deploy = async (art, args = []) => (await pub.waitForTransactionReceipt({ hash: await w(dep).deployContract({ abi: art.abi, bytecode: art.bytecode, args, ...FEES }) })).contractAddress;
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
async function send(from, address, abi, functionName, args = [], value) {
  await pub.simulateContract({ account: from, address, abi, functionName, args, value });
  const r = await pub.waitForTransactionReceipt({ hash: await w(from).writeContract({ address, abi, functionName, args, value, ...FEES, gas: 15_000_000n }) });
  assert.equal(r.status, "success");
  return r;
}
// sends the exact calldata a page would show
async function raw(to, data) {
  await pub.call({ account: relayer.address, to, data });
  const r = await pub.waitForTransactionReceipt({ hash: await w(relayer).sendTransaction({ to, data, ...FEES, gas: 15_000_000n }) });
  assert.equal(r.status, "success");
  return r;
}
const reverts = (p, name) => assert.rejects(p, (e) => (name ? String(e.message).includes(name) : true));
const now = async () => Number((await pub.getBlock()).timestamp);
const warp = async (s) => { await tc.increaseTime({ seconds: s }); await tc.mine({ blocks: 1 }); };
const nextLeaf = (k) => read(factory, Factory.abi, "nextLeaf", [S.keyId(k)]).then(Number);
const PHRASE = S.newPhrase(new Uint8Array(32).fill(11));
const master = S.masterFrom(PHRASE);
let node, factory, impl, pad5, coin, K0;

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  for (const a of [dep, owner, relayer, bob, watcher]) await tc.setBalance({ address: a.address, value: E("100") });
  const mock = await deploy(Mock), whype = await deploy(WH), v3f = await deploy(V3F);
  pad5 = await deploy(Pad); coin = await deploy(Coin);
  const canary = await deploy(Canary, [canaryTarget().address]);
  const sel = toFunctionSelector("launchMock(bytes32)");
  factory = await deploy(Factory, [{ canary, locks: mock, lend: mock, hub: mock, alliances: mock, whype, padV4: mock, padV5: pad5, padV6: pad5,
    launchSelV4: "0x96401e4b", launchSelV5: sel, launchSelV6: sel, v3Factory: v3f, v3InitHash: keccak256(V3P.bytecode) }]);
  impl = await read(factory, Factory.abi, "implementation");
  const t = Date.now();
  K0 = S.coldKey(master, 31337, 0);
  console.log(`cold top tree: ${Date.now() - t} ms`);
});
after(() => { try { process.kill(-node.pid); } catch {} });

async function vaultFor(Pol) {
  const predicted = S.vaultAddress(Pol, 31337, factory, impl);
  assert.equal(predicted, await read(factory, Factory.abi, "vaultAddress", [Pol]));
  assert.equal(S.salt(Pol, 31337), await read(factory, Factory.abi, "salt", [Pol]));
  await send(relayer, factory, Factory.abi, "deploy", [Pol]);
  return predicted;
}
async function coldSign(j, k, v, kind, data, extra = {}) {
  const nowSec = await now();
  const o = S.sign(j, k, { chainId: 31337, kind, data, nowSec, minedNext: await nextLeaf(k), vault: v, ...extra });
  const calldata = kind === S.KIND.VETO
    ? encodeFunctionData({ abi: S.VAULT_ABI, functionName: "vetoAll", args: [BigInt(o.deadline), o.sig] })
    : encodeFunctionData({ abi: S.VAULT_ABI, functionName: "executePQ", args: [{ kind, payload: data }, BigInt(o.deadline), o.sig] });
  return { o, calldata };
}

test("policy, salt, address and key id match the factory; the factory accepts the policy", async () => {
  const Pol = S.policy(K0, master, 31337, 0, { owner: owner.address, committed: true, bounty: E("0.1"), watchers: [watcher.address, bob.address] });
  assert.equal(await read(factory, Factory.abi, "valid", [Pol]), true);
  const v = await vaultFor(Pol);
  assert.equal(await read(factory, Factory.abi, "keyOf", [v]), S.keyId(K0));
  assert.throws(() => S.policy(K0, master, 31337, 0, { owner: owner.address, delay: 3600 }));
  assert.throws(() => S.policy(K0, master, 31337, 0, {}));
});

test("cold HSS: the journal signs, the vault accepts, across a child-tree boundary; top signatures are deterministic", async () => {
  const Pol = S.policy(K0, master, 31337, 0, { startLocked: true, watchers: [watcher.address] });
  const v = await vaultFor(Pol);
  await w(dep).sendTransaction({ to: v, value: E("5"), ...FEES }).then((h) => pub.waitForTransactionReceipt({ hash: h }));
  const j = S.newJournal("cold", v, S.keyId(K0));
  const a = await coldSign(j, K0, v, S.KIND.SEND_HYPE, S.payload.sendHype(bob.address, E("1")));
  assert.ok(S.verifyHSS(K0.I, K0.root, S.message(31337, v, 0, a.o.deadline, 0, S.actionHash(0, S.payload.sendHype(bob.address, E("1")))), S.unhex(a.o.sig)));
  // one in flight at a time until the chain passes it
  await assert.rejects(coldSign(j, K0, v, S.KIND.SEND_HYPE, S.payload.sendHype(bob.address, 1n)), /in flight/);
  const b0 = await pub.getBalance({ address: bob.address });
  await raw(v, a.calldata);
  assert.equal(await pub.getBalance({ address: bob.address }) - b0, E("1"));
  const b = await coldSign(j, K0, v, S.KIND.SEND_HYPE, S.payload.sendHype(bob.address, 1n));
  await raw(v, b.calldata);
  // the same top leaf signs the same child with the same bytes
  assert.equal(a.o.sig.slice(0, 2 + 2 * (4 + 2508 + 56)), b.o.sig.slice(0, 2 + 2 * (4 + 2508 + 56)));
  // jump to the end of the first child tree and cross into the second
  j.next = 1023;
  const c = await coldSign(j, K0, v, S.KIND.SEND_HYPE, S.payload.sendHype(bob.address, 1n));
  await raw(v, c.calldata);
  const d = await coldSign(j, K0, v, S.KIND.SEND_HYPE, S.payload.sendHype(bob.address, 1n));
  assert.equal(d.o.index, 1024);
  await raw(v, d.calldata);
  assert.equal(await nextLeaf(K0), 1025);
  // the chain ahead of the device: refuse until restored
  const stale = S.newJournal("cold", v, S.keyId(K0));
  await assert.rejects(coldSign(stale, K0, v, S.KIND.SEND_HYPE, S.payload.sendHype(bob.address, 1n)), /Restore/);
  const r = S.restore("cold", v, 1025, 0, S.keyId(K0));
  assert.equal(r.next, 1033);
  await raw(v, (await coldSign(r, K0, v, S.KIND.SEND_HYPE, S.payload.sendHype(bob.address, 1n))).calldata);
  // a freeze code from the phrase works for its watcher only
  const secret = S.freezeSecret(master, 31337, 0, 1);
  await reverts(raw(v, encodeFunctionData({ abi: S.VAULT_ABI, functionName: "freeze", args: [secret, bob.address] })));
  await raw(v, encodeFunctionData({ abi: S.VAULT_ABI, functionName: "freeze", args: [secret, watcher.address] }));
  assert.equal(await read(v, VaultAbi, "frozen"), true);
  // an expired signature is burned with burnArgs
  const e = await coldSign(r, K0, v, S.KIND.SEND_HYPE, S.payload.sendHype(bob.address, 1n), { deadline: (await now()) + 60 });
  const tNow = await now();
  assert.throws(() => S.burnArgs(r, tNow));
  await warp(120);
  await send(relayer, v, VaultAbi, "burnLeaf", S.burnArgs(r, await now()));
  assert.equal(await nextLeaf(K0), e.o.index + 1);
});

test("rotation to the phrase's next key, and the hot key: set by the cold key, trades only, accepted by the vault", async () => {
  const k = S.coldKey(master, 31337, 2);
  const v = await vaultFor(S.policy(k, master, 31337, 2, { owner: owner.address }));
  await w(dep).sendTransaction({ to: v, value: E("5"), ...FEES }).then((h) => pub.waitForTransactionReceipt({ hash: h }));
  const j = S.newJournal("cold", v, S.keyId(k));
  // hot key
  const hk = S.hotKey(S.newHotSeed());
  const sh = await coldSign(j, k, v, S.KIND.SET_HOT, S.payload.setHot(S.pubKey(hk), E("1"), 2000));
  await raw(v, sh.calldata);
  const hj = S.newJournal("hot", v, S.keyId(hk));
  const nowSec = await now();
  assert.throws(() => S.sign(hj, hk, { chainId: 31337, kind: S.KIND.SEND_HYPE, data: S.payload.sendHype(bob.address, 1n), nowSec, minedNext: 0 }), /trades only/);
  assert.throws(() => S.sign(hj, hk, { chainId: 31337, kind: S.KIND.BUY_CURVE, data: "0x", nowSec, deadline: nowSec + 7200, minedNext: 0 }), /at most 1 hours/);
  const buy = S.payload.buyCurve(5, coin, null, E("500"), E("0.6"), nowSec + 600);
  const o = S.sign(hj, hk, { chainId: 31337, kind: S.KIND.BUY_CURVE, data: buy, nowSec, minedNext: await nextLeaf(hk) });
  await raw(v, encodeFunctionData({ abi: S.VAULT_ABI, functionName: "executeHot", args: [{ kind: S.KIND.BUY_CURVE, payload: buy }, BigInt(o.deadline), o.sig] }));
  assert.equal(await read(coin, Coin.abi, "balanceOf", [v]), E("500"));
  assert.equal(S.hotTally(hj, nowSec, E("0.5")), E("0.5"));
  // rotate to vault number 3's key from the same phrase
  const k3 = S.coldKey(master, 31337, 3);
  const data = S.payload.rotate(S.pubKey(k3));
  await raw(v, (await coldSign(j, k, v, S.KIND.ROTATE, data)).calldata);
  const id = (await read(v, VaultAbi, "nextId")) - 1n;
  await warp(7 * S.DAY + 1);
  await raw(v, encodeFunctionData({ abi: S.VAULT_ABI, functionName: "executeQueued", args: [id, { kind: S.KIND.ROTATE, payload: data }] }));
  assert.equal(await read(factory, Factory.abi, "keyOf", [v]), S.keyId(k3));
  const j3 = S.newJournal("cold", v, S.keyId(k3));
  await raw(v, (await coldSign(j3, k3, v, S.KIND.SEND_HYPE, S.payload.sendHype(bob.address, 1n))).calldata);
  await reverts(raw(v, (await coldSign(j, k, v, S.KIND.SEND_HYPE, S.payload.sendHype(bob.address, 1n))).calldata));
});

test("review 24 L-1: a pending signature the vault can no longer use is abandoned after its deadline and never signed again", () => {
  const j = S.newJournal("cold", bob.address, "0x01");
  j.next = 5;
  j.inflight = { index: 4, deadline: 1000, kind: S.KIND.SEND_HYPE, hash: "0x", sig: "0x", vault: bob.address };
  assert.throws(() => S.abandon(j, 5000, true), /Burn instead/); // the vault still signs with this key: burn it
  assert.throws(() => S.abandon(j, 1000 + S.ABANDON_GRACE, false), /abandoned from/); // not before the deadline and the grace
  assert.equal(S.abandon(j, 1001 + S.ABANDON_GRACE, false), 4);
  assert.equal(j.inflight, null);
  assert.equal(j.next, 5); // index 4 is never signed again
  assert.equal(j.abandoned[0].index, 4);
  assert.equal(S.canSign(j, 5000, 4).ok, true);
  assert.throws(() => S.abandon(j, 5000, false), /No signature/);
});

test("Hub v2 kinds: the signer's payloads decode to the vault's argument lists; LOCK_BORROW never borrows from lenders; none is a hot kind", async () => {
  const { decodeAbiParameters } = await import("viem");
  const t = "0x00000000000000000000000000000000000000a1", u = "0x00000000000000000000000000000000000000b2";
  const dec = (types, data) => decodeAbiParameters(types.map((type) => ({ type })), data);
  // the argument lists in LatchPQVaultV2.sol's kind table
  const cases = [
    [S.KIND.HUB_REDEEM, 31, ["address", "uint256", "uint256"], S.payload.hubRedeem(t, 5n, 4n), [t, 5n, 4n]],
    [S.KIND.LOCK, 5, ["address", "uint256", "uint256"], S.payload.lock(t, 7n, 30 * 86400), [t, 7n, 2592000n]],
    [S.KIND.LOCK_BORROW, 6, ["uint256", "uint256", "uint256"], S.payload.lockBorrow(3, 9n), [3n, 9n, 0n]],
    [S.KIND.LOCK_WITHDRAW, 4, ["uint256", "address"], S.payload.lockWithdraw(3, u), [3n, u]],
    [S.KIND.HUB_SET_STEWARD, 12, ["address", "address"], S.payload.hubSetSteward(t, u), [t, u]],
    [S.KIND.ALLIANCE_PROPOSE, 15, ["address[]", "uint16"], S.payload.alliancePropose([t, u], 5000), [[t, u], 5000]],
    [S.KIND.ALLIANCE_SIGN, 16, ["uint256", "address"], S.payload.allianceSign(2, t), [2n, t]],
  ];
  for (const [kind, want, types, data, args] of cases) {
    assert.equal(kind, want);
    assert.deepEqual(dec(types, data).map((x) => (typeof x === "string" ? x.toLowerCase() : Array.isArray(x) ? x.map((y) => y.toLowerCase()) : x)), args);
    assert.equal(S.HOT_KINDS.has(kind), false);
  }
});
