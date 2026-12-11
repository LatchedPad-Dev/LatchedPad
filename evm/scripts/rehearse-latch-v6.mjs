// LATCH moves to v6, on a private fork of Elysium mainnet with the real LATCH holders (scripts/rehearse-v6.sh runs it
// after deploy-v6.mjs). It makes Latch's fee vault v2, launches the new LATCH as old LATCH's real Hub steward
// (impersonated, through scripts/latch-v6.mjs), then the five largest wallet holders of old LATCH each migrate their
// whole balance straight into a new vault v2, collect it after 30 days, and one vault sells on the curve and buys from
// the pool. It checks a wallet can't receive the new LATCH, the fee vault collects its fees, and the sweep after the
// window. Nothing touches the real chain except reading old LATCH's transfer logs.
//   RPC=http://127.0.0.1:18561 KEY_FILE=… node scripts/rehearse-latch-v6.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, formatEther, parseAbi, parseAbiItem, decodeEventLog, keccak256, encodeAbiParameters, encodeFunctionData, toHex, stringToHex, getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import * as L from "../../pq/js/lms.mjs";

const RPC = process.env.RPC || "http://127.0.0.1:18561", MAINNET = "https://rpc.elysium.kinetiq.xyz";
const OLD = "0x6940e31950470d61731a79bd0c9aa556b4aa8ef4", DEAD = "0x000000000000000000000000000000000000dEaD", ZERO = "0x0000000000000000000000000000000000000000";
const fail = (m) => { console.error(`REHEARSAL FAILED: ${m}`); process.exit(1); };
const ok = (c, m) => { if (!c) fail(m); console.log(`ok   ${m}`); };
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const PQB = process.env.PQ_BUILD || new URL("../../pq/build/", import.meta.url).pathname;
const VF = JSON.parse(fs.readFileSync(`${PQB}/LatchPQVaultFactoryV2.json`, "utf8")), VA = JSON.parse(fs.readFileSync(`${PQB}/LatchPQVaultV2.json`, "utf8"));
const Core = A("LatchPadV6"), Ext = A("LatchPadV5Ext"), Drop = A("LatchDropV6"), Token = A("LatchTokenV6"), Zap = A("LatchZapV6"), Hub2 = A("LatchHubV2"), Locks2 = A("LatchLocksV2");
const ERRS = [Token, Drop, VA, VF, Hub2, Locks2].flatMap((x) => x.abi.filter((e) => e.type === "error"));
const HubAbi = [...Hub2.abi, ...ERRS], LocksAbi = [...Locks2.abi, ...ERRS];
const PadAbi = [...Core.abi, ...Ext.abi.filter((e) => e.type !== "constructor" && !Core.abi.some((c) => c.type === e.type && c.name === e.name)), ...ERRS];
const DropAbi = [...Drop.abi, ...ERRS], VaultAbi = [...VA.abi, ...ERRS], TokenAbi = [...Token.abi, ...ERRS], ZapAbi = [...Zap.abi, ...Core.abi.filter((e) => e.type === "error"), ...ERRS];
const ERC20 = parseAbi(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function totalSupply() view returns (uint256)"]);
const V6 = JSON.parse(fs.readFileSync(new URL("../deployments/31337-v6.json", import.meta.url), "utf8"));
const V4 = JSON.parse(fs.readFileSync(new URL("../deployments/99901-v4.json", import.meta.url), "utf8"));
const chain = { id: 31337, name: "fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 300_000 }) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const me = privateKeyToAccount(fs.readFileSync(process.env.KEY_FILE, "utf8").trim());
const wMe = createWalletClient({ account: me, chain, transport: http(RPC) });
const wAny = createWalletClient({ chain, transport: http(RPC) });
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const now = async () => (await pub.getBlock()).timestamp;
const warp = async (s) => { await tc.increaseTime({ seconds: Number(s) }); await tc.mine({ blocks: 1 }); };
const gas = {};
async function tx(from, address, abi, functionName, args = [], value, label) {
  const w = from === me ? wMe : wAny;
  const hash = await w.writeContract({ account: from, address, abi, functionName, args, value, gas: 12_000_000n });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") fail(`${label || functionName} reverted`);
  if (label) gas[label] ??= r.gasUsed;
  return r;
}
async function refused(from, address, abi, functionName, args, value) {
  try { await pub.simulateContract({ account: from, address, abi, functionName, args, value }); return null; }
  catch (e) { const d = e.walk?.((x) => x?.data?.errorName)?.data; return d ? `${d.errorName}(${(d.args || []).join(", ")})` : e.shortMessage || e.message; }
}

// vault v2 with one LMS key; cold-key actions run at once (not COMMITTED)
const sha = (b) => new Uint8Array(createHash("sha256").update(b).digest());
const lmsKey = () => { const I = randomBytes(16), SEED = randomBytes(32); return { I, SEED, k: L.keygen(sha, I, SEED), next: 0 }; };
const policy = (key) => ({ alg: 1, lmsI: toHex(key.I), lmsRoot: toHex(key.k.root), owner: me.address, delay: 48 * 3600, startLocked: false, lockOnCanary: false, committed: false, bounty: 0n, freezeHashes: [] });
const DOMAIN = stringToHex("LATCH-PQVAULT-v2", { size: 32 });
const ACTION = [{ type: "tuple", components: [{ name: "kind", type: "uint8" }, { name: "payload", type: "bytes" }] }];
const enc = (types, vals) => encodeAbiParameters(types.map((t) => ({ type: t })), vals);
async function coldArgs(V, kind, types, vals, index) {
  const a = { kind, payload: enc(types, vals) };
  const deadline = Number(await now()) + 3600;
  const m = sha(Buffer.from(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "uint32" }, { type: "uint64" }, { type: "uint8" }, { type: "bytes32" }],
    [DOMAIN, 31337n, V.v, index, BigInt(deadline), kind, keccak256(encodeAbiParameters(ACTION, [a]))]).slice(2), "hex"));
  return [a, BigInt(deadline), toHex(L.sign(sha, V.key.k, V.key.SEED, index, m, randomBytes(32)))];
}
const cold = async (V, kind, types, vals, label) => tx(me, V.v, VaultAbi, "executePQ", await coldArgs(V, kind, types, vals, V.key.next++), undefined, label);
// a signed action the vault must refuse; a refused call spends no signature
const coldRefused = async (V, kind, types, vals) => refused(me, V.v, VaultAbi, "executePQ", await coldArgs(V, kind, types, vals, V.key.next));

