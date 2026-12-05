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

// ── factory and address binding (INV-9) ──────────────────────────────────────
test("vaultAddress predicts the deployed address; deploy twice reverts; bad policies revert", async () => {
  const P = policy(K1);
  const v = await newVault(P);
  assert.ok((await pub.getCode({ address: v })).length > 2);
  assert.equal(await read(v, Vault.abi, "owner"), owner.address);
  assert.equal(await read(v, Vault.abi, "lmsRoot"), toHex(K1.k.root));
  assert.equal(await read(factory, Factory.abi, "keyOf", [v]), keccak256(concat([toHex(K1.I), toHex(K1.k.root)])));
  await reverts(send(relayer, factory, FactoryAbi, "deploy", [P]));
  await reverts(send(relayer, factory, FactoryAbi, "deploy", [policy(K1, { delay: H48 - 1 })]), "BadPolicy");
  await reverts(send(relayer, factory, FactoryAbi, "deploy", [policy(K1, { delay: 30 * DAY + 1 })]), "BadPolicy");
  await reverts(send(relayer, factory, FactoryAbi, "deploy", [policy(K1, { startLocked: true })]), "BadPolicy");
  await reverts(send(relayer, factory, FactoryAbi, "deploy", [policy(K1, { owner: zeroAddress })]), "BadPolicy");
  // a LOCKED-from-birth vault needs no owner and accepts any delay
  await newVault(policy(K1, { owner: zeroAddress, startLocked: true, delay: 0 }));
  // the salt binds the chain id: same P on another chain gives another address
  const salt = await read(factory, Factory.abi, "salt", [P]);
  const mine = keccak256(encodeAbiParameters([{ type: "string" }, { type: "uint256" }, { type: "tuple", components: Factory.abi.find((x) => x.name === "salt").inputs[0].components }], ["LATCH-PQVAULT-v1", 31337n, P]));
  assert.equal(salt, mine);
  const other = keccak256(encodeAbiParameters([{ type: "string" }, { type: "uint256" }, { type: "tuple", components: Factory.abi.find((x) => x.name === "salt").inputs[0].components }], ["LATCH-PQVAULT-v1", 99901n, P]));
  assert.notEqual(salt, other);
});

test("the implementation and a clone not made by the factory are inert", async () => {
  await reverts(send(relayer, impl, VaultAbi, "init", [policy(K1)]), "NotFactory");
  await reverts(w(relayer).sendTransaction({ to: impl, value: 1n, ...FEES }));
  // a hand-made EIP-1167 clone of the implementation
  const code = `0x3d602d80600a3d3981f3363d3d373d3d3d363d73${impl.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`;
  const r = await pub.waitForTransactionReceipt({ hash: await w(thief).sendTransaction({ data: code, ...FEES }) });
  const rogue = r.contractAddress;
  await reverts(send(thief, rogue, VaultAbi, "init", [policy(K1)]), "NotFactory");
  await reverts(send(thief, rogue, VaultAbi, "pullFees", [zeroAddress]), "NotLive");
  await reverts(pub.call({ account: thief, to: rogue, value: 1n }));
  await reverts(send(thief, factory, FactoryAbi, "consumeLeaf", [0]), "NotVault");
});

// ── inbound and the stipend (INV-2, INV-8) ───────────────────────────────────
test("inbound: pullFees (native and token), pullCredit, claimLock refuses listed locks, receive under 50k gas", async () => {
  const v = await newVault(policy(K2));
  await send(dep, mock, Mock.abi, "owe", [v], parseEther("2"));
  await send(thief, v, VaultAbi, "pullFees", [zeroAddress]);
  assert.equal(await bal(v), parseEther("2"));
  await send(dep, token, Tok.abi, "mint", [mock, 500n]);
  await send(dep, mock, Mock.abi, "oweToken", [v, token, 500n]);
  await send(thief, v, VaultAbi, "pullFees", [token]);
  assert.equal(await read(token, Tok.abi, "balanceOf", [v]), 500n);
  await send(dep, mock, Mock.abi, "giveCredit", [v], parseEther("1"));
  await send(thief, v, VaultAbi, "pullCredit");
  assert.equal(await bal(v), parseEther("3"));
  await send(dep, mock, Mock.abi, "mintLock", [v]);
  const id = (await read(mock, Mock.abi, "nextId")) - 1n;
  await send(dep, mock, Mock.abi, "setListed", [id, v]);
  await reverts(send(thief, v, VaultAbi, "claimLock", [id]), "Listed");
  await send(dep, mock, Mock.abi, "setListed", [id, zeroAddress]);
  await send(thief, v, VaultAbi, "claimLock", [id]);
  // a plain transfer with a 50,000 gas limit lands
  const r = await pub.waitForTransactionReceipt({ hash: await w(bob).sendTransaction({ to: v, value: 7n, gas: 50_000n, ...FEES }) });
  assert.equal(r.status, "success");
  gasTable["receive (tx)"] = r.gasUsed;
});

