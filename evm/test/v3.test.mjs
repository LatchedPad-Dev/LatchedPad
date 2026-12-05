// The v3 launcher end to end on a private hardhat chain with real Uniswap v3 and the Latch Hub: every rule module,
// the sniper fee, launch validation, and v3 coins working with the Hub (Snowball pool, connect, lock, buyback, redeem).
// Run: node --test test/v3.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, decodeEventLog, BaseError, ContractFunctionRevertedError, keccak256, parseAbi, encodeAbiParameters, getContractAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";

const PORT = 18551, RPC = `http://127.0.0.1:${PORT}`;
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const UNI = process.env.UNI || new URL("../node_modules/@uniswap", import.meta.url).pathname;
const U = (p) => JSON.parse(fs.readFileSync(`${UNI}/${p}`));
const Factory = U("v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json");
const PoolArt = U("v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json");
const NPM = U("v3-periphery/artifacts/contracts/NonfungiblePositionManager.sol/NonfungiblePositionManager.json");
const Token = A("LatchTokenV3"), Pad = A("LatchPadV3"), Weth = A("WHYPE9"), Coin = A("MockCoin");
const Hub = A("LatchHub"), Locks = A("LatchLocks"), Lend = A("LatchLend"), All = A("LatchAlliances");
const RULES = ["RuleFomoBuys", "RuleSellCooldown", "RuleDailySellCap", "RuleAntiBundle", "RuleHolderGated", "RuleBlocklist", "RuleAllowlist", "RuleWalletsOnly", "RuleVenueLock", "RuleNoDust", "RuleRedLight", "RuleLatchOnly"];
const R = Object.fromEntries(RULES.map((n, i) => [n.replace("Rule", ""), i]));
const ruleArts = RULES.map(A);
const ERRS = [Token, Hub, Locks, ...ruleArts].flatMap((x) => x.abi.filter((e) => e.type === "error"));
for (const x of [Pad, Token, Hub, Locks]) x.abi = [...x.abi, ...ERRS.filter((e) => !x.abi.some((y) => y.type === "error" && y.name === e.name))];
const ERC20 = parseAbi(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"]);

const acct = () => privateKeyToAccount(generatePrivateKey());
const [deployer, creator, alice, bob, carol, dave, keeper, treasury] = Array.from({ length: 8 }, acct);
const chain = { ...hardhat, id: 31337 };
const pub = createPublicClient({ chain, transport: http(RPC) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC) });
const E = 10n ** 18n, SUPPLY = 1_000_000_000n * E, M = 1_000_000n * E, DEAD = "0x000000000000000000000000000000000000dEaD";
const LAUNCH_FEE = parseEther("0.1");
const NOFEE = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
let node, pad, weth, latch, factory, npm, hub, locks, lend, all, rules = [];

async function send(a, address, abi, functionName, args = [], value) {
  const hash = await w(a).writeContract({ address, abi, functionName, args, value, gas: 12_000_000n, ...NOFEE });
  const r = await pub.waitForTransactionReceipt({ hash });
  assert.equal(r.status, "success", `${functionName} reverted`);
  return r;
}
async function deploy(art, args = []) {
  const r = await pub.waitForTransactionReceipt({ hash: await w(deployer).deployContract({ abi: art.abi, bytecode: art.bytecode, args, ...NOFEE }) });
  return r.contractAddress;
}
async function reverts(a, address, abi, functionName, args, value, name) {
  try { await pub.simulateContract({ account: a, address, abi, functionName, args, value }); }
  catch (e) {
    const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
    const got = r?.data?.errorName ?? r?.reason ?? String(e.shortMessage);
    if (name) assert.equal(got, name);
    return r?.data?.args;
  }
  assert.fail(`${functionName} should revert${name ? ` with ${name}` : ""}`);
}
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const now = async () => (await pub.getBlock()).timestamp;
const later = async () => (await now()) + 3600n;
const tick = async (s) => { await tc.increaseTime({ seconds: Number(s) }); await tc.mine({ blocks: 1 }); };
const events = (r, abi, name) => r.logs.map((l) => { try { return decodeEventLog({ abi, ...l }); } catch { return null; } }).filter((x) => x?.eventName === name);
const bal = (t, who) => read(t, ERC20, "balanceOf", [who]);
const claims = (o = {}) => ({ flags: 0, maxTx: 0n, capStart: 0n, capEnd: 0n, rampSecs: 0, openTs: 0n, unlockTs: 0n, hoursStart: 0, hoursEnd: 0, weekdayMask: 0, lot: 0n, ...o });
const enc = (types, vals) => encodeAbiParameters(types.map((t) => ({ type: t })), vals);