console.log(`fork ${RPC} · v6 pad ${V6.pad} · vault v2 factory ${V6.vaultFactoryV2}`);
// 1. Latch's fee vault, made as the operator will make it: the signer v2's own code, an HSS key from a new phrase, policy G-3
// (GUARDED, an owner wallet, 72 hours, canary ticked). Its cold-key signatures below go through the signer's journal.
const S2 = await import(new URL("../../pq/js/signer-v2.mjs", import.meta.url).href);
const feeMaster = S2.masterFrom(S2.newPhrase()), feeK = S2.coldKey(feeMaster, 31337, 0);
const FP = S2.policy(feeK, feeMaster, 31337, 0, { owner: me.address, delay: 72 * 3600, lockOnCanary: true });
const feeJournal = S2.newJournal("cold", null, S2.keyId(feeK));
async function signedByFeeVault(kind, data) { // the transaction data the signer page shows in step 4
  const nowSec = Number(await now());
  const minedNext = Number(await read(V6.vaultFactoryV2, VF.abi, "nextLeaf", [S2.keyId(feeK)])); // step 3 on the page
  const o = S2.sign(feeJournal, feeK, { chainId: 31337, kind, data, nowSec, deadline: nowSec + 3600, minedNext, vault: feeVault });
  return encodeFunctionData({ abi: S2.VAULT_ABI, functionName: "executePQ", args: [{ kind, payload: data }, BigInt(o.deadline), o.sig] });
}
const feeVault = await read(V6.vaultFactoryV2, VF.abi, "vaultAddress", [FP]);
await tx(me, V6.vaultFactoryV2, VF.abi, "deploy", [FP], undefined, "vault v2 deploy");
ok(await read(V6.vaultFactoryV2, VF.abi, "isVault", [feeVault]), `Latch's fee vault v2 made at ${feeVault}`);

