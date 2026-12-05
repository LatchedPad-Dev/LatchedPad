// Plan Phase 2 tests on a private copy of Elysium (a local Hardhat fork; nothing is sent to Elysium itself):
//  1. a coin launched on the live LatchPadV4 code with a counterfactual vault (not yet deployed) as its only payee,
//     traded, then the vault deployed, its fees pulled, and everything moved out with one LMS-signed EXIT;
//  2. a GUARDED vault and a simulated theft of the owner wallet: the thief's request shows in LatchScan's index and
//     feed, the 24 words veto it, the vault locks, and an LMS EXIT moves the fees to a safe address.
// Needs the evm build for the pad ABI (EVM=path/to/evm, default ../evm). Run from pq/: node --test test/phase2.fork.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, decodeEventLog, parseAbi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import * as S from "../js/signer-core.mjs";
import { initVaults } from "../../scan/vaults.mjs";

const EVM = process.env.EVM || new URL("../../evm/", import.meta.url).pathname;
const PORT = Number(process.env.PORT || 18585), RPC = `http://127.0.0.1:${PORT}`;
const chain = { id: 31337, name: "elysium-fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 120_000 }) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC, { timeout: 120_000 }) });
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const E_ = (n) => JSON.parse(fs.readFileSync(`${EVM}/build/${n}.json`));
const Vault = A("LatchPQVault"), Factory = A("LatchPQVaultFactory"), Canary = A("LatchCanary");
const VaultAbi = [...Vault.abi, ...Factory.abi.filter((e) => e.type === "error")];
const seen = new Set();
const PadAbi = [...E_("LatchPadV4").abi, ...E_("LatchPadV4Ext").abi].filter((e) => { const k = `${e.type}:${e.name}:${(e.inputs || []).map((i) => i.type)}`; if (e.type === "constructor" || seen.has(k)) return false; seen.add(k); return true; });
const PAD = "0x5b6eEDE9709c75aaD9472df0Be4c0D7252DC0513";
const LIVE = { locks: "0x55322952f89652732DcE7E11cb6146e36Fcb376c", lend: "0x41bf3438D408398bcAE9789F87fCC9df6e21B086", hub: "0x96ae84bF9f559260C11B6d00Fd1B85DC1c63C76b", alliances: "0x22C40949c24175D955f2c3d99f5dd164BC144464", whype: "0xbA876237B0F021A6c6D852d6c26E107997cC5E81" };
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const acct = () => privateKeyToAccount(generatePrivateKey());
const [me, creator, trader, owner, safe, relayer] = Array.from({ length: 6 }, acct);
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC, { timeout: 120_000 }) });
const FEES = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
const wait = (hash) => pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
async function send(a, address, abi, functionName, args = [], value) {
  const r = await wait(await w(a).writeContract({ address, abi, functionName, args, value, ...FEES, gas: 15_000_000n }));
  assert.equal(r.status, "success", `${functionName} reverted`);
  return r;
}
const deploy = async (art, args) => (await wait(await w(me).deployContract({ abi: art.abi, bytecode: art.bytecode, args, ...FEES, gas: 8_000_000n }))).contractAddress;
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const ZERO = "0x0000000000000000000000000000000000000000", E = 10n ** 18n;
let node, factory, impl, K, K2, scan, nowT;

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", detached: true, env: { ...process.env, FORK_URL: "https://rpc.elysium.kinetiq.xyz" } });
  for (let i = 0; i < 240; i++) { try { await pub.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  for (const a of [me, creator, trader, owner, relayer]) await tc.setBalance({ address: a.address, value: parseEther("1000") });
  const canary = await deploy(Canary, ["0xC5B547b0e21f7BcB77915Fef731c1EAbA11b7490"]);
  factory = await deploy(Factory, [canary, PAD, LIVE.locks, LIVE.lend, LIVE.hub, LIVE.alliances, LIVE.whype]);
  impl = await read(factory, Factory.abi, "implementation");
  const m = S.masterFrom(S.newPhrase(new Uint8Array(32).fill(11)));
  K = S.keygen(m, 31337, 0); K2 = S.keygen(m, 31337, 1); // one key per vault, as the signer's vault number does
  scan = initVaults({ db: new DatabaseSync(":memory:"), pub, factory, canary, start: await pub.getBlockNumber() });
  nowT = async () => Number((await pub.getBlock()).timestamp);
});
after(() => { try { process.kill(-node.pid); } catch {} });

