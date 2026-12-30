// Wallet phase 3 end to end, on a private copy of Elysium (a local Hardhat fork; nothing is sent to Elysium itself):
// the built wallet page (app/dist, served by tools/preview_proxy.py) and the built vault signer v2
// (dist/latch-vault-signer-v2.html, opened as a file) pass actions and signatures by QR code for a LOCKED vault v2 made
// by the live factory. Text handoff: a HYPE send runs. Camera handoff: both pages read the other's codes from a fake
// camera that plays them (Chromium's fake capture, fed by ffmpeg), and setting the hot key that way runs. Refusals: the
// signer refuses a request for another vault, the wallet a signature for another action.
// Needs Playwright (PLAYWRIGHT=/path/to/node_modules/playwright), ffmpeg, and the site built (bash deploy.sh --local).
// Run from pq/:  APP=/path/to/repo node --test test/wallet-cold.fork.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { spawn, spawnSync } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, parseAbi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { encode } from "uqr";
import * as S from "../js/signer-v2.mjs";
import * as Q from "../js/qrlink.mjs";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT || "playwright");
const APP = process.env.APP || new URL("../..", import.meta.url).pathname;
const PORT = Number(process.env.PORT || 18597), RPC = `http://127.0.0.1:${PORT}`, WEB = 18798;
const SIGNER = new URL("../dist/latch-vault-signer-v2.html", import.meta.url).href;
const TMP = fs.mkdtempSync("/tmp/wallet-cold-");
const chain = { id: 31337, name: "elysium-fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 120_000 }) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC, { timeout: 120_000 }) });
const E = parseEther;
const relayer = privateKeyToAccount(generatePrivateKey());
const LIVE = {
  factory: "0x37167ebc315D13e760cc2B51B22dde76a7781ac5", impl: "0xcdc70BE7961255AD357700547aE3FF854c3De089",
  v5: "0x4854E3372aD21ABc0F8D7EEB7B674f42F8B4BaaF", v6: "0x03A15953DC5E20D19cc7c40d389fC7C15e96e4E3", whype: "0xbA876237B0F021A6c6D852d6c26E107997cC5E81",
};
const FACTORY = parseAbi(["function vaultAddress((uint8,bytes16,bytes32,address,uint32,bool,bool,bool,uint128,bytes32[])) view returns (address)", "function deploy((uint8,bytes16,bytes32,address,uint32,bool,bool,bool,uint128,bytes32[])) returns (address)", "function nextLeaf(bytes32) view returns (uint32)"]);
const VAULT = parseAbi(["function hot() view returns (uint8,bytes16,bytes32,uint128,uint16)"]);
const tuple = (P) => [P.alg, P.lmsI, P.lmsRoot, P.owner, P.delay, P.startLocked, P.lockOnCanary, P.committed, P.bounty, P.freezeHashes];
const PHRASE = S.newPhrase(new Uint8Array(32).fill(22));
const TO = "0x00000000000000000000000000000000000C01D3";
let node, web, browser, wallet, signer, vault, K, url;
const extra = [];

const waitText = (pg, id, re, timeout = 240000) => pg.waitForFunction(([i, s]) => new RegExp(s).test(document.getElementById(i)?.textContent || ""), [id, re.source], { timeout });
const frames = (pg, id) => pg.locator(`#${id}`).getAttribute("data-frames");
const page = async (b) => { const p = await b.newPage({ viewport: { width: 1280, height: 1000 } }); p.on("pageerror", (e) => console.error("page error:", e.message)); return p; };

// a fake camera: each frame of the message as a QR code on a 640x480 picture, 0.4 s each, looped by Chromium
function camera(text, name) {
  const W = 640, H = 480, out = `${TMP}/${name}.mjpeg`, raw = [];
  for (const f of text.split("\n")) {
    const { data: m, size } = encode(f, { ecc: "L", border: 0 });
    const px = Math.floor(440 / (size + 8)), x0 = Math.floor((W - size * px) / 2), y0 = Math.floor((H - size * px) / 2);
    const img = Buffer.alloc(W * H, 255);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (m[y][x]) for (let dy = 0; dy < px; dy++) img.fill(0, (y0 + y * px + dy) * W + x0 + x * px, (y0 + y * px + dy) * W + x0 + (x + 1) * px);
    for (let k = 0; k < 4; k++) raw.push(img);
  }
  const r = spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "gray", "-s", `${W}x${H}`, "-r", "10", "-i", "-", "-c:v", "mjpeg", "-q:v", "2", "-pix_fmt", "yuvj420p", out], { input: Buffer.concat(raw) });
  assert.equal(r.status, 0, String(r.stderr));
  return chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-video-capture=${out}`] });
}

// the signer page: phrase, this vault's policy (LOCKED, key 0 on the test chain), then the chain read that starts its journal
async function openSigner(pg) {
  await pg.goto(SIGNER);
  await pg.fill("#phrase", PHRASE);
  await pg.click("#restore");
  await pg.selectOption("#chain", "31337");
  await pg.fill("#factory", LIVE.factory);
  await pg.fill("#impl", LIVE.impl);
  await pg.click("#keygen");
  await waitText(pg, "keymsg", /Key built/);
  assert.equal((await pg.locator("#vault").textContent()).trim(), vault);
  await pg.fill("#rpc", RPC);
  await pg.click("#check");
  await waitText(pg, "checkmsg", /signatures of this key used on chain/);
}

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", detached: true, env: { ...process.env, FORK_URL: "https://rpc.elysium.kinetiq.xyz" } });
  for (let i = 0; i < 240; i++) { try { await pub.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  web = spawn("python3", ["tools/preview_proxy.py", String(WEB)], { cwd: APP, stdio: "ignore", detached: true });
  await tc.setBalance({ address: relayer.address, value: E("10") });
  await tc.mine({ blocks: 1 }); // until the fork mines a block, view calls see Elysium's chain id and transactions 31337
  const master = S.masterFrom(PHRASE);
  K = S.coldKey(master, 31337, 0);
  const P = S.policy(K, master, 31337, 0, { startLocked: true });
  vault = await pub.readContract({ address: LIVE.factory, abi: FACTORY, functionName: "vaultAddress", args: [tuple(P)] });
  const w = createWalletClient({ account: relayer, chain, transport: http(RPC) });
  const dr = await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: LIVE.factory, abi: FACTORY, functionName: "deploy", args: [tuple(P)], gas: 5_000_000n }) });
  assert.equal(dr.status, "success");
  await tc.setBalance({ address: vault, value: E("3") });
  browser = await chromium.launch();
  wallet = await page(browser);
  signer = await page(browser);
  url = `http://127.0.0.1:${WEB}/wallet.html?v=${vault}&rpc=${encodeURIComponent(RPC)}&chain=31337&v5=${LIVE.v5}&v6=${LIVE.v6}&pqf2=${LIVE.factory}&pqi2=${LIVE.impl}&whype=${LIVE.whype}`;
  await wallet.goto(url);
  await openSigner(signer);
});
after(async () => { for (const b of [browser, ...extra]) await b?.close().catch(() => {}); for (const p of [node, web]) try { process.kill(-p.pid); } catch {} fs.rmSync(TMP, { recursive: true, force: true }); });

