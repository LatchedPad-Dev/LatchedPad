// Latch Coin ($LATCHED) exactly as it will launch, on a private fork of Elysium mainnet with the REAL LATCH token as
// its pair, the real Uniswap v3 factory and the live Hub contracts as exempt: launch, buys and sells paid in LATCH, the
// 2% wallet cap, FOMO-only buys, Latch-only trading, venue lock, holder rewards paid in LATCH, the Snowball opening a
// LATCHED/LATCH pool, and the hourly burn.
// Run: node --test test/latched.fork.mjs     (reads mainnet; sends nothing to it)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, parseAbi, decodeEventLog, encodeAbiParameters, BaseError, ContractFunctionRevertedError } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const PORT = 18552, RPC = `http://127.0.0.1:${PORT}`;
const WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81", FACTORY = "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f", NPM = "0xF025e0Fe9E331A0eF05c2ad3C4E9C64b625cda6f";
const INIT_HASH = "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54", PM = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1";
const LATCH = "0x6940e31950470d61731a79bd0C9aA556b4Aa8EF4", V1 = "0x587Fdf18E66eC6249270217a8d887bd4c83D38F9", SNOW = "0xe509b40f366593E8B94c1273BF5A496E5337f9AA";
const HUB = JSON.parse(fs.readFileSync(new URL("../deployments/99901-hub.json", import.meta.url), "utf8"));
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const RULES = ["RuleFomoBuys", "RuleSellCooldown", "RuleDailySellCap", "RuleAntiBundle", "RuleHolderGated", "RuleBlocklist", "RuleAllowlist", "RuleWalletsOnly", "RuleVenueLock", "RuleNoDust", "RuleRedLight", "RuleLatchOnly"];
const Token = A("LatchTokenV3"), Pad = A("LatchPadV3");
const ERRS = [Token, ...RULES.map(A)].flatMap((x) => x.abi.filter((e) => e.type === "error"));
for (const x of [Pad, Token]) x.abi = [...x.abi, ...ERRS.filter((e) => !x.abi.some((y) => y.type === "error" && y.name === e.name))];
const ERC = parseAbi(["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)", "function totalSupply() view returns (uint256)"]);
const acct = () => privateKeyToAccount(generatePrivateKey());
const [me, alice, bob, carol, keeper] = Array.from({ length: 5 }, acct);
const chain = { id: 31337, name: "fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 180_000 }) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC, { timeout: 180_000 }) });
const E = 10n ** 18n, M = 1_000_000n * E, SUPPLY = 1_000_000_000n * E, CAP = (SUPPLY * 2n) / 100n;
const enc = (types, vals) => encodeAbiParameters(types.map((type) => ({ type })), vals);
let node, pad, t;
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
async function send(a, address, abi, functionName, args = [], value) {
  const r = await pub.waitForTransactionReceipt({ hash: await w(a).writeContract({ address, abi, functionName, args, value, gas: 12_000_000n }) });
  assert.equal(r.status, "success", `${functionName} reverted`);
  return r;
}
async function reverts(a, address, abi, functionName, args, value, name) {
  try { await pub.simulateContract({ account: a, address, abi, functionName, args, value }); }
  catch (e) { const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null; assert.equal(r?.data?.errorName ?? String(e.shortMessage), name); return; }
  assert.fail(`${functionName} should revert ${name}`);
}
const tick = async (s) => { await tc.increaseTime({ seconds: Number(s) }); await tc.mine({ blocks: 1 }); };
const now = async () => (await pub.getBlock()).timestamp;
const bal = (tok, who) => read(tok, ERC, "balanceOf", [who]);
const deadline = async () => (await now()) + 3600n;
async function buy(a, amount) {
  const [cost, fee] = await read(pad, Pad.abi, "quoteBuy", [t, amount]);
  await send(a, LATCH, ERC, "approve", [pad, cost + fee]);
  return send(a, pad, Pad.abi, "buy", [t, amount, cost + fee, await deadline()]);
}
const events = (r, abi, name) => r.logs.map((l) => { try { return decodeEventLog({ abi, ...l }); } catch { return null; } }).filter((x) => x?.eventName === name);

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", env: { ...process.env, FORK_URL: "https://rpc.elysium.kinetiq.xyz" }, detached: true });
  for (let i = 0; i < 180; i++) { try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 1000)); } }
  for (const a of [me, alice, bob, carol, keeper]) await tc.setBalance({ address: a.address, value: parseEther("100") });
  const dep = async (art, args = []) => (await pub.waitForTransactionReceipt({ hash: await w(me).deployContract({ abi: art.abi, bytecode: art.bytecode, args, gas: 12_000_000n }) })).contractAddress;
  const rules = [];
  for (const n of RULES) rules.push(await dep(A(n)));
  const impl = await dep(Token);
  pad = await dep(Pad, [impl, parseEther("0.1"), WHYPE, LATCH, me.address, V1, SNOW, FACTORY, NPM, INIT_HASH, rules, [HUB.hub, HUB.locks, HUB.alliances], { manager: PM, fee: 8388608, tickSpacing: 200, hooks: "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC" }]);
  // buyers get real LATCH from the pool manager's balance (fork only)
  await tc.impersonateAccount({ address: PM }); await tc.setBalance({ address: PM, value: parseEther("1") });
  for (const a of [alice, bob, carol]) await pub.waitForTransactionReceipt({ hash: await createWalletClient({ account: PM, chain, transport: http(RPC) }).writeContract({ address: LATCH, abi: ERC, functionName: "transfer", args: [a.address, 20n * M] }) });
  await tc.stopImpersonatingAccount({ address: PM });
});
after(() => { try { process.kill(-node.pid); } catch { node?.kill(); } });

