// The offline signer's core (js/signer-core.mjs) against the contracts: same salt, address, action hash and message
// as the chain computes, signatures the vault accepts, the freeze chain, and rules (a)-(e). Run: node --test test/signer.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, toHex, getAddress, keccak256, encodeAbiParameters } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";
import * as S from "../js/signer-core.mjs";

const PORT = Number(process.env.PORT || 18575), RPC = `http://127.0.0.1:${PORT}`;
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Vault = A("LatchPQVault"), Factory = A("LatchPQVaultFactory"), Canary = A("LatchCanary"), Mock = A("MockLatch");
const VaultAbi = [...Vault.abi, ...Factory.abi.filter((e) => e.type === "error")];
const chain = { ...hardhat, id: 31337 };
const pub = createPublicClient({ chain, transport: http(RPC) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const acct = () => privateKeyToAccount(generatePrivateKey());
const [dep, owner, relayer, bob] = Array.from({ length: 4 }, acct);
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC) });
const FEES = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
let node, factory, impl, mock;
const deploy = async (art, args = []) => (await pub.waitForTransactionReceipt({ hash: await w(dep).deployContract({ abi: art.abi, bytecode: art.bytecode, args, ...FEES }) })).contractAddress;
async function send(from, address, abi, functionName, args = [], value) {
  await pub.simulateContract({ account: from, address, abi, functionName, args, value });
  const r = await pub.waitForTransactionReceipt({ hash: await w(from).writeContract({ address, abi, functionName, args, value, ...FEES }) });
  assert.equal(r.status, "success");
  return r;
}
const now = async () => Number((await pub.getBlock()).timestamp);
const PHRASE = S.newPhrase(new Uint8Array(32).fill(7));
let K;

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  for (const a of [dep, owner, relayer, bob]) await tc.setBalance({ address: a.address, value: parseEther("100") });
  mock = await deploy(Mock);
  const canary = await deploy(Canary, ["0xC5B547b0e21f7BcB77915Fef731c1EAbA11b7490"]);
  factory = await deploy(Factory, [canary, mock, mock, mock, mock, mock, mock]);
  impl = await pub.readContract({ address: factory, abi: Factory.abi, functionName: "implementation" });
  const t = Date.now();
  K = S.keygen(S.masterFrom(PHRASE), 31337, 0);
  console.log(`keygen from phrase: ${Date.now() - t} ms`);
});
after(() => { try { process.kill(-node.pid); } catch {} });

test("phrase: 24 words round trip; a wrong word or checksum is refused; derivation differs by chain and index", () => {
  assert.equal(PHRASE.split(" ").length, 24);
  const m = S.masterFrom(PHRASE);
  assert.equal(S.hex(m), "0x" + "07".repeat(32));
  const words = PHRASE.split(" ");
  assert.throws(() => S.masterFrom(words.slice(0, 23).join(" ")));
  assert.throws(() => S.masterFrom([...words.slice(0, 23), words[23] === "abandon" ? "zoo" : "abandon"].join(" ")));
  const a = S.derive(m, 99901, 0), b = S.derive(m, 99801, 0), c = S.derive(m, 99901, 1);
  for (const x of [b, c]) { assert.notEqual(S.hex(a.SEED), S.hex(x.SEED)); assert.notEqual(S.hex(a.I), S.hex(x.I)); }
  assert.equal(S.hex(S.derive(m, 99901, 0).SEED), S.hex(a.SEED));
});

test("salt, vault address, action hash and message match the contracts byte for byte", async () => {
  const P = S.policy(K, { owner: owner.address });
  assert.equal(S.hex(S.salt(P, 31337)), await pub.readContract({ address: factory, abi: Factory.abi, functionName: "salt", args: [P] }));
  const addr = S.vaultAddress(P, 31337, factory, impl);
  assert.equal(addr, await pub.readContract({ address: factory, abi: Factory.abi, functionName: "vaultAddress", args: [P] }));
  assert.equal(addr, getAddress(addr));
  const data = S.payload.exit(bob.address, [mock, dep.address], [1n, 2n, 3n]);
  const viemHash = keccak256(encodeAbiParameters([{ type: "tuple", components: [{ name: "kind", type: "uint8" }, { name: "payload", type: "bytes" }] }], [{ kind: 3, payload: S.hex(data) }]));
  assert.equal(S.hex(S.actionHash(3, data)), viemHash);
  assert.equal(S.hex(data), encodeAbiParameters([{ type: "address" }, { type: "address[]" }, { type: "uint256[]" }], [bob.address, [mock, dep.address], [1n, 2n, 3n]]));
  await send(relayer, factory, Factory.abi, "deploy", [P]);
  const msg = await pub.readContract({ address: addr, abi: Vault.abi, functionName: "messageFor", args: [5, 1234n, 3, viemHash] });
  assert.equal(S.hex(S.message(31337, addr, 5, 1234, 3, S.actionHash(3, data))), msg);
});

