// The Latch Hub against the real tokens and pools on a private fork of Elysium mainnet: imports TEST (rules pad,
// Uniswap v3), TEST2 (pairing pad, Uniswap v3) and LATCH (Montra, Uniswap v4 with Montra's hook), runs deposits,
// buybacks, the floor, locks, and connects all three in one alliance signed by their real stewards.
// Run: node --test test/hub.fork.mjs     (reads mainnet; sends nothing to it)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, parseAbi, decodeEventLog, getContractAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const PORT = 18549, RPC = `http://127.0.0.1:${PORT}`;
const WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81", FACTORY = "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f", PM = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1";
const LATCH = "0x6940e31950470d61731a79bd0C9aA556b4Aa8EF4", TEST = "0x77429a6c5aD74D8E768F0012F7f96314d06C1036", TEST2 = "0x97BC3602E7cC5962f5C1887fcAF87630F2B264F7";
const TEST_POOL = "0x0724945DF9A2CD87Af14C1234d86be0061fa0ABe", TEST2_POOL = "0xAE7dba60278f0163617E50B16b75f9C656bB76De";
const FEE = 8388608, SPACING = 200, HOOK = "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC", DEAD = "0x000000000000000000000000000000000000dEaD";
const DEPLOY_KEY = "0xA37a48C9e395760ffA1d142576d927A4949Acf1f", LATCH_CREATOR = "0x2bB8312ca9347bbF1c0C2178D62eC2621998f4e5";
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Hub = A("LatchHub"), Locks = A("LatchLocks"), Lend = A("LatchLend"), All = A("LatchAlliances");
const ERRS = [Hub, Locks, Lend, All].flatMap((x) => x.abi.filter((e) => e.type === "error"));
for (const x of [Hub, Locks, Lend, All]) x.abi = [...x.abi, ...ERRS.filter((e) => !x.abi.some((y) => y.type === "error" && y.name === e.name))];
const ERC = parseAbi(["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)"]);
const me = privateKeyToAccount(generatePrivateKey()), keeper = privateKeyToAccount(generatePrivateKey());
const chain = { id: 31337, name: "fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 180_000 }) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC, { timeout: 180_000 }) });
let node, hub, locks, lend, all;
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const H = (fn, args) => read(hub, Hub.abi, fn, args);
async function send(a, address, abi, functionName, args = [], value) {
  const r = await pub.waitForTransactionReceipt({ hash: await w(a).writeContract({ address, abi, functionName, args, value, gas: 6_000_000n }) });
  assert.equal(r.status, "success", `${functionName} reverted`);
  return r;
}
async function as(addr, fn) { await tc.impersonateAccount({ address: addr }); await tc.setBalance({ address: addr, value: parseEther("100") }); try { return await fn(addr); } finally { await tc.stopImpersonatingAccount({ address: addr }); } }
const tick = async (s) => { await tc.increaseTime({ seconds: s }); await tc.mine({ blocks: 1 }); };
const bal = (t, a) => read(t, ERC, "balanceOf", [a]);
const events = (r, abi, name) => r.logs.map((l) => { try { return decodeEventLog({ abi, ...l }); } catch { return null; } }).filter((x) => x?.eventName === name);

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", env: { ...process.env, FORK_URL: "https://rpc.elysium.kinetiq.xyz" }, detached: true });
  for (let i = 0; i < 180; i++) { try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 1000)); } }
  for (const a of [me, keeper]) await tc.setBalance({ address: a.address, value: parseEther("1000") });
  const n = await pub.getTransactionCount({ address: me.address });
  const at = (k) => getContractAddress({ from: me.address, nonce: BigInt(n + k) });
  const dep = async (art, args) => (await pub.waitForTransactionReceipt({ hash: await w(me).deployContract({ abi: art.abi, bytecode: art.bytecode, args }) })).contractAddress;
  hub = await dep(Hub, [WHYPE, FACTORY, PM, HOOK, at(1), at(3)]);
  locks = await dep(Locks, [hub, at(2), DEPLOY_KEY]);
  lend = await dep(Lend, [locks]);
  all = await dep(All, [hub]);
});
after(() => { try { process.kill(-node.pid); } catch { node?.kill(); } });

test("imports TEST and TEST2 (Uniswap v3) and LATCH (Uniswap v4, Montra's hook); stewards are their creators", async () => {
  await as(DEPLOY_KEY, (a) => send({ address: a, type: "json-rpc" }, hub, Hub.abi, "importV3", [TEST, TEST_POOL]));
  await as(DEPLOY_KEY, (a) => send({ address: a, type: "json-rpc" }, hub, Hub.abi, "importV3", [TEST2, TEST2_POOL]));
  await send(keeper, hub, Hub.abi, "importV4", [LATCH, FEE, SPACING, HOOK]); // anyone can connect any token
  assert.equal((await H("stewardOf", [TEST])).toLowerCase(), DEPLOY_KEY.toLowerCase());
  assert.equal((await H("stewardOf", [TEST2])).toLowerCase(), DEPLOY_KEY.toLowerCase());
  assert.equal((await H("stewardOf", [LATCH])).toLowerCase(), LATCH_CREATOR.toLowerCase());
  for (const t of [TEST, TEST2, LATCH]) {
    const p = await H("spotPrice", [t]);
    assert.ok(p > 0n, "price read");
    console.log(`  ${t.slice(0, 8)} spot ${Number(p) / 1e18} HYPE per token`);
  }
});