async function launch({ rules: rs = [], sniperBps = 0, sniperSecs = 0, quote, c = claims() } = {}) {
  const L = { name: "Vee", symbol: "V3", uri: "", supply: SUPPLY, claims: c, quote: quote ?? weth, virtualQuote: 30n * E, feeBps: 100, creatorBps: 3000, rewardsBps: 4000, burnBps: 1000, sniperBps, sniperSecs, rules: rs };
  const r = await send(creator, pad, Pad.abi, "launch", [L], LAUNCH_FEE);
  return events(r, Pad.abi, "Launched")[0].args.token;
}
async function buy(a, t, amount) {
  const [cost, fee] = await read(pad, Pad.abi, "quoteBuy", [t, amount]);
  return send(a, pad, Pad.abi, "buy", [t, amount, cost + fee, await later()], cost + fee);
}
const sell = async (a, t, amount) => send(a, pad, Pad.abi, "sell", [t, amount, 0n, a.address, await later()]);
async function buyRefused(a, t, amount, idx) {
  const [cost, fee] = await read(pad, Pad.abi, "quoteBuy", [t, amount]);
  const args = await reverts(a, pad, Pad.abi, "buy", [t, amount, cost + fee, await later()], cost + fee, "RuleRefused");
  if (idx) assert.equal(Number(args[0]), idx);
}
const sellRefused = async (a, t, amount) => reverts(a, pad, Pad.abi, "sell", [t, amount, 0n, a.address, await later()], undefined, "RuleRefused");
const moveRefused = async (a, t, to, amount) => reverts(a, t, Token.abi, "transfer", [to, amount], undefined, "RuleRefused");

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", env: { ...process.env, FORK_URL: "" }, detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  for (const a of [deployer, creator, alice, bob, carol, dave, keeper]) await tc.setBalance({ address: a.address, value: parseEther("1000000") });
  weth = await deploy(Weth);
  latch = await deploy(Coin);
  factory = await deploy(Factory);
  npm = await deploy(NPM, [factory, weth, deployer.address]);
  const n = await pub.getTransactionCount({ address: deployer.address });
  const at = (k) => getContractAddress({ from: deployer.address, nonce: BigInt(n + k) });
  hub = await deploy(Hub, [weth, factory, treasury.address, "0x0000000000000000000000000000000000000000", at(1), at(3)]);
  locks = await deploy(Locks, [hub, at(2), treasury.address]);
  lend = await deploy(Lend, [locks]);
  all = await deploy(All, [hub]);
  for (const art of ruleArts) rules.push(await deploy(art));
  const impl = await deploy(Token);
  pad = await deploy(Pad, [impl, LAUNCH_FEE, weth, latch, treasury.address, "0x0000000000000000000000000000000000000000", "0x0000000000000000000000000000000000000000", factory, npm, keccak256(PoolArt.bytecode), rules, [hub, locks, all], { manager: weth, fee: 3000, tickSpacing: 60, hooks: "0x0000000000000000000000000000000000000000" }]);
  await send(deployer, latch, Coin.abi, "mint", [carol.address, 1000n * E]);
});
after(() => { try { process.kill(-node.pid); } catch { node?.kill(); } });