test("signing through the journal: the vault accepts it; one in flight at a time; deadlines capped; restore jumps 8", async () => {
  const P = S.policy(K, { owner: owner.address, delay: 72 * 3600 + 1 });
  await send(relayer, factory, Factory.abi, "deploy", [P]);
  const v = S.vaultAddress(P, 31337, factory, impl);
  await send(dep, mock, Mock.abi, "owe", [v], parseEther("3"));
  await send(relayer, v, VaultAbi, "pullFees", ["0x0000000000000000000000000000000000000000"]);
  const j = S.newJournal(v);
  const t = await now();
  const s1 = S.sign(j, K, { chainId: 31337, kind: S.KIND.SEND_HYPE, data: S.payload.sendHype(bob.address, parseEther("1")), nowSec: t });
  assert.equal(j.used.length, 1); // (a) recorded before release
  // (b) a second signature is refused while the first is in flight
  assert.throws(() => S.sign(j, K, { chainId: 31337, kind: S.KIND.SEND_HYPE, data: S.payload.sendHype(bob.address, 1n), nowSec: t }), /in flight/);
  // (c) deadlines more than 24 hours ahead are refused
  assert.throws(() => S.sign(j, K, { chainId: 31337, kind: 0, data: S.payload.sendHype(bob.address, 1n), nowSec: t, deadline: t + 86401, minedNext: 1 }), /24 hours/);
  const before = await pub.getBalance({ address: bob.address });
  const action = { kind: 0, payload: S.hex(S.payload.sendHype(bob.address, parseEther("1"))) };
  await send(relayer, v, VaultAbi, "executePQ", [action, BigInt(s1.deadline), s1.q, s1.sig]);
  assert.equal(await pub.getBalance({ address: bob.address }), before + parseEther("1"));
  const key = await pub.readContract({ address: factory, abi: Factory.abi, functionName: "keyOf", args: [v] });
  const mined = Number(await pub.readContract({ address: factory, abi: Factory.abi, functionName: "nextLeaf", args: [key] }));
  // once the chain shows it mined, the next signature is allowed: a veto this time
  const s2 = S.sign(j, K, { chainId: 31337, kind: S.KIND.VETO, nowSec: t, minedNext: mined });
  await send(relayer, v, VaultAbi, "vetoAll", [BigInt(s2.deadline), s2.q, s2.sig]);
  assert.equal(await pub.readContract({ address: v, abi: Vault.abi, functionName: "locked" }), true);
  // (d) restore from the phrase on a new device
  const r = S.restore(v, mined + 1, 0);
  assert.equal(r.next, mined + 1 + 8);
  const s3 = S.sign(r, K, { chainId: 31337, kind: 0, data: S.payload.sendHype(bob.address, 1n), nowSec: await now() });
  await send(relayer, v, VaultAbi, "executePQ", [{ kind: 0, payload: S.hex(S.payload.sendHype(bob.address, 1n)) }, BigInt(s3.deadline), s3.q, s3.sig]);
  // (e) the signer refuses below 9 leaves
  const low = S.newJournal(v); low.next = 1024 - 8;
  assert.throws(() => S.sign(low, K, { chainId: 31337, kind: 0, data: S.payload.sendHype(bob.address, 1n), nowSec: t }), /leaves left/);
  const warn = S.newJournal(v); warn.next = 1024 - 64;
  assert.match(S.canSign(warn, t).warn, /64 leaves left/);
});

test("one journal per LMS key: every policy on one index shares it, and the chain being ahead stops signing (review A F1)", async () => {
  const P1 = S.policy(K, { owner: owner.address, delay: 72 * 3600 + 3 });
  const P2 = S.policy(K, { startLocked: true });
  await send(relayer, factory, Factory.abi, "deploy", [P1]);
  const v1 = S.vaultAddress(P1, 31337, factory, impl), v2 = S.vaultAddress(P2, 31337, factory, impl);
  assert.notEqual(v1, v2);
  // the journal key is the factory's key for both policies
  assert.equal(S.keyId(P1), S.keyId(P2));
  assert.equal(S.keyId(P1), await pub.readContract({ address: factory, abi: Factory.abi, functionName: "keyOf", args: [v1] }));
  const t = await now();
  const j = S.newJournal(v1, S.keyId(P1));
  const a = S.sign(j, K, { chainId: 31337, kind: S.KIND.SEND_HYPE, data: S.payload.sendHype(bob.address, 1n), nowSec: t, deadline: t + 60, minedNext: 0, vault: v1 });
  // the same journal signs for v2 at the next leaf, never at a leaf it already gave out
  const b = S.sign(j, K, { chainId: 31337, kind: S.KIND.SEND_HYPE, data: S.payload.sendHype(bob.address, 1n), nowSec: t + 61, minedNext: a.q + 1, vault: v2 }); // after the first ran or was burned
  assert.equal(b.q, a.q + 1);
  // a device whose record is behind the chain refuses to sign until restored
  const stale = S.newJournal(v2, S.keyId(P2));
  assert.throws(() => S.sign(stale, K, { chainId: 31337, kind: S.KIND.EXIT, data: S.payload.exit(bob.address, [], []), nowSec: t, minedNext: 5, vault: v2 }), /Run Restore/);
});