test("text handoff: the wallet asks to send HYPE, the signer shows it in words and signs, the wallet sends it", async () => {
  await waitText(wallet, "wv-sum", /LatchScan hasn't indexed it yet/);
  assert.equal(await wallet.locator("#wc").isVisible(), true);
  await wallet.click("#wg-make");
  await waitText(wallet, "wg-addr", /^0x[0-9a-fA-F]{40}$/);
  await tc.setBalance({ address: (await wallet.locator("#wg-addr").textContent()).trim(), value: E("1") });
  await wallet.selectOption("#wc-act", "hype");
  await wallet.fill("#wc-to", TO);
  await wallet.fill("#wc-amt", "0.5");
  await wallet.click("#wc-make");
  await waitText(wallet, "wc-msg", /Asking the signer for: Send 0\.5 HYPE/);
  const req = await frames(wallet, "wc-code");
  assert.match(req, /^LQ1:/);

  await signer.click("#qpaste");
  await signer.fill("#qtext", req);
  await signer.click("#qread");
  await waitText(signer, "qmsg", /The wallet asks to sign this/);
  assert.match(await signer.locator("#qmsg").textContent(), new RegExp(`Send 0\\.5 HYPE to ${TO}`, "i"));
  assert.equal(await signer.locator("#kind").inputValue(), "hype");
  assert.equal(await signer.locator("#h-amt").inputValue(), "0.5");
  await signer.click("#sign");
  await waitText(signer, "signmsg", /^Signature \d+,/);
  const sig = await frames(signer, "qcode");
  assert.ok(sig.split("\n").length >= 5, "a cold signature takes several codes");

  await wallet.click("#wc-pastebtn");
  await wallet.fill("#wc-text", sig);
  await wallet.click("#wc-read");
  await waitText(wallet, "wc-got-t", /Send 0\.5 HYPE/);
  await wallet.click("#wc-send");
  await waitText(wallet, "wc-msg", /^Done|^Not sent/);
  assert.match(await wallet.locator("#wc-msg").textContent(), /^Done\. It ran\./);
  assert.equal(await pub.getBalance({ address: TO }), E("0.5"));
});

test("refusals: the signer won't take a request for another vault, the wallet won't send a signature for another action", async () => {
  await wallet.waitForTimeout(6000); // the page reads the vault again a few seconds after a send
  const other = Q.asText(Q.frames({ t: "req", v: 1, chain: 31337, vault: "0x000000000000000000000000000000000000dEaD", kind: S.KIND.CLEAR_HOT, data: "0x", mined: 1, hours: 1 }));
  await signer.fill("#qtext", other);
  await signer.click("#qread");
  await waitText(signer, "qmsg", /this page built vault/);

  // the wallet asks to veto; the old send signature is refused
  const old = await frames(signer, "qcode");
  await wallet.selectOption("#wc-act", "veto");
  await wallet.click("#wc-make");
  await waitText(wallet, "wc-msg", /Asking the signer for: Veto/);
  await wallet.click("#wc-pastebtn");
  await wallet.fill("#wc-text", old);
  await wallet.click("#wc-read");
  await waitText(wallet, "wc-msg", /different action/);
  assert.equal(await wallet.locator("#wc-got").isVisible(), false);
});

test("camera handoff both ways: setting this browser's hot key is read from the screen and runs", async () => {
  await wallet.click("#wt-make");
  await waitText(wallet, "wt-pkv", /root 0x/);
  await wallet.selectOption("#wc-act", "sethot");
  await wallet.fill("#wc-daily", "2");
  await wallet.fill("#wc-share", "15");
  await wallet.click("#wc-make");
  await waitText(wallet, "wc-msg", /Asking the signer for: Set the hot key/);
  const req = await frames(wallet, "wc-code");

  // the signer on another device, its camera pointed at the wallet's code
  const camA = await camera(req, "req"); extra.push(camA);
  const s2 = await page(camA);
  await openSigner(s2);
  await s2.click("#qscan");
  await waitText(s2, "qmsg", /The wallet asks to sign this/, 60000);
  assert.match(await s2.locator("#qmsg").textContent(), /spend 2 HYPE a day and sell up to 15%/);
  assert.equal(await s2.locator("#kind").inputValue(), "sethot");
  await s2.click("#sign");
  await waitText(s2, "signmsg", /^Signature \d+,/);
  const sig = await frames(s2, "qcode");

  // a wallet with its camera pointed at the signer's codes reads every part
  const camB = await camera(sig, "sig"); extra.push(camB);
  const w2 = await page(camB);
  await w2.goto(url);
  await waitText(w2, "wv-sum", /LatchScan hasn't indexed it yet/);
  await w2.click("#wc-scan");
  await waitText(w2, "wc-got-t", /Set the hot key/, 90000);

  // and the wallet that asked sends it
  await wallet.click("#wc-pastebtn");
  await wallet.fill("#wc-text", sig);
  await wallet.click("#wc-read");
  await waitText(wallet, "wc-got-t", /Set the hot key .* 2 HYPE a day/);
  await wallet.click("#wc-send");
  await waitText(wallet, "wc-msg", /^Done|^Not sent/);
  assert.match(await wallet.locator("#wc-msg").textContent(), /^Done/);
  await wallet.waitForTimeout(6000);
  const h = await pub.readContract({ address: vault, abi: VAULT, functionName: "hot" });
  assert.equal(h[3], E("2"));
  assert.equal(Number(h[4]), 1500);
  await waitText(wallet, "wt-sum", /spend 2(\.0+)? HYPE a day/);
});