test("launch: no rules works like the pair pad; bad sniper fees, unknown rules, duplicates and bad settings are refused", async () => {
  const t = await launch();
  await buy(alice, t, 10n * M);
  await sell(alice, t, 5n * M);
  await send(alice, t, ERC20, "transfer", [bob.address, M]);
  const base = { name: "X", symbol: "X", uri: "", supply: SUPPLY, claims: claims(), quote: weth, virtualQuote: 30n * E, feeBps: 100, creatorBps: 3000, rewardsBps: 4000, burnBps: 1000, sniperBps: 0, sniperSecs: 0, rules: [] };
  await reverts(creator, pad, Pad.abi, "launch", [{ ...base, sniperBps: 2600, sniperSecs: 60 }], LAUNCH_FEE, "BadSplit");
  await reverts(creator, pad, Pad.abi, "launch", [{ ...base, sniperBps: 2000, sniperSecs: 7200 }], LAUNCH_FEE, "BadSplit");
  await reverts(creator, pad, Pad.abi, "launch", [{ ...base, rules: [{ id: 99, params: "0x" }] }], LAUNCH_FEE, "BadSplit");
  await reverts(creator, pad, Pad.abi, "launch", [{ ...base, rules: [{ id: R.VenueLock, params: "0x" }, { id: R.VenueLock, params: "0x" }] }], LAUNCH_FEE, "BadRules");
  await reverts(creator, pad, Pad.abi, "launch", [{ ...base, rules: [{ id: R.FomoBuys, params: enc(["uint32", "uint32"], [10, 60]) }] }], LAUNCH_FEE, "BadParams");
  await reverts(creator, pad, Pad.abi, "launch", [{ ...base, rules: [{ id: R.DailySellCap, params: enc(["uint16"], [50]) }] }], LAUNCH_FEE, "BadParams");
  const seven = Array.from({ length: 7 }, (_, i) => ({ id: [R.VenueLock, R.WalletsOnly, R.AntiBundle, R.SellCooldown, R.FomoBuys, R.DailySellCap, R.RedLight][i], params: [ "0x", "0x", enc(["uint32"], [5]), enc(["uint32"], [60]), enc(["uint32", "uint32"], [600, 600]), enc(["uint16"], [5000]), enc(["uint32", "uint32"], [600, 60])][i] }));
  await reverts(creator, pad, Pad.abi, "launch", [{ ...base, rules: seven }], LAUNCH_FEE, "BadRules");
});

test("sniper fee: starts high and falls in a straight line to the coin's fee", async () => {
  const t = await launch({ sniperBps: 2000, sniperSecs: 600 });
  assert.equal(await read(pad, Pad.abi, "feeNow", [t]), 2000n);
  const [c0, f0] = await read(pad, Pad.abi, "quoteBuy", [t, M]);
  assert.ok(f0 * 10000n >= c0 * 1990n, "≈20% at launch");
  const burn0 = (await read(pad, Pad.abi, "curves", [t]))[23];
  const owed0 = await read(pad, Pad.abi, "creatorOwed", [creator.address, weth]);
  await buy(alice, t, M);
  const [cB, fB] = [c0, f0];
  const burnUp = (await read(pad, Pad.abi, "curves", [t]))[23] - burn0;
  const owedUp = (await read(pad, Pad.abi, "creatorOwed", [creator.address, weth])) - owed0;
  assert.ok(burnUp >= fB - (cB * 100n) / 10000n - 2n, `the sniper premium went to buyback-and-burn (${burnUp})`);
  assert.ok(owedUp <= (cB * 100n * 3000n) / 10000n / 10000n + 1n, `the creator got only their share of the normal 1% fee (${owedUp})`);
  await tick(300);
  const mid = await read(pad, Pad.abi, "feeNow", [t]);
  assert.ok(mid > 1000n && mid < 1100n, `about halfway: ${mid}`);
  await tick(400);
  assert.equal(await read(pad, Pad.abi, "feeNow", [t]), 100n);
});

test("FOMO-only buys: each buy restarts the countdown; when it lapses, buying pauses, then reopens; selling never stops", async () => {
  const t = await launch({ rules: [{ id: R.FomoBuys, params: enc(["uint32", "uint32"], [600, 3600]) }] });
  await buy(alice, t, M);
  await tick(500);
  await buy(bob, t, M); // within the countdown: restarts it
  await tick(700); // lapsed
  await buyRefused(carol, t, M, 1);
  await sell(alice, t, M / 2n); // sells still go through
  assert.equal(await read(t, Token.abi, "wouldRefuseRule", [pad, carol.address, M]), 1);
  await tick(3600);
  await buy(carol, t, M); // reopened
  await buy(alice, t, M);
});

test("sell cooldown: no selling or sending until the wait after a buy is over", async () => {
  const t = await launch({ rules: [{ id: R.SellCooldown, params: enc(["uint32"], [300]) }] });
  await buy(alice, t, 10n * M);
  await sellRefused(alice, t, M);
  await moveRefused(alice, t, bob.address, M);
  await tick(290);
  await buy(alice, t, 1n * E); // a speck bought (or sent) later barely moves the clock
  await tick(15);
  await sell(alice, t, M);
  await send(alice, t, ERC20, "transfer", [bob.address, M]);
  await sell(bob, t, M / 2n);
});

test("daily sell cap: at most the set share of your balance per day, selling or sending", async () => {
  const t = await launch({ rules: [{ id: R.DailySellCap, params: enc(["uint16"], [1000]) }] }); // 10%
  await buy(alice, t, 10n * M);
  await sell(alice, t, M / 2n);
  await send(alice, t, ERC20, "transfer", [bob.address, M / 2n]); // 10% used
  await sellRefused(alice, t, 1n * E);
  await tick(86400);
  await sell(alice, t, (9n * M) / 10n); // a new day: 10% of the 9M left
});