test("launch: Latch Coin, paired with the real LATCH, 2% cap, FOMO-only, Latch-only, venue lock", async () => {
  assert.ok(await read(pad, Pad.abi, "pairable", [LATCH]), "LATCH is a valid pair");
  const latchSupply = await read(LATCH, ERC, "totalSupply");
  const L = {
    name: "Latch Coin", symbol: "LATCHED", uri: "https://latchedpad.com/meta/latched.json", supply: SUPPLY,
    claims: { flags: 2, maxTx: 0n, capStart: CAP, capEnd: CAP, rampSecs: 0, openTs: 0n, unlockTs: 0n, hoursStart: 0, hoursEnd: 0, weekdayMask: 0, lot: 0n },
    quote: LATCH, virtualQuote: latchSupply / 100n, feeBps: 100, creatorBps: 3000, rewardsBps: 4000, burnBps: 1000, sniperBps: 0, sniperSecs: 0,
    rules: [{ id: 0, params: enc(["uint32", "uint32", "uint32"], [600, 3600, 500]) }, { id: 11, params: "0x" }, { id: 8, params: "0x" }],
  };
  const r = await send(me, pad, Pad.abi, "launch", [L], parseEther("0.1"));
  t = events(r, Pad.abi, "Launched")[0].args.token;
  const c = await read(pad, Pad.abi, "curves", [t]);
  assert.equal(c[1].toLowerCase(), LATCH.toLowerCase(), "priced in LATCH");
  assert.equal((await read(t, Token.abi, "rules")).length, 3);
  // the 0.1 HYPE launch fee is swapped for LATCH on Montra into the Snowball, and the launch opens the pool itself
  assert.ok((await read(pad, Pad.abi, "treasuryHype")) < parseEther("0.001"), "a LATCH pair's launch fee fills its Snowball, not the treasury");
  const pool = await read(t, Token.abi, "pool");
  assert.ok(((await pub.getCode({ address: pool })) || "0x").length > 2, "the LATCHED/LATCH pool exists right after launch");
  assert.ok(c[20] > 0n && c[17] > 0n, "the launch rolled its Snowball into a pool position");
  const inPool = [await bal(t, pool), await read(LATCH, ERC, "balanceOf", [pool])];
  assert.ok(inPool[0] > 0n && inPool[1] > 0n, "the pool holds LATCHED and LATCH");
  assert.ok(c[13] > 0n, "the rest of the fee waits in the Snowball for the next rolls");
  console.log(`  LATCHED ${t} · curve depth ${Number(latchSupply / 100n / E)} LATCH · pool at launch ${pool}: ${Number(inPool[0]) / 1e18} LATCHED + ${Number(inPool[1]) / 1e18} LATCH · Snowball left ${Number(c[13]) / 1e18} LATCH`);
});

test("buys paid in real LATCH; nobody can hold more than 2%", async () => {
  await buy(alice, 15n * M);
  assert.equal(await bal(t, alice.address), 15n * M);
  const [cost, fee] = await read(pad, Pad.abi, "quoteBuy", [t, 6n * M]);
  await send(alice, LATCH, ERC, "approve", [pad, cost + fee]);
  await reverts(alice, pad, Pad.abi, "buy", [t, 6n * M, cost + fee, await deadline()], undefined, "OverWalletCap"); // 21M > 20M
  await buy(bob, 12n * M);
  const owed = await read(pad, Pad.abi, "creatorOwed", [me.address, LATCH]);
  assert.ok(owed > 0n, "creator fees accrue in LATCH");
});