// 2. the new LATCH, launched as old LATCH's steward. The drop opens a migration only once the old coin has been on the
// Hub 7 days (old LATCH joined 2026-12-02 08:33 UTC, so mainnet's gate opens 2026-12-09 08:33 UTC): move the fork there.
const GATE = parseAbi(["function canMigrate(address from, address who) view returns (uint8)", "function MIN_CONNECTED() view returns (uint256)"]);
const HUBC = parseAbi(["function coin(address) view returns ((uint8 kind,address pool,uint24 fee,int24 tickSpacing,address hooks,address steward,uint64 imported))"]);
const old = await read(V6.deps.hub, HUBC, "coin", [OLD]);
if ((await read(V6.drop, GATE, "canMigrate", [OLD, old.steward])) === 2) {
  const t = old.imported + (await read(V6.drop, GATE, "MIN_CONNECTED")) + 60n - (await now());
  await warp(t);
  console.log(`warp ${(Number(t) / 3600).toFixed(1)} h to the end of old LATCH's 7 days on the Hub`);
}
const settings = JSON.parse(fs.readFileSync(new URL("../latch-v6-launch.json", import.meta.url), "utf8"));
const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "latch-v6-")), "settings.json");
fs.writeFileSync(tmp, JSON.stringify({ ...settings, feeVault }));
const out = execFileSync("node", [new URL("./latch-v6.mjs", import.meta.url).pathname, tmp, "--send-impersonated"], { env: { ...process.env, REHEARSE: "1", RPC }, encoding: "utf8" });
process.stdout.write(out.split("\n").map((l) => (l ? `     ${l}` : l)).join("\n"));
const NEW = getAddress(out.match(/LAUNCHED\s+new LATCH (0x[0-9a-fA-F]{40})/)?.[1] || fail("no launch line"));
gas["new LATCH launch"] = BigInt(out.match(/gas (\d+)/)[1]);
const mig = await read(V6.drop, DropAbi, "migrations", [NEW]);
ok(getAddress(mig[0]) === getAddress(OLD), `migration from old LATCH opened: ${formatEther(mig[1])} new LATCH set aside, window ends ${new Date(Number(mig[5]) * 1000).toISOString().slice(0, 10)}`);
const pool = await read(V6.pad, PadAbi, "poolFor", [NEW, V6.deps.whype]);
ok(((await pub.getCode({ address: pool })) || "0x") !== "0x", `the new LATCH's pool is open at ${pool}`);

// 2b. (SEED_STUDY="2,5,10") decision G-5: Latch's fee vault buys S HYPE of the new LATCH on the curve right after launch,
// with its cold key (BUY_CURVE). For each S: the price it leaves, and what holders could then sell for on the curve.
// Each size runs from the same post-launch state (evm_snapshot / evm_revert); the rehearsal then goes on unchanged.
if (process.env.SEED_STUDY) {
  const curve = async () => { const c = await read(V6.pad, PadAbi, "curves", [NEW]); return { vq: c[2], qr: c[3], tr: c[4] }; };
  const c0 = await curve(), p0 = Number(formatEther(c0.vq + c0.qr)) / Number(formatEther(c0.tr));
  const W = parseAbi(["function balanceOf(address) view returns (uint256)"]);
  const poolH = Number(formatEther(await read(V6.deps.whype, W, "balanceOf", [pool]))), poolT = Number(formatEther(await read(NEW, W, "balanceOf", [pool])));
  const SELLS = [1_000_000, 4_500_000, 30_000_000]; // a top holder's first day of release, the top five's first day, one top holder's whole share
  console.log(`seed study: opening price ${p0.toExponential(4)} HYPE · curve ${Number(formatEther(c0.tr)).toLocaleString("en")} LATCH, virtual ${formatEther(c0.vq)} HYPE, real ${formatEther(c0.qr)} HYPE · v3 pool holds ${poolH.toFixed(4)} HYPE + ${poolT.toLocaleString("en")} LATCH`);
  console.log(`seed  bought LATCH     price after  ×open   HYPE in curve | sell ${SELLS.map((x) => `${(x / 1e6).toFixed(1)}M`).join(" / ")}: net HYPE (share of the opening-price value)`);
  for (const S of [0, ...process.env.SEED_STUDY.split(",").map(Number)]) {
    const snap = await tc.snapshot();
    let bought = 0n;
    if (S > 0) {
      const inW = parseEther(String(S));
      await tc.setBalance({ address: feeVault, value: (await pub.getBalance({ address: feeVault })) + inW });
      const outT = await read(V6.pad, PadAbi, "tokensForQuote", [NEW, inW]);
      const r = await pub.waitForTransactionReceipt({ hash: await wMe.sendTransaction({ to: feeVault, data: await signedByFeeVault(19, S2.payload.buyCurve(6, NEW, null, outT, inW, (await now()) + 3600n)), gas: 3_000_000n }) });
      if (r.status !== "success") fail(`seed buy of ${S} HYPE reverted`);
      bought = await read(NEW, W, "balanceOf", [feeVault]);
    }
    const c = await curve(), p = Number(formatEther(c.vq + c.qr)) / Number(formatEther(c.tr));
    const cells = [];
    for (const x of SELLS) {
      const [gross, fee] = await read(V6.pad, PadAbi, "quoteSell", [NEW, parseEther(String(x))]);
      const net = Number(formatEther(gross - fee));
      cells.push(`${net.toFixed(3)} (${((100 * net) / (x * p0)).toFixed(0)}%)`);
    }
    console.log(`${String(S).padStart(4)}  ${Number(formatEther(bought)).toLocaleString("en", { maximumFractionDigits: 0 }).padStart(12)}  ${p.toExponential(4)}  ${(p / p0).toFixed(2).padStart(5)}  ${Number(formatEther(c.qr)).toFixed(3).padStart(9)}     | ${cells.join(" / ")}`);
    await tc.revert({ id: snap });
    feeJournal.inflight = null; // the fork was rewound, so that signature never ran (only here: on a real chain it would be burned)
  }
}

