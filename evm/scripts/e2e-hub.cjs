// The Connect page end to end on the local staging chain (after stage-local.mjs and stage-hub.mjs), driving the real
// UI with an injected wallet (hardhat account #1). Connects a token, locks, borrows, repays, lists, buys from the
// market, redeems against the floor, funds the vault, runs a buyback and lends.
//   node scripts/e2e-hub.cjs
const { chromium } = require("/srv/playwright/node_modules/playwright");
const S = require("/srv/latch-stage.json"), HB = require("/srv/latch-hub-stage.json");
const BASE = "http://localhost:18600", ME = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const q = `rpc=${encodeURIComponent(S.rpc)}&chain=31337&pad=${S.v1pad}&snow=${S.spad}&pair=${S.ppad}&whype=${S.weth}&latch=${S.latch}&block=0&factory=${S.factory}&${HB.query}`;
const rpc = (method, params = []) => fetch(S.rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json());
const word = (x) => BigInt(x).toString(16).padStart(64, "0");
const call = async (to, data) => (await rpc("eth_call", [{ to, data }, "latest"])).result;
const bal = async (tok, who) => BigInt(await call(tok, "0x70a08231" + who.slice(2).padStart(64, "0")));
const E = 10n ** 18n;
let fails = 0;
const ok = (c, m) => { if (!c) fails++; console.log(c ? "PASS" : "FAIL", m); };

