// Wallet phase 4: LatchVaultMover on a private copy of Elysium (a local Hardhat fork; nothing is sent to Elysium itself),
// against the live vault v2 factory. Contract: a new vault made and filled in one transaction, a top-up of an existing
// one, someone else's approval unusable, a refusing coin stopping the whole move, bad input, stray HYPE, a coin with a
// fee, a coin that calls back in. Pages: the vault signer v2 shows the vault as a code, and the wallet (with the local
// test wallet standing in for Rabby or MetaMask) reads it and moves HYPE and a coin in.
// Needs node scripts/compile.mjs, Playwright (PLAYWRIGHT=...) and the site built (bash deploy.sh --local).
// Run from pq/:  APP=/path/to/repo node --test test/mover.fork.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, parseAbi, decodeEventLog, getAddress, keccak256 } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import * as S from "../js/signer-v2.mjs";
import * as Q from "../js/qrlink.mjs";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT || "playwright");
const APP = process.env.APP || new URL("../..", import.meta.url).pathname;
const PORT = Number(process.env.PORT || 18599), RPC = `http://127.0.0.1:${PORT}`, WEB = 18799;
const SIGNER = new URL("../dist/latch-vault-signer-v2.html", import.meta.url).href;
const chain = { id: 31337, name: "elysium-fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 120_000 }) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC, { timeout: 120_000 }) });
const E = parseEther;
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Mover = A("LatchVaultMover"), Coin = A("MockCoin"), Fee = A("FeeCoin"), Refuse = A("RefuseCoin"), Reenter = A("ReenterCoin"), NoRet = A("NoReturnCoin"), Factory = A("LatchPQVaultFactoryV2");
const MoverAbi = [...Mover.abi, ...Factory.abi.filter((x) => x.type === "error"), ...Coin.abi.filter((x) => x.type === "error")];
const LIVE = { factory: "0x37167ebc315D13e760cc2B51B22dde76a7781ac5", impl: "0xcdc70BE7961255AD357700547aE3FF854c3De089", v5: "0x4854E3372aD21ABc0F8D7EEB7B674f42F8B4BaaF", v6: "0x03A15953DC5E20D19cc7c40d389fC7C15e96e4E3", whype: "0xbA876237B0F021A6c6D852d6c26E107997cC5E81" };
const acct = () => privateKeyToAccount(generatePrivateKey());
const [dep, alice, bob] = [acct(), acct(), acct()];
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC, { timeout: 120_000 }) });
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function allowance(address,address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"]);
const FACTORY = parseAbi(["function isVault(address) view returns (bool)"]);
const PHRASE = S.newPhrase(new Uint8Array(32).fill(23));
let node, web, browser, mover, coin, fee, refuse, reenter, noret;

async function deploy(art, args = []) {
  const r = await pub.waitForTransactionReceipt({ hash: await w(dep).deployContract({ abi: art.abi, bytecode: art.bytecode, args }) });
  assert.equal(r.status, "success");
  return r.contractAddress;
}
async function call(from, address, abi, functionName, args = [], value) {
  await pub.simulateContract({ account: from, address, abi, functionName, args, value });
  const r = await pub.waitForTransactionReceipt({ hash: await w(from).writeContract({ address, abi, functionName, args, value, gas: 5_000_000n }) });
  assert.equal(r.status, "success", `${functionName} reverted`);
  return r;
}
const reverts = (p, name) => assert.rejects(p, (e) => { if (name && !String(e.message).includes(name)) { console.error(String(e.message).slice(0, 500)); return false; } return true; });
const bal = (t, a) => pub.readContract({ address: t, abi: ERC20, functionName: "balanceOf", args: [a] });
const policy = (j, opts = { startLocked: true }) => { const m = S.masterFrom(PHRASE); return S.policy(S.coldKey(m, 31337, j), m, 31337, j, opts); };
const where = (P) => pub.readContract({ address: LIVE.factory, abi: Factory.abi, functionName: "vaultAddress", args: [P] });
const moved = (r) => r.logs.filter((l) => l.address.toLowerCase() === mover.toLowerCase()).map((l) => decodeEventLog({ abi: Mover.abi, data: l.data, topics: l.topics }).args)[0];
let P0, V0;

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", detached: true, env: { ...process.env, FORK_URL: "https://rpc.elysium.kinetiq.xyz" } });
  for (let i = 0; i < 240; i++) { try { await pub.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  for (const a of [dep, alice, bob]) await tc.setBalance({ address: a.address, value: E("100") });
  await tc.mine({ blocks: 1 }); // until the fork mines a block, view calls see Elysium's chain id and transactions 31337
  mover = await deploy(Mover, [LIVE.factory]);
  coin = await deploy(Coin); fee = await deploy(Fee); refuse = await deploy(Refuse); reenter = await deploy(Reenter); noret = await deploy(NoRet);
  await call(dep, noret, NoRet.abi, "transfer", [alice.address, E("1000")]);
  await call(dep, coin, Coin.abi, "mint", [alice.address, E("1000")]);
  for (const t of [fee, refuse, reenter]) await call(dep, t, ERC20, "transfer", [alice.address, E("1000")]);
  P0 = policy(0); V0 = await where(P0);
});
after(async () => { await browser?.close().catch(() => {}); for (const p of [node, web]) try { if (p) process.kill(-p.pid); } catch {} });

test("one transaction makes the vault and moves HYPE and coins in; nothing is left behind or approved", async () => {
  assert.equal(await pub.getCode({ address: V0 }), undefined);
  await call(alice, coin, ERC20, "approve", [mover, E("300")]);
  await call(alice, fee, ERC20, "approve", [mover, E("100")]);
  const r = await call(alice, mover, MoverAbi, "moveIn", [P0, [coin, fee], [E("300"), E("100")]], E("2"));
  console.log(`gas: make + 2 coins + HYPE ${r.gasUsed}`);
  const ev = moved(r);
  assert.equal(ev.vault, V0); assert.equal(ev.made, true); assert.equal(ev.from, alice.address); assert.equal(ev.hype, E("2"));
  assert.equal(await pub.readContract({ address: LIVE.factory, abi: FACTORY, functionName: "isVault", args: [V0] }), true);
  assert.equal(await pub.getBalance({ address: V0 }), E("2"));
  assert.equal(await bal(coin, V0), E("300"));
  assert.equal(await bal(fee, V0), E("99"), "a coin with a fee arrives less its fee");
  assert.equal(await pub.getBalance({ address: mover }), 0n);
  for (const t of [coin, fee]) { assert.equal(await bal(t, mover), 0n); assert.equal(await pub.readContract({ address: t, abi: ERC20, functionName: "allowance", args: [alice.address, mover] }), 0n); }
});

test("an existing vault is topped up without a second deploy; HYPE alone works", async () => {
  const r = await call(alice, mover, MoverAbi, "moveIn", [P0, [], []], E("1"));
  assert.equal(moved(r).made, false);
  assert.equal(await pub.getBalance({ address: V0 }), E("3"));
});

test("an approval can be used only by the wallet that gave it", async () => {
  await call(alice, coin, ERC20, "approve", [mover, E("50")]);
  // bob lists alice's coin: the mover pulls from bob, who has none
  await reverts(pub.simulateContract({ account: bob, address: mover, abi: MoverAbi, functionName: "moveIn", args: [P0, [coin], [E("50")]] }), "ERC20InsufficientAllowance");
  assert.equal(await bal(coin, alice.address), E("700"));
  await call(alice, coin, ERC20, "approve", [mover, 0n]);
});

test("a refusing coin stops the whole move: the HYPE and the other coins stay put", async () => {
  await call(dep, refuse, Refuse.abi, "block_", [V0]);
  await call(alice, coin, ERC20, "approve", [mover, E("10")]);
  await call(alice, refuse, ERC20, "approve", [mover, E("10")]);
  await reverts(pub.simulateContract({ account: alice, address: mover, abi: MoverAbi, functionName: "moveIn", args: [P0, [coin, refuse], [E("10"), E("10")]], value: E("1") }), "refused");
  assert.equal(await pub.getBalance({ address: V0 }), E("3"));
  assert.equal(await bal(coin, V0), E("300"));
});

test("bad input: lists of different lengths, an invalid policy, HYPE sent straight to the mover", async () => {
  await reverts(pub.simulateContract({ account: alice, address: mover, abi: MoverAbi, functionName: "moveIn", args: [P0, [coin], []] }), "LengthMismatch");
  const bad = { ...policy(1), owner: alice.address }; // LOCKED with an owner is invalid
  await reverts(pub.simulateContract({ account: alice, address: mover, abi: MoverAbi, functionName: "moveIn", args: [bad, [], []], value: E("1") }), "BadPolicy");
  await reverts(pub.estimateGas({ account: alice, to: mover, value: E("1") }));
});

test("a coin that calls back into the mover mid-move can't take the HYPE of the move in progress", async () => {
  const P2 = policy(2), V2 = await where(P2);
  await call(alice, reenter, Reenter.abi, "arm", [mover, P0, [], []]); // the callback moves into vault 0, with nothing
  await call(alice, reenter, ERC20, "approve", [mover, E("5")]);
  const before0 = await pub.getBalance({ address: V0 });
  await call(alice, mover, MoverAbi, "moveIn", [P2, [reenter], [E("5")]], E("4"));
  assert.equal(await pub.getBalance({ address: V2 }), E("4"));
  assert.equal(await bal(reenter, V2), E("5"));
  assert.equal(await pub.getBalance({ address: V0 }), before0);
  assert.equal(await pub.getBalance({ address: mover }), 0n);
});

test("a callback can't use the user's other approvals: it lists the user's approved coin and the whole move reverts", async () => {
  const P4 = policy(4);
  await call(alice, coin, ERC20, "approve", [mover, E("20")]);
  await call(alice, reenter, Reenter.abi, "arm", [mover, P0, [coin], [E("20")]]);
  await call(alice, reenter, ERC20, "approve", [mover, E("5")]);
  await reverts(pub.simulateContract({ account: alice, address: mover, abi: MoverAbi, functionName: "moveIn", args: [P4, [reenter], [E("5")]], value: E("1") }), "ERC20InsufficientAllowance");
  assert.equal(await pub.readContract({ address: coin, abi: ERC20, functionName: "allowance", args: [alice.address, mover] }), E("20"));
  await call(alice, coin, ERC20, "approve", [mover, 0n]);
  await call(alice, reenter, Reenter.abi, "arm", [mover, P0, [], []]);
  await call(alice, reenter, ERC20, "approve", [mover, 0n]);
});

test("odd tokens: one that returns nothing moves; an address with no code reverts", async () => {
  await call(alice, noret, NoRet.abi, "approve", [mover, E("7")]);
  await call(alice, mover, MoverAbi, "moveIn", [P0, [noret], [E("7")]]);
  assert.equal(await pub.readContract({ address: noret, abi: NoRet.abi, functionName: "balanceOf", args: [V0] }), E("7"));
  await reverts(pub.simulateContract({ account: alice, address: mover, abi: MoverAbi, functionName: "moveIn", args: [P0, [acct().address], [1n]] }), "SafeERC20FailedOperation");
});

test("a GUARDED vault (owner wallet, 48-hour delay) is made and filled the same way", async () => {
  const PG = policy(5, { owner: alice.address, delay: 48 * 3600 }), VG = await where(PG);
  await call(alice, coin, ERC20, "approve", [mover, E("9")]);
  const r = await call(alice, mover, MoverAbi, "moveIn", [PG, [coin], [E("9")]], E("1"));
  assert.equal(moved(r).made, true);
  assert.equal(await bal(coin, VG), E("9"));
  assert.equal(await pub.getBalance({ address: VG }), E("1"));
});

test("pages: refusals, a refusing coin, a front-run deploy, then the move; warnings for someone else's vault", async () => {
  web = spawn("python3", ["tools/preview_proxy.py", String(WEB)], { cwd: APP, stdio: "ignore", detached: true });
  browser = await chromium.launch();
  const pg = async (ctx = browser) => { const p = await ctx.newPage({ viewport: { width: 1280, height: 1000 } }); p.on("pageerror", (e) => console.error("page error:", e.message)); return p; };
  const waitText = (p, id, re, timeout = 240000) => p.waitForFunction(([i, s]) => new RegExp(s).test(document.getElementById(i)?.textContent || ""), [id, re.source], { timeout });
  const msgOf = (p) => p.locator("#wm-msg").textContent();

  // the signer: phrase, vault number 3 (not made yet), show it
  const signer = await pg();
  await signer.goto(SIGNER);
  await signer.fill("#phrase", PHRASE);
  await signer.click("#restore");
  await signer.selectOption("#chain", "31337");
  await signer.fill("#index", "3");
  await signer.fill("#factory", LIVE.factory);
  await signer.fill("#impl", LIVE.impl);
  await signer.click("#keygen");
  await waitText(signer, "keymsg", /Key built/);
  const V3 = (await signer.locator("#vault").textContent()).trim(), P3 = policy(3);
  assert.equal(V3, await where(P3));
  const policyBox = await signer.locator("#policy").textContent();
  await signer.click("#polshow");
  const code = await signer.locator("#polcode").getAttribute("data-frames");
  assert.match(code, /^LQ1:/);
  const msg = Q.readText(code);
  assert.equal(msg.t, "pol"); assert.equal(msg.vault, V3);
  const recode = (m) => Q.asText(Q.frames(m));

  // the wallet, with the local test wallet as the user's Rabby
  const key = generatePrivateKey(), me = privateKeyToAccount(key);
  await tc.setBalance({ address: me.address, value: E("5") });
  await call(dep, coin, Coin.abi, "mint", [me.address, E("250")]);
  await call(dep, refuse, ERC20, "transfer", [me.address, E("10")]);
  await call(dep, refuse, Refuse.abi, "block_", [V3]);
  const url = `http://127.0.0.1:${WEB}/wallet.html?rpc=${encodeURIComponent(RPC)}&chain=31337&v5=${LIVE.v5}&v6=${LIVE.v6}&pqf2=${LIVE.factory}&pqi2=${LIVE.impl}&whype=${LIVE.whype}&mover=${mover}&testkey=${key}`;
  const wallet = await pg();
  await wallet.goto(url);
  await wallet.waitForSelector("#wm", { state: "visible", timeout: 60000 });
  await wallet.click("#wm-pastebtn");
  const tryCode = async (text, re) => { await wallet.fill("#wm-text", text); await wallet.click("#wm-read"); await waitText(wallet, "wm-msg", re, 60000); assert.equal(await wallet.locator("#wm-from").isHidden(), true); };

  // refusals (review 29 M-1, N-8): a bare Policy box, another chain, another factory, a vault that doesn't match, bad watchers
  await tryCode(policyBox, /starts LQ1:/);
  await tryCode(recode({ ...msg, chain: 99801 }), /is for chain 99801/);
  await tryCode(recode({ ...msg, factory: acct().address }), /not Latch's/);
  await tryCode(recode({ ...msg, vault: V0 }), /Don't use either/);
  await tryCode(recode({ ...msg, policy: { ...msg.policy, freezeHashes: ["<img src=x onerror=alert(1)>"] } }), /watcher list isn't valid/);
  await tryCode(recode({ ...msg, vault: undefined }), /incomplete/);

  // the real code
  await wallet.fill("#wm-text", code); await wallet.click("#wm-read");
  await waitText(wallet, "wm-vt", /doesn't exist yet/);
  assert.match(await wallet.locator("#wm-vt").textContent(), new RegExp(V3));
  assert.match(await wallet.locator("#wm-vt").textContent(), /LOCKED/);
  assert.equal(await wallet.locator("#wm-warn").isHidden(), true, "a new LOCKED vault needs no warning");
  await wallet.click("#wm-connect");
  await waitText(wallet, "wm-hhave", /holds 5(\.0+)? HYPE/);
  for (const t of [coin, refuse]) { await wallet.fill("#wm-other", t); await wallet.click("#wm-add"); await wallet.waitForSelector(`input[data-amt="${getAddress(t)}"]`); }
  assert.equal(await wallet.locator(`input[data-c="${getAddress(coin)}"]`).isChecked(), false, "coins start unticked (N-7)");
  await wallet.check(`input[data-c="${getAddress(coin)}"]`);
  await wallet.fill(`input[data-amt="${getAddress(coin)}"]`, "200");
  await wallet.check(`input[data-c="${getAddress(refuse)}"]`);

  // too much HYPE, then a coin that refuses: both stop before any approval
  await wallet.fill("#wm-hype", "4.995");
  await wallet.click("#wm-go");
  await waitText(wallet, "wm-msg", /less than 0\.01 HYPE for gas/);
  await wallet.fill("#wm-hype", "3");
  await wallet.click("#wm-go");
  await waitText(wallet, "wm-msg", /NO refuses to move to the vault/);
  assert.equal(await pub.readContract({ address: coin, abi: ERC20, functionName: "allowance", args: [me.address, mover] }), 0n);
  await wallet.uncheck(`input[data-c="${getAddress(refuse)}"]`);

  // someone makes the vault between reading the code and the move: the move still lands, and says it added to it
  await call(bob, LIVE.factory, Factory.abi, "deploy", [P3]);
  const before = await msgOf(wallet);
  await wallet.click("#wm-go");
  await wallet.waitForFunction((b) => { const t = document.getElementById("wm-msg").textContent; return t !== b && !/^(Checking|Approve|Confirm)/.test(t); }, before, { timeout: 240000 });
  const done = await msgOf(wallet);
  assert.match(done, /^Moved in\. 3(\.0+)? HYPE and COIN are in/, done);
  assert.equal(await pub.getBalance({ address: V3 }), E("3"));
  assert.equal(await bal(coin, V3), E("200"));
  assert.equal(await bal(coin, me.address), E("50"));
  assert.equal(await pub.readContract({ address: coin, abi: ERC20, functionName: "allowance", args: [me.address, mover] }), 0n);
  await waitText(wallet, "wv-title", /Vault 0x/);
  assert.match(await wallet.locator("#wl-list").textContent(), new RegExp(V3.slice(0, 6)));

  // a fresh browser (nothing saved) reading the same code: the vault exists and isn't saved, so it needs the tick (L-1)
  const other = await browser.newContext();
  const w2 = await pg(other);
  await w2.goto(url);
  await w2.waitForSelector("#wm", { state: "visible", timeout: 60000 });
  await w2.click("#wm-pastebtn");
  await w2.fill("#wm-text", code); await w2.click("#wm-read");
  await waitText(w2, "wm-wt", /made before, and it isn't one of the vaults saved/);
  await w2.click("#wm-connect");
  await waitText(w2, "wm-hhave", /holds/);
  await w2.fill("#wm-hype", "0.1");
  await w2.click("#wm-go");
  await waitText(w2, "wm-msg", /Read the warning/);
  assert.equal(await pub.getBalance({ address: V3 }), E("3"));
  await w2.check("#wm-ok");
  await w2.click("#wm-go");
  await waitText(w2, "wm-msg", /^Moved in|refuses|reverted|rejected|Error|error/);
  assert.match(await msgOf(w2), /^Moved in\. 0\.10* HYPE are in/);

  // a GUARDED vault whose owner isn't the connected wallet: warned too
  const PG = policy(5, { owner: alice.address, delay: 48 * 3600 });
  await w2.fill("#wm-text", recode({ ...msg, vault: await where(PG), policy: PG })); await w2.click("#wm-read");
  await waitText(w2, "wm-wt", new RegExp(`GUARDED by the wallet ${alice.address}, which isn't the wallet connected here`));
  await other.close();

  // What is private: the reads line, a refused RPC address, then your own RPC (PLAN-PRIVACY P1)
  {
    const ctx = await browser.newContext(), p = await pg(ctx);
    await p.goto(url);
    await waitText(p, "wp-list", /Local test mode/);
    assert.match(await p.locator("#wp-list").textContent(), /never touch the wallet page/);
    const googleFonts = (await p.locator('link[href*="fonts.googleapis.com"]').count()) > 0;
    assert.match(await p.locator("#wp-list").textContent(), googleFonts ? /Fonts come from Google Fonts/ : /load nothing from other sites/);
    await p.locator("#wp summary").click();
    await p.fill("#wp-rpc", "http://example.com:8545");
    await p.click("#wp-save");
    await waitText(p, "wp-msg", /Use an https address/);
    await p.fill("#wp-rpc", RPC);
    await p.click("#wp-save");
    await p.waitForURL(/wallet\.html/); await p.waitForTimeout(3000);
    await waitText(p, "wp-list", /your own RPC \(127\.0\.0\.1:18599\)/);
    // pages ask no other site for anything
    const outside = [];
    p.on("request", (r) => { const h = new URL(r.url()).host; if (!/^127\.0\.0\.1(:\d+)?$/.test(h) && !(googleFonts && /^fonts\.(googleapis|gstatic)\.com$/.test(h))) outside.push(r.url()); });
    await p.reload(); await p.waitForTimeout(4000);
    assert.deepEqual(outside, [], outside.join(" "));
    await ctx.close();
  }

  // Move in shows only when the code at the mover address has the pinned hash (review 29 L-4)
  // (the switch from G-1 went on 2026-12-29: the proofs are done and the operator opened Move in to everyone)
  const hash = keccak256(await pub.getCode({ address: mover }));
  for (const [h, shown] of [[hash, true], ["0x" + "11".repeat(32), false]]) {
    const ctx = await browser.newContext(), p = await pg(ctx);
    await p.goto(`${url}&moverHash=${h}`);
    await p.waitForTimeout(8000);
    assert.equal(await p.locator("#wm").isVisible(), shown, `hash ${h}`);
    await ctx.close();
  }
});
