// The v5 launcher on the site, end to end on the v5 rehearsal fork (scripts/rehearse-v5.sh leaves it on :18559):
// launch a coin from the launch page with a holder drop and an ML-DSA-65 public key, check the coin, its PQCommit and
// its drop on chain, then claim the drop from the coin page. The site is bundled with esbuild and served locally.
// A small local server stands in for LatchScan's /drop endpoints: it builds the list from the fork's balances, so the
// browser's own check (app/js/dropcheck.js) rebuilds it from the chain as it would on the live site. The first list
// it serves is marked as a v4 list, and the launch page must refuse it. Sends transactions only to the local fork.
//   APP=/path/to/app ESBUILD=/srv/latch-pq/node_modules/esbuild PLAYWRIGHT=/srv/playwright/node_modules/playwright \
//     node scripts/e2e-v5.mjs            (run from evm/, with APP inside evm/ so the site's imports find viem)
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { createPublicClient, http as vhttp, parseAbi, parseEther, keccak256, toHex, encodeFunctionData, getAddress, parseAbiItem } from "viem";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT || "playwright");
const { build } = require(process.env.ESBUILD || "esbuild");
const APP = path.resolve(process.env.APP || "site-e2e/app");
const RPC = process.env.RPC || "http://127.0.0.1:18559";
const REC = JSON.parse(fs.readFileSync(process.env.REC || "deployments/31337-v5.json", "utf8"));
const WEB = Number(process.env.WEB || 18671), SCAN = WEB + 1;
const LATCH = "0x6940e31950470d61731a79bd0C9aA556b4Aa8EF4", POOL_MANAGER = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1";
const { tree } = await import(path.join(APP, "js/merkle.js"));

const pub = createPublicClient({ transport: vhttp(RPC) });
const rpc = async (method, params = []) => {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json());
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
};
const ERC20 = parseAbi(["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function totalSupply() view returns (uint256)"]);
const DROP = parseAbi(["function claimed(address,address) view returns (bool)"]);
let fails = 0;
const ok = (c, m) => { if (!c) fails++; console.log(c ? "PASS" : "FAIL", m); };
const sendAs = async (from, to, data) => {
  const hash = await rpc("eth_sendTransaction", [{ from, to, data }]);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`transaction from ${from} reverted`);
};

// two fresh wallets on the fork, each given LATCH from the LATCH pool's PoolManager (fork only)
const rand = () => getAddress(toHex(crypto.getRandomValues(new Uint8Array(20))));
const ME = rand(), H2 = rand();
for (const a of [ME, H2, POOL_MANAGER]) { await rpc("hardhat_impersonateAccount", [a]); await rpc("hardhat_setBalance", [a, toHex(parseEther("100"))]); }
await sendAs(POOL_MANAGER, LATCH, encodeFunctionData({ abi: ERC20, functionName: "transfer", args: [ME, parseEther("60000")] }));
await sendAs(POOL_MANAGER, LATCH, encodeFunctionData({ abi: ERC20, functionName: "transfer", args: [H2, parseEther("40000")] }));
await rpc("hardhat_stopImpersonatingAccount", [POOL_MANAGER]);