// ── post-quantum path (INV-1, INV-4, INV-5, INV-6) ───────────────────────────
test("executePQ: any relayer, leaf only moves forward, every signed field is bound", async () => {
  const v = await newVault(policy(K1, { delay: H72 + 1000 }));
  await send(dep, mock, Mock.abi, "owe", [v], parseEther("5"));
  await send(relayer, v, VaultAbi, "pullFees", [zeroAddress]);
  const onchain = await read(v, Vault.abi, "messageFor", [3, 1000n, 0, "0x" + "11".repeat(32)]);
  assert.equal(onchain, toHex(message(v, 3, 1000, 0, "0x" + "11".repeat(32))));

  const a = act(0, ["address", "uint256"], [bob.address, parseEther("1")]);
  const before = await bal(bob.address);
  const r = await pq(v, K1, a, { from: thief }); // the thief can relay, the money goes where the signer said
  gasTable["executePQ SEND_HYPE (tx)"] = r.gasUsed;
  assert.equal(await bal(bob.address), before + parseEther("1"));
  const key = await read(factory, Factory.abi, "keyOf", [v]);
  assert.equal(await read(factory, Factory.abi, "nextLeaf", [key]), K1.next);

  const deadline = (await now()) + 3600;
  // replay of a used leaf, and a lower leaf
  const q0 = K1.next - 1;
  await reverts(pq(v, K1, a, { q: q0, deadline }), "LeafSpent");
  // q outside != q inside
  const q = K1.next;
  const sig = signLMS(K1, message(v, q, deadline, 0, actionHash(a)), q);
  await reverts(send(relayer, v, VaultAbi, "executePQ", [a, BigInt(deadline), q + 1, sig]), "BadSignature");
  // a different amount, recipient, kind, deadline or vault than signed
  const other = act(0, ["address", "uint256"], [thief.address, parseEther("1")]);
  await reverts(send(relayer, v, VaultAbi, "executePQ", [other, BigInt(deadline), q, sig]), "BadSignature");
  await reverts(send(relayer, v, VaultAbi, "executePQ", [{ kind: 1, payload: a.payload }, BigInt(deadline), q, sig]), "BadSignature");
  await reverts(send(relayer, v, VaultAbi, "executePQ", [a, BigInt(deadline + 1), q, sig]), "BadSignature");
  const v2 = await newVault(policy(K1, { delay: H72 + 1 }));
  await send(dep, mock, Mock.abi, "owe", [v2], parseEther("1"));
  await send(relayer, v2, VaultAbi, "pullFees", [zeroAddress]);
  await reverts(send(relayer, v2, VaultAbi, "executePQ", [a, BigInt(deadline), q, sig]), "BadSignature");
  // deadlines: passed, or more than 30 days ahead
  await reverts(pq(v, K1, a, { deadline: (await now()) - 1 }), "BadDeadline");
  K1.next--;
  await reverts(pq(v, K1, a, { deadline: (await now()) + 31 * DAY }), "BadDeadline");
  K1.next--;
  // wrong length and a flipped bit
  await reverts(pq(v, K1, a, { tamper: (s) => s.slice(0, -2) }), "BadSignature");
  K1.next--;
  await reverts(pq(v, K1, a, { tamper: (s) => s.slice(0, 200) + (s[200] === "0" ? "1" : "0") + s.slice(201) }), "BadSignature");
  K1.next--;
  // the untouched signature still works afterwards
  await send(relayer, v, VaultAbi, "executePQ", [a, BigInt(deadline), q, sig]);
  K1.next = q + 1;
});

