// Two tabs of the signer in one browser profile (shared IndexedDB and locks) must never release two signatures on one
// leaf (audits/17 F2). Adapted from the review's PoC (audits/poc/17-rvC-page.e2e.mjs), with the opposite assertions.
// Needs Playwright with Chromium: PLAYWRIGHT=/path/to/node_modules/playwright. Run from pq/ after build-signer.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";
import * as S from "../js/signer-core.mjs";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT || "playwright");
const PORT = Number(process.env.PORT || 18578), RPC = `http://127.0.0.1:${PORT}`;
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Vault = A("LatchPQVault"), Factory = A("LatchPQVaultFactory"), Canary = A("LatchCanary"), Mock = A("MockLatch");
const VaultAbi = [...Vault.abi, ...Factory.abi.filter((e) => e.type === "error")];
const chain = { ...hardhat, id: 31337 };
const pub = createPublicClient({ chain, transport: http(RPC) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const acct = () => privateKeyToAccount(generatePrivateKey());
const [dep, relayer, bob] = Array.from({ length: 3 }, acct);
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC) });
const FEES = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
const deploy = async (art, args = []) => (await pub.waitForTransactionReceipt({ hash: await w(dep).deployContract({ abi: art.abi, bytecode: art.bytecode, args, ...FEES }) })).contractAddress;
const PAGE = new URL("../dist/latch-vault-signer.html", import.meta.url).href;
const PHRASE = S.newPhrase(new Uint8Array(32).fill(7));
let node, browser, ctx, factory, impl, mock;
before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  for (const a of [dep, relayer, bob]) await tc.setBalance({ address: a.address, value: parseEther("100") });
  mock = await deploy(Mock);
  const canary = await deploy(Canary, ["0xC5B547b0e21f7BcB77915Fef731c1EAbA11b7490"]);
  factory = await deploy(Factory, [canary, mock, mock, mock, mock, mock, mock]);
  impl = await pub.readContract({ address: factory, abi: Factory.abi, functionName: "implementation" });
  browser = await chromium.launch();
  ctx = await browser.newContext(); // one profile, shared IndexedDB and locks
});
after(async () => { await browser?.close(); try { process.kill(-node.pid); } catch {} });

async function openTab() {
  const p = await ctx.newPage();
  p.on("pageerror", (e) => console.error("page error:", e.message));
  await p.goto(PAGE);
  await p.fill("#phrase", PHRASE); await p.click("#restore");
  await p.selectOption("#chain", "31337"); await p.fill("#factory", factory); await p.fill("#impl", impl);
  await p.click("#keygen");
  await p.waitForFunction(() => document.getElementById("vault").textContent.startsWith("0x"), null, { timeout: 60000 });
  await p.fill("#rpc", RPC);
  return p;
}
const T = (p, id) => p.locator(`#${id}`).textContent();
async function check(p) {
  await p.evaluate(() => { document.getElementById("checkmsg").textContent = ""; });
  await p.click("#check");
  await p.waitForFunction(() => /leaves of this key used on chain|Could not/.test(document.getElementById("checkmsg").textContent));
  return T(p, "checkmsg");
}
async function signHype(p, amt) {
  await p.selectOption("#kind", "hype"); await p.fill("#h-to", bob.address); await p.fill("#h-amt", amt);
  await p.evaluate(() => { document.getElementById("signmsg").textContent = ""; document.getElementById("out").value = ""; });
  await p.click("#sign");
  await p.waitForFunction(() => document.getElementById("signmsg").textContent.length > 0);
  return { msg: await T(p, "signmsg"), out: await p.locator("#out").inputValue() };
}

let vault;
test("two tabs that both built the key before reading the chain: the second refuses while the first one's leaf 8 is pending", async () => {
  const A = await openTab(), B = await openTab();
  vault = await T(A, "vault");
  const P = JSON.parse(await T(A, "policy"));
  await pub.waitForTransactionReceipt({ hash: await w(dep).sendTransaction({ to: vault, value: parseEther("2"), ...FEES }) });
  await pub.waitForTransactionReceipt({ hash: await w(relayer).writeContract({ address: factory, abi: Factory.abi, functionName: "deploy", args: [P], ...FEES }) });
  await check(A);
  const a = await signHype(A, "0.1");
  assert.match(a.msg, /^Leaf 8,/);
  await check(B);
  const b = await signHype(B, "1.5");
  assert.match(b.msg, /^Leaf 8 is still in flight/);
  assert.equal(b.out, "");
  const r = await pub.waitForTransactionReceipt({ hash: await w(relayer).sendTransaction({ to: vault, data: a.out, gas: 1_000_000n, ...FEES }) });
  assert.equal(r.status, "success");
  await A.close(); await B.close();
});

test("Restore in a tab with a stale journal never moves the counter back onto another tab's leaf", async () => {
  const A = await openTab(), B = await openTab(); // both load the stored journal (next 9)
  await check(A); await check(B); // chain counter 9
  for (const p of [A, B]) await p.fill("#rnext", "0");
  await A.click("#restorej"); await A.waitForFunction(() => /Journal set/.test(document.getElementById("restoremsg").textContent));
  const a = await signHype(A, "0.2");
  assert.match(a.msg, /^Leaf 17,/);
  await B.click("#restorej"); await B.waitForFunction(() => /Journal set/.test(document.getElementById("restoremsg").textContent));
  assert.match(await T(B, "restoremsg"), /leaf 26:.*Leaf 17 is still pending/);
  const b = await signHype(B, "1.7");
  assert.match(b.msg, /^Leaf 17 is still in flight/);
  assert.equal(b.out, "");
});

test("a chain read from an RPC that serves another chain is refused and fills nothing (audits/17 F4)", async () => {
  const A = await openTab();
  await A.fill("#mined", ""); await A.fill("#rnext", "");
  // the RPC answers eth_chainId with Elysium's 99901; the key was built for 31337
  await A.route((u) => u.port === String(PORT), (route) => /eth_chainId/.test(route.request().postData() || "")
    ? route.fulfill({ status: 200, contentType: "application/json", body: '{"jsonrpc":"2.0","id":1,"result":"0x1863d"}' })
    : route.continue());
  await A.evaluate(() => { document.getElementById("checkmsg").textContent = ""; });
  await A.click("#check");
  await A.waitForFunction(() => document.getElementById("checkmsg").textContent.length > 0);
  assert.match(await T(A, "checkmsg"), /serves chain 99901.*Nothing was read/);
  assert.equal(await A.locator("#mined").inputValue(), "");
  assert.equal(await A.locator("#rnext").inputValue(), "");
});
