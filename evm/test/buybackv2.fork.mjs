// LatchBuybackV2 (no distributor) against the real LATCH pool (Uniswap v4, Montra's hook) and the live LatchLocks on a
// private fork of Elysium mainnet: each buy spends half its HYPE on LATCH and sends half to LATCH lockers through
// notifyReward; anyone can burn hourly; there is no role and no list to submit. A buy needs a reference window opened by
// a poke at least 2 minutes earlier; the reference is the highest price poked in the window. A buy below its limit
// reverts with nothing changed (review 19, L-1), and the lockers never get more than half of all HYPE received.
// Run: node --test test/buybackv2.fork.mjs     (reads mainnet; sends nothing to it)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import solc from "solc";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, parseAbi, decodeEventLog } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

// With RPC and BUYBACK set it tests that deployed buyback on that chain instead (the v5 rehearsal).
const PORT = 18551, RPC = process.env.RPC || `http://127.0.0.1:${PORT}`;
const PM = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1", LATCH = "0x6940e31950470d61731a79bd0C9aA556b4Aa8EF4";
const FEE = 8388608, SPACING = 200, HOOK = "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC", DEAD = "0x000000000000000000000000000000000000dEaD";
const LOCKS = "0x55322952f89652732DcE7E11cb6146e36Fcb376c";
const B = JSON.parse(fs.readFileSync(new URL("../build/LatchBuybackV2.json", import.meta.url)));
const ERC = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const LK = parseAbi(["function totalWeight(address) view returns (uint256)", "event Rewarded(address indexed token, address indexed from, uint256 amount)"]);
const me = privateKeyToAccount(generatePrivateKey()), anyone = privateKeyToAccount(generatePrivateKey());
const chain = { id: 31337, name: "fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 120_000 }) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC) });
let node, bb;
const R = (fn, args = []) => pub.readContract({ address: bb, abi: B.abi, functionName: fn, args });
const call = async (a, fn) => { const r = await pub.waitForTransactionReceipt({ hash: await w(a).writeContract({ address: bb, abi: B.abi, functionName: fn, gas: 2_000_000n }) }); assert.equal(r.status, "success", fn); return r; };
const latchOf = (a) => pub.readContract({ address: LATCH, abi: ERC, functionName: "balanceOf", args: [a] });
const tick = async (s) => { await tc.increaseTime({ seconds: s }); await tc.mine({ blocks: 1 }); };
const ev = (r, name, abi = B.abi) => r.logs.map((l) => { try { return { ...decodeEventLog({ abi, ...l }), logIndex: l.logIndex }; } catch { return null; } }).filter((x) => x?.eventName === name);
const poke = async () => { const r = await call(anyone, "poke"); await tick(2 * 60); return r; }; // open a window and wait until a buy may use it
const errName = (e) => { for (let x = e; x; x = x.cause) if (x.data?.errorName) return x.data.errorName; return /reverted with custom error '(\w+)/.exec(String(e?.message))?.[1] || /(\w+)\(\)/.exec(String(e?.shortMessage))?.[1]; };
const callErr = (fn) => pub.simulateContract({ account: anyone, address: bb, abi: B.abi, functionName: fn }).then(() => null, errName);
const state = async () => ({ lastBuy: await R("lastBuy"), toLockers: await R("totalHypeToLockers"), spent: await R("totalHypeSpent"), bal: await pub.getBalance({ address: bb }), refTime: await R("refTime") });
async function isolated(fn) { const id = await tc.snapshot(); try { return await fn(); } finally { await tc.revert({ id }); } }

before(async () => {
  if (!process.env.RPC) node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", env: { ...process.env, FORK_URL: "https://rpc.elysium.kinetiq.xyz" }, detached: true });
  for (let i = 0; i < 180; i++) { try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 1000)); } }
  for (const a of [me, anyone]) await tc.setBalance({ address: a.address, value: parseEther("100") });
  bb = process.env.BUYBACK || (await pub.waitForTransactionReceipt({ hash: await w(me).deployContract({ abi: B.abi, bytecode: B.bytecode, args: [PM, LATCH, FEE, SPACING, HOOK, LOCKS] }) })).contractAddress;
  await pub.waitForTransactionReceipt({ hash: await w(me).sendTransaction({ to: bb, value: parseEther("10") }) });
});
after(() => { if (node) try { process.kill(-node.pid); } catch {} });