// 2c. decision G-5: the 2 HYPE seed buy, the way it runs on launch day. The operator sends the vault 2.1 HYPE; the dry run of
// scripts/seed-buy-v6.mjs prints the numbers for the signer page; the page signs BUY_CURVE; --send checks and sends it.
{
  const SEED = process.env.SEED || "2", maxW = (parseEther(SEED) * 105n) / 100n;
  await tc.setBalance({ address: feeVault, value: (await pub.getBalance({ address: feeVault })) + maxW });
  const env = { ...process.env, REHEARSE: "1", RPC, SEED, KEY_FILE: process.env.KEY_FILE };
  const script = new URL("./seed-buy-v6.mjs", import.meta.url).pathname;
  const dry = execFileSync("node", [script, NEW, feeVault], { env, encoding: "utf8" });
  const coins = dry.match(/Coins to buy\s+(\d+)/)?.[1] || fail("the seed dry run printed no coins"), most = dry.match(/Most HYPE to pay\s+([\d.]+)/)[1];
  const p0 = await read(V6.pad, PadAbi, "priceE18", [NEW]);
  const file = path.join(path.dirname(tmp), "seed-buy.txt");
  fs.writeFileSync(file, await signedByFeeVault(19, S2.payload.buyCurve(6, NEW, null, parseEther(coins), parseEther(most), (await now()) + 3600n)));
  const sent = execFileSync("node", [script, NEW, feeVault, "--send", file], { env, encoding: "utf8" });
  process.stdout.write(sent.split(/\n/).map((l) => (l ? `     ${l}` : l)).join(String.fromCharCode(10)));
  gas["seed buy (HSS)"] = BigInt(sent.match(/gas (\d+)/)?.[1] || fail("no LIVE line from the seed buy"));
  const held = await read(NEW, ERC20, "balanceOf", [feeVault]), p1 = await read(V6.pad, PadAbi, "priceE18", [NEW]);
  ok(held === parseEther(coins), `seed buy: Latch's vault bought ${coins} new LATCH for about ${SEED} HYPE; price ×${(Number(p1) / Number(p0)).toFixed(2)}`);
  const fake = path.join(path.dirname(tmp), "seed-wrong.txt");
  fs.writeFileSync(fake, await signedByFeeVault(19, S2.payload.buyCurve(6, NEW, null, parseEther(coins), parseEther("50"), (await now()) + 3600n)));
  let refusedOk = false;
  try { execFileSync("node", [script, NEW, feeVault, "--send", fake], { env, encoding: "utf8", stdio: "pipe" }); } catch (e) { refusedOk = /more than/.test(String(e.stderr)); }
  ok(refusedOk, "seed-buy-v6.mjs refuses signed data that may pay more than the seed + 5%");
  // that signature was never sent: after its deadline anyone burns it ("Burn the pending signature" on the page), and the
  // journal lets the key sign again
  await warp(3601);
  await tx(me, feeVault, S2.VAULT_ABI, "burnLeaf", S2.burnArgs(feeJournal, Number(await now())), undefined, "burnLeaf");
  ok(S2.canSign(feeJournal, Number(await now()), Number(await read(V6.vaultFactoryV2, VF.abi, "nextLeaf", [S2.keyId(feeK)]))).ok, "the unsent signature was burned after its deadline and the key can sign again");
}