test("Latch-only and venue lock: no wallet transfers, no selling into any other contract", async () => {
  await reverts(alice, t, Token.abi, "transfer", [bob.address, M], undefined, "RuleRefused");
  await reverts(alice, t, Token.abi, "transfer", [PM, M], undefined, "RuleRefused");
  const before = await bal(LATCH, alice.address);
  await send(alice, pad, Pad.abi, "sell", [t, M, 0n, alice.address, await deadline()]);
  assert.ok((await bal(LATCH, alice.address)) > before, "sold back to the curve for LATCH");
});

test("FOMO-only buys: the countdown lapses, buying pauses, selling still works, buying reopens", async () => {
  await tick(601);
  const [cost, fee] = await read(pad, Pad.abi, "quoteBuy", [t, M]);
  await send(carol, LATCH, ERC, "approve", [pad, cost + fee]);
  await reverts(carol, pad, Pad.abi, "buy", [t, M, cost + fee, await deadline()], undefined, "RuleRefused");
  await send(bob, pad, Pad.abi, "sell", [t, M, 0n, bob.address, await deadline()]);
  await tick(3600);
  await buy(carol, M);
});

test("holder rewards are paid in LATCH to holders of 1%+; the Snowball opens a LATCHED/LATCH pool; burns use LATCH", async () => {
  await read(t, Token.abi, "register", [alice.address]).catch(() => {});
  await send(keeper, t, Token.abi, "register", [alice.address]);
  await send(keeper, t, Token.abi, "register", [bob.address]);
  for (let i = 0; i < 6; i++) await buy(carol, 100_000n * E); // more fees for the pots
  const win = 1800n;
  await tick(win * 2n + 10n);
  const pot = (await read(pad, Pad.abi, "curves", [t]))[14];
  const a0 = await bal(LATCH, alice.address);
  const r = await send(keeper, pad, Pad.abi, "payout", [t]);
  const paid = events(r, Pad.abi, "PaidOut")[0].args;
  console.log(`  payout: pot ${Number(pot) / 1e18} LATCH to ${paid.holders} holders`);
  assert.ok(paid.holders >= 1n && (await bal(LATCH, alice.address)) > a0, "alice was paid in LATCH");
  await tick(3601);
  const [amt, ready] = await read(pad, Pad.abi, "rollQuote", [t]);
  assert.ok(ready && amt > 0n, "the Snowball pot (in LATCH) is ready");
  await send(keeper, pad, Pad.abi, "roll", [t]);
  const pool = await read(pad, Pad.abi, "poolFor", [t, LATCH]);
  assert.ok(((await pub.getCode({ address: pool })) || "0x") !== "0x", "the LATCHED/LATCH pool exists");
  const d0 = await bal(t, "0x000000000000000000000000000000000000dEaD");
  const [bAmt, bReady] = await read(pad, Pad.abi, "burnQuote", [t]);
  if (bReady && bAmt > 0n) { await send(keeper, pad, Pad.abi, "buyBurn", [t]); }
  const burned = (await read(pad, Pad.abi, "curves", [t]))[16];
  console.log(`  snowball pool ${pool} · burned so far ${Number(burned) / 1e18} LATCHED`);
  assert.ok(burned > 0n || bAmt === 0n, "burns run in LATCH");
  await reverts(alice, t, Token.abi, "transfer", [pool, M], undefined, "RuleRefused"); // nobody can trade the pool
});

