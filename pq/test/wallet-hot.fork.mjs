// Wallet phase 2 end to end, on a private copy of Elysium (a local Hardhat fork; nothing is sent to Elysium itself):
// the built wallet page (app/dist, served by tools/preview_proxy.py) against a LOCKED vault v2 made by the live
// factory. The page makes a gas account and a hot key; the 24-word key sets the hot key on the vault (signed here, as
// the vault signer would); the page then buys and sells SNOWBALL on the live v5 curve from the vault, refuses what
// passes the vault's limits before signing, and recovers a signed trade that couldn't be sent.
// Needs Playwright (PLAYWRIGHT=/path/to/node_modules/playwright) and the site built (bash deploy.sh --local).
// Run from pq/:  APP=/path/to/repo node --test test/wallet-hot.fork.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, parseAbi, encodeFunctionData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import * as S from "../js/signer-v2.mjs";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT || "playwright");
const APP = process.env.APP || new URL("../..", import.meta.url).pathname;
const PORT = Number(process.env.PORT || 18595), RPC = `http://127.0.0.1:${PORT}`, WEB = 18796;
const chain = { id: 31337, name: "elysium-fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 120_000 }) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC, { timeout: 120_000 }) });
const E = parseEther;
const relayer = privateKeyToAccount(generatePrivateKey());
const LIVE = {
  factory: "0x37167ebc315D13e760cc2B51B22dde76a7781ac5", impl: "0xcdc70BE7961255AD357700547aE3FF854c3De089",
  v5: "0x4854E3372aD21ABc0F8D7EEB7B674f42F8B4BaaF", v6: "0x03A15953DC5E20D19cc7c40d389fC7C15e96e4E3",
  whype: "0xbA876237B0F021A6c6D852d6c26E107997cC5E81", snowball: "0x53CAb6DF846099F7C987C9d093e736384cFE15b8",
};
const FACTORY = parseAbi(["function vaultAddress((uint8,bytes16,bytes32,address,uint32,bool,bool,bool,uint128,bytes32[])) view returns (address)", "function deploy((uint8,bytes16,bytes32,address,uint32,bool,bool,bool,uint128,bytes32[])) returns (address)", "function nextLeaf(bytes32) view returns (uint32)"]);
const VAULT = parseAbi(["function hot() view returns (uint8,bytes16,bytes32,uint128,uint16)", "function hotSpent() view returns (uint128)"]);
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const tuple = (P) => [P.alg, P.lmsI, P.lmsRoot, P.owner, P.delay, P.startLocked, P.lockOnCanary, P.committed, P.bounty, P.freezeHashes];
const PHRASE = S.newPhrase(new Uint8Array(32).fill(21));
let node, web, browser, page, vault, K, cj, url;

const text = (id) => page.locator(`#${id}`).textContent();
const waitText = (id, re, timeout = 180000) => page.waitForFunction(([i, s]) => new RegExp(s).test(document.getElementById(i)?.textContent || ""), [id, re.source], { timeout });
const snow = () => pub.readContract({ address: LIVE.snowball, abi: ERC20, functionName: "balanceOf", args: [vault] });

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", detached: true, env: { ...process.env, FORK_URL: "https://rpc.elysium.kinetiq.xyz" } });
  for (let i = 0; i < 240; i++) { try { await pub.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  web = spawn("python3", ["tools/preview_proxy.py", String(WEB)], { cwd: APP, stdio: "ignore", detached: true });
  await tc.setBalance({ address: relayer.address, value: E("10") });
  // until the fork mines a block of its own, view calls see Elysium's chain id (99901) and transactions see 31337
  await tc.mine({ blocks: 1 });
  // the vault: LOCKED, made by the live factory from a test phrase (key 0 on this chain)
  const master = S.masterFrom(PHRASE);
  K = S.coldKey(master, 31337, 0);
  const P = S.policy(K, master, 31337, 0, { startLocked: true });
  vault = await pub.readContract({ address: LIVE.factory, abi: FACTORY, functionName: "vaultAddress", args: [tuple(P)] });
  const w = createWalletClient({ account: relayer, chain, transport: http(RPC) });
  const dr = await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: LIVE.factory, abi: FACTORY, functionName: "deploy", args: [tuple(P)], gas: 5_000_000n }) });
  assert.equal(dr.status, "success");
  assert.ok((await pub.getCode({ address: vault }))?.length > 2, "the vault is at the address the factory gave");
  await tc.setBalance({ address: vault, value: E("3") });
  cj = S.newJournal("cold", vault, S.keyId(K));
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on("pageerror", (e) => console.error("page error:", e.message));
  page.on("console", (m) => { if (m.type() === "error") console.error("console:", m.text()); });
  url = `http://127.0.0.1:${WEB}/wallet.html?v=${vault}&coin=${LIVE.snowball}&rpc=${encodeURIComponent(RPC)}&chain=31337&v5=${LIVE.v5}&v6=${LIVE.v6}&pqf2=${LIVE.factory}&pqi2=${LIVE.impl}&whype=${LIVE.whype}`;
  await page.goto(url);
});
after(async () => { await browser?.close(); for (const p of [node, web]) try { process.kill(-p.pid); } catch {} });