test("two vaults on one key share one leaf counter: the second use of a leaf reverts", async () => {
  const va = await newVault(policy(K2, { delay: H72 + 10 }));
  const vb = await newVault(policy(K2, { delay: H72 + 11 }));
  for (const v of [va, vb]) { await send(dep, mock, Mock.abi, "owe", [v], parseEther("1")); await send(relayer, v, VaultAbi, "pullFees", [zeroAddress]); }
  const a = act(0, ["address", "uint256"], [bob.address, 1n]);
  const q = K2.next;
  await pq(va, K2, a, { q });
  await reverts(pq(vb, K2, a, { q }), "LeafSpent");
  K2.next = q + 1;
  await pq(vb, K2, a); // the next leaf is fine
});

// ── GUARDED path, veto, freeze, seal, canary (INV-1, INV-3, Proposition 2) ───
test("GUARDED: request waits the delay, expires after 7 days, and only the owner acts", async () => {
  const v = await newVault(policy(K1, { delay: H48 }));
  await send(dep, mock, Mock.abi, "owe", [v], parseEther("3"));
  await send(relayer, v, VaultAbi, "pullFees", [zeroAddress]);
  const a = act(0, ["address", "uint256"], [owner.address, parseEther("1")]);
  await reverts(send(thief, v, VaultAbi, "request", [a]), "NotOwner");
  const r = await send(owner, v, VaultAbi, "request", [a]);
  gasTable["request (tx)"] = r.gasUsed;
  await reverts(send(owner, v, VaultAbi, "execute", [1n, a]), "NotReady");
  await warp(H48 + 1);
  await reverts(send(thief, v, VaultAbi, "execute", [1n, a]), "NotOwner");
  const other = act(0, ["address", "uint256"], [owner.address, parseEther("2")]);
  await reverts(send(owner, v, VaultAbi, "execute", [1n, other]), "NotPending");
  const e = await send(owner, v, VaultAbi, "execute", [1n, a]);
  gasTable["execute SEND_HYPE (tx)"] = e.gasUsed;
  await reverts(send(owner, v, VaultAbi, "execute", [1n, a]), "NotPending");
  await send(owner, v, VaultAbi, "request", [a]);
  await warp(H48 + 7 * DAY + 2);
  await reverts(send(owner, v, VaultAbi, "execute", [2n, a]), "Expired");
  const c = await send(owner, v, VaultAbi, "cancel", [2n]);
  gasTable["cancel (tx)"] = c.gasUsed;
});

test("a stolen ECDSA key is stopped by vetoAll, by freeze, by seal and by the canary", async () => {
  // vetoAll voids the queue and locks the vault for good
  const P0 = "0x" + randomBytes(32).toString("hex"), P1 = keccak256(P0), head = keccak256(P1);
  const v = await newVault(policy(K2, { freezeHead: head, delay: H48 + 5 }));
  await send(dep, mock, Mock.abi, "owe", [v], parseEther("3"));
  await send(relayer, v, VaultAbi, "pullFees", [zeroAddress]);
  const steal = act(0, ["address", "uint256"], [thief.address, parseEther("3")]);
  await send(owner, v, VaultAbi, "request", [steal]); // the thief, holding the owner's key
  // a friend with the freeze chain cancels the queue
  await reverts(send(friend, v, VaultAbi, "freeze", [keccak256("0x01")]), "BadPreimage");
  const f = await send(friend, v, VaultAbi, "freeze", [P1]);
  gasTable["freeze (tx)"] = f.gasUsed;
  await warp(H48 + 10);
  await reverts(send(owner, v, VaultAbi, "execute", [1n, steal]), "StaleEpoch");
  // the thief re-requests; the key holder vetoes everything
  await send(owner, v, VaultAbi, "request", [steal]);
  const vr = await veto(v, K2);
  gasTable["vetoAll (tx)"] = vr.gasUsed;
  assert.equal(await read(v, Vault.abi, "locked"), true);
  await warp(H48 + 10);
  for (const [fn, args] of [["execute", [2n, steal]], ["request", [steal]], ["seal", []], ["cancel", [2n]], ["unlist", [1n]]])
    await reverts(send(owner, v, VaultAbi, fn, args), "IsLocked");
  // PQ still works in LOCKED, and the freeze chain keeps working but never touches PQ
  await send(friend, v, VaultAbi, "freeze", [P0]);
  await pq(v, K2, act(0, ["address", "uint256"], [bob.address, parseEther("1")]));

  // seal: GUARDED -> LOCKED by the owner, one way
  const s = await newVault(policy(K2, { delay: H48 + 6 }));
  const sr = await send(owner, s, VaultAbi, "seal");
  gasTable["seal (tx)"] = sr.gasUsed;
  await reverts(send(owner, s, VaultAbi, "request", [steal]), "IsLocked");
});

