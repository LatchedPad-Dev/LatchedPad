// The v3 launcher on the site, end to end on the local staging chain: launch a coin with FOMO-only buys, a venue lock
// and a sniper fee from the launch page, then check it on chain and on its coin page, and buy it there.
//   node scripts/e2e-v3.cjs
const { chromium } = require("/srv/playwright/node_modules/playwright");
const S = require("/srv/latch-stage.json"), HB = require("/srv/latch-hub-stage.json"), V = require("/srv/latch-v3-stage.json");
const BASE = "http://localhost:18600", ME = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const q = `rpc=${encodeURIComponent(S.rpc)}&chain=31337&pad=${S.v1pad}&snow=${S.spad}&pair=${S.ppad}&whype=${S.weth}&latch=${S.latch}&block=0&factory=${S.factory}&v3=${V.pad}&${HB.query}`;
const { toFunctionSelector, decodeFunctionResult, encodeFunctionData } = require("/srv/latch/node_modules/viem");
const TOK = require("/srv/latch/build/LatchTokenV3.json").abi, PAD = require("/srv/latch/build/LatchPadV3.json").abi;
const rpc = (method, params = []) => fetch(S.rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json());
const call = async (to, abi, functionName, args = []) => decodeFunctionResult({ abi, functionName, data: (await rpc("eth_call", [{ to, data: encodeFunctionData({ abi, functionName, args }) }, "latest"])).result });
let fails = 0;
const ok = (c, m) => { if (!c) fails++; console.log(c ? "PASS" : "FAIL", m); };

(async () => {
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
  }, { rpcUrl: S.rpc, me: ME });
  const errs = [];
  const pg = await ctx.newPage();
  pg.on("pageerror", (e) => errs.push("pageerror: " + e.message.slice(0, 200)));
  pg.on("console", (m) => { if (m.type() === "error" && !/dexscreener|favicon/i.test(m.text())) errs.push("console: " + m.text().slice(0, 200)); });
  const waitText = (re, ms = 60000) => pg.waitForFunction((s) => new RegExp(s, "i").test(document.body.innerText), re.source, { timeout: ms }).catch(() => {});

  await pg.goto(`${BASE}/launch.html?${q}`, { waitUntil: "networkidle" });
  await pg.waitForTimeout(3000);
  ok(!(await pg.locator("#v3-sec").isHidden()), "the rule library shows on the launch page");
  ok((await pg.locator('#mods input[name="mod"]').count()) === 12, "twelve rules in the library");
  await pg.fill('[name="name"]', "Fomo Coin"); await pg.fill('[name="symbol"]', "FOMO");
  await pg.locator('#mods li[data-k="fomo"] > label').click();
  await pg.locator('#mods li[data-k="latchonly"] > label').click();
  await pg.locator('[name="snBps"]').fill("10");
  await pg.waitForTimeout(500);
  const sheet = await pg.innerText("#sh-rules");
  ok(/FOMO-only buys/.test(sheet) && /Latch-only trading/.test(sheet), `summary lists the picked rules: ${sheet.replace(/\n/g, " | ")}`);
  ok((await pg.innerText("#sn-o")) === "10%", "sniper fee 10%");
  await pg.screenshot({ path: "/srv/shots/v3_launch.jpg", type: "jpeg", quality: 70, fullPage: true });
  await pg.click("#go");
  await waitText(/Launched on Elysium|Refused|err/);
  const href = await pg.locator('#steps a[href^="coin.html"]').first().getAttribute("href").catch(() => null);
  ok(!!href, `launched through the site: ${(await pg.innerText("#steps")).replace(/\n/g, " | ").slice(0, 120)}`);
  if (!href) { console.log(errs.join("\n")); process.exit(1); }
  const tok = href.split("c=")[1];
  const rules = await call(tok, TOK, "rules");
  ok(rules.length === 2 && rules[0].toLowerCase() === V.rules[0].toLowerCase() && rules[1].toLowerCase() === V.rules[11].toLowerCase(), "on chain: FOMO-only buys and Latch-only trading");
  const fee = await call(V.pad, PAD, "feeNow", [tok]);
  ok(fee > 900n && fee <= 1000n, `sniper fee live on chain: ${fee} bps`);
  ok((await call(tok, TOK, "wouldRefuseRule", [ME, S.weth, 1n])) === 2, "sending to another contract (a DEX, a router) is refused by rule 2 (Latch-only)");

  await pg.goto(`${BASE}/${href}&${q}`, { waitUntil: "networkidle" });
  await pg.waitForTimeout(5000);
  const rl = await pg.innerText("#rules");
  ok(/FOMO-only buys/.test(rl) && /Latch-only trading/.test(rl), `coin page lists its rules: ${rl.replace(/\n/g, " | ").slice(0, 140)}`);
  ok(/Sniper fee now/.test(await pg.innerText("#fee-sub")), "coin page shows the sniper fee while it lasts");
  await pg.fill("#amt", "0.5");
  await pg.waitForTimeout(1200);
  await pg.click("#go");
  await waitText(/Bought|bought|Refused|err/i, 60000);
  const bal = await call(tok, TOK.concat(require("/srv/latch/build/LatchTokenV3.json").abi.filter((x) => x.name === "balanceOf")), "balanceOf", [ME]).catch(() => 0n);
  ok(bal > 0n, `bought through the coin page: ${bal}`);
  await pg.screenshot({ path: "/srv/shots/v3_coin.jpg", type: "jpeg", quality: 70, fullPage: true });
  ok(errs.length === 0, `no page errors${errs.length ? ": " + errs.join(" / ") : ""}`);
  console.log(fails ? `${fails} FAILED` : "ALL PASS");
  await b.close();
})().catch((e) => { console.error(e); process.exit(1); });