test("reference window: a buy needs a window opened 2 to 10 minutes earlier; a poke in it never lowers the reference", async () => {
  assert.equal((await R("buyQuote"))[1], false);
  assert.equal(await callErr("buy"), "NeedsPoke");
  assert.equal(await R("needsPoke"), true);
  const r = await call(anyone, "poke");
  const opened = await R("refTime"), ref = await R("refSqrt");
  assert.equal(ev(r, "Poked")[0].args.windowStart, opened);
  assert.equal(await R("needsPoke"), false);
  assert.equal(await callErr("buy"), "NeedsPoke", "too young: nobody has had time to poke the fair price");
  await call(anyone, "poke"); // a second poke in the window keeps its start and the higher price
  assert.equal(await R("refTime"), opened);
  assert.ok((await R("refSqrt")) >= ref);
  await tick(2 * 60);
  assert.equal((await R("buyQuote"))[1], true);
  await tick(8 * 60 + 1);
  assert.equal((await R("buyQuote"))[1], false, "a window older than 10 minutes is not used");
  assert.equal(await callErr("buy"), "NeedsPoke");
  assert.equal(await R("needsPoke"), true);
});

test("a buy by anyone: half of it to LATCH lockers through notifyReward, half buys LATCH from the live pool", async () => {
  await poke();
  const [hype, ready] = await R("buyQuote");
  assert.equal(ready, true);
  assert.equal(hype, parseEther("1.5"));
  assert.equal(await R("lockersRoom"), parseEther("5"), "half of all HYPE received");
  console.log("LATCH lockers' total weight on the fork:", await pub.readContract({ address: LOCKS, abi: LK, functionName: "totalWeight", args: [LATCH] }));
  const r = await call(anyone, "buy");
  const toLockers = ev(r, "ToLockers");
  assert.equal(toLockers.length, 1);
  assert.equal(toLockers[0].args.hype, parseEther("0.75"));
  const bought = ev(r, "Bought");
  assert.equal(bought.length, 1);
  assert.ok(bought[0].args.latchBought > 0n);
  assert.ok(bought[0].args.hypeSpent <= parseEther("0.75"));
  assert.equal(await R("totalHypeToLockers"), parseEther("0.75"));
  assert.equal(await latchOf(bb), bought[0].args.latchBought);
  assert.equal(await R("needsPoke"), true, "each window serves one buy");
  assert.ok(ev(r, "ToLockers")[0].logIndex > bought[0].logIndex, "the lockers are paid after the swap");
  console.log(`buy: ${bought[0].args.hypeSpent} wei HYPE bought ${bought[0].args.latchBought} LATCH; 0.75 HYPE to lockers`);
});

test("anyone burns 25% of the hour's LATCH; there is no distributor or share function", async () => {
  await tick(3600);
  const held = await latchOf(bb), dead0 = await latchOf(DEAD);
  await call(anyone, "burn");
  assert.equal((await latchOf(DEAD)) - dead0, held / 4n);
  assert.ok(!B.abi.some((e) => e.name === "distributor" || e.name === "share"));
});

test("buys are paced at 15 minutes", async () => {
  await tick(15 * 60);
  await poke();
  await call(anyone, "buy");
  await poke();
  assert.equal(await callErr("buy"), "TooSoon");
});