async function launchWithPayee(vault) {
  const launchFee = await read(PAD, PadAbi, "launchFee");
  const L = {
    name: "Vault Seat", symbol: "SEAT", uri: "", supply: 1_000_000_000n * E,
    claims: { flags: 0, maxTx: 0n, capStart: 0n, capEnd: 0n, rampSecs: 0, openTs: 0n, unlockTs: 0n, hoursStart: 0, hoursEnd: 0, weekdayMask: 0, lot: 0n },
    quote: LIVE.whype, virtualQuote: 30n * E, sniperBps: 0, sniperSecs: 0, rules: [],
    stages: [{ mcap: 0n, feeBps: 200, creatorBps: 5000, rewardsBps: 3000, burnBps: 1000 }],
    payees: [{ to: vault, bps: 10000 }], extra: { refBps: 0, loyaltyBps: 0, loyaltySecs: 0 },
    dropCfg: { bps: 0, root: "0x" + "00".repeat(32), holdersOf: ZERO, snapshotBlock: 0n },
  };
  const r = await send(creator, PAD, PadAbi, "launch", [L], launchFee);
  const ev = r.logs.map((l) => { try { return decodeEventLog({ abi: PadAbi, ...l }); } catch { return null; } }).find((x) => x?.eventName === "Launched");
  const token = ev.args.token;
  const amount = 50_000_000n * E;
  const [cost, fee] = await read(PAD, PadAbi, "quoteBuy", [token, amount]);
  await send(trader, PAD, PadAbi, "buy", [token, amount, cost + fee, BigInt((await nowT()) + 3600)], cost + fee);
  return token;
}
const pqSend = async (v, kind, data, journal, minedNext = null, key = K) => {
  const s = S.sign(journal, key, { chainId: 31337, kind, data, nowSec: await nowT(), minedNext });
  if (kind === S.KIND.VETO) return send(relayer, v, VaultAbi, "vetoAll", [BigInt(s.deadline), s.q, s.sig]);
  return send(relayer, v, VaultAbi, "executePQ", [{ kind, payload: S.hex(data) }, BigInt(s.deadline), s.q, s.sig]);
};

test("LOCKED: a counterfactual vault earns as payee, is deployed after, pulls its fees, and exits under one LMS key", async () => {
  const P = S.policy(K, { startLocked: true });
  const vault = S.vaultAddress(P, 31337, factory, impl);
  assert.equal(await pub.getBytecode({ address: vault }), undefined, "not deployed yet");
  const token = await launchWithPayee(vault);
  const owed = await read(PAD, PadAbi, "creatorOwed", [vault, LIVE.whype]);
  assert.ok(owed > 0n, "the seat earned before the vault existed");
  await send(relayer, factory, Factory.abi, "deploy", [P]); // anyone can deploy it
  await send(relayer, vault, VaultAbi, "pullFees", [LIVE.whype]);
  assert.equal(await pub.getBalance({ address: vault }), owed);
  assert.equal(await read(PAD, PadAbi, "creatorOwed", [vault, LIVE.whype]), 0n);
  const j = S.newJournal(vault);
  await pqSend(vault, S.KIND.EXIT, S.payload.exit(safe.address, [token], []), j);
  assert.equal(await pub.getBalance({ address: safe.address }), owed);
  assert.equal(await pub.getBalance({ address: vault }), 0n);
  console.log(`LOCKED: earned ${owed} wei of HYPE before deployment, all of it reached the safe address`);
});

test("GUARDED: a thief with the owner wallet asks to drain; the request shows in the index and feed; the words veto and exit", async () => {
  const P = S.policy(K2, { owner: owner.address, delay: 72 * 3600 });
  const vault = S.vaultAddress(P, 31337, factory, impl);
  await launchWithPayee(vault);
  const owed = await read(PAD, PadAbi, "creatorOwed", [vault, LIVE.whype]);
  await send(relayer, factory, Factory.abi, "deploy", [P]);
  await send(relayer, vault, VaultAbi, "pullFees", [LIVE.whype]);
  // the thief holds the owner wallet's key
  const thief = owner;
  await send(thief, vault, VaultAbi, "request", [{ kind: S.KIND.SEND_HYPE, payload: S.hex(S.payload.sendHype(thief.address, owed)) }]);
  await scan.sync();
  let s = scan.route(`/vault/${vault}`);
  assert.equal(s.pending.length, 1);
  assert.equal(s.pending[0].kind, "SEND_HYPE");
  assert.match(scan.route(`/vault/${vault}/feed.xml`).raw, /Owner request #1: SEND_HYPE/);
  // the words veto, then move everything out
  const j = S.newJournal(vault);
  await pqSend(vault, S.KIND.VETO, new Uint8Array(), j, null, K2);
  const key = await read(factory, Factory.abi, "keyOf", [vault]);
  const mined = Number(await read(factory, Factory.abi, "nextLeaf", [key]));
  await tc.increaseTime({ seconds: 72 * 3600 + 1 }); await tc.mine({ blocks: 1 });
  // the thief's request can no longer run, even after the delay
  await assert.rejects(send(thief, vault, VaultAbi, "execute", [1n, { kind: S.KIND.SEND_HYPE, payload: S.hex(S.payload.sendHype(thief.address, owed)) }]));
  const before = await pub.getBalance({ address: safe.address });
  await pqSend(vault, S.KIND.EXIT, S.payload.exit(safe.address, [], []), j, mined, K2);
  assert.equal((await pub.getBalance({ address: safe.address })) - before, owed);
  await scan.sync();
  s = scan.route(`/vault/${vault}`);
  assert.equal(s.locked, true);
  assert.equal(s.ownerActive, false);
  assert.equal(s.pending.length, 0);
  assert.equal(s.leavesUsed, 2);
});
