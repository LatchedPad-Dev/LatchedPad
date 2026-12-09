// A v5 migration on the site, end to end on the v5 rehearsal fork (scripts/rehearse-v5.sh leaves it on :18559).
// The old coin is LATCH: it is connected to the live Latch Hub, and its creator() wallet is impersonated on the fork
// (fork only), so the launch page's checks and LatchDropV5's run against the real Hub and the real coin.
//   1. launch page, as LATCH's creator: the old coin is checked as it's typed, the rate and opening market cap are
//      shown, preflight lists the migration notes, and the coin launches with 50% set aside;
//   2. on chain: LatchDropV5 holds the set-aside, the rate base is LATCH's circulating supply, creatorHeld is recorded;
//   3. coin page, as another LATCH holder: the Migration panel shows the rate and the creator's holding, and the swap
//      (approve, then migrate) sends the LATCH to the burn address and puts the quoted coins on their way; after 15
//      days (fork time) about half can be released, after 30 all of it;
//   4. launch page again, as LATCH's creator: a second migration of LATCH is refused while this one is open.
// The site is bundled with esbuild and served locally. Sends transactions only to the local fork.
//   APP=/path/to/app ESBUILD=/srv/latch-pq/node_modules/esbuild PLAYWRIGHT=/srv/playwright/node_modules/playwright \
//     node scripts/e2e-migrate.mjs        (run from evm/, with APP inside evm/ so the site's imports find viem)
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { createPublicClient, http as vhttp, parseAbi, parseEther, toHex, encodeFunctionData, getAddress, formatEther } from "viem";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT || "playwright");
const { build } = require(process.env.ESBUILD || "esbuild");
const APP = path.resolve(process.env.APP || "site-e2e/app");
const RPC = process.env.RPC || "http://127.0.0.1:18559";
const REC = JSON.parse(fs.readFileSync(process.env.REC || "deployments/31337-v5.json", "utf8"));
const WEB = Number(process.env.WEB || 18681);
const LATCH = "0x6940e31950470d61731a79bd0C9aA556b4Aa8EF4", POOL_MANAGER = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1";
const DEAD = "0x000000000000000000000000000000000000dEaD";
const SHOTS = process.env.SHOTS || "/srv/shots";

const pub = createPublicClient({ transport: vhttp(RPC) });
const rpc = async (method, params = []) => {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json());
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
};
const ERC20 = parseAbi(["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function totalSupply() view returns (uint256)", "function creator() view returns (address)"]);
const DROP = parseAbi([
  "function migrations(address) view returns (address from, uint256 amount, uint256 oldSupply, uint256 paid, uint256 taken, uint64 deadline, bool swept, uint256 creatorHeld)",
  "function quoteMigrate(address,uint256) view returns (uint256)",
  "function hub() view returns (address)",
  "function canMigrate(address,address) view returns (uint8)",
]);
const tick = async (s) => { await rpc("evm_increaseTime", [s]); await rpc("evm_mine"); };
let fails = 0;
const ok = (c, m) => { if (!c) fails++; console.log(c ? "PASS" : "FAIL", m); };
const bal = (t, w) => pub.readContract({ address: t, abi: ERC20, functionName: "balanceOf", args: [w] });
const sendAs = async (from, to, data) => {
  const hash = await rpc("eth_sendTransaction", [{ from, to, data }]);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`transaction from ${from} reverted`);
};

