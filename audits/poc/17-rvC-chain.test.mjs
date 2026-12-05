// LatchPQVaultFactory, LatchPQVault and LatchCanary on a private hardhat chain, with MockLatch standing in for the
// pad, LatchLocks, LatchLend, LatchHub and LatchAlliances. Covers INV-1..INV-9 cases the plan names, the named attack
// sequences that make sense without a fork, and the gas budget. Run: node --test test/vault.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import {
  createPublicClient, createWalletClient, createTestClient, http, toHex, keccak256, encodeAbiParameters, parseEther,
  stringToHex, zeroAddress, getAddress, concat,
} from "viem";
import { generatePrivateKey, privateKeyToAccount, sign as signHash } from "viem/accounts";
import { hardhat } from "viem/chains";
import { secp256k1 } from "@noble/curves/secp256k1";
import * as L from "../js/lms.mjs";
import { canaryTarget, pointAddress } from "../js/canary-target.mjs";

const PORT = Number(process.env.PORT || 18573), RPC = `http://127.0.0.1:${PORT}`;
const sha = (b) => new Uint8Array(createHash("sha256").update(b).digest());
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Vault = A("LatchPQVault"), Factory = A("LatchPQVaultFactory"), Canary = A("LatchCanary"), Mock = A("MockLatch"), Tok = A("MockToken"), Hungry = A("GasHungry");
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
let node, mock, canary, factory, impl, token;
const gasTable = {};

async function deploy(art, args = [], from = dep) {
  const r = await pub.waitForTransactionReceipt({ hash: await w(from).deployContract({ abi: art.abi, bytecode: art.bytecode, args, ...FEES }) });
  return r.contractAddress;
}
// simulate first so a revert comes back with its decoded error name, then send
async function send(from, address, abi, functionName, args = [], value, gas) {
  await pub.simulateContract({ account: from, address, abi, functionName, args, value });
  const hash = await w(from).writeContract({ address, abi, functionName, args, value, ...FEES, ...(gas ? { gas } : {}) });
  const r = await pub.waitForTransactionReceipt({ hash });
  assert.equal(r.status, "success", `${functionName} reverted`);
  return r;
}
const reverts = (p, name) => assert.rejects(p, (e) => { if (name && !String(e.message).includes(name)) { console.error(e.message.slice(0, 400)); return false; } return true; });
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const now = async () => Number((await pub.getBlock()).timestamp);
const warp = async (s) => { await tc.increaseTime({ seconds: s }); await tc.mine({ blocks: 1 }); };
const bal = (a) => pub.getBalance({ address: a });

// ── LMS keys and signing ─────────────────────────────────────────────────────
function newKey() {
  const I = randomBytes(16), SEED = randomBytes(32);
  return { I, SEED, k: L.keygen(sha, I, SEED), next: 0 };
}
const DOMAIN = stringToHex("LATCH-PQVAULT-v1", { size: 32 });
const ACTION = [{ type: "tuple", components: [{ name: "kind", type: "uint8" }, { name: "payload", type: "bytes" }] }];
const actionHash = (a) => keccak256(encodeAbiParameters(ACTION, [a]));
const message = (vault, q, deadline, kind, ph) =>
  sha(Buffer.from(encodeAbiParameters(
    [{ type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "uint32" }, { type: "uint64" }, { type: "uint8" }, { type: "bytes32" }],
    [DOMAIN, 31337n, vault, q, BigInt(deadline), kind, ph]).slice(2), "hex"));
const signLMS = (key, m, q) => toHex(L.sign(sha, key.k, key.SEED, q, m, randomBytes(32)));
const enc = (types, vals) => encodeAbiParameters(types.map((t) => ({ type: t })), vals);
const act = (kind, types, vals) => ({ kind, payload: enc(types, vals) });

function policy(key, over = {}) {
  return { lmsI: toHex(key.I), lmsRoot: toHex(key.k.root), owner: owner.address, delay: H72, freezeHead: "0x" + "00".repeat(32), startLocked: false, lockOnCanary: true, ...over };
}
async function newVault(P) {
  const predicted = await read(factory, Factory.abi, "vaultAddress", [P]);
  const r = await send(relayer, factory, FactoryAbi, "deploy", [P]);
  gasTable["factory.deploy"] ??= r.gasUsed;
  return predicted;
}
async function pq(vault, key, a, { q = key.next++, deadline, from = relayer, tamper } = {}) {
  deadline ??= (await now()) + 3600;
  let sig = signLMS(key, message(vault, q, deadline, a.kind, actionHash(a)), q);
  if (tamper) sig = tamper(sig);
  return send(from, vault, VaultAbi, "executePQ", [a, BigInt(deadline), q, sig]);
}
async function veto(vault, key, { q = key.next++, deadline } = {}) {
  deadline ??= (await now()) + 3600;
  const sig = signLMS(key, message(vault, q, deadline, 0xff, "0x" + "00".repeat(32)), q);
  return send(relayer, vault, VaultAbi, "vetoAll", [BigInt(deadline), q, sig]);
}

