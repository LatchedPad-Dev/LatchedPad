// Review B PoC 2: the Atom feed drops a thief's owner request after 100 cheap events, and the leaf count overstates
// what is left. Run from /tmp/rvB/pq: node --test test/reviewB-scan.test.mjs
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

const PORT = 18612, RPC = `http://127.0.0.1:${PORT}`;
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Vault = A("LatchPQVault"), Factory = A("LatchPQVaultFactory"), Canary = A("LatchCanary"), Mock = A("MockLatch");
const VaultAbi = [...Vault.abi, ...Factory.abi.filter((e) => e.type === "error")];
const chain = { ...hardhat, id: 31337 };
const pub = createPublicClient({ chain, transport: http(RPC) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const acct = () => privateKeyToAccount(generatePrivateKey());
const [dep, owner, thief, stranger, relayer] = Array.from({ length: 5 }, acct);
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC) });
const FEES = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
const deploy = async (art, args = []) => (await pub.waitForTransactionReceipt({ hash: await w(dep).deployContract({ abi: art.abi, bytecode: art.bytecode, args, ...FEES }) })).contractAddress;
const send = async (from, address, abi, functionName, args = [], value) => pub.waitForTransactionReceipt({ hash: await w(from).writeContract({ address, abi, functionName, args, value, ...FEES }) });
let node, factory, impl, canary, K, scan;

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  for (const a of [dep, owner, thief, stranger, relayer]) await tc.setBalance({ address: a.address, value: parseEther("100") });
  const mock = await deploy(Mock);
  canary = await deploy(Canary, ["0xC5B547b0e21f7BcB77915Fef731c1EAbA11b7490"]);
  factory = await deploy(Factory, [canary, mock, mock, mock, mock, mock, mock]);
  impl = await pub.readContract({ address: factory, abi: Factory.abi, functionName: "implementation" });
  K = S.keygen(S.masterFrom(S.newPhrase(new Uint8Array(32).fill(9))), 31337, 0);
  scan = initVaults({ db: new DatabaseSync(":memory:"), pub, factory, canary, start: 0n, step: 500n });
});
after(() => { try { process.kill(-node.pid); } catch {} });

test("a thief's request is gone from the feed after 100 zero-value sends by anyone", async () => {
  const P = S.policy(K, { owner: owner.address });
  const v = S.vaultAddress(P, 31337, factory, impl);
  await send(relayer, factory, Factory.abi, "deploy", [P]);
  await pub.waitForTransactionReceipt({ hash: await w(dep).sendTransaction({ to: v, value: parseEther("50"), ...FEES }) });
  // the thief holds the owner key
  await send(owner, v, VaultAbi, "request", [{ kind: 3, payload: S.hex(S.payload.exit(thief.address, [], [])) }]);
  for (let i = 0; i < 100; i++) await pub.waitForTransactionReceipt({ hash: await w(stranger).sendTransaction({ to: v, value: 0n, ...FEES }) });
  await scan.sync(); // first poll of the indexer after the request
  const s = scan.route(`/vault/${v}`);
  assert.equal(s.pending.length, 1, "the page still lists it");
  const xml = scan.route(`/vault/${v}/feed.xml`).raw;
  const entries = xml.match(/<entry>/g).length;
  console.log("feed entries:", entries, "mentions the request:", /Owner request #1/.test(xml), "pending on page:", s.pending.map((p) => p.kind));
  assert.equal(/Owner request #1/.test(xml), false, "the feed no longer carries the request");
  assert.equal(/EXIT/.test(xml), false);
});

test("leavesLeft counts events, not the key's counter", async () => {
  const P = S.policy(K, { startLocked: true });
  const v = S.vaultAddress(P, 31337, factory, impl);
  await send(relayer, factory, Factory.abi, "deploy", [P]);
  await pub.waitForTransactionReceipt({ hash: await w(dep).sendTransaction({ to: v, value: parseEther("5"), ...FEES }) });
  const j = S.newJournal(v);
  j.next = 40; // e.g. after restores (+8 each) and skipped leaves
  const t = Number((await pub.getBlock()).timestamp);
  const o = S.sign(j, K, { chainId: 31337, kind: S.KIND.SEND_HYPE, data: S.payload.sendHype(stranger.address, 1n), nowSec: t });
  await send(relayer, v, VaultAbi, "executePQ", [{ kind: 0, payload: S.hex(S.payload.sendHype(stranger.address, 1n)) }, BigInt(o.deadline), o.q, o.sig]);
  await scan.sync();
  const s = scan.route(`/vault/${v}`);
  const key = s.key;
  const next = await pub.readContract({ address: factory, abi: Factory.abi, functionName: "nextLeaf", args: [key] });
  console.log("page leavesLeft", s.leavesLeft, "true leaves left", 1024 - Number(next));
  assert.equal(s.leavesLeft, 1023);
  assert.equal(1024 - Number(next), 983);
});
