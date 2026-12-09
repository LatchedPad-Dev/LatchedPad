// End to end: the built v2 cold signer and hot signer pages (dist/, opened from disk) in headless Chromium against
// vault v2 on a local chain. The cold page builds the key from a phrase, matches the factory's address, signs a send,
// sets the hot key the hot page made, and makes a freeze code; the hot page signs a buy the vault accepts and keeps its
// key across a reload. Needs Playwright: PLAYWRIGHT=/path/to/node_modules/playwright.
// Run from pq/ after `node scripts/build-signer-v2.mjs`:  node --test test/signer-v2-pages.e2e.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, keccak256, toFunctionSelector, decodeFunctionData, decodeAbiParameters } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";
import * as S from "../js/signer-v2.mjs";
import { canaryTarget } from "../js/canary-target.mjs";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT || "playwright");
const PORT = Number(process.env.PORT || 18581), RPC = `http://127.0.0.1:${PORT}`;
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Vault = A("LatchPQVaultV2"), Factory = A("LatchPQVaultFactoryV2"), Canary = A("LatchCanary"), Mock = A("MockLatch");
const Coin = A("MockCoin"), WH = A("MockWHYPE"), Pad = A("MockPadV5"), V3F = A("MockV3Factory"), V3P = A("MockV3Pool");
const VaultAbi = [...Vault.abi, ...Factory.abi.filter((e) => e.type === "error")];
const chain = { ...hardhat, id: 31337 };
const pub = createPublicClient({ chain, transport: http(RPC) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const acct = () => privateKeyToAccount(generatePrivateKey());
const [dep, owner, relayer, bob, watcher] = Array.from({ length: 5 }, acct);
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC) });
const FEES = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
const E = parseEther;
const deploy = async (art, args = []) => (await pub.waitForTransactionReceipt({ hash: await w(dep).deployContract({ abi: art.abi, bytecode: art.bytecode, args, ...FEES }) })).contractAddress;
const COLD = new URL("../dist/latch-vault-signer-v2.html", import.meta.url).href;
const HOT = new URL("../dist/latch-hot-signer.html", import.meta.url).href;
const PHRASE = S.newPhrase(new Uint8Array(32).fill(13));
let node, browser, cold, hot, factory, impl, coin, vault, P;

async function relay(data) {
  const r = await pub.waitForTransactionReceipt({ hash: await w(relayer).sendTransaction({ to: vault, data, gas: 3_000_000n, ...FEES }) });
  assert.equal(r.status, "success");
}
const fromJson = (p) => ({ ...p, bounty: BigInt(p.bounty) });

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  for (const a of [dep, owner, relayer, bob, watcher]) await tc.setBalance({ address: a.address, value: E("100") });
  const mock = await deploy(Mock), whype = await deploy(WH), v3f = await deploy(V3F), pad5 = await deploy(Pad);
  coin = await deploy(Coin);
  const canary = await deploy(Canary, [canaryTarget().address]);
  const sel = toFunctionSelector("launchMock(bytes32)");
  factory = await deploy(Factory, [{ canary, locks: mock, lend: mock, hub: mock, alliances: mock, whype, padV4: mock, padV5: pad5, padV6: pad5,
    launchSelV4: "0x96401e4b", launchSelV5: sel, launchSelV6: sel, v3Factory: v3f, v3InitHash: keccak256(V3P.bytecode) }]);
  impl = await pub.readContract({ address: factory, abi: Factory.abi, functionName: "implementation" });
  browser = await chromium.launch();
  const ctx = await browser.newContext();
  cold = await ctx.newPage();
  hot = await ctx.newPage();
  for (const p of [cold, hot]) p.on("pageerror", (e) => console.error("page error:", e.message));
  await cold.goto(COLD);
  await hot.goto(HOT);
});
after(async () => { await browser?.close(); try { process.kill(-node.pid); } catch {} });

const text = (p, id) => p.locator(`#${id}`).textContent();
const val = (p, id) => p.locator(`#${id}`).inputValue();
const waitText = (p, id, re, timeout = 120000) => p.waitForFunction(([i, s]) => new RegExp(s).test(document.getElementById(i).textContent), [id, re.source], { timeout });

