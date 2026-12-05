// LatchScan's vault indexer (scan/vaults.mjs) against a local chain: deploys, owner requests, a veto, the canary, the
// leaf count and the Atom feed. Run from pq/: node --test test/scan-vaults.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";
import * as S from "../js/signer-core.mjs";
import { initVaults } from "../../scan/vaults.mjs";

const PORT = Number(process.env.PORT || 18579), RPC = `http://127.0.0.1:${PORT}`;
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
const deploy = async (art, args = []) => (await pub.waitForTransactionReceipt({ hash: await w(dep).deployContract({ abi: art.abi, bytecode: art.bytecode, args, ...FEES }) })).contractAddress;
async function send(from, address, abi, functionName, args = [], value) {
  await pub.simulateContract({ account: from, address, abi, functionName, args, value });
  const r = await pub.waitForTransactionReceipt({ hash: await w(from).writeContract({ address, abi, functionName, args, value, ...FEES }) });
  assert.equal(r.status, "success");
  return r;
}
let node, factory, impl, canary, K, scan;

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  for (const a of [dep, owner, relayer, bob]) await tc.setBalance({ address: a.address, value: parseEther("100") });
  const mock = await deploy(Mock);
  canary = await deploy(Canary, ["0xC5B547b0e21f7BcB77915Fef731c1EAbA11b7490"]);
  factory = await deploy(Factory, [canary, mock, mock, mock, mock, mock, mock]);
  impl = await pub.readContract({ address: factory, abi: Factory.abi, functionName: "implementation" });
  K = S.keygen(S.masterFrom(S.newPhrase(new Uint8Array(32).fill(3))), 31337, 0);
  scan = initVaults({ db: new DatabaseSync(":memory:"), pub, factory, canary, start: 0n, step: 50n });
});
after(() => { try { process.kill(-node.pid); } catch {} });

test("indexes a GUARDED vault: funding, owner requests, cancel, veto, leaves, and the feed", async () => {
  const P = S.policy(K, { owner: owner.address });
  const v = S.vaultAddress(P, 31337, factory, impl);
  await pub.waitForTransactionReceipt({ hash: await w(dep).sendTransaction({ to: v, value: parseEther("1"), ...FEES }) }); // before deploy: no event
  await send(relayer, factory, Factory.abi, "deploy", [P]);
  await pub.waitForTransactionReceipt({ hash: await w(dep).sendTransaction({ to: v, value: parseEther("2"), ...FEES }) });
  const a = { kind: 0, payload: S.hex(S.payload.sendHype(bob.address, parseEther("1"))) };
  await send(owner, v, VaultAbi, "request", [a]);
  await send(owner, v, VaultAbi, "request", [a]);
  await send(owner, v, VaultAbi, "cancel", [1n]); // ids start at 1
  await send(owner, v, VaultAbi, "request", [a]);
  await scan.sync();
  let s = scan.route(`/vault/${v}`);
  assert.equal(s.mode, "GUARDED");
  assert.equal(s.owner, owner.address.toLowerCase());
  assert.equal(s.receivedHype, parseEther("2").toString());
  assert.deepEqual(s.pending.map((p) => [p.id, p.kind]), [[2, "SEND_HYPE"], [3, "SEND_HYPE"]]);
  assert.equal(s.ownerActive, true);
  assert.equal(s.leavesUsed, 0);

  // a veto signed with the words clears the queue, locks the owner out and uses one leaf
  const j = S.newJournal(v);
  const sig = S.sign(j, K, { chainId: 31337, kind: S.KIND.VETO, nowSec: Number((await pub.getBlock()).timestamp) });
  await send(relayer, v, VaultAbi, "vetoAll", [BigInt(sig.deadline), sig.q, sig.sig]);
  await scan.sync();
  s = scan.route(`/vault/${v}`);
  assert.equal(s.pending.length, 0);
  assert.equal(s.locked, true);
  assert.equal(s.ownerActive, false);
  assert.equal(s.leavesUsed, 1);
  assert.equal(s.leavesLeft, 1023);

  const f = scan.route(`/vault/${v}/feed.xml`);
  assert.match(f.type, /atom/);
  assert.match(f.raw, /<title>Owner request #3: SEND_HYPE<\/title>/);
  assert.match(f.raw, /Vetoed with the 24 words \(leaf 0\)/);
  assert.equal((f.raw.match(/<entry>/g) || []).length, 7); // received, 3 requests, cancel, veto, locked
  assert.deepEqual(scan.route("/vaults").map((x) => x.vault), [v.toLowerCase()]);
  assert.equal(scan.route(`/vault/${bob.address}`)[0], 404);
});

test("a LOCKED vault shows no owner; a second vault is indexed in the same pass it is deployed", async () => {
  const P = S.policy(K, { startLocked: true });
  await send(relayer, factory, Factory.abi, "deploy", [P]);
  const v = S.vaultAddress(P, 31337, factory, impl);
  await pub.waitForTransactionReceipt({ hash: await w(dep).sendTransaction({ to: v, value: parseEther("0.005"), ...FEES }) });
  await scan.sync();
  const s = scan.route(`/vault/${v}`);
  assert.equal(s.mode, "LOCKED");
  assert.equal(s.owner, null);
  assert.equal(s.locked, true);
  assert.equal(s.receivedHype, parseEther("0.005").toString());
  // same phrase, chain and index as the GUARDED vault: one key, one counter (review A F4)
  assert.equal(s.leavesUsed, 1);
  assert.equal(s.leavesLeft, 1023);
  assert.equal(s.sharesKeyWith.length, 1);
  assert.equal(scan.route("/vaults").length, 2);
});

test("a thief's request stays in the feed under a flood of transfers, and its action is spelled out (review A F3, F5)", async () => {
  const K3 = S.keygen(S.masterFrom(S.newPhrase(new Uint8Array(32).fill(6))), 31337, 0);
  const P = S.policy(K3, { owner: owner.address });
  await send(relayer, factory, Factory.abi, "deploy", [P]);
  const v = S.vaultAddress(P, 31337, factory, impl);
  await send(owner, v, VaultAbi, "request", [{ kind: S.KIND.EXIT, payload: S.hex(S.payload.exit(bob.address, [], [])) }]);
  // 0-wei transfers are not indexed at all; 0.001 HYPE ones are, and 105 of them push the request out of the last 100
  for (let i = 0; i < 20; i++) await w(dep).sendTransaction({ to: v, value: 0n, ...FEES });
  for (let i = 0; i < 105; i++) await w(dep).sendTransaction({ to: v, value: parseEther("0.001"), ...FEES });
  await tc.mine({ blocks: 1 });
  await scan.sync();
  const s = scan.route(`/vault/${v}`);
  assert.equal(s.pending.length, 1);
  assert.equal(s.pending[0].action, `move everything to ${bob.address.toLowerCase()}`);
  assert.equal(s.events.filter((e) => e.name === "Received").length, 105);
  const f = scan.route(`/vault/${v}/feed.xml`).raw;
  assert.match(f, /<title>Owner request #1: EXIT<\/title>/);
  assert.match(f, new RegExp(`move everything to ${bob.address.toLowerCase()}`));
  const ids = [...f.matchAll(/<id>([^<]+)<\/id>/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length); // one entry id per log
});
