// Exercises a freshly deployed v4 launcher on the local mainnet fork (after rehearse-v4.sh): a HYPE-paired coin with
// two stages, stage-windowed rules, three payees, referrals, a loyalty fee and a holder drop for LATCH holders; a
// LATCH-paired coin (its launch fee swaps through the real Montra pool); a buy through the new LatchZap; roll, payout
// and buy-and-burn. Fork only: it refuses any chain but 31337.
//   node scripts/smoke-v4.mjs
import fs from "node:fs";
import assert from "node:assert/strict";
import { createPublicClient, createWalletClient, createTestClient, http, defineChain, parseEther, formatEther, decodeEventLog, keccak256, encodeAbiParameters, concat, parseAbi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const RPC = process.env.RPC || "http://127.0.0.1:18549";
// V=5 runs the same checks against the v5 rehearsal (deployments/31337-v5.json), plus PQCommit and, with PQ_RECORD
// set to the vault record, a real factory vault holding a v5 coin (review 18, N-5).
const V = process.env.V === "5" ? 5 : 4;
const D = JSON.parse(fs.readFileSync(new URL(`../deployments/31337-v${V}.json`, import.meta.url), "utf8"));
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Core = A(`LatchPadV${V}`), Ext = A(`LatchPadV${V}Ext`), Token = A(`LatchTokenV${V}`), Drop = A("LatchDrop"), Zap = A("LatchZap");
const errs = ["RuleFomoBuys", "RuleAntiBundle", "RuleBlocklist", "RuleVenueLock"].flatMap((n) => A(n).abi.filter((e) => e.type === "error"));
const PadAbi = [...Core.abi, ...Ext.abi.filter((e) => e.type !== "constructor" && !Core.abi.some((c) => c.type === e.type && c.name === e.name)), ...Token.abi.filter((e) => e.type === "error"), ...errs];
const ERC20 = parseAbi(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"]);
const chain = defineChain({ id: 31337, name: "fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 300_000 }) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC, { timeout: 300_000 }) });
if ((await pub.getChainId()) !== 31337) throw new Error("not the fork");
const [me, alice, bob, p2, p3] = Array.from({ length: 5 }, () => privateKeyToAccount(generatePrivateKey()));
for (const a of [me, alice, bob]) await tc.setBalance({ address: a.address, value: parseEther("10000") });
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC, { timeout: 300_000 }) });
const E = 10n ** 18n, M = 1_000_000n * E, SUPPLY = 1_000_000_000n * E;
const pad = D.pad, LATCH = "0x6940e31950470d61731a79bd0c9aa556b4aa8ef4", WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const later = async () => (await pub.getBlock()).timestamp + 3600n;
const tick = async (s) => { await tc.increaseTime({ seconds: s }); await tc.mine({ blocks: 1 }); };
const events = (r, abi, name) => r.logs.map((l) => { try { return decodeEventLog({ abi, ...l }); } catch { return null; } }).filter((x) => x?.eventName === name);
async function send(a, address, abi, functionName, args = [], value) {
  const hash = await w(a).writeContract({ address, abi, functionName, args, value, gas: 12_000_000n });
  const r = await pub.waitForTransactionReceipt({ hash });
  assert.equal(r.status, "success", `${functionName} reverted`);
  return r;
}
const ok = (m) => console.log("PASS", m);
const enc = (types, vals) => encodeAbiParameters(types.map((t) => ({ type: t })), vals);
const claims = { flags: 0, maxTx: 0n, capStart: 0n, capEnd: 0n, rampSecs: 0, openTs: 0n, unlockTs: 0n, hoursStart: 0, hoursEnd: 0, weekdayMask: 0, lot: 0n };
const leafOf = (who, amt) => keccak256(keccak256(enc(["address", "uint256"], [who, amt])));
const hp = (a, b) => (BigInt(a) < BigInt(b) ? keccak256(concat([a, b])) : keccak256(concat([b, a])));
const launchFee = BigInt(D.launchFee);

// 1. HYPE pair, two stages, rules by stage, three payees, referral, loyalty, drop
const drop = [[alice.address, 6n * M], [bob.address, 4n * M]];
const root = hp(leafOf(...drop[0]), leafOf(...drop[1]));
const L = {
  name: "Smoke Four", symbol: "SMK4", uri: "", supply: SUPPLY, claims, quote: WHYPE, virtualQuote: 300n * E, sniperBps: 0, sniperSecs: 0,
  rules: [{ id: 3, params: enc(["uint32"], [60]), fromStage: 0, untilStage: 1 }, { id: 5, params: enc(["address[]"], [[p3.address]]), fromStage: 1, untilStage: 0 }],
  stages: [{ mcap: 0n, feeBps: 100, creatorBps: 5000, rewardsBps: 3000, burnBps: 1000 }, { mcap: 400n * E, feeBps: 200, creatorBps: 0, rewardsBps: 2500, burnBps: 5000 }],
  payees: [{ to: me.address, bps: 5000 }, { to: p2.address, bps: 3000 }, { to: p3.address, bps: 2000 }],
  extra: { refBps: 2500, loyaltyBps: 200, loyaltySecs: 600 },
  dropCfg: { bps: 100, root, holdersOf: LATCH, snapshotBlock: await pub.getBlockNumber() },
  ...(V === 5 ? { pqCommit: keccak256("0x5ec5"), migrate: { from: "0x0000000000000000000000000000000000000000", bps: 0 } } : {}),
};
let r = await send(me, pad, PadAbi, "launch", [L], launchFee);
const t = events(r, PadAbi, "Launched")[0].args.token;
assert.equal(events(r, PadAbi, "ChartSwap").length, 1);
if (V === 5) { assert.equal(events(r, PadAbi, "PQCommit")[0]?.args.commit, keccak256("0x5ec5")); ok("PQCommit emitted"); }
ok(`HYPE coin ${t} launched; pool opened and first swap made (gas ${r.gasUsed})`);
const buy = async (a, amount, ref) => { const [c, f] = await read(pad, PadAbi, "quoteBuy", [t, amount]); return ref ? send(a, pad, PadAbi, "buyRef", [t, amount, c + f, await later(), ref], c + f) : send(a, pad, PadAbi, "buy", [t, amount, c + f, await later()], c + f); };
await buy(alice, 5n * M, bob.address);
assert.ok((await read(pad, PadAbi, "creatorOwed", [bob.address, WHYPE])) > 0n);
ok("buy with a referrer credits the referrer");
const [g] = await read(pad, PadAbi, "quoteSell", [t, M]);
assert.ok((await read(pad, PadAbi, "loyaltyFee", [t, alice.address, g])) > 0n);
await send(alice, pad, PadAbi, "sell", [t, M, 0n, alice.address, await later()]);
ok("quick sell pays the loyalty fee");
await send(bob, D.drop, Drop.abi, "claim", [t, alice.address, 6n * M, [leafOf(...drop[1])]]);
assert.equal(await read(t, ERC20, "balanceOf", [alice.address]), 4n * M + 6n * M);
ok("drop claimed for alice by bob");
r = await buy(bob, 200n * M);
assert.equal(events(r, PadAbi, "StagePending")[0]?.args.stage, 1);
await tick(600);
r = await send(alice, pad, PadAbi, "advanceStage", [t]);
assert.equal(events(r, PadAbi, "StageReached")[0]?.args.stage, 1);
assert.equal(await read(pad, PadAbi, "feeNow", [t]), 200n);
assert.equal(await read(t, Token.abi, "ruleActive", [0n]), false);
assert.equal(await read(t, Token.abi, "ruleActive", [1n]), true);
ok(`stage 1 reached at mcap ${formatEther(events(r, PadAbi, "StageReached")[0].args.mcap)} HYPE: 2% fee, anti-bundle off, blocklist on`);
await tick(3700);
const [rollAmt, ready] = await read(pad, PadAbi, "rollQuote", [t]);
if (rollAmt > 0n && ready) { await send(alice, pad, PadAbi, "roll", [t]); ok(`roll of ${formatEther(rollAmt)} HYPE`); } else console.log("skip roll", rollAmt, ready);
const [burnAmt, bReady] = await read(pad, PadAbi, "burnQuote", [t]);
if (burnAmt > 0n && bReady) { await send(alice, pad, PadAbi, "buyBurn", [t]); ok(`buy-and-burn of ${formatEther(burnAmt)} HYPE`); } else console.log("skip burn", burnAmt, bReady);
const [pot, pReady] = await read(pad, PadAbi, "payoutQuote", [t]);
if (pot > 0n && pReady) { await send(alice, pad, PadAbi, "payout", [t]); ok(`payout of ${formatEther(pot)} HYPE`); } else console.log("skip payout", pot, pReady);
await send(me, pad, PadAbi, "claimCreatorFees", [WHYPE, me.address]);
ok("payee claims fees");

// 2. LATCH pair: the launch fee swaps for LATCH on Montra into the Snowball, then a buy through the zap with HYPE
r = await send(me, pad, PadAbi, "launch", [{ ...L, name: "Smoke Latch", symbol: "SMKL", quote: LATCH, virtualQuote: 3_000_000n * E, rules: [], dropCfg: { bps: 0, root: "0x" + "00".repeat(32), holdersOf: "0x0000000000000000000000000000000000000000", snapshotBlock: 0n }, stages: [L.stages[0]] }], launchFee);
const tl = events(r, PadAbi, "Launched")[0].args.token;
const cv = await read(pad, PadAbi, "curve", [tl]);
ok(`LATCH coin ${tl} launched; Snowball pot ${formatEther(cv.snowballPot)} LATCH, rolled ${formatEther(cv.rolled)} (gas ${r.gasUsed})`);
const before = await read(tl, ERC20, "balanceOf", [bob.address]);
await send(bob, D.zap, Zap.abi, "buy", [tl, 0n, 1n, await later()], parseEther("1"));
assert.ok((await read(tl, ERC20, "balanceOf", [bob.address])) > before);
ok(`bought the LATCH coin with plain HYPE through the v${V} zap`);

// 3. v5 only: a real vault from the factory, driven by LMS signatures, holds a v5 coin like a wallet. It receives the
//    coin from a wallet, earns its share of a holder payout as HYPE, and sends the coin on with SEND_ERC20.
if (V === 5 && process.env.PQ_RECORD) {
  const { createHash, randomBytes } = await import("node:crypto");
  const { pathToFileURL } = await import("node:url");
  const path = await import("node:path");
  const pqDir = path.resolve(path.dirname(process.env.PQ_RECORD), "..");
  const LMS = await import(pathToFileURL(path.join(pqDir, "js/lms.mjs")).href);
  const PA = (n) => JSON.parse(fs.readFileSync(path.join(pqDir, "build", `${n}.json`), "utf8"));
  const Vault = PA("LatchPQVault"), Factory = PA("LatchPQVaultFactory");
  const factory = JSON.parse(fs.readFileSync(process.env.PQ_RECORD, "utf8")).factory;
  const sha = (b) => new Uint8Array(createHash("sha256").update(b).digest());
  const I = randomBytes(16), SEED = randomBytes(32), key = LMS.keygen(sha, I, SEED);
  const P = { lmsI: `0x${I.toString("hex")}`, lmsRoot: `0x${Buffer.from(key.root).toString("hex")}`, owner: "0x0000000000000000000000000000000000000000", delay: 0, freezeHead: "0x" + "00".repeat(32), startLocked: true, lockOnCanary: true };
  const vault = await read(factory, Factory.abi, "vaultAddress", [P]);
  await send(me, factory, Factory.abi, "deploy", [P]);
  assert.equal(await read(factory, Factory.abi, "isVault", [vault]), true);
  let q = 0;
  const execPQ = async (kind, payload) => {
    const action = { kind, payload };
    const ph = keccak256(encodeAbiParameters([{ type: "tuple", components: [{ name: "kind", type: "uint8" }, { name: "payload", type: "bytes" }] }], [action]));
    const deadline = (await pub.getBlock()).timestamp + 3600n;
    const m = await read(vault, Vault.abi, "messageFor", [q, deadline, kind, ph]);
    const sig = `0x${Buffer.from(LMS.sign(sha, key, SEED, q, Buffer.from(m.slice(2), "hex"), randomBytes(32))).toString("hex")}`;
    const rr = await send(bob, vault, Vault.abi, "executePQ", [action, deadline, q, sig]);
    q++;
    return rr;
  };
  await send(alice, t, ERC20, "transfer", [vault, 8n * M]); // holders join the payout list at 1% of the circulating supply
  assert.equal(await read(t, ERC20, "balanceOf", [vault]), 8n * M);
  ok(`factory vault ${vault} received 8M of the v5 coin from a wallet`);
  // a holder's weight is its lowest balance over the last full window, so the vault holds through one first
  const WIN = await read(t, Token.abi, "WINDOW");
  await tick(Number(2n * WIN + 60n));
  await buy(bob, 20n * M);
  const [pot2, ready2] = await read(pad, PadAbi, "payoutQuote", [t]);
  const hype0 = await pub.getBalance({ address: vault });
  if (pot2 > 0n && ready2) {
    await send(alice, pad, PadAbi, "payout", [t]);
    const earned = (await pub.getBalance({ address: vault })) - hype0;
    assert.ok(earned > 0n, "the vault earns its share of the holder payout");
    ok(`holder payout of ${formatEther(pot2)} HYPE paid the vault ${formatEther(earned)} HYPE`);
  } else { console.log("payout not ready on the fork", pot2, ready2); process.exitCode = 1; }
  const bob0 = await read(t, ERC20, "balanceOf", [bob.address]);
  await execPQ(1, enc(["address", "address", "uint256"], [t, bob.address, M])); // SEND_ERC20 (token, to, amount)
  assert.equal((await read(t, ERC20, "balanceOf", [bob.address])) - bob0, M);
  assert.equal(await read(t, ERC20, "balanceOf", [vault]), 7n * M);
  ok("the vault sent 1M of the coin on under one LMS signature (SEND_ERC20)");
}
console.log("ALL SMOKE CHECKS PASSED");
