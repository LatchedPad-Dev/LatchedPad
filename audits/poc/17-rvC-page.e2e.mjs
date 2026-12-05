// End to end: opens the built dist/latch-vault-signer.html from disk (file://) in headless Chromium, types a phrase,
// builds the key, checks the vault address against the factory, signs a HYPE send and a veto in the page, and sends the
// page's output bytes to a local chain. Needs Playwright with Chromium: PLAYWRIGHT=/path/to/node_modules/playwright.
// Run from pq/ after `node scripts/build-signer.mjs`:  node --test test/signer-page.e2e.mjs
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
const PORT = Number(process.env.PORT || 18577), RPC = `http://127.0.0.1:${PORT}`;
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

test("RVC-4: two tabs, one profile: the fresh-device chain read overwrites the other tab's journal and leaf 8 is signed twice", async () => {
  const A = await openTab(), B = await openTab(); // both built the key before either read the chain: both hold fresh journals in memory
  const vault = await T(A, "vault");
  const P = JSON.parse(await T(A, "policy"));
  await pub.waitForTransactionReceipt({ hash: await w(dep).sendTransaction({ to: vault, value: parseEther("2"), ...FEES }) });
  await pub.waitForTransactionReceipt({ hash: await w(relayer).writeContract({ address: factory, abi: Factory.abi, functionName: "deploy", args: [P], ...FEES }) });
  console.log("A check:", (await check(A)).split("\n").slice(-2).join(" | "));
  const a = await signHype(A, "0.1");
  console.log("A sign:", a.msg.slice(0, 40));
  console.log("B check:", (await check(B)).split("\n").slice(-2).join(" | "));
  const b = await signHype(B, "1.5");
  console.log("B sign:", b.msg.slice(0, 40));
  assert.match(a.msg, /^Leaf 8,/); assert.match(b.msg, /^Leaf 8,/);
  assert.notEqual(a.out, b.out);
  // both are valid on chain for leaf 8 (simulated, not sent)
  for (const data of [a.out, b.out]) await pub.call({ account: relayer.address, to: vault, data });
  console.log("RVC-4: both leaf-8 signatures verify on chain");
});

test("RVC-5: two tabs, one profile: Restore in a tab with a stale journal resets the counter onto the other tab's pending leaf", async () => {
  const A = await openTab(), B = await openTab(); // both load the stored journal (next 9, pending leaf 8)
  const vault = await T(A, "vault");
  await check(A); await check(B);
  for (const p of [A, B]) await p.fill("#rnext", "0");
  await A.click("#restorej"); await A.waitForFunction(() => /Journal set/.test(document.getElementById("restoremsg").textContent));
  console.log("A restore:", await T(A, "restoremsg"));
  const a = await signHype(A, "0.2");
  await B.click("#restorej"); await B.waitForFunction(() => /Journal set/.test(document.getElementById("restoremsg").textContent));
  console.log("B restore:", await T(B, "restoremsg"));
  const b = await signHype(B, "1.7");
  console.log("A:", a.msg.slice(0, 30), "B:", b.msg.slice(0, 30));
  const qa = a.msg.match(/^Leaf (\d+)/)?.[1], qb = b.msg.match(/^Leaf (\d+)/)?.[1];
  assert.ok(qa && qa === qb, `A ${a.msg} B ${b.msg}`);
  for (const data of [a.out, b.out]) await pub.call({ account: relayer.address, to: vault, data });
  console.log("RVC-5: both leaf", qa, "signatures verify on chain");
});