let K1, K2;
before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  for (const a of [dep, owner, relayer, thief, friend, bob]) await tc.setBalance({ address: a.address, value: parseEther("1000") });
  K1 = newKey(); K2 = newKey();
  mock = await deploy(Mock);
  token = await deploy(Tok);
  canary = await deploy(Canary, [canaryTarget().address]);
  factory = await deploy(Factory, [canary, mock, mock, mock, mock, mock, mock]);
  impl = await read(factory, Factory.abi, "implementation");
});
after(() => { try { process.kill(-node.pid); } catch {} });

const ZERO32 = "0x" + "00".repeat(32);
const nlOf = async (v) => Number(await read(factory, Factory.abi, "nextLeaf", [await read(factory, Factory.abi, "keyOf", [v])]));

test("RVC-1: a thief holding the GUARDED owner key front-runs every vetoAll with burnLeaf, then drains after the delay", async () => {
  const key = newKey();
  const v = await newVault(policy(key, { delay: H48 }));
  await pub.waitForTransactionReceipt({ hash: await w(dep).sendTransaction({ to: v, value: parseEther("10"), ...FEES }) });
  const steal = act(0, ["address", "uint256"], [thief.address, parseEther("10")]);
  // owner = thief here (stolen ECDSA key)
  await send(owner, v, VaultAbi, "request", [steal]);
  const id = (await read(v, Vault.abi, "nextId")) - 1n;
  let burnGas = 0n;
  for (let i = 0; i < 5; i++) {
    const q = key.next++;
    const d = (await now()) + 3600;
    const sig = signLMS(key, message(v, q, d, 0xff, ZERO32), q);
    // the honest vetoAll is seen in the mempool; the observer copies its signature into burnLeaf and lands first
    await tc.setAutomine(false);
    const hBurn = await w(bob).writeContract({ address: v, abi: VaultAbi, functionName: "burnLeaf", args: [0xff, ZERO32, BigInt(d), q, sig], gas: 2_000_000n, maxFeePerGas: 10n, maxPriorityFeePerGas: 10n });
    const hVeto = await w(relayer).writeContract({ address: v, abi: VaultAbi, functionName: "vetoAll", args: [BigInt(d), q, sig], gas: 2_000_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n });
    await tc.mine({ blocks: 1 });
    await tc.setAutomine(true);
    const rb = await pub.waitForTransactionReceipt({ hash: hBurn }), rv = await pub.waitForTransactionReceipt({ hash: hVeto });
    assert.equal(rb.status, "success"); assert.equal(rv.status, "reverted");
    burnGas = rb.gasUsed;
    await warp(H48 / 5 + 10);
  }
  assert.equal(await read(v, Vault.abi, "locked"), false);
  assert.equal(await nlOf(v), 5);
  const before = await bal(thief.address);
  await send(owner, v, VaultAbi, "execute", [id, steal]);
  assert.equal(await bal(v), 0n);
  console.log("RVC-1: 5 vetoes burned, leaves used 5, drained; burnLeaf gas", burnGas, "thief +", (await bal(thief.address)) - before);
});

test("RVC-2: in a LOCKED vault any observer can void every executePQ by burning its signature first, one leaf per try", async () => {
  const key = newKey();
  const v = await newVault(policy(key, { startLocked: true, owner: zeroAddress, delay: 0 }));
  await pub.waitForTransactionReceipt({ hash: await w(dep).sendTransaction({ to: v, value: parseEther("3"), ...FEES }) });
  const exit = act(3, ["address", "address[]", "uint256[]"], [friend.address, [], []]);
  const q = key.next++, d = (await now()) + 3600;
  const sig = signLMS(key, message(v, q, d, 3, actionHash(exit)), q);
  await send(bob, v, VaultAbi, "burnLeaf", [3, actionHash(exit), BigInt(d), q, sig]);
  await reverts(send(relayer, v, VaultAbi, "executePQ", [exit, BigInt(d), q, sig]), "LeafSpent");
  assert.equal(await bal(v), parseEther("3"));
  assert.equal(await nlOf(v), 1);
});

test("RVC-3: a signature for vault A (same key) cannot be burned at vault B; a far-ahead burn needs a real far-ahead signature", async () => {
  const key = newKey();
  const A1 = await newVault(policy(key, { startLocked: true, owner: zeroAddress, delay: 0 }));
  const B1 = await newVault(policy(key, { delay: H48 }));
  const d = (await now()) + 3600;
  const sigA = signLMS(key, message(A1, 0, d, 0xff, ZERO32), 0);
  await reverts(send(bob, B1, VaultAbi, "burnLeaf", [0xff, ZERO32, BigInt(d), 0, sigA]), "BadSignature");
  // a far-ahead leaf, if released, skips everything below it for every vault of the key
  const sigFar = signLMS(key, message(A1, 900, d, 0xff, ZERO32), 900);
  await send(bob, A1, VaultAbi, "burnLeaf", [0xff, ZERO32, BigInt(d), 900, sigFar]);
  assert.equal(await nlOf(B1), 901);
  // expired by years and still burnable: no deadline bound at all
  const sigOld = signLMS(key, message(A1, 950, 1, 0xff, ZERO32), 950);
  await send(bob, A1, VaultAbi, "burnLeaf", [0xff, ZERO32, 1n, 950, sigOld]);
  assert.equal(await nlOf(B1), 951);
});