// The review's proof of concept: buy LATCH first (the price falls), call buy(), sell the LATCH back, all in one transaction.
const SANDWICH = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;
interface IPM {
    struct PoolKey { address c0; address c1; uint24 fee; int24 ts; address hooks; }
    struct SP { bool z; int256 a; uint160 l; }
    function unlock(bytes calldata) external returns (bytes memory);
    function swap(PoolKey memory, SP memory, bytes calldata) external returns (int256);
    function settle() external payable returns (uint256);
    function sync(address) external;
    function take(address, address, uint256) external;
}
interface IBB { function buy() external; function poke() external; }
interface IT { function balanceOf(address) external view returns (uint256); function transfer(address, uint256) external returns (bool); }
contract Sandwich {
    uint160 constant MIN_SQRT = 4295128739;
    uint160 constant MAX_SQRT = 1461446703485210103287273052203988822378723970342;
    IPM immutable pm; address immutable latch; address immutable hooks; IBB immutable bb;
    constructor(address pm_, address latch_, address hooks_, address bb_) { pm = IPM(pm_); latch = latch_; hooks = hooks_; bb = IBB(bb_); }
    receive() external payable {}
    // what 0: push the price down with x HYPE, buy(), sell back. 1: the same around poke(). 2: buy LATCH with x and keep it.
    // 3: sell the LATCH held (price up), poke(), buy it back with the HYPE that gave.
    function run(uint256 x, uint8 what) external payable {
        if (what == 3) {
            uint256 h0 = address(this).balance;
            pm.unlock(abi.encode(uint8(2), IT(latch).balanceOf(address(this))));
            bb.poke();
            pm.unlock(abi.encode(uint8(1), address(this).balance - h0));
        } else {
            if (x > 0) pm.unlock(abi.encode(uint8(1), x));
            if (what == 2) return;
            if (what == 0) bb.buy(); else bb.poke();
            uint256 l = IT(latch).balanceOf(address(this));
            if (l > 0) pm.unlock(abi.encode(uint8(2), l));
        }
        (bool ok,) = msg.sender.call{value: address(this).balance}(""); require(ok);
    }
    function unlockCallback(bytes calldata d) external returns (bytes memory) {
        require(msg.sender == address(pm));
        (uint8 k, uint256 amt) = abi.decode(d, (uint8, uint256));
        IPM.PoolKey memory key = IPM.PoolKey(address(0), latch, 8388608, 200, hooks);
        if (k == 1) {
            int256 delta = pm.swap(key, IPM.SP(true, -int256(amt), MIN_SQRT + 1), "");
            int128 d0 = int128(delta >> 128); int128 d1 = int128(delta);
            pm.settle{value: uint256(uint128(-d0))}();
            pm.take(latch, address(this), uint256(uint128(d1)));
        } else {
            int256 delta = pm.swap(key, IPM.SP(false, -int256(amt), MAX_SQRT - 1), "");
            int128 d0 = int128(delta >> 128); int128 d1 = int128(delta);
            pm.sync(latch);
            require(IT(latch).transfer(address(pm), uint256(uint128(-d1))));
            pm.settle();
            pm.take(address(0), address(this), uint256(uint128(d0)));
        }
        return "";
    }
}`;

let S;
const atkDeploy = async () => {
  if (!S) {
    const out = JSON.parse(solc.compile(JSON.stringify({ language: "Solidity", sources: { "S.sol": { content: SANDWICH } }, settings: { optimizer: { enabled: true, runs: 200 }, outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } } })));
    if ((out.errors || []).some((e) => e.severity === "error")) throw new Error(JSON.stringify(out.errors));
    S = out.contracts["S.sol"].Sandwich;
  }
  return (await pub.waitForTransactionReceipt({ hash: await w(me).deployContract({ abi: S.abi, bytecode: "0x" + S.evm.bytecode.object, args: [await R("manager"), LATCH, await R("hooks"), bb] }) })).contractAddress;
};
// the local node answers a transaction that reverts with an error (it is mined and changes nothing): read that as "reverted"
const atkRun = async (atk, x, what) => {
  let hash;
  try { hash = await w(me).writeContract({ address: atk, abi: S.abi, functionName: "run", args: [x, what], value: what === 3 ? 0n : x, gas: 8_000_000n }); }
  catch (e) { if (/revert/i.test(String(e?.message) + String(e?.details))) return { status: "reverted", error: errName(e) }; throw e; }
  return pub.waitForTransactionReceipt({ hash });
};

test("a front-run in the buy's own transaction only makes that call fail: nothing is paid, pacing and window stay, the next buy runs", async () => {
  for (const x of ["0.05", "1", "20", "100"].map((s) => parseEther(s))) {
    await isolated(async () => {
      await tc.setBalance({ address: me.address, value: parseEther("1000") });
      await tc.setBalance({ address: bb, value: parseEther("50") });
      await tick(16 * 60);
      await poke();
      const ref = await R("refSqrt"), atk = await atkDeploy(), s0 = await state();
      const r = await atkRun(atk, x, 0);
      if (r.status === "success") {
        const bought = ev(r, "Bought");
        assert.equal(bought.length, 1);
        assert.ok(bought[0].args.sqrtPriceAfter >= (ref * 9950n) / 10000n, "the buy never goes below the reference limit");
        console.log(`front-run ${Number(x) / 1e18} HYPE: bought ${bought[0].args.latchBought} LATCH for ${bought[0].args.hypeSpent} wei, within the limit`);
      } else {
        assert.deepEqual(await state(), s0, "a refused buy changes nothing: no lockers' payment, no pacing, the window stays");
        const ok = await call(anyone, "buy"); // the next block, at the pool's real price
        assert.equal(ev(ok, "Bought").length, 1);
        console.log(`front-run ${Number(x) / 1e18} HYPE: the sandwich reverted; the next buy bought ${ev(ok, "Bought")[0].args.latchBought} LATCH`);
      }
    });
  }
});

test("a low reference poked inside one transaction is overruled by the next fair poke", async () => {
  await isolated(async () => {
    await tc.setBalance({ address: me.address, value: parseEther("1000") });
    await tick(16 * 60);
    const fair = await R("sqrtPrice");
    const atk = await atkDeploy();
    const r = await atkRun(atk, parseEther("5"), 1); // push down, poke, push back: opens the window low
    assert.equal(r.status, "success");
    const low = await R("refSqrt");
    assert.ok(low < (fair * 9950n) / 10000n, "the poke recorded the pushed price");
    await call(anyone, "poke"); // the runner's poke in the same window, at the real price
    assert.ok((await R("refSqrt")) >= (fair * 9990n) / 10000n, "the reference is back at the fair price");
    await tick(2 * 60);
    const s0 = await state();
    const sw = await atkRun(atk, parseEther("20"), 0); // and now the sandwich around buy() has no room
    assert.equal(sw.status, "reverted");
    assert.deepEqual(await state(), s0);
  });
});

test("a high reference poked inside one transaction stops buys only until its window closes; it moves no HYPE", async () => {
  await isolated(async () => {
    await tc.setBalance({ address: me.address, value: parseEther("1000") });
    await tick(16 * 60);
    const atk = await atkDeploy();
    assert.equal((await atkRun(atk, parseEther("5"), 2)).status, "success"); // hold some LATCH
    const r = await atkRun(atk, 0n, 3); // sell it, poke, buy it back: opens the window high
    assert.equal(r.status, "success");
    await tick(2 * 60);
    const s0 = await state();
    assert.equal(await callErr("buy"), "TooFar");
    assert.deepEqual(await state(), s0);
    await tick(8 * 60 + 1);
    await poke(); // a new window at the fair price
    assert.equal(ev(await call(anyone, "buy"), "Bought").length, 1);
  });
});

test("a pool that refuses every size: buys revert (NoFill) until no LATCH has been bought for 7 days; then the lockers' half goes out, never more than half of all HYPE received", async () => {
  await isolated(async () => {
    await tick(16 * 60);
    await poke();
    await tc.setCode({ address: await R("hooks"), bytecode: "0x60006000fd" }); // the pool's hook now reverts every swap, as a refusal does
    const s0 = await state();
    assert.equal(await callErr("buy"), "NoFill");
    await tick(7 * 86400);
    await poke();
    const before = await pub.getBalance({ address: bb });
    const [hype] = await R("buyQuote");
    const r = await call(anyone, "buy");
    assert.equal(ev(r, "Bought").length, 0);
    assert.equal(ev(r, "BuySkipped")[0].args.hype, hype - hype / 2n);
    assert.equal(ev(r, "ToLockers")[0].args.hype, hype / 2n);
    assert.equal(before - (await pub.getBalance({ address: bb })), hype / 2n);
    assert.equal(await callErr("buy"), "TooSoon", "the pacing still holds");
    for (let i = 0; i < 40; i++) { await tick(15 * 60); await call(anyone, "poke"); await tick(2 * 60); await call(anyone, "buy"); }
    const sent = await R("totalHypeToLockers"), spent = await R("totalHypeSpent"), bal = await pub.getBalance({ address: bb });
    assert.ok(sent * 2n <= bal + spent + sent, "lockers never get more than half of all HYPE received");
    assert.ok(sent * 2n >= bal + spent + sent - parseEther("0.01"), "and they do get their half");
    assert.ok(s0.toLockers <= sent);
    console.log(`dead pool, 41 rounds: ${sent} wei to lockers, ${bal} wei waits for a pool that trades`);
  });
});