test("canary: rejects the forged triple, fires only for its own digest and sender, and locks lockOnCanary vaults", async () => {
  // the textbook forgery for raw-digest ECDSA: pick a, b, set R = aG + bP; then (e, r, s) verifies for P
  const n = secp256k1.CURVE.n, G = secp256k1.ProjectivePoint.BASE;
  const t = canaryTarget();
  const P = secp256k1.ProjectivePoint.fromAffine({ x: t.x, y: t.y });
  assert.equal(pointAddress(P), await read(canary, Canary.abi, "target"));
  const rnd = () => BigInt("0x" + randomBytes(32).toString("hex")) % n;
  const inv = (x) => { let [a, b, u, v] = [x % n, n, 1n, 0n]; while (a) { const q = b / a; [a, b] = [b - q * a, a]; [u, v] = [v - q * u, u]; } return ((v % n) + n) % n; };
  const fa = rnd(), fb = rnd();
  const R = G.multiply(fa).add(P.multiply(fb)).toAffine();
  const r = R.x % n, s = (r * inv(fb)) % n, e = (fa * s) % n;
  const v = 27 + Number(R.y & 1n);
  const sig = [v, toHex(r, { size: 32 }), toHex(s, { size: 32 })];
  // ecrecover on the attacker's own digest does return the target...
  const recovered = secp256k1.Signature.fromCompact(toHex(r, { size: 32 }).slice(2) + toHex(s, { size: 32 }).slice(2)).addRecoveryBit(v - 27).recoverPublicKey(toHex(e, { size: 32 }).slice(2));
  assert.equal(pointAddress(recovered), t.address);
  // ...but the canary hashes its own digest, so the triple fails
  await reverts(send(thief, canary, Canary.abi, "fire", sig), "BadSignature");
  assert.equal(await read(canary, Canary.abi, "fired"), false);

  // a test canary whose target is a known key fires, once, only for the sender the digest names
  const known = generatePrivateKey();
  const test1 = await deploy(Canary, [privateKeyToAccount(known).address]);
  const digest = keccak256(encodeAbiParameters([{ type: "string" }, { type: "uint256" }, { type: "address" }, { type: "address" }], ["LATCH-CANARY-v1", 31337n, test1, friend.address]));
  const sg = await signHash({ hash: digest, privateKey: known });
  const args = [Number(sg.v), sg.r, sg.s];
  await reverts(send(thief, test1, Canary.abi, "fire", args), "BadSignature"); // copy and claim
  const fr = await send(friend, test1, Canary.abi, "fire", args);
  gasTable["canary.fire (tx)"] = fr.gasUsed;
  assert.equal(await read(test1, Canary.abi, "fired"), true);
  await reverts(send(friend, test1, Canary.abi, "fire", args), "AlreadyFired");

  // vaults wired to the fired canary: the ECDSA path closes at once, syncCanary records it
  const f2 = await deploy(Factory, [test1, mock, mock, mock, mock, mock, mock]);
  const P1 = policy(K1, { delay: H48 + 99 });
  const pred = await read(f2, Factory.abi, "vaultAddress", [P1]);
  await send(relayer, f2, FactoryAbi, "deploy", [P1]);
  await reverts(send(owner, pred, VaultAbi, "request", [act(0, ["address", "uint256"], [owner.address, 1n])]), "IsLocked");
  const sc = await send(thief, pred, VaultAbi, "syncCanary");
  gasTable["syncCanary (tx)"] = sc.gasUsed;
  assert.equal(await read(pred, Vault.abi, "locked"), true);
  // lockOnCanary = false keeps GUARDED
  const P2 = policy(K1, { delay: H48 + 98, lockOnCanary: false });
  const pred2 = await read(f2, Factory.abi, "vaultAddress", [P2]);
  await send(relayer, f2, FactoryAbi, "deploy", [P2]);
  await send(thief, pred2, VaultAbi, "syncCanary");
  assert.equal(await read(pred2, Vault.abi, "locked"), false);
});