test("the last leaves are kept for EXIT and veto; a restore near the end leaves one (review A F2)", async () => {
  const t = await now();
  const low = S.newJournal("0x" + "11".repeat(20)); low.next = 1024 - 8;
  assert.throws(() => S.sign(low, K, { chainId: 31337, kind: S.KIND.SEND_HYPE, data: S.payload.sendHype(bob.address, 1n), nowSec: t }), /kept for EXIT and veto/);
  assert.equal(S.sign(low, K, { chainId: 31337, kind: S.KIND.EXIT, data: S.payload.exit(bob.address, [], []), nowSec: t }).q, 1016);
  const low2 = S.newJournal("0x" + "11".repeat(20)); low2.next = 1023;
  assert.equal(S.sign(low2, K, { chainId: 31337, kind: S.KIND.VETO, nowSec: t }).q, 1023);
  assert.throws(() => S.sign(low2, K, { chainId: 31337, kind: S.KIND.EXIT, data: S.payload.exit(bob.address, [], []), nowSec: t + 4000, minedNext: 1024 }), /Every leaf/);
  assert.equal(S.restore("0x" + "11".repeat(20), 1008, 0).next, 1016);
  assert.equal(S.restore("0x" + "11".repeat(20), 1020, 0).next, 1023);
  assert.ok(S.canSign(S.restore("0x" + "11".repeat(20), 1020, 0), t, null, S.KIND.EXIT).ok);
});

test("a GUARDED policy with the zero address as owner is refused (review A F7)", () => {
  assert.throws(() => S.policy(K, { owner: "0x0000000000000000000000000000000000000000" }), /needs an owner/);
});

test("freeze chain: the vault accepts the derived preimages in order, and nothing else", async () => {
  const P = S.policy(K, { owner: owner.address, delay: 72 * 3600 + 2 });
  await send(relayer, factory, Factory.abi, "deploy", [P]);
  const v = S.vaultAddress(P, 31337, factory, impl);
  assert.equal(await pub.readContract({ address: v, abi: Vault.abi, functionName: "freezeHead" }), S.hex(K.freezeHead));
  await assert.rejects(send(relayer, v, VaultAbi, "freeze", [S.hex(K.chain[S.FREEZE_LEN - 2])]));
  await send(relayer, v, VaultAbi, "freeze", [S.hex(K.chain[S.FREEZE_LEN - 1])]);
  await send(relayer, v, VaultAbi, "freeze", [S.hex(K.chain[S.FREEZE_LEN - 2])]);
  assert.equal(await pub.readContract({ address: v, abi: Vault.abi, functionName: "queueEpoch" }), 2n);
});

test("an expired signature is never dropped: the signer asks for it to be burned, and the burn retires its leaf on chain (review B F1, F5)", async () => {
  const K5 = S.keygen(S.masterFrom(PHRASE), 31337, 5);
  const P = S.policy(K5, { startLocked: true });
  await send(relayer, factory, Factory.abi, "deploy", [P]);
  const v = S.vaultAddress(P, 31337, factory, impl);
  const j = S.newJournal(v, S.keyId(P));
  const t = await now();
  const s1 = S.sign(j, K5, { chainId: 31337, kind: S.KIND.SEND_HYPE, data: S.payload.sendHype(bob.address, parseEther("9")), nowSec: t, deadline: t + 60, minedNext: 0 });
  // while it is live there is no burn data: burnLeaf would refuse it, and a live one is re-sent or waited out
  assert.equal(S.canSign(j, t + 30, 0).burn, false);
  assert.throws(() => S.burnArgs(j, t + 30), /only after/);
  // restore keeps the pending signature (audits/17 F3), so it still has to be burned before the next one
  const r = S.restore(v, 0, j.next, S.keyId(P), j.inflight);
  assert.equal(r.inflight.q, s1.q);
  assert.ok(r.next >= j.next + 8);
  assert.equal(S.restore(v, s1.q + 1, j.next, S.keyId(P), j.inflight).inflight, null);
  // never sent (or it reverted); after its deadline the signer still refuses, and says to burn it
  const late = t + 120;
  assert.throws(() => S.sign(j, K5, { chainId: 31337, kind: S.KIND.EXIT, data: S.payload.exit(bob.address, [], []), nowSec: late, minedNext: 0 }), /expired without running/);
  assert.equal(S.canSign(j, late, 0).burn, true);
  await tc.increaseTime({ seconds: 120 }); await tc.mine({ blocks: 1 });
  await send(relayer, v, VaultAbi, "burnLeaf", S.burnArgs(j, late));
  const mined = Number(await pub.readContract({ address: factory, abi: Factory.abi, functionName: "nextLeaf", args: [S.keyId(P)] }));
  assert.equal(mined, s1.q + 1);
  const s2 = S.sign(j, K5, { chainId: 31337, kind: S.KIND.EXIT, data: S.payload.exit(bob.address, [], []), nowSec: await now(), minedNext: mined });
  assert.equal(s2.q, s1.q + 1);
});