// the stand-in for LatchScan's drop endpoints
const lists = new Map();
let asked = null, serveAs = "v4"; // the first list is served as a v4 list; the page must refuse it
const scan = http.createServer(async (req, res) => {
  const out = (code, j) => { res.writeHead(code, { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" }); res.end(JSON.stringify(j)); };
  if (req.method === "OPTIONS") return out(204, {});
  if (req.method === "POST" && req.url === "/drop/snapshot") {
    let body = ""; for await (const c of req) body += c;
    const b = JSON.parse(body); asked = b.pad;
    const block = await pub.getBlockNumber(), amount = BigInt(b.amount);
    const bals = await Promise.all([ME, H2].map((w) => pub.readContract({ address: LATCH, abi: ERC20, functionName: "balanceOf", args: [w], blockNumber: block })));
    const sum = bals[0] + bals[1];
    const list = [ME, H2].map((w, i) => [w, (amount * bals[i]) / sum]).sort((x, y) => (y[1] > x[1] ? 1 : y[1] < x[1] ? -1 : x[0] < y[0] ? -1 : 1));
    const t = tree(list);
    lists.set(t.root.toLowerCase(), { holdersOf: LATCH, snapshotBlock: block.toString(), amount: amount.toString(), root: t.root, count: list.length, pad: serveAs, list: list.map(([w, a]) => [w, a.toString()]) });
    return out(200, { root: t.root, snapshotBlock: block.toString(), count: list.length, pad: b.pad });
  }
  const m = req.url.match(/^\/drop\/(0x[0-9a-f]{64})$/i);
  if (m && lists.has(m[1].toLowerCase())) return out(200, lists.get(m[1].toLowerCase()));
  out(404, { error: "not found" });
}).listen(SCAN, "127.0.0.1");

// the site, bundled as deploy.sh does (without the CSS build)
await build({ entryPoints: ["launch.js", "coin.js"].map((f) => path.join(APP, "js/pages", f)), bundle: true, splitting: true, format: "esm", platform: "browser", target: "es2022", outdir: path.join(APP, "dist"), logLevel: "warning" });
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json" };
const web = http.createServer((req, res) => {
  const p = path.join(APP, decodeURIComponent(req.url.split("?")[0]).replace(/^\/+/, "") || "index.html");
  if (!p.startsWith(APP) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "content-type": TYPES[path.extname(p)] || "application/octet-stream" }); fs.createReadStream(p).pipe(res);
}).listen(WEB, "127.0.0.1");

const q = new URLSearchParams({ rpc: RPC, chain: "31337", v5: REC.pad, zap5: REC.zap, drop5: REC.drop, block5: String(REC.padBlock), scan: `http://127.0.0.1:${SCAN}` });
const b = await chromium.launch();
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
}, { rpcUrl: RPC, me: ME });
const errs = [];
const pg = await ctx.newPage();
pg.on("pageerror", (e) => errs.push("pageerror: " + e.message.slice(0, 200)));
pg.on("console", (m) => { if (m.type() === "error" && !/dexscreener|favicon|latch\.css|fonts\.g|ERR_NAME|ERR_INTERNET|Failed to load resource/i.test(m.text())) errs.push("console: " + m.text().slice(0, 200)); });
const waitText = (sel, re, ms = 90000) => pg.waitForFunction(([s, r]) => new RegExp(r, "i").test(document.querySelector(s)?.innerText || ""), [sel, re.source], { timeout: ms }).then(() => true, () => false);

