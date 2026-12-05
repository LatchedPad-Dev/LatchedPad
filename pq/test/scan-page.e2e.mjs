// End to end: the LatchScan vault page (app/scan.html?v=…) in headless Chromium, reading a local index of a local chain.
// Builds app/js/pages/scan.js with esbuild, serves app/ and the vault API on one local port, and checks what a person
// sees for a GUARDED vault with pending owner requests, then after a veto. Needs Playwright with Chromium.
// Run from pq/:  PLAYWRIGHT=/path/to/node_modules/playwright node --test test/scan-page.e2e.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { createPublicClient, createWalletClient, createTestClient, http as vhttp, parseEther } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";
import * as S from "../js/signer-core.mjs";
import { initVaults } from "../../scan/vaults.mjs";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT || "playwright");
const here = (p) => new URL(p, import.meta.url).pathname;
const APP = process.env.APP || here("../../app/");
const PORT = Number(process.env.PORT || 18581), RPC = `http://127.0.0.1:${PORT}`, WEB = PORT + 1;
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Vault = A("LatchPQVault"), Factory = A("LatchPQVaultFactory"), Canary = A("LatchCanary"), Mock = A("MockLatch");
const VaultAbi = [...Vault.abi, ...Factory.abi.filter((e) => e.type === "error")];
const chain = { ...hardhat, id: 31337 };
const pub = createPublicClient({ chain, transport: vhttp(RPC) });
const tc = createTestClient({ chain, mode: "hardhat", transport: vhttp(RPC) });
const acct = () => privateKeyToAccount(generatePrivateKey());
const [dep, owner, relayer, bob] = Array.from({ length: 4 }, acct);
const w = (a) => createWalletClient({ account: a, chain, transport: vhttp(RPC) });
const FEES = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
const deploy = async (art, args = []) => (await pub.waitForTransactionReceipt({ hash: await w(dep).deployContract({ abi: art.abi, bytecode: art.bytecode, args, ...FEES }) })).contractAddress;
const send = async (from, address, abi, functionName, args = []) => { const r = await pub.waitForTransactionReceipt({ hash: await w(from).writeContract({ address, abi, functionName, args, ...FEES }) }); assert.equal(r.status, "success"); };
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json" };
let node, web, browser, page, scan, vault, K, dist;

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: here(".."), stdio: "ignore", detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  for (const a of [dep, owner, relayer, bob]) await tc.setBalance({ address: a.address, value: parseEther("100") });
  const mock = await deploy(Mock);
  const canary = await deploy(Canary, ["0xC5B547b0e21f7BcB77915Fef731c1EAbA11b7490"]);
  const factory = await deploy(Factory, [canary, mock, mock, mock, mock, mock, mock]);
  const impl = await pub.readContract({ address: factory, abi: Factory.abi, functionName: "implementation" });
  K = S.keygen(S.masterFrom(S.newPhrase(new Uint8Array(32).fill(5))), 31337, 0);
  const P = S.policy(K, { owner: owner.address });
  vault = S.vaultAddress(P, 31337, factory, impl);
  await send(relayer, factory, Factory.abi, "deploy", [P]);
  await pub.waitForTransactionReceipt({ hash: await w(dep).sendTransaction({ to: vault, value: parseEther("2.5"), ...FEES }) });
  const a = { kind: 0, payload: S.hex(S.payload.sendHype(bob.address, parseEther("1"))) };
  await send(owner, vault, VaultAbi, "request", [a]);
  await send(owner, vault, VaultAbi, "request", [{ kind: 3, payload: S.hex(S.payload.exit(bob.address, [], [])) }]);
  scan = initVaults({ db: new DatabaseSync(":memory:"), pub, factory, canary, start: 0n });
  await scan.sync();

  // the page's bundle, built the way deploy.sh builds it
  dist = fs.mkdtempSync(path.join(os.tmpdir(), "scan-page-"));
  await build({ entryPoints: [path.join(APP, "js/pages/scan.js")], bundle: true, splitting: true, format: "esm", platform: "browser", target: "es2022", outdir: dist, logLevel: "warning", nodePaths: [here("../node_modules")] });
  web = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://x");
    if (u.pathname.startsWith("/api/")) {
      const out = scan.route(u.pathname.slice(4)) ?? [404, { error: "not found" }];
      const [code, body] = Array.isArray(out) && typeof out[0] === "number" ? out : [200, out];
      res.writeHead(code, { "content-type": body.raw ? body.type : "application/json" });
      return res.end(body.raw ?? JSON.stringify(body));
    }
    if (!path.extname(u.pathname) && fs.existsSync(path.join(APP, u.pathname + ".html"))) u.pathname += ".html"; // as nginx does
    const f = u.pathname.startsWith("/dist/") && fs.existsSync(path.join(dist, u.pathname.slice(6))) ? path.join(dist, u.pathname.slice(6)) : path.join(APP, u.pathname);
    if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": TYPES[path.extname(f)] || "application/octet-stream" });
    fs.createReadStream(f).pipe(res);
  }).listen(WEB, "127.0.0.1");
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1280, height: 1400 } });
  page.on("pageerror", (e) => console.error("page error:", e.message));
});
after(async () => { await browser?.close(); web?.close(); try { process.kill(-node.pid); } catch {} });