test("anti-bundle: one buy per wallet per window", async () => {
  const t = await launch({ rules: [{ id: R.AntiBundle, params: enc(["uint32"], [60]) }] });
  await buy(alice, t, M);
  await buyRefused(alice, t, M, 1);
  await buy(bob, t, M); // another wallet is fine
  await tick(61);
  await buy(alice, t, M);
});

test("holder-gated: buyers must hold the gate token", async () => {
  const t = await launch({ rules: [{ id: R.HolderGated, params: enc(["address", "uint256"], [latch, 100n * E]) }] });
  await buyRefused(alice, t, M, 1);
  await buy(carol, t, M); // carol holds 1,000 of the stand-in LATCH
});

test("blocklist and allowlist", async () => {
  const b = await launch({ rules: [{ id: R.Blocklist, params: enc(["address[]"], [[dave.address]]) }] });
  await buyRefused(dave, b, M, 1);
  await buy(alice, b, M);
  await moveRefused(alice, b, dave.address, 1n);
  const a = await launch({ rules: [{ id: R.Allowlist, params: enc(["address[]"], [[alice.address]]) }] });
  await buyRefused(bob, a, M, 1);
  await buy(alice, a, 2n * M);
  await moveRefused(alice, a, bob.address, M);
  await sell(alice, a, M); // holders can always sell
});

test("wallets only and venue lock; Latch's own contracts always work", async () => {
  const wo = await launch({ rules: [{ id: R.WalletsOnly, params: "0x" }] });
  await buy(alice, wo, 2n * M);
  await moveRefused(alice, wo, weth, M); // a contract
  await send(alice, wo, ERC20, "transfer", [bob.address, M]); // a wallet
  const vl = await launch({ rules: [{ id: R.VenueLock, params: "0x" }] });
  await buy(alice, vl, 2n * M);
  await moveRefused(alice, vl, bob.address, M);
  await send(alice, vl, ERC20, "transfer", [DEAD, M / 10n]); // the burn address is exempt
  await sell(alice, vl, M);
});

test("no dust: balances are zero or at least the minimum", async () => {
  const t = await launch({ rules: [{ id: R.NoDust, params: enc(["uint256"], [1000n * E]) }] });
  await buyRefused(alice, t, 999n * E, 1);
  await buy(alice, t, 5000n * E);
  await sellRefused(alice, t, 4500n * E); // would leave 500
  await sell(alice, t, 5000n * E); // to zero is fine
});

test("red light, green light: buys and sells only in green phases; transfers always", async () => {
  const t = await launch({ rules: [{ id: R.RedLight, params: enc(["uint32", "uint32"], [300, 120]) }] });
  await buy(alice, t, 2n * M);
  await tick(310); // red
  await buyRefused(bob, t, M, 1);
  await sellRefused(alice, t, M);
  await send(alice, t, ERC20, "transfer", [bob.address, M]);
  await tick(120); // green again
  await sell(alice, t, M / 2n);
  await buy(bob, t, M);
});

test("v3 coins with rules can't be pairs; a v3 coin without rules can", async () => {
  const ruled = await launch({ rules: [{ id: R.VenueLock, params: "0x" }] });
  const plain = await launch();
  assert.equal(await read(pad, Pad.abi, "pairable", [ruled]), false);
  assert.equal(await read(pad, Pad.abi, "pairable", [plain]), true);
});

test("v3 coins work with the Hub from day one: Snowball pool, connect, lock (venue lock on), buyback, redeem", async () => {
  const t = await launch({ rules: [{ id: R.VenueLock, params: "0x" }, { id: R.SellCooldown, params: enc(["uint32"], [60]) }] });
  for (const a of [alice, bob, carol]) await buy(a, t, 20n * M);
  await tick(3601);
  await send(keeper, pad, Pad.abi, "roll", [t]); // creates the coin's Uniswap pool
  const pool = await read(pad, Pad.abi, "poolFor", [t, weth]);
  assert.ok(((await pub.getCode({ address: pool })) || "0x") !== "0x", "pool created");
  await send(keeper, hub, Hub.abi, "importV3", [t, pool]);
  assert.equal((await read(hub, Hub.abi, "stewardOf", [t])).toLowerCase(), creator.address.toLowerCase());
  await send(alice, t, ERC20, "approve", [locks, 2n ** 255n]);
  await send(alice, locks, Locks.abi, "lock", [t, 10n * M, 30n * 86400n]); // wallet → locks is allowed under the venue lock
  await moveRefused(alice, t, bob.address, M); // wallet → wallet still isn't
  await send(creator, hub, Hub.abi, "deposit", [t, 0, 7000, 3000, 0], 2n * E);
  for (let i = 0; i < 3; i++) { await tick(3601); await send(keeper, hub, Hub.abi, "poke", [t]); }
  const d0 = await bal(t, DEAD);
  await send(keeper, hub, Hub.abi, "buyback", [t]);
  assert.ok((await bal(t, DEAD)) > d0, "the Hub bought from the pool and burned");
  await send(bob, t, ERC20, "approve", [hub, M]);
  await send(bob, hub, Hub.abi, "redeem", [t, M, 1n]);
});