test("deposits and buybacks on all three pools burn real coins", async () => {
  for (let i = 0; i < 2; i++) { await tick(3601); for (const t of [TEST, TEST2, LATCH]) await send(keeper, hub, Hub.abi, "poke", [t]); }
  for (const t of [TEST, TEST2, LATCH]) {
    await send(me, hub, Hub.abi, "deposit", [t, 2000, 6000, 2000, 0], parseEther("2"));
    const d0 = await bal(t, DEAD), p0 = await H("spotPrice", [t]);
    const r = await send(keeper, hub, Hub.abi, "buyback", [t]);
    const ev = events(r, Hub.abi, "BoughtBack")[0].args;
    console.log(`  ${t.slice(0, 8)} buyback spent ${Number(ev.hypeSpent) / 1e18} HYPE → ${Number(ev.tokensBought) / 1e18} burned, gas ${r.gasUsed}`);
    assert.ok(ev.tokensBought > 0n && (await bal(t, DEAD)) - d0 === ev.tokensBurned);
    const p1 = await H("spotPrice", [t]);
    assert.ok(p1 >= p0 && p1 <= (p0 * 10101n) / 10000n, "price moved at most ~1%");
  }
  let owe = 0n;
  for (const t of [TEST, TEST2, LATCH]) { const c = await H("coin", [t]); owe += c.buybackPot + c.floor; }
  assert.equal(await pub.getBalance({ address: hub }), owe, "hub holds exactly its pots and floors");
});

test("LATCH: lock, rewards, redeem against the floor", async () => {
  // a holder gets LATCH from the pool manager's balance (fork only)
  const holder = privateKeyToAccount(generatePrivateKey());
  await tc.setBalance({ address: holder.address, value: parseEther("10") });
  await as(PM, (a) => send({ address: a, type: "json-rpc" }, LATCH, ERC, "transfer", [holder.address, 2_000_000n * 10n ** 18n]));
  await send(holder, LATCH, ERC, "approve", [locks, 2n ** 255n]);
  const r = await send(holder, locks, Locks.abi, "lock", [LATCH, 1_000_000n * 10n ** 18n, 365n * 86400n]);
  const id = events(r, Locks.abi, "Locked")[0].args.id;
  await send(me, hub, Hub.abi, "deposit", [LATCH, 10000, 0, 0, 0], parseEther("0.4"));
  const pending = (await read(locks, Locks.abi, "earned", [id]));
  assert.ok(pending > parseEther("0.399"), "the lock earns the rewards share");
  await send(holder, LATCH, ERC, "approve", [hub, 2n ** 255n]);
  const fp = await H("floorPrice", [LATCH]);
  const h0 = await pub.getBalance({ address: holder.address });
  const rr = await send(holder, hub, Hub.abi, "redeem", [LATCH, 100_000n * 10n ** 18n, 1n]);
  const out = events(rr, Hub.abi, "Redeemed")[0].args.hype;
  console.log(`  floor ${Number(fp) / 1e18} HYPE per LATCH; redeemed 100k LATCH for ${Number(out) / 1e18} HYPE; lock reward ${Number(pending) / 1e18}`);
  assert.ok(out > 0n && (await H("floorPrice", [LATCH])) >= fp);
});

test("connects TEST, TEST2 and LATCH in one alliance signed by their stewards; one run buys back all three", async () => {
  const r = await as(DEPLOY_KEY, (a) => send({ address: a, type: "json-rpc" }, all, All.abi, "propose", [[TEST, TEST2, LATCH], 5000]));
  const id = events(r, All.abi, "Proposed")[0].args.id;
  await as(DEPLOY_KEY, (a) => send({ address: a, type: "json-rpc" }, all, All.abi, "sign", [id, TEST2]));
  assert.equal(await read(all, All.abi, "activeOf", [LATCH]), 0n, "not active until LATCH's steward signs");
  await as(LATCH_CREATOR, (a) => send({ address: a, type: "json-rpc" }, all, All.abi, "sign", [id, LATCH]));
  for (const t of [TEST, TEST2, LATCH]) assert.equal(await read(all, All.abi, "activeOf", [t]), id);
  await send(me, hub, Hub.abi, "deposit", [LATCH, 0, 0, 0, 10000], parseEther("3"));
  await tick(3601); for (const t of [TEST, TEST2, LATCH]) await send(keeper, hub, Hub.abi, "poke", [t]);
  const rr = await send(keeper, all, All.abi, "run", [id]);
  console.log(`  alliance run gas ${rr.gasUsed}`);
  let n = 0;
  for (const t of [TEST, TEST2, LATCH]) {
    const got = await read(all, All.abi, "bought", [id, t]);
    if (got > 0n) n++;
    console.log(`  ${t.slice(0, 8)} alliance bought ${Number(got) / 1e18}${got ? "" : " (out of its price band this hour: sits out)"}`);
    assert.equal(await bal(t, all), got - got / 2n, "half held in the shared treasury");
  }
  assert.ok((await read(all, All.abi, "bought", [id, LATCH])) > 0n, "LATCH bought");
  assert.ok(n === 3, "all three bought this hour");
});