test("buy with HYPE: the zap swaps HYPE for LATCH on the Montra pool and buys LATCHED on the curve for the signer", async () => {
  const Zap = A("LatchZap");
  Zap.abi = [...Zap.abi, ...Pad.abi.filter((e) => e.type === "error" && !Zap.abi.some((y) => y.type === "error" && y.name === e.name))];
  const HOOK = "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC";
  const zap = (await pub.waitForTransactionReceipt({ hash: await w(me).deployContract({ abi: Zap.abi, bytecode: Zap.bytecode, args: [PM, LATCH, 8388608, 200, HOOK, pad], gas: 12_000_000n }) })).contractAddress;
  const dave = acct(); await tc.setBalance({ address: dave.address, value: parseEther("10") });
  await buy(carol, 10_000n * E); // keep the FOMO window open
  // spend all: 0.01 HYPE in, LATCHED out, no LATCH left behind
  const h0 = await pub.getBalance({ address: dave.address });
  const r = await send(dave, zap, Zap.abi, "buy", [t, 0n, 1n, await deadline()], parseEther("0.01"));
  const z = events(r, Zap.abi, "Zapped")[0].args;
  const got = await bal(t, dave.address);
  console.log(`  zap: 0.01 HYPE → ${Number(z.latchBought) / 1e18} LATCH → ${Number(got) / 1e18} LATCHED (back ${z.latchBack} wei LATCH)`);
  assert.ok(got > 0n && got === z.coinsOut, "dave holds LATCHED bought with plain HYPE");
  assert.equal(await bal(LATCH, zap), 0n, "the zap keeps no LATCH");
  assert.equal(await pub.getBalance({ address: zap }), 0n, "the zap keeps no HYPE");
  assert.ok(h0 - (await pub.getBalance({ address: dave.address })) < parseEther("0.02"));
  // exact amount: leftover LATCH comes back to the buyer
  const l0 = await bal(LATCH, dave.address);
  await send(dave, zap, Zap.abi, "buy", [t, 1000n * E, 1000n * E, await deadline()], parseEther("0.01"));
  assert.equal((await bal(t, dave.address)) - got, 1000n * E);
  assert.ok((await bal(LATCH, dave.address)) > l0, "unused LATCH refunded");
  // the coin's rules still apply: minimum not met, and the 2% cap
  await reverts(dave, zap, Zap.abi, "buy", [t, 0n, CAP, await deadline()], parseEther("0.01"), "Slippage");
  const room = CAP - (await bal(t, alice.address));
  await reverts(alice, zap, Zap.abi, "buy", [t, room + E, 0n, await deadline()], parseEther("5"), "OverWalletCap");
  // FOMO: when the window lapses the zap can't buy either
  await tick(601);
  await reverts(dave, zap, Zap.abi, "buy", [t, 0n, 1n, await deadline()], parseEther("0.001"), "RuleRefused");
  // buyFor only delivers to the signer: nobody can push coins into someone else's wallet
  await reverts(dave, pad, Pad.abi, "buyFor", [t, E, 10n ** 30n, alice.address, await deadline()], undefined, "BadAmount");
});

test("FOMO can't be kept open with specks: only buys of 0.05%+ of supply restart the countdown", async () => {
  await tick(3600); // the pause from the test above ends
  await buy(carol, M); // 0.1% of supply: restarts it
  await tick(500);
  await buy(carol, 1000n * E); // 0.0001%: allowed while open, but doesn't restart it
  await tick(150); // 650s after the last real buy: the 10-minute countdown has lapsed
  const [cost, fee] = await read(pad, Pad.abi, "quoteBuy", [t, M]);
  await send(carol, LATCH, ERC, "approve", [pad, cost + fee]);
  await reverts(carol, pad, Pad.abi, "buy", [t, M, cost + fee, await deadline()], undefined, "RuleRefused");
});

test("every launch opens its DEX pool in the launch itself: a HYPE pair too; a launch without gas for it is refused", async () => {
  const L = {
    name: "Plain", symbol: "PLAIN", uri: "", supply: SUPPLY,
    claims: { flags: 0, maxTx: 0n, capStart: 0n, capEnd: 0n, rampSecs: 0, openTs: 0n, unlockTs: 0n, hoursStart: 0, hoursEnd: 0, weekdayMask: 0, lot: 0n },
    quote: WHYPE, virtualQuote: parseEther("1000"), feeBps: 100, creatorBps: 3000, rewardsBps: 4000, burnBps: 1000, sniperBps: 0, sniperSecs: 0, rules: [],
  };
  // too little gas left for the pool: refused outright, so a wallet estimate can never skip the pool silently
  let refused = false;
  try { await pub.simulateContract({ account: carol, address: pad, abi: Pad.abi, functionName: "launch", args: [L], value: parseEther("0.1"), gas: 4_000_000n }); }
  catch (e) { refused = true; console.log("  low-gas launch refused:", e.cause?.data?.errorName || e.shortMessage); }
  assert.ok(refused, "a launch without gas to open its pool reverts");
  const est = await pub.estimateContractGas({ account: carol, address: pad, abi: Pad.abi, functionName: "launch", args: [L], value: parseEther("0.1") });
  const r = await pub.waitForTransactionReceipt({ hash: await w(carol).writeContract({ address: pad, abi: Pad.abi, functionName: "launch", args: [L], value: parseEther("0.1"), gas: (est * 12n) / 10n }) });
  assert.equal(r.status, "success", "a launch at the wallet's own gas estimate (+20%) works");
  const h = events(r, Pad.abi, "Launched")[0].args.token;
  const pool = await read(h, Token.abi, "pool");
  assert.ok(((await pub.getCode({ address: pool })) || "0x").length > 2, "the HYPE pair's pool exists right after launch");
  assert.ok((await read(WHYPE, ERC, "balanceOf", [pool])) > 0n, "and holds WHYPE");
  console.log(`  HYPE launch: estimate ${est} gas, used ${r.gasUsed} · pool ${pool}`);
});