async function relay(data) {
  const w = createWalletClient({ account: relayer, chain, transport: http(RPC) });
  const r = await pub.waitForTransactionReceipt({ hash: await w.sendTransaction({ to: vault, data, gas: 3_000_000n }) });
  assert.equal(r.status, "success");
}

test("a new vault LatchScan hasn't seen opens from the chain, with the trade and gas panels", async () => {
  await waitText("wv-sum", /LatchScan hasn't indexed it yet/);
  assert.equal(await page.locator("#wt").isVisible(), true);
  assert.equal(await page.locator("#wg").isVisible(), true);
  await waitText("wt-sum", /no hot key yet/);
});

test("gas account and hot key are made in the page; the 24 words set the hot key; the page sees it", async () => {
  await page.click("#wg-make");
  await waitText("wg-addr", /^0x[0-9a-fA-F]{40}$/);
  await tc.setBalance({ address: await text("wg-addr"), value: E("1") });
  await page.click("#wt-make");
  await waitText("wt-pkv", /root 0x/);
  const pk = (await text("wt-pkv")).trim().split("\n").map((l) => l.trim().split(/\s+/).pop());
  assert.equal(pk[0], "2");
  // the vault signer's "Set the hot key": 1 HYPE a day, 20% of each coin a day
  const now = Math.floor(Date.now() / 1000);
  const minedNext = Number(await pub.readContract({ address: LIVE.factory, abi: FACTORY, functionName: "nextLeaf", args: [S.keyId(K)] }));
  const data = S.payload.setHot({ alg: Number(pk[0]), I: pk[1], root: pk[2] }, E("1"), 2000);
  const o = S.sign(cj, K, { chainId: 31337, kind: S.KIND.SET_HOT, data, nowSec: now, deadline: now + 1800, minedNext, vault });
  await relay(encodeFunctionData({ abi: S.VAULT_ABI, functionName: "executePQ", args: [{ kind: S.KIND.SET_HOT, payload: data }, BigInt(o.deadline), o.sig] }));
  const h = await pub.readContract({ address: vault, abi: VAULT, functionName: "hot" });
  assert.equal(h[2], pk[2]);
  await page.reload();
  await waitText("wt-sum", /spend 1(\.0+)? HYPE a day/);
  assert.equal(await page.locator("#wt-form").isVisible(), true);
});

test("a buy over the daily limit is refused before signing; a buy within it runs from the vault", async () => {
  await page.fill("#wt-amt", "2");
  await waitText("wt-quote", /passes today's limit|holds/);
  assert.equal(await page.locator("#wt-go").isDisabled(), true);
  await page.fill("#wt-amt", "0.1");
  await waitText("wt-quote", /^Buy /);
  const before = await pub.getBalance({ address: vault });
  await page.click("#wt-go");
  await waitText("wt-msg", /^Done|not sent|refused|Couldn't|launcher/);
  assert.match(await text("wt-msg"), /^Done/);
  assert.ok((await snow()) > 0n, "the vault holds SNOWBALL");
  const spent = before - (await pub.getBalance({ address: vault }));
  assert.ok(spent > E("0.09") && spent <= E("0.102"), `spent ${spent}`);
  assert.equal(await pub.readContract({ address: vault, abi: VAULT, functionName: "hotSpent" }), spent);
});

test("a sell over the daily share is refused; a sell within it runs and the HYPE stays in the vault", async () => {
  await page.click('#wt .tabs2 button[data-side="sell"]');
  const held = await snow();
  await page.fill("#wt-amt", String(Number(held) / 1e18));
  await waitText("wt-quote", /daily share/);
  const tenth = held / 10n;
  await page.fill("#wt-amt", (Number(tenth) / 1e18).toFixed(6));
  await waitText("wt-quote", /^Sell /);
  const before = await pub.getBalance({ address: vault });
  await page.click("#wt-go");
  await waitText("wt-msg", /^Done|not sent|refused|Couldn't|launcher/);
  assert.match(await text("wt-msg"), /^Done/);
  assert.ok((await snow()) < held);
  assert.ok((await pub.getBalance({ address: vault })) > before, "the sale's HYPE came back to the vault");
});

test("a signed trade the gas account couldn't send waits; once there's gas, sending it again runs it", async () => {
  const gas = await text("wg-addr");
  await tc.setBalance({ address: gas, value: 0n });
  await tc.setNextBlockBaseFeePerGas({ baseFeePerGas: 1_000_000_000n });
  await page.click('#wt .tabs2 button[data-side="buy"]');
  await page.fill("#wt-amt", "0.05");
  await waitText("wt-quote", /^Buy /);
  const before = await snow();
  await page.click("#wt-go");
  await waitText("wt-msg", /not sent/);
  await waitText("wt-flight", /waiting to run/);
  await tc.setBalance({ address: gas, value: E("1") });
  await page.click("#wf-send");
  await waitText("wt-msg", /^Sent|refused|Couldn't/);
  assert.match(await text("wt-msg"), /^Sent/);
  assert.ok((await snow()) > before);
  await page.reload();
  await waitText("wt-sum", /spend 1(\.0+)? HYPE a day/);
  assert.equal(await page.locator("#wt-flight").isVisible(), false);
  await page.screenshot({ path: "/tmp/wallet-hot-1440.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  const wide = await page.evaluate(() => [document.documentElement.scrollWidth, [...document.querySelectorAll("body *")].filter((e) => e.getClientRects().length && e.getBoundingClientRect().right > 392).slice(-6).map((e) => `${e.tagName}#${e.id}.${e.className}`).join(" | ")]);
  assert.equal(wide[0], 390, `wider than the phone: ${wide[1]}`);
  await page.screenshot({ path: "/tmp/wallet-hot-390.png", fullPage: true });
});

test("the gas money can be taken out", async () => {
  const to = privateKeyToAccount(generatePrivateKey()).address;
  await page.evaluate(() => { document.querySelector("#wg-have details").open = true; });
  await page.fill("#wg-to", to);
  await page.click("#wg-out");
  await page.waitForFunction(() => /^0(\.0+)?$|^0\.0000/.test(document.getElementById("wg-bal").textContent), null, { timeout: 60000 });
  assert.ok((await pub.getBalance({ address: to })) > E("0.9"));
});

// ── the lock (PLAN-PRIVACY P1): a passphrase encrypts the vault list, hot keys and gas accounts in this browser ──
const rows = () => page.evaluate(() => new Promise((res) => {
  const r = indexedDB.open("latch-wallet");
  r.onsuccess = () => {
    const d = r.result, out = {}; let n = 0;
    for (const s of ["hot", "gas"]) { const q = d.transaction(s).objectStore(s).getAll(); q.onsuccess = () => { out[s] = q.result; if (++n === 2) { d.close(); res(out); } }; }
  };
}));
const PASS = "correct horse battery staple";

test("the gas top-up fills a 24-word HYPE send to the vault's own gas account", async () => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.click("#wg-top");
  assert.equal(await page.inputValue("#wc-act"), "hype");
  assert.equal(await page.inputValue("#wc-to"), await text("wg-addr"));
  assert.equal(await page.inputValue("#wc-amt"), "0.05");
  const a = page.locator("#wv-addr a").first();
  assert.equal(await a.getAttribute("href"), `scan?v=${vault}`);
  assert.equal(await page.locator('meta[name="referrer"]').getAttribute("content"), "no-referrer");
});

test("locking encrypts what the wallet keeps; a reload asks for the passphrase; the key still trades", async () => {
  await page.fill("#wl-addr", vault);
  await page.click("#wl-add");
  await page.waitForFunction((v) => document.getElementById("wl-list").textContent.includes(v.slice(0, 6)), vault);
  const gasAddr = (await text("wg-addr")).trim();
  const before = await rows();
  assert.ok(before.hot[0].seed && !before.hot[0].enc, "unlocked, the hot key is stored in the clear");
  assert.match(await text("wp-list"), /unencrypted/);
  await page.fill("#wk-new", "short");
  await page.fill("#wk-new2", "short");
  await page.click("#wk-set");
  await waitText("wk-msg", /at least 10/);
  await page.fill("#wk-new", PASS);
  await page.fill("#wk-new2", PASS);
  await page.fill("#wk-idle", "30");
  await page.click("#wk-set");
  await waitText("wk-msg", /^Locked\./, 60000);
  assert.match(await text("wp-list"), /encrypted with your passphrase/);
  const after = await rows();
  for (const s of ["hot", "gas"]) for (const r of after[s]) {
    assert.ok(r.enc && r.id, `${s} ${r.id} is sealed`);
    assert.deepEqual(Object.keys(r).sort(), ["enc", "id"]);
  }
  const ls = await page.evaluate(() => ({ ...localStorage }));
  assert.equal(ls["latch.wallet.vaults.v1"], undefined, "the clear vault list is gone");
  assert.ok(!JSON.stringify(ls).toLowerCase().includes(vault.slice(2).toLowerCase()), "the vault address isn't in storage in the clear");
  // a fresh open of the page (no ?v=) shows only the gate
  await page.goto(url.replace(/v=0x[0-9a-fA-F]{40}&/, ""));
  await page.waitForSelector("#wk-gate:not([hidden])");
  assert.equal(await page.locator("#wl-panel").isVisible(), false);
  await page.fill("#wk-pass", "not the passphrase");
  await page.click("#wk-open");
  await waitText("wk-gmsg", /doesn't open/, 60000);
  await page.fill("#wk-pass", PASS);
  await page.press("#wk-pass", "Enter");
  await page.waitForSelector("#wk-gate[hidden]", { state: "attached", timeout: 60000 });
  await page.waitForFunction((v) => document.getElementById("wl-list").textContent.includes(v.slice(0, 6)), vault);
  await waitText("wt-sum", /spend 1(\.0+)? HYPE a day/);
  assert.equal((await text("wg-addr")).trim(), gasAddr, "the same gas account opens");
  assert.match(await text("wk-state"), /after 30 minutes/);
});

test("changing the passphrase re-seals everything; the old one no longer opens it; the lock comes off", async () => {
  await page.evaluate(() => { for (const d of document.querySelectorAll("#wk-on details")) d.open = true; });
  await page.fill("#wk-cur", "wrong passphrase!!");
  await page.fill("#wk-chg", "a second passphrase");
  await page.fill("#wk-chg2", "a second passphrase");
  await page.click("#wk-change");
  await waitText("wk-msg", /doesn't open/, 60000);
  const sealed = JSON.stringify(await rows());
  await page.fill("#wk-cur", PASS);
  await page.click("#wk-change");
  await waitText("wk-msg", /^Changed\./, 60000);
  assert.notEqual(JSON.stringify(await rows()), sealed, "re-sealed under the new key");
  await page.reload();
  await page.waitForSelector("#wk-gate:not([hidden])");
  await page.fill("#wk-pass", PASS);
  await page.click("#wk-open");
  await waitText("wk-gmsg", /doesn't open/, 60000);
  await page.fill("#wk-pass", "a second passphrase");
  await page.click("#wk-open");
  await page.waitForSelector("#wk-gate[hidden]", { state: "attached", timeout: 60000 });
  await waitText("wt-sum", /spend 1(\.0+)? HYPE a day/);
  await page.evaluate(() => { for (const d of document.querySelectorAll("#wk-on details")) d.open = true; });
  await page.fill("#wk-cur", "a second passphrase");
  await page.click("#wk-remove");
  await waitText("wk-msg", /lock is off/, 60000);
  const r = await rows();
  assert.ok(r.hot[0].seed && !r.hot[0].enc, "back in the clear");
  await page.reload();
  await waitText("wt-sum", /spend 1(\.0+)? HYPE a day/);
  assert.equal(await page.locator("#wk-gate").isVisible(), false);
});

test("forgetting the browser needs FORGET, warns of gas HYPE, and deletes the wallet's data", async () => {
  await tc.setBalance({ address: (await text("wg-addr")).trim(), value: E("0.5") });
  await page.evaluate(() => { document.querySelector("#wk > details:last-of-type").open = true; });
  await page.click("#wk > details:last-of-type [data-forget]");
  await waitText("wk-ft", /still holds HYPE/, 60000);
  await page.fill("#wk-fword", "forget");
  await page.click("#wk-fgo");
  await waitText("wk-ft", /Type FORGET/);
  await page.fill("#wk-fword", "FORGET");
  await Promise.all([page.waitForURL(/wallet\.html$/), page.click("#wk-fgo")]);
  await page.waitForSelector("#wl-none", { state: "visible" });
  const ls = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("latch.wallet")));
  assert.deepEqual(ls, []);
  const dbs = await page.evaluate(() => indexedDB.databases().then((l) => l.map((d) => d.name)));
  assert.ok(!dbs.includes("latch-wallet") || (await rows()).hot.length === 0, "the wallet's database is gone");
});