const open = async (q) => {
  await page.goto(`http://localhost:${WEB}/scan.html?rpc=${encodeURIComponent(RPC)}&chain=31337&scan=${encodeURIComponent(`http://localhost:${WEB}/api`)}&${q}`);
  if (q.startsWith("w=")) await page.waitForURL(/[?&]v=0x/, { timeout: 30000 }); // a wallet link to a vault moves to the vault page
  await page.waitForFunction(() => !document.getElementById("v-vault").hidden || !document.getElementById("v-err").hidden, null, { timeout: 30000 });
};
const text = (id) => page.locator(`#${id}`).innerText();

test("a GUARDED vault: mode, owner, pending requests with their wait, the feed address", async () => {
  await open(`v=${vault}`);
  assert.equal(await text("vt-mode"), "GUARDED");
  assert.match(await text("vt-owner"), /active/);
  assert.equal(await text("vt-leaves"), "1024 of 1024");
  assert.match(await text("vt-hype"), /^2\.5/);
  const rows = await page.locator("#vt-pending tr").allInnerTexts();
  assert.equal(rows.length, 2);
  assert.match(rows[0], /SEND_HYPE[\s\S]*in 3d 0h|SEND_HYPE[\s\S]*in 2d 23h/);
  assert.match(rows[1], /EXIT/);
  assert.equal(await text("vt-delay"), "72 hours");
  assert.match(await page.locator("#vt-feed").inputValue(), new RegExp(`/api/vault/${vault.toLowerCase()}/feed\\.xml$`));
  const feed = await (await fetch(await page.locator("#vt-feed").inputValue())).text();
  assert.match(feed, /Owner request #2: EXIT/);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT, fullPage: true });
});

test("after a veto: owner locked out, no pending requests, one key used; a wallet link to a vault opens the vault", async () => {
  const j = S.newJournal(vault);
  const s = S.sign(j, K, { chainId: 31337, kind: S.KIND.VETO, nowSec: Number((await pub.getBlock()).timestamp) });
  await send(relayer, vault, VaultAbi, "vetoAll", [BigInt(s.deadline), s.q, s.sig]);
  await scan.sync();
  await open(`w=${vault}`);
  assert.match(page.url(), /[?&]v=0x/);
  assert.match(await text("vt-owner"), /locked out/);
  assert.match(await text("vt-sum"), /Only the 24 words can move funds now/);
  assert.match(await text("vt-pending"), /None/);
  assert.equal(await text("vt-leaves"), "1023 of 1024");
  assert.match(await text("vt-events"), /Vetoed with the 24 words \(key 0\)/);
  assert.match(await text("vt-events"), /Owner wallet asked for #2: EXIT/);
});

test("an address that is not a vault says so", async () => {
  await open(`v=${bob.address}`);
  assert.match(await text("err-t"), /No Latch vault at this address/);
});