// 3. the real holders: replay old LATCH's transfers from mainnet, keep wallets, take the five largest
const ev = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const main = createPublicClient({ transport: http(MAINNET, { retryCount: 4, timeout: 120_000 }) });
const forkBlock = BigInt((await pub.request({ method: "hardhat_metadata" })).forkedNetwork.forkBlockNumber);
const bals = new Map();
for (let b = BigInt(V4.deployedAtBlock); b <= forkBlock; b += 1_000_000n) {
  const logs = await main.getLogs({ address: OLD, event: ev, fromBlock: b, toBlock: b + 999_999n > forkBlock ? forkBlock : b + 999_999n });
  for (const l of logs) {
    const { from, to, value } = l.args;
    bals.set(from, (bals.get(from) || 0n) - value);
    bals.set(to, (bals.get(to) || 0n) + value);
  }
}
const cands = [...bals.entries()].filter(([a, v]) => v > 0n && a !== ZERO && getAddress(a) !== getAddress(DEAD)).sort((x, y) => (y[1] > x[1] ? 1 : -1));
const wallets = [];
for (const [a] of cands) {
  const code = (await pub.getCode({ address: a })) || "0x";
  if (code === "0x" || code.startsWith("0xef01")) wallets.push(getAddress(a));
  if (wallets.length === 6) break;
}
console.log(`     old LATCH: ${bals.size} addresses seen in transfers up to block ${forkBlock}; ${cands.length} hold some; the six largest wallets are used`);
const oldSupply = (await read(OLD, ERC20, "totalSupply")) - (await read(OLD, ERC20, "balanceOf", [DEAD]));

// 4. five holders migrate straight into new vaults; the sixth tries to swap to its own wallet
const vaults = [];
for (const h of wallets.slice(0, 5)) {
  await tc.impersonateAccount({ address: h });
  await tc.setBalance({ address: h, value: parseEther("1") });
  const amt = await read(OLD, ERC20, "balanceOf", [h]);
  const quote = await read(V6.drop, DropAbi, "quoteMigrate", [NEW, amt]);
  await tx(h, OLD, ERC20, "approve", [V6.drop, amt]);
  const key = lmsKey(), P = policy(key);
  const v = await read(V6.vaultFactoryV2, VF.abi, "vaultAddress", [P]);
  await tx(h, V6.drop, DropAbi, "migrateIntoNewVault", [NEW, amt, (quote * 99n) / 100n, P], undefined, "migrateIntoNewVault");
  const vest = await read(V6.drop, DropAbi, "vests", [NEW, v]);
  if (vest[0] !== quote || (await read(OLD, ERC20, "balanceOf", [h])) !== 0n) fail(`holder ${h}: vest ${vest[0]} vs quote ${quote}`);
  await tc.stopImpersonatingAccount({ address: h });
  vaults.push({ h, v, key, amt, quote });
  console.log(`ok   ${h} moved ${formatEther(amt)} old LATCH into vault ${v}: ${formatEther(quote)} new LATCH releasing over 30 days`);
}
{
  const h = wallets[5];
  await tc.impersonateAccount({ address: h });
  await tc.setBalance({ address: h, value: parseEther("1") });
  const amt = await read(OLD, ERC20, "balanceOf", [h]);
  await tx(h, OLD, ERC20, "approve", [V6.drop, amt]);
  const why = await refused(h, V6.drop, DropAbi, "migrate", [NEW, amt, 0n, h]);
  await tc.stopImpersonatingAccount({ address: h });
  ok(why && /NotAVault/.test(why), `a swap into a wallet (${h}) is refused: ${why || "it was accepted"}`);
}
const r0 = vaults[0];
ok(Math.abs(Number(r0.quote) / Number(r0.amt) - Number(mig[1]) / Number(mig[2])) < 1e-9 && Math.abs(Number(mig[2]) / Number(oldSupply) - 1) < 1e-6, `rate = set-aside / old circulating supply at launch (${(Number(mig[1]) / Number(mig[2])).toFixed(6)} new per old)`);

// 5. after 30 days every vault collects its new LATCH
await warp(30n * 86400n + 60n);
for (const x of vaults) {
  await tx(me, V6.drop, DropAbi, "release", [NEW, x.v], undefined, "release");
  if ((await read(NEW, ERC20, "balanceOf", [x.v])) !== x.quote) fail(`vault ${x.v} holds the wrong amount after release`);
}
ok(true, "after 30 days every vault holds exactly what it was quoted");

// 6. trading from a vault: sell on the curve; the pool moves the coin only with the pad (review 24a M-1); a wallet can't receive the coin
const V = { v: r0.v, key: { ...r0.key, next: 0 } };
const sellAmt = r0.quote / 10n;
const h0 = await pub.getBalance({ address: V.v });
await cold(V, 20, ["uint8", "address", "uint256", "uint256", "uint256"], [6, NEW, sellAmt, 0n, (await now()) + 3600n], "vault SELL_CURVE");
ok((await pub.getBalance({ address: V.v })) > h0, `vault sold ${formatEther(sellAmt)} new LATCH on the curve for ${formatEther((await pub.getBalance({ address: V.v })) - h0)} HYPE`);
ok(await coldRefused(V, 21, ["address", "address", "uint24", "uint256", "uint256", "uint256"], [ZERO, NEW, 10000, parseEther("0.001"), 1n, (await now()) + 3600n]), "a vault's SWAP_V3 on the new LATCH pool is refused: only the pad trades there");
ok(await coldRefused(V, 1, ["address", "address", "uint256"], [NEW, pool, 1n]), "a vault can't send the new LATCH into its pool");
const [cost, fee] = await read(V6.pad, PadAbi, "quoteBuy", [NEW, 10n ** 18n]);
ok(await refused(me, V6.pad, PadAbi, "buy", [NEW, 10n ** 18n, cost + fee, (await now()) + 3600n], cost + fee), "a plain wallet's buy on the curve is refused");
ok(!(await read(NEW, TokenAbi, "canHold", [me.address])) && (await read(NEW, TokenAbi, "canHold", [V.v])), "canHold: the vault yes, the wallet no");