(async () => {
  // the wallet gets 100M of the staged token and of the unconnected one, transferred (minting would grow the supply
  // and close the floor, which is the point of that rule)
  for (const t of [HB.token, HB.token2]) await rpc("eth_sendTransaction", [{ from: "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266", to: t, data: "0xa9059cbb" + ME.slice(2).padStart(64, "0") + word(100_000_000n * E) }]);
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
  pg.on("dialog", (d) => d.accept("2"));
  const text = () => pg.innerText("body");
  const toast = async () => (await pg.locator(".toast").innerText().catch(() => "")).trim();
  const waitToast = async (re, ms = 60000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const t = await toast(); if (re.test(t)) return t; await pg.waitForTimeout(400); } return await toast(); };
  const clear = () => pg.evaluate(() => { const t = document.querySelector(".toast"); if (t) t.textContent = ""; });

  // 1. index: the staged token is listed; connect the second one from the site
  await pg.goto(`${BASE}/connect.html?${q}`, { waitUntil: "networkidle" });
  await pg.waitForTimeout(2500);
  ok(/Connected tokens/.test(await text()), "index renders");
  ok((await pg.locator("#tokens li a").count()) === 1, "one connected token listed");
  await pg.fill("#ct-addr", HB.token2);
  await pg.waitForFunction(() => !document.querySelector("#ct-go").disabled, null, { timeout: 30000 }).catch(() => {});
  ok(/pools found\s*1/i.test(await pg.innerText("#ct-info")), `pool found: ${(await pg.innerText("#ct-info")).replace(/\n/g, " | ")}`);
  await pg.screenshot({ path: "/srv/shots/hub_index.jpg", type: "jpeg", quality: 70, fullPage: true });
  await pg.click("#ct-go");
  await pg.waitForURL(/connect\.html\?t=/, { timeout: 60000 }).catch(() => {});
  ok(/\?t=0x/i.test(pg.url()), "connected from the site and opened its page");

  // 2. the staged token's page
  await pg.goto(`${BASE}/connect.html?t=${HB.token}&${q}`, { waitUntil: "networkidle" });
  await pg.waitForTimeout(4000);
  const t0 = await text();
  ok(/Rising Floor/.test(t0) && /Lock/.test(t0) && /Marketplace/.test(t0), "token page renders every panel");
  ok(!/—/.test(await pg.innerText("#st-floor")), `floor shown: ${await pg.innerText("#st-floor")}`);
  ok(/#2/.test(await pg.innerText("#mk-list")), `staged listing #2 on the market: ${(await pg.innerText("#mk-list")).slice(0, 90)}`);
  await pg.screenshot({ path: "/srv/shots/hub_token.jpg", type: "jpeg", quality: 70, fullPage: true });

  // lock 10M for 60 days
  await pg.fill("#lk-amt", "10000000");
  await pg.locator("#lk-days").fill("60");
  await pg.waitForTimeout(300);
  ok(/1\.15x/.test(await pg.innerText("#lk-q")), `weight preview: ${(await pg.innerText("#lk-q")).replace(/\n/g, " ")}`);
  await clear(); await pg.click("#lk-go");
  ok(/Locked/.test(await waitToast(/Locked|Refused|cancel|revert/i)), "locked through the site");
  await pg.waitForTimeout(2500);
  const mine = await pg.innerText("#mine-list");
  ok(/#3/.test(mine), `my position #3 listed: ${mine.slice(0, 80).replace(/\n/g, " ")}`);

  // borrow max, then repay all
  await clear(); await pg.locator('#mine-list [data-a="borrow"]').first().click();
  ok(/Borrowed/.test(await waitToast(/Borrowed|Refused|revert/i)), `borrowed: ${await toast()}`);
  await pg.waitForTimeout(2000);
  const debt = await pg.innerText("#mine-list");
  ok(/Owed to lenders/.test(debt), "debts shown");
  await clear(); await pg.locator('#mine-list [data-a="repay"]').first().click();
  ok(/Repaid/.test(await waitToast(/Repaid|Refused|revert/i)), `repaid: ${await toast()}`);

  // list for sale (the dialog answers 2 HYPE), then unlist
  await pg.waitForTimeout(2000);
  await clear(); await pg.locator('#mine-list [data-a="list"]').first().click();
  ok(/Listed/.test(await waitToast(/Listed|Refused|revert/i)), `listed: ${await toast()}`);
  await pg.waitForTimeout(2500);
  ok(/#3/.test(await pg.innerText("#mk-list")), "my listing shows on the market");
  await clear(); await pg.locator('#mine-list [data-a="unlist"]').first().click();
  ok(/removed/.test(await waitToast(/removed|Refused|revert/i)), `unlisted: ${await toast()}`);

  // buy the staged listing #2 (3 HYPE)
  await pg.waitForTimeout(2000);
  await clear(); await pg.locator('#mk-list [data-id="2"] button').click();
  ok(/Bought #2/.test(await waitToast(/Bought|Refused|revert/i)), `bought #2 from the market: ${await toast()}`);
  const owner2 = await call(HB.locks, "0x6352211e" + word(2));
  ok(owner2.toLowerCase().endsWith(ME.slice(2)), "position #2 is now this wallet's");

  // redeem 1M against the floor
  const d0 = await bal(HB.token, "0x000000000000000000000000000000000000dEaD");
  await pg.fill("#rd-amt", "1000000");
  await clear(); await pg.click("#rd-go");
  ok(/Redeemed/.test(await waitToast(/Redeemed|Refused|revert/i)), `redeemed: ${await toast()}`);
  ok((await bal(HB.token, "0x000000000000000000000000000000000000dEaD")) - d0 === 1_000_000n * E, "1M burned by the redemption");

  // fund the vault with 1 HYPE, default split
  await pg.fill("#dp-amt", "1");
  await clear(); await pg.click("#dp-go");
  ok(/Sent to the vault/.test(await waitToast(/Sent|Refused|revert/i)), `funded: ${await toast()}`);

  // buyback
  await clear(); await pg.click("#bb-go");
  const bt = await waitToast(/Buyback ran|Refused|revert/i);
  ok(/Buyback ran|once an hour|nothing to do/i.test(bt), `buyback: ${bt}`);

  // lend 1 HYPE, then withdraw all
  await pg.fill("#lp-amt", "1");
  await clear(); await pg.click("#lp-dep");
  ok(/Lent/.test(await waitToast(/Lent|Refused|revert/i)), `lent: ${await toast()}`);
  await pg.waitForTimeout(2500);
  await clear(); await pg.click("#lp-wd");
  ok(/Withdrawn/.test(await waitToast(/Withdrawn|Refused|revert/i)), `withdrew: ${await toast()}`);

  // phone width: no sideways scroll
  await pg.setViewportSize({ width: 390, height: 844 });
  await pg.waitForTimeout(800);
  const wide = await pg.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  ok(wide <= 1, `no sideways scroll at 390px (${wide}px)`);
  await pg.screenshot({ path: "/srv/shots/hub_token_390.jpg", type: "jpeg", quality: 70, fullPage: true });

  ok(errs.length === 0, `no page errors${errs.length ? ": " + errs.join(" / ") : ""}`);
  console.log(fails ? `${fails} FAILED` : "ALL PASS");
  await b.close();
})().catch((e) => { console.error(e); process.exit(1); });