// ── the action set ───────────────────────────────────────────────────────────
test("actions: EXIT sends HYPE, tokens and lock NFTs in one leaf; each other kind calls exactly its target", async () => {
  const v = await newVault(policy(K2, { delay: H48 + 20 }));
  await send(dep, mock, Mock.abi, "owe", [v], parseEther("4"));
  await send(relayer, v, VaultAbi, "pullFees", [zeroAddress]);
  await send(dep, token, Tok.abi, "mint", [v, 1000n]);
  await send(dep, mock, Mock.abi, "mintLock", [v]);
  const id1 = (await read(mock, Mock.abi, "nextId")) - 1n;
  await send(dep, mock, Mock.abi, "mintLock", [v]);
  const id2 = id1 + 1n;

  // LOCK: approve, lock, approval back to zero, NFT arrives through onERC721Received
  await pq(v, K2, act(5, ["address", "uint256", "uint256"], [token, 400n, 7n * 86400n]));
  const id3 = (await read(mock, Mock.abi, "nextId")) - 1n;
  assert.equal(await read(mock, Mock.abi, "ownerOf", [id3]), v);
  assert.equal(await read(token, Tok.abi, "allowance", [v, mock]), 0n);

  const sel = async () => (await read(mock, Mock.abi, "lastSig"));
  const sig = (s) => keccak256(stringToHex(s)).slice(0, 10);
  const cases = [
    [4, ["uint256", "address"], [id1, bob.address], "withdraw(uint256,address)"],
    [6, ["uint256", "uint256", "uint256"], [id2, 1n, 2n], "borrow(uint256,uint256,uint256)"],
    [7, ["uint256", "uint256", "uint256", "uint64"], [id2, 10n, 5n, 3600n], "list(uint256,uint256,uint256,uint64)"],
    [8, ["address", "uint256"], [token, parseEther("1")], "deposit(address)"],
    [9, ["address", "uint256", "uint256"], [token, 5n, 4n], "withdraw(address,uint256,uint256,address)"],
    [12, ["address", "address"], [token, bob.address], "setSteward(address,address)"],
    [13, ["address", "address"], [token, bob.address], "movePoolV3(address,address)"],
    [14, ["address", "uint24", "int24", "address"], [token, 3000, 60, zeroAddress], "movePoolV4(address,uint24,int24,address)"],
    [15, ["address[]", "uint16"], [[token], 100], "propose(address[],uint16)"],
    [16, ["uint256", "address"], [7n, token], "sign(uint256,address)"],
    [17, ["uint256"], [7n], "cancel(uint256)"],
    [18, ["uint256", "address"], [7n, token], "leave(uint256,address)"],
  ];
  for (const [kind, types, vals, fn] of cases) {
    await pq(v, K2, act(kind, types, vals));
    assert.equal(await sel(), sig(fn), `kind ${kind} called ${await sel()}`);
    assert.equal(getAddress(await read(mock, Mock.abi, "lastSender")), getAddress(v));
  }
  // LAUNCH_V4 sends the fixed launch selector with the vault's HYPE, never a caller-chosen selector
  await pq(v, K2, act(11, ["uint256", "bytes"], [parseEther("0.5"), "0x1234"]));
  assert.equal(await sel(), "0x96401e4b");
  assert.equal(await read(mock, Mock.abi, "lastData"), "0x96401e4b1234");
  assert.equal(await read(mock, Mock.abi, "lastValue"), parseEther("0.5"));
  // CLAIM_FEES refuses PAD_V4 itself
  await reverts(pq(v, K2, act(10, ["address", "address"], [mock, zeroAddress])), "OwnPad");
  K2.next--;
  // an unknown kind
  await reverts(pq(v, K2, { kind: 19, payload: "0x" }), "BadKind");
  K2.next--;

  // EXIT: everything to one address under one leaf, recipient may need lots of gas
  const hungry = await deploy(Hungry);
  const r = await pq(v, K2, act(3, ["address", "address[]", "uint256[]"], [hungry, [token], [id3]]));
  gasTable["executePQ EXIT 1 token 1 lock (tx)"] = r.gasUsed;
  assert.equal(await bal(v), 0n);
  assert.equal(await read(token, Tok.abi, "balanceOf", [hungry]), 600n);
  assert.equal(getAddress(await read(mock, Mock.abi, "ownerOf", [id3])), getAddress(hungry));
});

test("gas budget (plan III.2): prints every path and checks the thresholds", async () => {
  const t = Object.fromEntries(Object.entries(gasTable).map(([k, x]) => [k, Number(x)]));
  console.log(Object.entries(t).map(([k, x]) => `${k.padEnd(36)} ${x}`).join("\n"));
  // totals include the 21,000 base and calldata; the budget excludes the action
  assert.ok(t["executePQ SEND_HYPE (tx)"] <= 400_000);
  assert.ok(t["vetoAll (tx)"] <= 400_000);
  assert.ok(t["request (tx)"] <= 100_000 + 21_000);
  assert.ok(t["factory.deploy"] <= 250_000);
  assert.ok(t["canary.fire (tx)"] <= 80_000);
});