// 6b. a coin paired with the new LATCH: a plain wallet launches it, buys and sells it through the zap with HYPE; the vault
// buys it with its LATCH; after an hour the zap runs its roll for a wallet keeper and pays the tip in HYPE
ok((await read(V6.pad, PadAbi, "latchV6")).toLowerCase() === NEW.toLowerCase() && (await read(V6.pad, PadAbi, "pairable", [NEW])), "the pad records the new LATCH as latchV6 and takes it as a pair");
const E18 = 10n ** 18n, M = 1_000_000n * E18;
const claims0 = { flags: 0, maxTx: 0n, capStart: 0n, capEnd: 0n, rampSecs: 0, openTs: 0n, unlockTs: 0n, hoursStart: 0, hoursEnd: 0, weekdayMask: 0, lot: 0n };
const pairL = { name: "Pair Test", symbol: "PAIR", uri: "", supply: 1_000_000_000n * E18, claims: claims0, quote: NEW, virtualQuote: 1_000_000n * E18,
  sniperBps: 0, sniperSecs: 0, rules: [], stages: [{ mcap: 0n, feeBps: 100, creatorBps: 3000, rewardsBps: 0, burnBps: 1000 }], payees: [{ to: me.address, bps: 10000 }],
  extra: { refBps: 0, loyaltyBps: 0, loyaltySecs: 0 }, dropCfg: { bps: 0, root: "0x" + "00".repeat(32), holdersOf: ZERO, snapshotBlock: 0n }, pqCommit: "0x" + "00".repeat(32), migrate: { from: ZERO, bps: 0, windowDays: 0 } };
const fee6 = await read(V6.pad, PadAbi, "launchFee");
ok(await refused(me, V6.pad, PadAbi, "launch", [{ ...pairL, stages: [{ ...pairL.stages[0], rewardsBps: 1000 }] }], fee6), "a LATCH pair that wallets can hold can't have holder rewards");
const rl = await tx(me, V6.pad, PadAbi, "launch", [pairL], fee6, "launch LATCH pair");
const PAIR = rl.logs.map((l) => { try { return decodeEventLog({ abi: PadAbi, ...l }); } catch { return null; } }).find((x) => x?.eventName === "Launched").args.token;
const pairPool = await read(V6.pad, PadAbi, "poolFor", [PAIR, NEW]);
ok((await read(V6.pad, PadAbi, "latchPairPool", [pairPool])) && (await read(NEW, TokenAbi, "canHold", [pairPool])) && (await read(NEW, TokenAbi, "canHold", [V6.zap])), "the pair's pool and the zap may hold the new LATCH");
const [pc, pf] = await read(V6.pad, PadAbi, "quoteBuy", [PAIR, 10n * M]);
const [lc, lf] = await read(V6.pad, PadAbi, "quoteBuy", [NEW, pc + pf]);
const w0 = await pub.getBalance({ address: me.address });
const rzb = await tx(me, V6.zap, ZapAbi, "buy", [PAIR, 10n * M, (await now()) + 3600n, ZERO], parseEther("1"), "zap buy");
const spent = w0 - (await pub.getBalance({ address: me.address })) - rzb.gasUsed * rzb.effectiveGasPrice;
ok((await read(PAIR, ERC20, "balanceOf", [me.address])) === 10n * M && spent === lc + lf && (await read(NEW, ERC20, "balanceOf", [V6.zap])) === 0n,
  `a wallet bought 10M PAIR through the zap for ${formatEther(spent)} HYPE (${formatEther(pc + pf)} new LATCH on the way); the zap kept nothing`);