test("cold page: phrase -> HSS key -> the factory's address; chain read; a send the vault accepts", async () => {
  await cold.fill("#phrase", PHRASE);
  await cold.click("#restore");
  await cold.selectOption("#chain", "31337");
  await cold.fill("#factory", factory);
  await cold.fill("#impl", impl);
  await cold.selectOption("#mode", "guarded");
  await cold.fill("#owner", owner.address);
  await cold.fill("#bounty", "0.1");
  await cold.fill("#watchers", watcher.address);
  await cold.click("#keygen");
  await cold.waitForFunction(() => document.getElementById("vault").textContent.startsWith("0x"), null, { timeout: 120000 });
  vault = await text(cold, "vault");
  P = fromJson(JSON.parse(await text(cold, "policy")));
  assert.equal(P.alg, 2);
  assert.equal(P.freezeHashes.length, 1);
  assert.equal(vault, await pub.readContract({ address: factory, abi: Factory.abi, functionName: "vaultAddress", args: [P] }));
  await cold.fill("#rpc", RPC);
  await cold.click("#check");
  await waitText(cold, "checkmsg", /signatures of this key used on chain|Could not/);
  assert.match(await text(cold, "checkmsg"), /not deployed yet/);
  assert.match(await text(cold, "checkmsg"), /starts at signature 8/);
  await pub.waitForTransactionReceipt({ hash: await w(dep).sendTransaction({ to: vault, value: E("3"), ...FEES }) });
  await pub.waitForTransactionReceipt({ hash: await w(relayer).writeContract({ address: factory, abi: Factory.abi, functionName: "deploy", args: [P], ...FEES, gas: 3_000_000n }) });
  await cold.click("#check");
  await waitText(cold, "checkmsg", /vault: deployed/);
  await cold.fill("#h-to", bob.address);
  await cold.fill("#h-amt", "0.5");
  await cold.click("#sign");
  await waitText(cold, "signmsg", /^Signature 8,|Could not|refuse/);
  assert.match(await text(cold, "signmsg"), /^Signature 8,/);
  const b0 = await pub.getBalance({ address: bob.address });
  await relay(await val(cold, "out"));
  assert.equal(await pub.getBalance({ address: bob.address }) - b0, E("0.5"));
  await cold.click("#sign");
  await waitText(cold, "signmsg", /in flight/);
});

test("hot page: a new key in the browser; the cold page sets it; the hot page's buy is accepted; the key survives a reload", async () => {
  await hot.selectOption("#chain", "31337");
  await hot.fill("#factory", factory);
  await hot.fill("#vault", vault);
  await hot.click("#open");
  await waitText(hot, "keymsg", /new hot key|hot key for/);
  const pk = (await text(hot, "pk")).trim().split("\n").map((l) => l.trim().split(/\s+/).pop());
  assert.equal(pk[0], "2");
  // the cold page sets it
  await cold.click("#check");
  await waitText(cold, "checkmsg", /used on chain: 9/);
  await cold.selectOption("#kind", "sethot");
  await cold.fill("#s-alg", pk[0]);
  await cold.fill("#s-i", pk[1]);
  await cold.fill("#s-root", pk[2]);
  await cold.fill("#s-daily", "1");
  await cold.fill("#s-share", "20");
  await cold.click("#sign");
  await waitText(cold, "signmsg", /^Signature 9,/);
  await relay(await val(cold, "out"));
  const h = await pub.readContract({ address: vault, abi: VaultAbi, functionName: "hot" });
  assert.equal(h[2], pk[2]);
  // the hot page signs a buy
  await hot.fill("#rpc", RPC);
  await hot.click("#read");
  await waitText(hot, "readmsg", /used on chain: 0/);
  await hot.fill("#b-token", coin);
  await hot.fill("#b-out", "300");
  await hot.fill("#b-max", "0.3");
  await hot.click("#sign");
  await waitText(hot, "signmsg", /^Signature 8,|Could not|trades only/);
  assert.match(await text(hot, "signmsg"), /^Signature 8,/);
  await relay(await val(hot, "out"));
  assert.equal(await pub.readContract({ address: coin, abi: Coin.abi, functionName: "balanceOf", args: [vault] }), E("300"));
  await hot.click("#sign");
  await waitText(hot, "signmsg", /in flight/);
  // reload: the same key, the journal remembers
  await hot.reload();
  await hot.selectOption("#chain", "31337");
  await hot.fill("#factory", factory);
  await hot.fill("#vault", vault);
  await hot.click("#open");
  await waitText(hot, "keymsg", /hot key for/);
  assert.match(await text(hot, "keymsg"), /Signatures used here: 9/);
  assert.equal((await text(hot, "pk")).trim().split("\n")[2].trim().split(/\s+/).pop(), pk[2]);
});