test("burnLeaf: a released signature that expired or reverted can retire its leaf, so no second signature on it is accepted (review B F1)", async () => {
  const key = newKey();
  const v = await newVault(policy(key, { startLocked: true, owner: zeroAddress, delay: 0 }));
  await pub.waitForTransactionReceipt({ hash: await w(dep).sendTransaction({ to: v, value: parseEther("1"), ...FEES }) });
  const nl = async () => Number(await read(factory, Factory.abi, "nextLeaf", [await read(factory, Factory.abi, "keyOf", [v])]));
  // 1. a send larger than the balance: released, reverts on chain, its leaf stays unused
  const tooBig = act(0, ["address", "uint256"], [bob.address, parseEther("5")]);
  const d1 = (await now()) + 600;
  const s1 = signLMS(key, message(v, 0, d1, 0, actionHash(tooBig)), 0);
  await reverts(send(relayer, v, VaultAbi, "executePQ", [tooBig, BigInt(d1), 0, s1]));
  assert.equal(await nl(), 0);
  // before its deadline nobody can burn it (a copy taken from the mempool cannot cancel the real call: audits/17 F1)
  await reverts(send(thief, v, VaultAbi, "burnLeaf", [0, actionHash(tooBig), BigInt(d1), 0, s1]), "BadDeadline");
  // after the deadline anyone holding it burns leaf 0; nothing moves
  await warp(601);
  const r = await send(thief, v, VaultAbi, "burnLeaf", [0, actionHash(tooBig), BigInt(d1), 0, s1]);
  assert.equal(await nl(), 1);
  assert.equal(await bal(v), parseEther("1"));
  assert.ok(r.logs.some((l) => l.address.toLowerCase() === v.toLowerCase()));
  // a second, different signature on leaf 0 is now refused
  const exit = act(3, ["address", "address[]", "uint256[]"], [thief.address, [], []]);
  const d2 = (await now()) + 600;
  await reverts(send(relayer, v, VaultAbi, "executePQ", [exit, BigInt(d2), 0, signLMS(key, message(v, 0, d2, 3, actionHash(exit)), 0)]), "LeafSpent");
  // 2. a veto whose deadline passed unused is burned after the deadline
  const d3 = (await now()) + 60;
  const s3 = signLMS(key, message(v, 1, d3, 0xff, "0x" + "00".repeat(32)), 1);
  await warp(120);
  await reverts(send(relayer, v, VaultAbi, "vetoAll", [BigInt(d3), 1, s3]), "BadDeadline");
  await send(relayer, v, VaultAbi, "burnLeaf", [0xff, "0x" + "00".repeat(32), BigInt(d3), 1, s3]);
  assert.equal(await nl(), 2);
  // 3. a burn needs a valid signature for exactly that message
  const d4 = (await now()) + 600;
  const s4 = signLMS(key, message(v, 2, d4, 0, actionHash(tooBig)), 2);
  await warp(601);
  await reverts(send(relayer, v, VaultAbi, "burnLeaf", [1, actionHash(tooBig), BigInt(d4), 2, s4]), "BadSignature");
  await reverts(send(relayer, v, VaultAbi, "burnLeaf", [0, actionHash(tooBig), BigInt(d4), 3, s4]), "BadSignature");
  assert.equal(await nl(), 2);
});

test("burnLeaf cannot front-run a live veto: the copied signature is refused and the veto locks the vault (audits/17 F1)", async () => {
  const key = newKey();
  const v = await newVault(policy(key));
  const d = (await now()) + 600;
  const sv = signLMS(key, message(v, 0, d, 0xff, "0x" + "00".repeat(32)), 0);
  await reverts(send(thief, v, VaultAbi, "burnLeaf", [0xff, "0x" + "00".repeat(32), BigInt(d), 0, sv]), "BadDeadline");
  await send(relayer, v, VaultAbi, "vetoAll", [BigInt(d), 0, sv]);
  assert.equal(await read(v, VaultAbi, "locked"), true);
  await reverts(send(thief, v, VaultAbi, "burnLeaf", [0xff, "0x" + "00".repeat(32), BigInt(d), 0, sv]));
});