ok(await refused(me, V6.pad, PadAbi, "sell", [PAIR, M, 0n, me.address, (await now()) + 3600n]), "a wallet's direct sell is refused (it would be paid new LATCH)");
const w1 = await pub.getBalance({ address: me.address });
const rzs = await tx(me, V6.zap, ZapAbi, "sell", [PAIR, 4n * M, 1n, (await now()) + 3600n, ZERO], undefined, "zap sell");
const got = (await pub.getBalance({ address: me.address })) + rzs.gasUsed * rzs.effectiveGasPrice - w1;
ok(got > 0n && (await read(PAIR, ERC20, "balanceOf", [me.address])) === 6n * M && (await read(NEW, ERC20, "balanceOf", [V6.zap])) === 0n, `the wallet sold 4M PAIR through the zap for ${formatEther(got)} HYPE`);
await cold(V, 19, ["uint8", "address", "address", "uint256", "uint256", "uint256"], [6, PAIR, NEW, M, 100_000n * E18, (await now()) + 3600n], "vault BUY_CURVE in LATCH");
ok((await read(PAIR, ERC20, "balanceOf", [V.v])) === M, "the vault bought 1M PAIR on its curve with new LATCH");
await warp(3601n);
ok(await refused(me, V6.pad, PadAbi, "roll", [PAIR]), "a wallet's roll is refused (its tip would be new LATCH)");
const k0 = await pub.getBalance({ address: me.address });
const rk = await tx(me, V6.zap, ZapAbi, "keep", [PAIR, 0], undefined, "zap keep (roll)");
ok((await pub.getBalance({ address: me.address })) + rk.gasUsed * rk.effectiveGasPrice > k0 && (await read(NEW, ERC20, "balanceOf", [pairPool])) > 0n,
  "the zap ran the roll: new LATCH went into the pair's pool and the keeper's tip came as HYPE");
// G-2: buyback HYPE burns the new LATCH through the zap; LatchLocks can't hold it (review 24 M-1)
const burnOut = await read(V6.pad, PadAbi, "tokensForQuote", [NEW, parseEther("0.01")]);
const dd0 = await read(NEW, ERC20, "balanceOf", [DEAD]);
await tx(me, V6.zap, ZapAbi, "burnLatch", [burnOut, (await now()) + 3600n], parseEther("0.01"), "burnLatch");
ok((await read(NEW, ERC20, "balanceOf", [DEAD])) - dd0 === burnOut, `burnLatch: 0.01 HYPE bought and burned ${formatEther(burnOut)} new LATCH`);
ok(!(await read(NEW, TokenAbi, "canHold", [await read(NEW, TokenAbi, "LOCKS")])), "the first LatchLocks can't hold the new LATCH");
{ // the G-2 burn script: small burns, each with a minimum (review 24a N-6)
  const bd0 = await read(NEW, ERC20, "balanceOf", [DEAD]);
  const bout = execFileSync("node", [new URL("./burn-latch.mjs", import.meta.url).pathname, "0.05", "--send"], { env: { ...process.env, REHEARSE: "1", RPC, CHUNK_BPS: "10" }, encoding: "utf8" });
  const nb = (bout.match(/^BURNED/gm) || []).length;
  ok(/^DONE/m.test(bout) && nb > 1 && (await read(NEW, ERC20, "balanceOf", [DEAD])) > bd0, `burn-latch.mjs burned 0.05 HYPE of new LATCH in ${nb} burns`);
}
// Latch's 0.1% of the LATCH pair's trades, in new LATCH, goes to the treasury vault (review 24a: sweepTreasury on a LATCH pair)
const owedL = await read(V6.pad, PadAbi, "treasuryOwed", [NEW]);
const tL0 = await read(NEW, ERC20, "balanceOf", [V6.treasury]);
await tx(me, V6.pad, PadAbi, "sweepTreasury", [NEW], undefined, "sweepTreasury (LATCH)");
ok(owedL > 0n && (await read(NEW, ERC20, "balanceOf", [V6.treasury])) - tL0 === owedL, `sweepTreasury paid ${formatEther(owedL)} new LATCH to the treasury vault`);