test("cold page: a freeze code for the watcher freezes the vault", async () => {
  await cold.fill("#freezen", "2");
  await cold.click("#freeze");
  assert.match(await text(cold, "freezemsg"), /has 1 watcher/);
  await cold.fill("#freezen", "1");
  await cold.click("#freeze");
  await relay(await val(cold, "out"));
  assert.equal(await pub.readContract({ address: vault, abi: VaultAbi, functionName: "frozen" }), true);
});

test("cold page: rotate to vault number 5's key, run it after 7 days, then sign with the new key (audits/23 L-1)", async () => {
  await cold.click("#check");
  await waitText(cold, "checkmsg", /used on chain: 10/);
  await cold.selectOption("#kind", "rotate");
  await cold.fill("#r-index", "5");
  await cold.click("#sign");
  await waitText(cold, "signmsg", /^Signature 10,.*queued/, 240000);
  await relay(await val(cold, "out"));
  const id = (await pub.readContract({ address: vault, abi: VaultAbi, functionName: "nextId" })) - 1n;
  await tc.increaseTime({ seconds: 7 * 86400 + 60 }); await tc.mine({ blocks: 1 });
  // the page signs by its own clock: move it to the chain's time so its deadlines are in the future there
  const ahead = Number((await pub.getBlock()).timestamp) * 1000 - Date.now() + 5000;
  await cold.evaluate((ms) => { const now = Date.now; Date.now = () => now() + ms; }, ahead);
  await cold.fill("#qid", String(id));
  await cold.click("#queued");
  await relay(await val(cold, "out"));
  // the old key no longer matches the vault
  await cold.click("#check");
  await waitText(cold, "checkmsg", /ANOTHER KEY/);
  // build again with the signing key's number
  await cold.fill("#signidx", "5");
  await cold.click("#keygen");
  await waitText(cold, "keymsg", /Key built/, 240000);
  assert.equal(await text(cold, "vault"), vault); // same vault address
  await cold.click("#check");
  await waitText(cold, "checkmsg", /used on chain: 0/);
  assert.doesNotMatch(await text(cold, "checkmsg"), /ANOTHER KEY/);
  await cold.selectOption("#kind", "hype");
  await cold.fill("#h-to", bob.address);
  await cold.fill("#h-amt", "0.1");
  await cold.click("#sign");
  await waitText(cold, "signmsg", /^Signature 8,/, 240000);
  const b0 = await pub.getBalance({ address: bob.address });
  await relay(await val(cold, "out"));
  assert.equal(await pub.getBalance({ address: bob.address }) - b0, E("0.1"));
});

test("cold page: a buy on a Latch curve (decision G-5's seed) signs BUY_CURVE with exactly the typed numbers", async () => {
  const coin = "0x00000000000000000000000000000000000C0FFE";
  await cold.click("#check");
  await waitText(cold, "checkmsg", /used on chain: \d+/);
  await cold.selectOption("#kind", "buy");
  assert.equal(await cold.locator("#f-buy").isVisible(), true);
  await cold.fill("#u-token", coin);
  await cold.fill("#u-ver", "6");
  await cold.fill("#u-out", "11449220");
  await cold.fill("#u-max", "2.1");
  await cold.click("#sign");
  await waitText(cold, "signmsg", /^Signature \d+,|Could not|refuse|plain numbers|version/, 240000);
  assert.match(await text(cold, "signmsg"), /^Signature \d+,/);
  const { functionName, args } = decodeFunctionData({ abi: S.VAULT_ABI, data: await val(cold, "out") });
  assert.equal(functionName, "executePQ");
  assert.equal(Number(args[0].kind), S.KIND.BUY_CURVE);
  const [ver, token, quote, out, max, deadline] = decodeAbiParameters(["uint8", "address", "address", "uint256", "uint256", "uint256"].map((type) => ({ type })), args[0].payload);
  assert.deepEqual([ver, token.toLowerCase(), quote, out, max], [6, coin.toLowerCase(), "0x0000000000000000000000000000000000000000", E("11449220"), E("2.1")]);
  assert.ok(deadline <= args[1] + 5n && deadline + 3700n > args[1]); // the buy's deadline is the signature's
});