try {
  await pg.goto(`http://127.0.0.1:${WEB}/launch.html?${q}`, { waitUntil: "networkidle" });
  await pg.waitForTimeout(3000);
  ok(!(await pg.locator("#v4-sec").isHidden()), "the v4 section (stages, payees, drop) shows for the v5 launcher");
  ok(!(await pg.locator("#pqc-box").isHidden()), "the ML-DSA-65 key field shows for the v5 launcher");
  ok(/wallets and Latch vaults/.test(await pg.innerText("#drop-note")), "the drop note says Latch vaults count");
  await pg.fill('[name="name"]', "Vault Proof"); await pg.fill('[name="symbol"]', "VPRF");
  await pg.locator('[name="dropPct"]').fill("5");
  await pg.fill("#pqc-key", "ab".repeat(100));
  await pg.waitForTimeout(400);
  ok(/1952 bytes; this one is 100/.test(await pg.innerText("#pqc-out")), `a key of the wrong size is refused: ${await pg.innerText("#pqc-out")}`);
  const key = crypto.getRandomValues(new Uint8Array(1952)), want = keccak256(key);
  await pg.fill("#pqc-key", Buffer.from(key).toString("base64"));
  await pg.waitForTimeout(400);
  ok((await pg.innerText("#pqc-out")).includes(want), "a base64 ML-DSA-65 key shows its keccak-256 hash");
  ok(/drop 5%/.test(await pg.innerText("#sh-v4")) && /PQ key recorded/.test(await pg.innerText("#sh-v4")), `summary: ${await pg.innerText("#sh-v4")}`);

  await pg.click("#go");
  ok(await waitText("#steps", /made for a different launcher/), `a list marked v4 is refused before the wallet opens: ${(await pg.innerText("#steps")).slice(0, 160)}`);
  ok(asked === "v5", `the page asked LatchScan for a v5 list (pad: ${asked})`);
  serveAs = "v5";
  await pg.click("#go");
  ok(await waitText("#steps", /Launched on Elysium/), `launched: ${(await pg.innerText("#steps")).replace(/\n/g, " | ").slice(0, 160)}`);
  const href = await pg.locator('#steps a[href^="coin.html"]').first().getAttribute("href").catch(() => null);
  if (!href) throw new Error("no coin link");
  const tok = getAddress(href.split("c=")[1]);

  const pqLogs = await pub.getLogs({ address: REC.pad, event: parseAbiItem("event PQCommit(address indexed token, bytes32 commit)"), args: { token: tok }, fromBlock: BigInt(REC.padBlock) });
  ok(pqLogs.length === 1 && pqLogs[0].args.commit === want, "on chain: PQCommit carries the key's hash");
  const dropLogs = await pub.getLogs({ address: REC.pad, event: parseAbiItem("event DropOpened(address indexed token, address indexed holdersOf, bytes32 root, uint256 amount, uint64 snapshotBlock)"), args: { token: tok }, fromBlock: BigInt(REC.padBlock) });
  const supply = await pub.readContract({ address: tok, abi: ERC20, functionName: "totalSupply" });
  const d = dropLogs[0]?.args;
  ok(d && lists.has(d.root.toLowerCase()) && d.amount === (supply * 500n) / 10000n && getAddress(d.holdersOf) === LATCH, "on chain: the drop opened with the checked list's root and 5% of supply");
  ok((await pub.readContract({ address: tok, abi: ERC20, functionName: "balanceOf", args: [REC.drop] })) === d?.amount, "the v5 LatchDrop holds the drop");

  await pg.goto(`http://127.0.0.1:${WEB}/${href}`, { waitUntil: "networkidle" });
  ok(await waitText("#drp-me", /Your share/), `coin page: ${await pg.innerText("#drp-me").catch(() => "")}`);
  const share = BigInt(lists.get(d.root.toLowerCase()).list.find(([w]) => w === ME)[1]);
  await pg.locator("#drp-go").waitFor({ state: "visible", timeout: 30000 }).catch(() => {});
  await pg.click("#drp-go");
  ok(await waitText("#drp-me", /Claimed/), `claimed from the coin page: ${await pg.innerText("#drp-me").catch(() => "")}`);
  ok(await pub.readContract({ address: REC.drop, abi: DROP, functionName: "claimed", args: [tok, ME] }), "on chain: the v5 LatchDrop marks the claim");
  ok((await pub.readContract({ address: tok, abi: ERC20, functionName: "balanceOf", args: [ME] })) === share, "the wallet holds exactly its share");
  fs.mkdirSync("/srv/shots", { recursive: true });
  await pg.screenshot({ path: "/srv/shots/v5_coin.jpg", type: "jpeg", quality: 70, fullPage: true });
} catch (e) { fails++; console.log("FAIL", e.message); }
ok(!errs.length, `no page errors${errs.length ? ": " + errs.join(" / ") : ""}`);
await b.close(); scan.close(); web.close();
console.log(fails ? `${fails} FAILED` : "ALL PASSED");
process.exit(fails ? 1 : 0);