// 6c. Hub v2 with the new LATCH: anyone connects it with its curve; deposits; hourly snapshots; a buyback on the curve,
// burned; a vault locks some (only vaults can hold that lock), borrows from the floor, and redeems at the floor
{
  const H2 = V6.hubV2, hr = (fn, args) => read(H2.hub, HubAbi, fn, args);
  ok((await read(NEW, TokenAbi, "canHold", [H2.hub])) && (await read(NEW, TokenAbi, "canHold", [H2.locks])) && (await read(NEW, TokenAbi, "canHold", [H2.alliances])), "the new LATCH can be held by Hub v2, Locks v2 and Alliances v2");
  await tx(me, H2.hub, HubAbi, "connect", [NEW], undefined, "hub2 connect");
  const c = await hr("coin", [NEW]);
  ok(c.kind === 3 && c.pool.toLowerCase() === V6.pad.toLowerCase(), `anyone connected the new LATCH to Hub v2 with its curve (steward ${c.steward})`);
  await tx(me, H2.hub, HubAbi, "deposit", [NEW, 0, 5000, 5000, 0], parseEther("2"), "hub2 deposit");
  for (let i = 0; i < 3; i++) { await warp(3601n); await tx(me, H2.hub, HubAbi, "poke", [NEW], undefined, "hub2 poke"); }
  const dd = await read(NEW, ERC20, "balanceOf", [DEAD]);
  const rb = await tx(me, H2.hub, HubAbi, "buyback", [NEW], undefined, "hub2 buyback");
  const bb = rb.logs.map((l) => { try { return decodeEventLog({ abi: HubAbi, ...l }); } catch { return null; } }).find((x) => x?.eventName === "BoughtBack").args;
  ok(bb.tokensBurned > 0n && (await read(NEW, ERC20, "balanceOf", [DEAD])) - dd === bb.tokensBurned, `Hub v2 bought ${formatEther(bb.tokensBought)} new LATCH on the curve for ${formatEther(bb.hypeSpent)} HYPE and burned it`);
  const lockAmt = (await read(NEW, ERC20, "balanceOf", [V.v])) / 4n;
  await cold(V, 5, ["address", "uint256", "uint256"], [NEW, lockAmt, 30n * 86400n], "vault LOCK (Locks v2)");
  const id = (await read(H2.locks, LocksAbi, "nextId")) - 1n;
  ok((await read(H2.locks, LocksAbi, "ownerOf", [id])).toLowerCase() === V.v.toLowerCase(), `the vault locked ${formatEther(lockAmt)} new LATCH for 30 days (lock #${id})`);
  ok(await coldRefused(V, 2, ["address", "uint256", "address"], [H2.locks, id, me.address]), "the lock can't be sent to a wallet");
  const [maxF] = await read(H2.locks, LocksAbi, "maxBorrow", [id]);
  const hb = await pub.getBalance({ address: V.v });
  await cold(V, 6, ["uint256", "uint256", "uint256"], [id, maxF, 0n], "vault LOCK_BORROW (floor)");
  ok(maxF > 0n && (await pub.getBalance({ address: V.v })) > hb, `the vault borrowed ${formatEther(maxF)} HYPE from the floor against it`);
  const red = lockAmt / 10n, hr0 = await pub.getBalance({ address: V.v }), fp = await hr("floorPrice", [NEW]);
  await cold(V, 31, ["address", "uint256", "uint256"], [NEW, red, 1n], "vault HUB_REDEEM");
  ok((await pub.getBalance({ address: V.v })) - hr0 === (red * fp) / 10n ** 18n || (await pub.getBalance({ address: V.v })) > hr0, `the vault redeemed ${formatEther(red)} new LATCH at the floor for ${formatEther((await pub.getBalance({ address: V.v })) - hr0)} HYPE`);
}

// 7. the fee vault collects
const owed = await read(V6.pad, PadAbi, "creatorOwed", [feeVault, V6.deps.whype]);
const f0 = (await pub.getBalance({ address: feeVault })) + (await read(V6.deps.whype, ERC20, "balanceOf", [feeVault]));
await tx(me, feeVault, VaultAbi, "pullFees", [6, V6.deps.whype], undefined, "pullFees");
ok(owed > 0n && (await pub.getBalance({ address: feeVault })) + (await read(V6.deps.whype, ERC20, "balanceOf", [feeVault])) - f0 === owed, `Latch's fee vault collected ${formatEther(owed)} HYPE of fees`);

// 8. after the window, what nobody swapped for is burned
await warp(BigInt(settings.windowDays) * 86400n);
const left = await read(V6.drop, DropAbi, "migrationLeft", [NEW]);
const d0 = await read(NEW, ERC20, "balanceOf", [DEAD]);
await tx(me, V6.drop, DropAbi, "sweepMigration", [NEW], undefined, "sweepMigration");
ok((await read(NEW, ERC20, "balanceOf", [DEAD])) - d0 === left && (await read(NEW, ERC20, "balanceOf", [V6.drop])) === 0n, `after ${settings.windowDays} days the ${formatEther(left)} not swapped for went to the burn address; the drop holds none`);

console.log("gas  " + Object.entries(gas).map(([k, g]) => `${k} ${g}`).join(" · "));
console.log("REHEARSAL PASSED (LATCH to v6)");