// LATCH's creator (the launcher) and a fresh holder, each given LATCH from the LATCH pool's PoolManager (fork only)
const CREATOR = getAddress(await pub.readContract({ address: LATCH, abi: ERC20, functionName: "creator" }));
const H2 = getAddress(toHex(crypto.getRandomValues(new Uint8Array(20))));
for (const a of [CREATOR, H2, POOL_MANAGER]) { await rpc("hardhat_impersonateAccount", [a]); await rpc("hardhat_setBalance", [a, toHex(parseEther("100"))]); }
await sendAs(POOL_MANAGER, LATCH, encodeFunctionData({ abi: ERC20, functionName: "transfer", args: [CREATOR, parseEther("50000")] }));
await sendAs(POOL_MANAGER, LATCH, encodeFunctionData({ abi: ERC20, functionName: "transfer", args: [H2, parseEther("40000")] }));
await rpc("hardhat_stopImpersonatingAccount", [POOL_MANAGER]);
console.log(`LATCH creator ${CREATOR} · holder ${H2} · drop ${REC.drop} (hub ${await pub.readContract({ address: REC.drop, abi: DROP, functionName: "hub" })})`);

// LATCH has been on the Hub under 7 days at the fork's block: move the fork's clock on until the gate opens (fork only)
for (let i = 0; i < 8 && Number(await pub.readContract({ address: REC.drop, abi: DROP, functionName: "canMigrate", args: [LATCH, CREATOR] })) === 2; i++) await tick(86400);
ok(Number(await pub.readContract({ address: REC.drop, abi: DROP, functionName: "canMigrate", args: [LATCH, CREATOR] })) === 0, "on chain: LATCH passes the gate (7 days on the Hub, six snapshots, 5+ HYPE, steward)");

// the site, bundled as deploy.sh does (without the CSS build)
await build({ entryPoints: ["launch.js", "coin.js"].map((f) => path.join(APP, "js/pages", f)), bundle: true, splitting: true, format: "esm", platform: "browser", target: "es2022", outdir: path.join(APP, "dist"), logLevel: "warning" });
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json" };
const web = http.createServer((req, res) => {
  const p = path.join(APP, decodeURIComponent(req.url.split("?")[0]).replace(/^\/+/, "") || "index.html");
  if (!p.startsWith(APP) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "content-type": TYPES[path.extname(p)] || "application/octet-stream" }); fs.createReadStream(p).pipe(res);
}).listen(WEB, "127.0.0.1");

