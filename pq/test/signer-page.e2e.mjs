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
const PHRASE = S.newPhrase(new Uint8Array(32).fill(9));
let node, browser, page, factory, impl, mock;

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  for (const a of [dep, relayer, bob]) await tc.setBalance({ address: a.address, value: parseEther("100") });
  mock = await deploy(Mock);
  const canary = await deploy(Canary, ["0xC5B547b0e21f7BcB77915Fef731c1EAbA11b7490"]);
  factory = await deploy(Factory, [canary, mock, mock, mock, mock, mock, mock]);
  impl = await pub.readContract({ address: factory, abi: Factory.abi, functionName: "implementation" });
  browser = await chromium.launch();
  page = await browser.newPage();
  page.on("pageerror", (e) => console.error("page error:", e.message));
  await page.goto(PAGE);
});
after(async () => { await browser?.close(); try { process.kill(-node.pid); } catch {} });

const text = (id) => page.locator(`#${id}`).textContent();
const val = (id) => page.locator(`#${id}`).inputValue();

test("new words: the re-entry check refuses wrong words and accepts the right ones", async () => {
  await page.click("#new");
  const words = (await page.locator("#words li").allTextContents()).map((t) => t.replace(/^\d+/, ""));
  assert.equal(words.length, 24);
  const q = await text("drillq");
  const idx = q.match(/words ([\d, ]+):/)[1].split(",").map((x) => Number(x.trim()) - 1);
  await page.fill("#drilla", "wrong words here");
  await page.click("#drillgo");
  assert.match(await text("drillmsg"), /don't match/);
  assert.equal(await page.locator("#step2").isVisible(), false);
  await page.fill("#drilla", idx.map((i) => words[i]).join(" "));
  await page.click("#drillgo");
  assert.equal(await page.locator("#step2").isVisible(), true);
  assert.equal(await page.locator("#words li").count(), 0); // the words are taken off the screen
  // reload so the rest of the test uses the fixed phrase below
  await page.reload();
});

test("typed phrase -> key -> vault address equals the factory's; the page's signatures are accepted on chain", async () => {
  await page.fill("#phrase", PHRASE);
  await page.click("#restore");
  assert.equal(await page.locator("#step2").isVisible(), true);
  assert.equal(await val("phrase"), ""); // the words are cleared from the field once read
  await page.selectOption("#chain", "31337");
  await page.fill("#factory", factory);
  await page.fill("#impl", impl);
  await page.click("#keygen");
  await page.waitForFunction(() => document.getElementById("vault").textContent.startsWith("0x"), null, { timeout: 60000 });
  console.log(await text("keymsg"));
  const vault = await text("vault");
  const P = JSON.parse(await text("policy"));
  assert.equal(P.startLocked, true);
  assert.equal(vault, await pub.readContract({ address: factory, abi: Factory.abi, functionName: "vaultAddress", args: [P] }));
  // a key this device has never seen cannot sign before the chain's counter is read (review A F1)
  assert.match(await text("keymsg"), /no record for this key/);
  await page.fill("#h-to", bob.address);
  await page.fill("#h-amt", "0.5");
  await page.click("#sign");
  assert.match(await text("signmsg"), /Read the chain in step 3 first/);

  // chain check over the local RPC: code present, vault not deployed yet, leaf counter read
  await page.fill("#rpc", RPC);
  await page.click("#check");
  await page.waitForFunction(() => /leaves of this key used on chain/.test(document.getElementById("checkmsg").textContent) || /Could not/.test(document.getElementById("checkmsg").textContent));
  const check = await text("checkmsg");
  assert.match(check, /factory: code hash 0x/);
  assert.match(check, /not deployed yet/);
  assert.match(check, /leaves of this key used on chain: 0/);
  // a device with no record of the key starts 8 leaves past the chain's counter (review B F1)
  assert.match(check, /starts at leaf 8/);

  // fund it before deployment (the address is known), then deploy
  await pub.waitForTransactionReceipt({ hash: await w(dep).sendTransaction({ to: vault, value: parseEther("2"), ...FEES }) });
  // the page refuses to sign for a vault the chain check found undeployed (review B F4)
  await page.click("#sign");
  assert.match(await text("signmsg"), /not deployed yet/);
  await pub.waitForTransactionReceipt({ hash: await w(relayer).writeContract({ address: factory, abi: Factory.abi, functionName: "deploy", args: [P], ...FEES }) });
  await page.click("#check");
  await page.waitForFunction(() => /vault: deployed/.test(document.getElementById("checkmsg").textContent));

  // sign a HYPE send in the page and relay its bytes from an unrelated account
  await page.fill("#h-to", bob.address);
  await page.fill("#h-amt", "0.5");
  await page.click("#sign");
  await page.waitForFunction(() => document.getElementById("out").value.startsWith("0x"));
  assert.match(await text("signmsg"), /^Leaf 8,/);
  const before = await pub.getBalance({ address: bob.address });
  let r = await pub.waitForTransactionReceipt({ hash: await w(relayer).sendTransaction({ to: vault, data: await val("out"), gas: 1_000_000n, ...FEES }) });
  assert.equal(r.status, "success");
  assert.equal(await pub.getBalance({ address: bob.address }), before + parseEther("0.5"));

  // a second signature is refused until the page is told the first one is mined
  await page.click("#sign");
  await page.waitForFunction(() => /still in flight/.test(document.getElementById("signmsg").textContent));
  await page.click("#check");
  await page.waitForFunction(() => /leaves of this key used on chain: 9/.test(document.getElementById("checkmsg").textContent));
  assert.equal(await val("mined"), "9");

  // veto: locks the vault
  await page.selectOption("#kind", "veto");
  await page.click("#sign");
  await page.waitForFunction(() => /^Leaf 9,/.test(document.getElementById("signmsg").textContent));
  r = await pub.waitForTransactionReceipt({ hash: await w(relayer).sendTransaction({ to: vault, data: await val("out"), gas: 1_000_000n, ...FEES }) });
  assert.equal(r.status, "success");
  assert.equal(await pub.readContract({ address: vault, abi: VaultAbi, functionName: "locked" }), true);
});

test("the journal survives a reload (IndexedDB) and restore jumps 8 past the chain", async () => {
  await page.reload();
  await page.fill("#phrase", PHRASE);
  await page.click("#restore");
  await page.selectOption("#chain", "31337");
  await page.fill("#factory", factory);
  await page.fill("#impl", impl);
  await page.click("#keygen");
  await page.waitForFunction(() => /Leaves of this key used on this device/.test(document.getElementById("keymsg").textContent), null, { timeout: 60000 });
  assert.match(await text("keymsg"), /Leaves of this key used on this device: 10 of 1024/);
  await page.fill("#rnext", "2");
  await page.click("#restorej");
  await page.waitForFunction(() => /Journal set to leaf/.test(document.getElementById("restoremsg").textContent));
  assert.match(await text("restoremsg"), /leaf 18:/);
});