test("bots and forwarders get no way around rules; zero transfers can't fake a buy", async () => {
  // a contract (impersonated here) buying straight from the curve is a buyer like any other
  const al = await launch({ rules: [{ id: R.Allowlist, params: enc(["address[]"], [[alice.address]]) }] });
  await tc.impersonateAccount({ address: latch }); await tc.setBalance({ address: latch, value: parseEther("100") });
  const [cost, fee] = await read(pad, Pad.abi, "quoteBuy", [al, M]);
  await reverts({ address: latch, type: "json-rpc" }, pad, Pad.abi, "buy", [al, M, cost + fee, await later()], cost + fee, "RuleRefused");
  await tc.stopImpersonatingAccount({ address: latch });
  // a forwarder contract can't carry coins between wallets under a venue lock
  const vl = await launch({ rules: [{ id: R.VenueLock, params: "0x" }] });
  await buy(alice, vl, 2n * M);
  await moveRefused(alice, vl, latch, M); // wallet → some other contract
  // the allowlist doesn't let unlisted contracts receive either
  await buy(alice, al, 2n * M);
  await moveRefused(alice, al, latch, M);
  // a zero transfer is not a buy: it can't restart FOMO or trip anti-bundle for someone else
  const ab = await launch({ rules: [{ id: R.AntiBundle, params: enc(["uint32"], [600]) }] });
  await buy(alice, ab, M);
  await send(alice, ab, ERC20, "transfer", [bob.address, 0n]);
  await buy(bob, ab, M);
  // a daily sell cap can't be combined with whole lots
  const base = { name: "X", symbol: "X", uri: "", supply: SUPPLY, claims: claims({ flags: 64, lot: 10n * M }), quote: weth, virtualQuote: 30n * E, feeBps: 100, creatorBps: 3000, rewardsBps: 4000, burnBps: 1000, sniperBps: 0, sniperSecs: 0, rules: [{ id: R.DailySellCap, params: enc(["uint16"], [1000]) }] };
  await reverts(creator, pad, Pad.abi, "launch", [base], LAUNCH_FEE, "BadParams");
});

test("Latch-only trading: bought and sold only on the Latch curve; the pool, other DEXs and routers are refused", async () => {
  const t = await launch({ rules: [{ id: R.LatchOnly, params: "0x" }, { id: R.FomoBuys, params: enc(["uint32", "uint32"], [600, 600]) }] });
  for (const a of [alice, bob]) await buy(a, t, 20n * M);
  await sell(alice, t, M);
  await send(alice, t, ERC20, "transfer", [bob.address, M]); // wallet to wallet still works
  // the Snowball still opens and deepens the pool (pad and pool trade freely)
  await tc.increaseTime({ seconds: 3601 }); await tc.mine({ blocks: 1 });
  await send(keeper, pad, Pad.abi, "roll", [t]);
  const pool = await read(pad, Pad.abi, "poolFor", [t, weth]);
  assert.ok(((await pub.getCode({ address: pool })) || "0x") !== "0x", "pool open");
  await moveRefused(alice, t, pool, M); // selling (or adding liquidity) into the pool is refused
  await moveRefused(alice, t, latch, M); // and into any other contract
  assert.equal(await read(t, Token.abi, "wouldRefuseRule", [pool, alice.address, M]), 1, "buying out of the pool is refused");
  // Latch's own contracts still work: connect to the Hub, lock, redeem
  await send(keeper, hub, Hub.abi, "importV3", [t, pool]);
  await send(bob, t, ERC20, "approve", [locks, 2n ** 255n]);
  await send(bob, locks, Locks.abi, "lock", [t, 10n * M, 30n * 86400n]);
});