const q = new URLSearchParams({ rpc: RPC, chain: "31337", v5: REC.pad, zap5: REC.zap, drop5: REC.drop, block5: String(REC.padBlock) });
const b = await chromium.launch();
const errs = [];
async function pageAs(me) {
  const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(({ rpcUrl, me }) => {
    try { sessionStorage.setItem("latch.intro", "1"); localStorage.setItem("latch.wallet", "Browser wallet"); } catch {}
    let id = 0;
    window.ethereum = { on() {}, removeListener() {}, async request({ method, params }) {
      if (method === "eth_requestAccounts" || method === "eth_accounts") return [me];
      if (method === "eth_chainId") return "0x7a69";
      if (method.startsWith("wallet_")) return null;
      const r = await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) }).then((x) => x.json());
      if (r.error) { const e = new Error(r.error.message); e.code = r.error.code; e.data = r.error.data; throw e; }
      return r.result;
    } };
  }, { rpcUrl: RPC, me });
  const pg = await ctx.newPage();
  pg.on("pageerror", (e) => errs.push("pageerror: " + e.message.slice(0, 200)));
  pg.on("console", (m) => { if (m.type() === "error" && !/dexscreener|favicon|latch\.css|fonts\.g|ERR_NAME|ERR_INTERNET|Failed to load resource|api\//i.test(m.text())) errs.push("console: " + m.text().slice(0, 200)); });
  return pg;
}
const waitText = (pg, sel, re, ms = 90000) => pg.waitForFunction(([s, r]) => new RegExp(r, "i").test(document.querySelector(s)?.innerText || ""), [sel, re.source], { timeout: ms }).then(() => true, () => false);

try {
  fs.mkdirSync(SHOTS, { recursive: true });
  // 1. the launch page, as LATCH's creator
  const pg = await pageAs(CREATOR);
  await pg.goto(`http://127.0.0.1:${WEB}/launch.html?${q}`, { waitUntil: "networkidle" });
  await pg.waitForTimeout(3000);
  ok(!(await pg.locator("#mig-box").isHidden()), "the migration option shows for the v5 launcher");
  await pg.fill('[name="name"]', "Latch Moved"); await pg.fill('[name="symbol"]', "LMOVE");
  await pg.fill('[name="migFrom"]', "0x1234");
  ok(await waitText(pg, "#mig-out", /isn't a valid address/, 10000), `a bad address is refused: ${await pg.innerText("#mig-out")}`);
  await pg.fill('[name="migFrom"]', LATCH);
  await pg.locator('[name="migPct"]').fill("50");
  ok(await waitText(pg, "#mig-out", /This wallet is its Hub steward and can launch its migration/, 30000), `the steward is recognised: ${(await pg.innerText("#mig-out")).replace(/\n/g, " | ")}`);
  ok(/On the Latch Hub for \d+ days, 6 of 6 hourly snapshots, [\d.,]+ HYPE in its pool/.test(await pg.innerText("#mig-out")), "the Hub record (age, snapshots, depth) is shown");
  const out = await pg.innerText("#mig-out");
  ok(/circulating/.test(out) && /swaps for/.test(out) && /opens at a market cap of about/.test(out), "the rate and the opening market cap are shown");
  ok(/migration 50%/.test(await pg.innerText("#sh-v4")), `summary: ${await pg.innerText("#sh-v4")}`);
  ok(/curve starts empty/i.test(await pg.innerText("#pf")), "preflight lists the migration's empty-curve note");
  await pg.screenshot({ path: `${SHOTS}/mig_launch.jpg`, type: "jpeg", quality: 70, fullPage: true });
  await pg.click("#go");
  ok(await waitText(pg, "#steps", /Launched on Elysium/), `launched: ${(await pg.innerText("#steps")).replace(/\n/g, " | ").slice(0, 200)}`);
  const href = await pg.locator('#steps a[href^="coin.html"]').first().getAttribute("href").catch(() => null);
  if (!href) throw new Error("no coin link");
  const tok = getAddress(href.split("c=")[1]);

  // 2. on chain
  const m = await pub.readContract({ address: REC.drop, abi: DROP, functionName: "migrations", args: [tok] });
  const supply = await pub.readContract({ address: tok, abi: ERC20, functionName: "totalSupply" });
  const latchTotal = await pub.readContract({ address: LATCH, abi: ERC20, functionName: "totalSupply" });
  const latchOut = (await bal(LATCH, DEAD)) + (await bal(LATCH, "0x0000000000000000000000000000000000000000"));
  ok(getAddress(m[0]) === LATCH && m[1] === supply / 2n, `on chain: LatchDropV5 set aside 50% for LATCH holders (${formatEther(m[1])})`);
  ok((await bal(tok, REC.drop)) === m[1], "LatchDropV5 holds the set-aside");
  ok(m[2] === latchTotal - latchOut, "the rate base is LATCH's circulating supply at launch");
  ok(m[7] === (await bal(LATCH, CREATOR)), `creatorHeld recorded: ${formatEther(m[7])} LATCH`);

  // 3. the coin page, as another LATCH holder
  const pg2 = await pageAs(H2);
  await pg2.goto(`http://127.0.0.1:${WEB}/${href}&${q}`, { waitUntil: "networkidle" });
  ok(await waitText(pg2, "#mig-sub", /new home of \$LATCH/), `migration panel: ${(await pg2.innerText("#mig-sub").catch(() => "")).slice(0, 220)}`);
  ok(/creator's wallet held/.test(await pg2.innerText("#mig-sub")), "the creator's holding is shown to buyers");
  ok(await waitText(pg2, "#mig-me", /This wallet holds 40/), `holder: ${await pg2.innerText("#mig-me").catch(() => "")}`);
  const amount = parseEther("1000"), want = await pub.readContract({ address: REC.drop, abi: DROP, functionName: "quoteMigrate", args: [tok, amount] });
  await pg2.fill("#mig-amt", "1000");
  ok(await waitText(pg2, "#mig-out", /You get/, 20000), `quote: ${await pg2.innerText("#mig-out")}`);
  const d0 = await bal(LATCH, DEAD), l0 = await bal(LATCH, H2);
  await pg2.click("#mig-go");
  ok(await waitText(pg2, "#mig-me", /holds 39/), `after the swap: ${await pg2.innerText("#mig-me").catch(() => "")}`);
  ok((await bal(tok, H2)) === 0n && want > 0n, "nothing arrives at once");
  ok(await waitText(pg2, "#mig-vest-t", /On their way to this wallet/, 20000), `on their way: ${await pg2.innerText("#mig-vest-t").catch(() => "")}`);
  ok(l0 - (await bal(LATCH, H2)) === amount && (await bal(LATCH, DEAD)) - d0 === amount, "1,000 LATCH left the holder and reached the burn address");
  await pg2.screenshot({ path: `${SHOTS}/mig_coin.jpg`, type: "jpeg", quality: 70, fullPage: true });
  const waitBal = async (test) => { for (let i = 0; i < 60; i++) { const v = await bal(tok, H2); if (test(v)) return v; await new Promise((r) => setTimeout(r, 1000)); } return bal(tok, H2); };
  await tick(15 * 86400);
  await pg2.reload({ waitUntil: "networkidle" });
  ok(await waitText(pg2, "#mig-vest-t", /Ready now: [1-9]/, 30000), `after 15 days: ${await pg2.innerText("#mig-vest-t").catch(() => "")}`);
  await pg2.click("#mig-rel");
  const half = await waitBal((v) => v > 0n);
  ok(half > (want * 45n) / 100n && half < (want * 55n) / 100n, `released after 15 days: ${formatEther(half)} of ${formatEther(want)} $LMOVE (about half)`);
  await pg2.screenshot({ path: `${SHOTS}/mig_release.jpg`, type: "jpeg", quality: 70, fullPage: true });
  await tick(16 * 86400);
  await pg2.reload({ waitUntil: "networkidle" });
  ok(await waitText(pg2, "#mig-vest-t", /Ready now: [1-9]/, 30000), `after 31 days: ${await pg2.innerText("#mig-vest-t").catch(() => "")}`);
  await pg2.click("#mig-rel");
  const all = await waitBal((v) => v === want);
  ok(all === want, `all of the quoted ${formatEther(want)} $LMOVE released after 30 days`);
  await pg2.waitForTimeout(3000);
  ok(await pg2.locator("#mig-vest").isHidden(), "nothing left on its way");

  // 4. a second migration of LATCH is refused while this one is open
  ok(Number(await pub.readContract({ address: REC.drop, abi: DROP, functionName: "canMigrate", args: [LATCH, CREATOR] })) === 6, "on chain: LATCH is already migrating (canMigrate 6)");
  const pg3 = await pageAs(CREATOR);
  await pg3.goto(`http://127.0.0.1:${WEB}/launch.html?${q}`, { waitUntil: "networkidle" });
  await pg3.waitForTimeout(2000);
  await pg3.fill('[name="migFrom"]', LATCH);
  await pg3.locator('[name="migPct"]').fill("50");
  ok(await waitText(pg3, "#mig-out", /already migrating/, 30000), `a second migration is refused: ${(await pg3.innerText("#mig-out")).replace(/\n/g, " | ").slice(0, 200)}`);
} catch (e) { fails++; console.log("FAIL", e.message); }
ok(!errs.length, `no page errors${errs.length ? ": " + errs.join(" / ") : ""}`);
await b.close(); web.close();
console.log(fails ? `${fails} FAILED` : "ALL PASSED");
process.exit(fails ? 1 : 0);
