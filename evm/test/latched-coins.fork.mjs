// The four Latch team coins (coins/) on a private copy of Elysium: a local Hardhat fork, so nothing is sent to Elysium.
// Each is launched from its own link through the real launch page and the live LatchPadV5, compared on chain with its
// file, and its rules are tried by made-up wallets.
// Needs Playwright (PLAYWRIGHT=...) and the site built (bash deploy.sh --local).
// Run from evm/:  APP=/path/to/repo/app node --test test/latched-coins.fork.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createPublicClient, createTestClient, createWalletClient, http as rpc, parseEther as E, parseAbi, getAddress, keccak256, encodeAbiParameters, concat } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { COINS, coin, link } from "../../coins/link.mjs";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT || "playwright");
const APP = path.resolve(process.env.APP || fileURLToPath(new URL("../../app", import.meta.url)));
const PORT = Number(process.env.PORT || 18633), WEB = PORT + 200, RPC = `http://127.0.0.1:${PORT}`;
const { V5_PAD_ABI: abi } = await import(new URL("../../app/js/v5-abi.js", import.meta.url));
const V5 = fs.readFileSync(new URL("../../app/js/config.js", import.meta.url), "utf8").match(/export const V5PAD = \{([^}]+)\}/)[1];
const live = (k) => V5.match(new RegExp(`\\b${k}: "?([0-9a-fA-Fx]+)`))[1], PAD = getAddress(live("pad"));
const LATCH = "0x6940e31950470d61731a79bd0C9aA556b4Aa8EF4", POOLS = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1"; // the pool manager holds LATCH
const chain = { id: 31337, name: "fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const transport = rpc(RPC, { timeout: 120_000 }), pub = createPublicClient({ chain, transport }), tc = createTestClient({ chain, mode: "hardhat", transport });
const ERC = parseAbi(["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const TOKEN = parseAbi(["function rules() view returns (address[])", "function ruleWindows() view returns (uint16[])", "function name() view returns (string)", "function symbol() view returns (string)"]);
const acct = () => privateKeyToAccount(generatePrivateKey()), teamKey = generatePrivateKey(), team = privateKeyToAccount(teamKey).address, holders = [acct().address, acct().address];
const rd = (functionName, args) => pub.readContract({ address: PAD, abi, functionName, args }), fee = async (t) => Number(await rd("feeNow", [t]));
const skip = async (seconds) => { await tc.increaseTime({ seconds }); await tc.mine({ blocks: 1 }); };
const C = {}, M = E("1000000");
let node, web, browser, from;

// the holder-drop list LatchScan would return, here for two wallets
async function snapshot(amount) {
  const block = await pub.getBlockNumber(), bal = await Promise.all(holders.map((w) => pub.readContract({ address: LATCH, abi: ERC, functionName: "balanceOf", args: [w] }))), sum = bal[0] + bal[1];
  const list = holders.map((w, i) => [w, (amount * bal[i]) / sum]).sort((x, y) => (y[1] > x[1] ? 1 : -1));
  const leaves = list.map(([w, a]) => keccak256(keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [w, a])))).sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
  return { holdersOf: LATCH, snapshotBlock: String(block), amount: String(amount), root: keccak256(concat(leaves)), count: 2, pad: "v5", vaults: 0, list: list.map(([w, a]) => [w, String(a)]) };
}
const lists = new Map(), json = (r, c, o) => { r.writeHead(c, { "content-type": "application/json" }); r.end(JSON.stringify(o)); };
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp", ".json": "application/json", ".woff2": "font/woff2" };
async function serve(q, r) {
  const u = decodeURIComponent(q.url.split("?")[0]);
  if (u === "/api/drop/snapshot") { let b = ""; for await (const c of q) b += c; const l = await snapshot(BigInt(JSON.parse(b).amount)); lists.set(l.root, l); return json(r, 200, l); }
  const d = u.match(/^\/api\/drop\/(0x[0-9a-f]{64})/i); if (d && lists.has(d[1].toLowerCase())) return json(r, 200, lists.get(d[1].toLowerCase()));
  const f = path.join(APP, u); if (u.startsWith("/api/") || !f.startsWith(APP) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return json(r, 404, { error: "not found" });
  r.writeHead(200, { "content-type": TYPES[path.extname(f)] || "application/octet-stream" }); fs.createReadStream(f).pipe(r);
}
/** A call straight to the pad: "success", or why it was refused. */
async function send(a, functionName, args, value = 0n) {
  try { await pub.simulateContract({ account: a, address: PAD, abi, functionName, args, value }); } catch (e) { return `${e.shortMessage} ${e.cause?.data?.errorName || ""}`; }
  return (await pub.waitForTransactionReceipt({ hash: await createWalletClient({ account: a, chain, transport }).writeContract({ address: PAD, abi, functionName, args, value, gas: 5_000_000n }) })).status;
}
const until = async () => (await pub.getBlock()).timestamp + 600n;
const buy = async (a, t, n) => { const [c, f] = await rd("quoteBuy", [t, n]); return send(a, "buy", [t, n, c + f, await until()], c + f); };
const sell = async (a, t, n) => send(a, "sell", [t, n, 0n, a.address, await until()]);
const wallet = async () => { const a = acct(); await tc.setBalance({ address: a.address, value: E("40") }); return a; };
const ok = async (p, m) => assert.equal(await p, "success", m), refused = async (p, m, why = "RuleRefused") => assert.match(await p, new RegExp(`${why}\\s*$`), m);

before(async () => {
  node = spawn("node", ["node_modules/hardhat/internal/cli/bootstrap.js", "node", "--hostname", "127.0.0.1", "--port", String(PORT)], { stdio: "ignore", env: { ...process.env, FORK_URL: process.env.FORK_URL || "https://rpc.elysium.kinetiq.xyz" } });
  for (let i = 0; i < 120; i++) { try { await pub.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  web = http.createServer((q, r) => serve(q, r).catch((e) => json(r, 500, { error: e.message }))).listen(WEB, "127.0.0.1");
  for (const address of [team, POOLS]) await tc.setBalance({ address, value: E("5") });
  await tc.impersonateAccount({ address: POOLS });
  for (const [i, n] of ["3000000", "57000000"].entries()) await pub.waitForTransactionReceipt({ hash: await createWalletClient({ account: POOLS, chain, transport }).writeContract({ address: LATCH, abi: ERC, functionName: "transfer", args: [holders[i], E(n)] }) });
  from = await pub.getBlockNumber(); browser = await chromium.launch();
}, { timeout: 120_000 });
after(async () => { await browser?.close(); web?.closeAllConnections?.(); web?.close(); node?.kill(); });

for (const k of COINS) test(`${k}: launches from its link, and the coin on chain matches coins/${k}.json`, { timeout: 180_000 }, async () => {
  const want = coin(k), errors = [], p = await browser.newPage(); p.on("pageerror", (e) => errors.push(e.message));
  const fork = `rpc=${encodeURIComponent(RPC)}&chain=31337&v5=${PAD}&zap5=${live("zap")}&drop5=${live("drop")}&block5=${from}&whype=0xbA876237B0F021A6c6D852d6c26E107997cC5E81&testkey=${teamKey}`;
  const wait = (s, re) => p.waitForFunction(([q, r]) => new RegExp(r, "i").test(document.querySelector(q)?.innerText || ""), [s, re], { timeout: 90_000 });
  await p.goto(`${link(k, `http://127.0.0.1:${WEB}/`)}&${fork}`);
  await wait("#pf-sum", "no conflicts found"); await p.waitForTimeout(800);
  await p.click("#connect").catch(() => {}); await p.waitForTimeout(600); await p.click("#go");
  await wait("#steps", "Launched on Elysium|refuse|Couldn|wrong|failed|mismatch|revert");
  const href = await p.locator('#steps a[href^="coin.html"]').getAttribute("href", { timeout: 5000 }).catch(() => null);
  assert.ok(href, await p.locator("#steps").innerText()); assert.deepEqual(errors, []); await p.close();
  const t = (C[k] = getAddress(href.split("c=")[1])), tk = (functionName) => pub.readContract({ address: t, abi: TOKEN, functionName });
  assert.deepEqual([await tk("name"), await tk("symbol")], [want.name, want.symbol]);
  assert.deepEqual((await rd("stagesOf", [t])).map((s) => [Number(s.mcap / E("1")), s.feeBps, s.creatorBps, s.rewardsBps, s.burnBps]),
    want.onChain.stages.map((s) => [s.fromMcapHype, s.feePct * 100, s.creatorPct * 100, s.holdersPct * 100, s.burnPct * 100]));
  for (const s of want.onChain.stages) assert.equal(s.creatorPct + s.holdersPct + s.burnPct + s.poolPct, 100, "the shares in the file add up");
  assert.deepEqual([(await tk("rules")).length, (await tk("ruleWindows")).map(Number)], [want.onChain.ruleModules, want.onChain.windows]);
  const x = await rd("extras", [t]), l = want.onChain.loyalty; assert.deepEqual([Number(x[1] ?? x.loyaltyBps), Number(x[2] ?? x.loyaltySecs)], l ? [l.extraPct * 100, l.withinSecs] : [0, 0]);
  assert.deepEqual((await rd("payeesOf", [t])).map((y) => [y.to, Number(y.bps)]), [[team, 10000]]);
});

test("the opening fee, the wallet cap and one buy per 30 seconds", { timeout: 120_000 }, async () => {
  for (const k of COINS) assert.ok((await fee(C[k])) > coin(k).onChain.stages[0].feePct * 100, `${k}: the fee starts higher`);
  await skip(660); for (const k of COINS) assert.equal(await fee(C[k]), coin(k).onChain.stages[0].feePct * 100, `${k}: and is back to normal after 10 minutes`);
  for (const k of COINS) { const a = await wallet(); await refused(buy(a, C[k], 15n * M), `${k}: 1.5% of the supply is over the cap`, "OverWalletCap"); await ok(buy(a, C[k], M), k); await refused(buy(a, C[k], M), `${k}: a second buy at once`); }
});
test("Inu: 2% extra within an hour of buying, and the sale still goes through", { timeout: 120_000 }, async () => {
  const a = await wallet(); await ok(buy(a, C.inu, 5n * M)); assert.equal(await rd("loyaltyFee", [C.inu, a.address, E("1")]), E("0.02")); await ok(sell(a, C.inu, M));
  await skip(3700); assert.equal(await rd("loyaltyFee", [C.inu, a.address, E("1")]), 0n);
});
test("Turtle: a quarter of a wallet's coins a day", { timeout: 120_000 }, async () => {
  const a = await wallet(); await ok(buy(a, C.turtle, 8n * M)); await refused(sell(a, C.turtle, 3n * M), "3 of 8 million"); await ok(sell(a, C.turtle, 2n * M)); await refused(sell(a, C.turtle, M / 2n), "more the same day");
  await skip(86400); await ok(sell(a, C.turtle, M), "the next day");
});
test("Owl: its rules loosen at 50 and 100 HYPE, each held for 10 minutes", { timeout: 240_000 }, async () => {
  const a = await wallet(), stage = async () => Number((await rd("curve", [C.owl])).stage), up = async (m) => { while (Number(await rd("mcapOf", [C.owl])) / 1e18 < m) await ok(buy(await wallet(), C.owl, 29n * M)); };
  await ok(buy(a, C.owl, 5n * M)); await refused(sell(a, C.owl, M), "a sale straight after a buy"); await skip(660); await ok(sell(a, C.owl, M), "after the wait");
  await up(50); assert.equal(await stage(), 0, "reaching the mark isn't enough"); await skip(660); await ok(send(a, "advanceStage", [C.owl])); assert.deepEqual([await stage(), await fee(C.owl)], [1, 150]);
  const b = await wallet(); await ok(buy(b, C.owl, 5n * M)); await ok(sell(b, C.owl, M), "stage 2: no wait"); await refused(buy(b, C.owl, M), "stage 2: still one buy per 30 seconds");
  await up(100); await skip(660); await ok(send(a, "advanceStage", [C.owl])); assert.deepEqual([await stage(), await fee(C.owl)], [2, 100]);
  const c = await wallet(); await ok(buy(c, C.owl, M)); await ok(buy(c, C.owl, M), "stage 3: two buys in a row");
});
