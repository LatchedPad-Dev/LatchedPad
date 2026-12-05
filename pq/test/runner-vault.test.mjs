// The runner's forwarding of Latch's receipts into Latch's vault (evm/scripts/runner.mjs, vaultPass), run as the real
// script against a local chain with every other duty switched off. Needs the evm folder built (EVM=path/to/evm, default
// ../evm next to pq). Run from pq/: node --test test/runner-vault.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, parseAbi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";
import * as S from "../js/signer-core.mjs";

const here = (p) => new URL(p, import.meta.url).pathname;
const EVM = process.env.EVM || here("../../evm/");
const PORT = Number(process.env.PORT || 18583), RPC = `http://127.0.0.1:${PORT}`;
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Factory = A("LatchPQVaultFactory"), Canary = A("LatchCanary"), Mock = A("MockLatch"), Token = A("MockToken");
const chain = { ...hardhat, id: 31337 };
const pub = createPublicClient({ chain, transport: http(RPC) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const keys = Array.from({ length: 3 }, generatePrivateKey);
const [dep, keeper, treasury] = keys.map((k) => privateKeyToAccount(k));
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC) });
const FEES = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
const deploy = async (art, args = []) => (await pub.waitForTransactionReceipt({ hash: await w(dep).deployContract({ abi: art.abi, bytecode: art.bytecode, args, ...FEES }) })).contractAddress;
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runner-vault-"));
let node, factory, vault, token, vkey, other;

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: here(".."), stdio: "ignore", detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  await tc.setBalance({ address: dep.address, value: parseEther("100") });
  await tc.setBalance({ address: keeper.address, value: parseEther("1") });
  await tc.setBalance({ address: treasury.address, value: parseEther("10") });
  const mock = await deploy(Mock);
  const canary = await deploy(Canary, ["0xC5B547b0e21f7BcB77915Fef731c1EAbA11b7490"]);
  factory = await deploy(Factory, [canary, mock, mock, mock, mock, mock, mock]);
  const impl = await pub.readContract({ address: factory, abi: Factory.abi, functionName: "implementation" });
  const P = S.policy(S.keygen(S.masterFrom(S.newPhrase(new Uint8Array(32).fill(4))), 31337, 0), { startLocked: true });
  vault = S.vaultAddress(P, 31337, factory, impl);
  vkey = S.keyId(P);
  await pub.waitForTransactionReceipt({ hash: await w(dep).writeContract({ address: factory, abi: Factory.abi, functionName: "deploy", args: [P], ...FEES }) });
  // someone else's vault from the same factory (another phrase): a real vault, with another key
  const P2 = S.policy(S.keygen(S.masterFrom(S.newPhrase(new Uint8Array(32).fill(5))), 31337, 0), { startLocked: true });
  other = S.vaultAddress(P2, 31337, factory, impl);
  await pub.waitForTransactionReceipt({ hash: await w(dep).writeContract({ address: factory, abi: Factory.abi, functionName: "deploy", args: [P2], ...FEES }) });
  // a quote token the pads swept to the treasury
  token = await deploy(Token);
  await pub.waitForTransactionReceipt({ hash: await w(dep).writeContract({ address: token, abi: Token.abi, functionName: "mint", args: [treasury.address, parseEther("9")], ...FEES }) });
  fs.writeFileSync(path.join(dir, "keeper.key"), keys[1]);
  fs.writeFileSync(path.join(dir, "treasury.key"), keys[2]);
});
after(() => { try { process.kill(-node.pid); } catch {} });

function runner(env) {
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ days: {}, rolled: {}, retry: {}, sweptAt: 0, vaultOwed: { [token.toLowerCase()]: parseEther("7").toString() }, ...env.state }));
  return execFileSync("node", ["scripts/runner.mjs", "--once"], {
    cwd: EVM, encoding: "utf8", timeout: 120_000,
    env: { ...process.env, RPC, SNOW_PAD: "", PAIR_PAD: "", V3_PADS: "", V4_PAD: "", BUYBACK: "", HUB: "",
      KEEPER_KEY_FILE: path.join(dir, "keeper.key"), TREASURY_KEY_FILE: path.join(dir, "treasury.key"), DEPLOYER: treasury.address,
      STATE_FILE: path.join(dir, "state.json"), TXLOG: path.join(dir, "txlog.jsonl"), PQ_FACTORY: factory, LATCH_VAULT_KEY: vkey, ...env.vars },
  });
}

test("a locked deploy key (TREASURY_KEY_FILE not there) makes the treasury duties wait; the runner still runs", async () => {
  const out = runner({ vars: { LATCH_VAULT: vault, VAULT_HYPE_KEEP: "1", TREASURY_KEY_FILE: path.join(dir, "locked.key") } });
  assert.match(out, /treasury duties off \(the deploy key is locked/);
  assert.match(out, /needs the treasury key, so it waits/);
  assert.equal(await pub.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [treasury.address] }), parseEther("9"));
  assert.equal(await pub.getBalance({ address: vault }), 0n);
});

test("an address the factory did not make gets nothing", async () => {
  const out = runner({ vars: { LATCH_VAULT: token, VAULT_HYPE_KEEP: "1" } }); // a contract, but not a vault
  assert.match(out, /is not a vault from the factory/);
  assert.equal(await pub.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [treasury.address] }), parseEther("9"));
});

test("another factory vault (a different LMS key) gets nothing", async () => {
  const out = runner({ vars: { LATCH_VAULT: other, VAULT_HYPE_KEEP: "1" } });
  assert.match(out, /nothing forwarded/);
  assert.equal(await pub.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [other] }), 0n);
  assert.equal(await pub.getBalance({ address: other }), 0n);
});

test("Latch's vault receives what the sweeps brought in, and no more; HYPE moves only above VAULT_HYPE_KEEP and what the buyback is owed", async () => {
  // without VAULT_HYPE_KEEP, the treasury's HYPE stays where it is
  let out = runner({ vars: { LATCH_VAULT: vault } });
  console.log(out.trim().split("\n").filter((l) => /vault/.test(l)).join("\n"));
  assert.equal(await pub.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [vault] }), parseEther("7"));
  assert.equal(await pub.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [treasury.address] }), parseEther("2")); // not swept: stays
  assert.equal(await pub.getBalance({ address: vault }), 0n);
  // with it: keep 4 HYPE, plus 2 owed to the buyback, plus 0.01 for gas
  out = runner({ vars: { LATCH_VAULT: vault, VAULT_HYPE_KEEP: "4" }, state: { forward: parseEther("2").toString(), vaultOwed: {} } });
  console.log(out.trim().split("\n").filter((l) => /vault/.test(l)).join("\n"));
  const got = await pub.getBalance({ address: vault });
  const left = await pub.getBalance({ address: treasury.address });
  assert.ok(got > parseEther("3.9") && got < parseEther("4"), `vault got ${got}`);
  assert.ok(left > parseEther("6.0"), `treasury kept ${left}`); // 6.01 less the gas of the send itself
  const log = fs.readFileSync(path.join(dir, "txlog.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(log.every((t) => t.from.toLowerCase() === treasury.address.toLowerCase())); // logged before broadcast
  assert.equal(log.length, 2);
});
