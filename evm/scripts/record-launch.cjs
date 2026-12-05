// Records Latch Coin ($LATCHED) being set up and launched through the site, with a caption bar, as a screen video.
//   MODE=stage node scripts/record-launch.cjs           rehearsal on the local staging chain (preview site, test wallet)
//   MODE=fork node scripts/record-launch.cjs            rehearsal on the mainnet fork from scripts/rehearse-v3.sh (real LATCH,
//                                                       real Montra pool), then a buy with plain HYPE through the zap
//   MODE=live DRY=1 node scripts/record-launch.cjs      the live site with the deploy key, stopping before the signature
//   MODE=live node scripts/record-launch.cjs            the live site: launches $LATCHED on Elysium mainnet for real
// The video lands in /srv/shots/launch-<mode>.webm (and .mp4 if ffmpeg is there).
const fs = require("fs");
const { execSync } = require("child_process");
const { chromium } = require("/srv/playwright/node_modules/playwright");
const MODE = process.env.MODE || "stage", DRY = !!process.env.DRY;
const OUT = `/srv/shots/launch-${MODE}${DRY ? "-dry" : ""}`;
const META = "https://latchedpad.com/meta/latched.json";

let BASE, Q = "", RPC, ME, CHAIN_HEX, signer = null;
if (MODE === "stage") {
  const S = require("/srv/latch-stage.json"), HB = require("/srv/latch-hub-stage.json"), V = require("/srv/latch-v3-stage.json");
  BASE = "http://localhost:18600"; RPC = S.rpc; ME = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"; CHAIN_HEX = "0x7a69";
  Q = `?rpc=${encodeURIComponent(S.rpc)}&chain=31337&pad=${S.v1pad}&snow=${S.spad}&pair=${S.ppad}&whype=${S.weth}&latch=${S.latch}&block=0&factory=${S.factory}&v3=${V.pad}&${HB.query}`;
} else if (MODE === "fork") {
  // the pool-at-launch launcher when its rehearsal ran (rehearse-v3b.sh), with the live first v3 launcher beside it
  const NEW = fs.existsSync("/srv/latch/deployments/31337-v3b.json");
  const V = require(NEW ? "/srv/latch/deployments/31337-v3b.json" : "/srv/latch/deployments/31337-v3.json"), H = require("/srv/latch/deployments/99901-hub.json");
  const OLD = NEW ? require("/srv/latch/deployments/99901-v3.json") : null;
  BASE = "http://localhost:18600"; RPC = "http://127.0.0.1:18548"; ME = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"; CHAIN_HEX = "0x7a69";
  Q = `?rpc=${encodeURIComponent(RPC)}&chain=31337&pad=0x587Fdf18E66eC6249270217a8d887bd4c83D38F9&snow=0xe509b40f366593E8B94c1273BF5A496E5337f9AA&pair=0x0670905cdeEbc82670b167115f9A2c5d0339BE67&whype=0xbA876237B0F021A6c6D852d6c26E107997cC5E81&latch=0x6940e31950470d61731a79bd0c9aa556b4aa8ef4&block=${V.deployedAtBlock}&factory=0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f&v3=${V.pad}&zap=${V.zap}${OLD ? `&v3old=${OLD.pad}&zapold=${OLD.zap}` : ""}&hub=${H.hub}&locks=${H.locks}&lend=${H.lend}&all=${H.alliances}&hubBlock=${V.deployedAtBlock}`;
} else {
  BASE = "https://latchedpad.com"; RPC = "https://rpc.elysium.kinetiq.xyz"; CHAIN_HEX = "0x1863d";
  const { privateKeyToAccount } = require("/srv/latch/node_modules/viem/accounts");
  const { createWalletClient, http, defineChain } = require("/srv/latch/node_modules/viem");
  const account = privateKeyToAccount(fs.readFileSync("/srv/latch/keys/deployer-mainnet.key", "utf8").trim());
  ME = account.address;
  const chain = defineChain({ id: 99901, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
  const w = createWalletClient({ account, chain, transport: http(RPC) });
  signer = async (tx) => {
    if (DRY) throw Object.assign(new Error("dry run: not signing"), { code: 4001 });
    return w.sendTransaction({ to: tx.to, data: tx.data, value: tx.value ? BigInt(tx.value) : 0n, gas: tx.gas ? BigInt(tx.gas) : undefined });
  };
}

(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 1280, height: 800 }, recordVideo: { dir: "/srv/shots/rec", size: { width: 1280, height: 800 } } });
  if (signer) await ctx.exposeFunction("__latchSign", (tx) => signer(tx));
  await ctx.addInitScript(({ rpcUrl, me, chainHex, live }) => {
    try { sessionStorage.setItem("latch.intro", "1"); localStorage.setItem("latch.wallet", "Browser wallet"); } catch {}
    let id = 0;
    window.ethereum = { on() {}, removeListener() {}, async request({ method, params }) {
      if (method === "eth_requestAccounts" || method === "eth_accounts") return [me];
      if (method === "eth_chainId") return chainHex;
      if (method.startsWith("wallet_")) return null;
      if (live && method === "eth_sendTransaction") return window.__latchSign(params[0]);
      const r = await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) }).then((x) => x.json());
      if (r.error) { const e = new Error(r.error.message); e.code = r.error.code; e.data = r.error.data; throw e; }
      return r.result;
    } };
    // the caption bar
    addEventListener("DOMContentLoaded", () => {
      const c = document.createElement("div");
      c.id = "__cap";
      c.style.cssText = "position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:99999;background:#1B25A6;color:#F5F3EC;font:500 20px/1.35 'IBM Plex Mono',monospace;padding:14px 22px;max-width:980px;text-align:center;box-shadow:0 8px 30px rgba(0,0,0,.18);transition:opacity .4s;opacity:0";
      document.body.append(c);
    });
  }, { rpcUrl: RPC, me: ME, chainHex: CHAIN_HEX, live: MODE === "live" });

  const pg = await ctx.newPage();
  const errs = [];
  pg.on("pageerror", (e) => errs.push(e.message.slice(0, 160)));
  const cap = async (t, ms = 2600) => { await pg.evaluate((s) => { const c = document.getElementById("__cap"); if (c) { c.textContent = s; c.style.opacity = s ? "1" : "0"; } }, t); if (ms) await pg.waitForTimeout(ms); };
  const into = (sel) => pg.evaluate((s) => document.querySelector(s)?.scrollIntoView({ behavior: "smooth", block: "center" }), sel).then(() => pg.waitForTimeout(900));
  const slow = async (sel, text) => { await pg.click(sel); await pg.fill(sel, ""); await pg.type(sel, text, { delay: 70 }); };

  // 1. the site
  await pg.goto(`${BASE}/${Q}`, { waitUntil: "load" }); await pg.waitForTimeout(2500);
  await pg.waitForTimeout(1500);
  await cap("latchedpad.com · the Latch launchpad on Elysium", 3200);
  // 2. the launcher
  await pg.goto(`${BASE}/launch.html${Q}`, { waitUntil: "load" }); await pg.waitForTimeout(2500);
  await pg.waitForTimeout(2500);
  await cap("Launching Latch Coin ($LATCHED): the launchpad's own coin", 3000);
  await slow('[name="name"]', "Latch Coin");
  await slow('[name="symbol"]', "LATCHED");
  await pg.click("details summary");
  await pg.waitForTimeout(600);
  await slow('[name="uri"]', META);
  await cap("Its image and story live at latchedpad.com/meta/latched.json", 2200);
  // 3. the built-in wallet cap: no wallet holds more than 2%
  await into('#rules li[data-k="cap"]');
  await cap("No wallet can ever hold more than 2% of the supply", 0);
  await pg.locator('#rules li[data-k="cap"] > label').click();
  await pg.waitForTimeout(700);
  await pg.fill('[name="capStart"]', "2");
  await pg.fill('[name="capEnd"]', "2");
  await pg.selectOption('[name="ramp"]', "0");
  await pg.waitForTimeout(2600);
  // 4. the rule library
  await into("#v3-sec");
  await cap("Rule 1 · FOMO-only buys: every buy of 0.05%+ restarts a 10-minute countdown. Let it run out and buying pauses for an hour.", 0);
  await pg.locator('#mods li[data-k="fomo"] > label').click();
  await pg.waitForTimeout(3200);
  await into('#mods li[data-k="latchonly"]');
  await cap("Rule 2 · Latch-only trading: bought and sold only on Latch. Other DEXs and routers are refused.", 0);
  await pg.locator('#mods li[data-k="latchonly"] > label').click();
  await pg.waitForTimeout(3200);
  await into('#mods li[data-k="venue"]');
  await cap("Rule 3 · Venue lock: no wallet-to-wallet transfers. The coin only moves on Latch.", 0);
  await pg.locator('#mods li[data-k="venue"] > label').click();
  await pg.waitForTimeout(3200);
  // 4. the pair: LATCH, the original coin on Montra
  await into("#pair-sec");
  await cap("Paired with LATCH, the original coin on Montra: bought with LATCH, and holders of 1%+ earn LATCH every 30 minutes", 0);
  await pg.selectOption('[name="pair"]', "latch");
  await pg.waitForTimeout(2500);
  await pg.selectOption('[name="pdepth"]', "100");
  await pg.waitForTimeout(2200);
  await cap("1% fee: 30% to the creator, 40% to holders, 10% to burns, 20% to its locked Snowball pool", 0);
  await pg.locator('[name="bnShare"]').fill("10");
  await pg.locator('[name="rwShare"]').fill("40");
  await pg.waitForTimeout(3000);
  // 5. the summary and the signature
  await into("#go");
  await cap("Everything above is written into the coin's contract. Nobody can change it after launch.", 3600);
  if (DRY) { await cap("Dry run: stopping before the signature", 2000); }
  else {
    await cap("Sign and launch", 1200);
    await pg.click("#go");
    await pg.waitForFunction(() => /Launched on Elysium|Refused|err/i.test(document.getElementById("steps")?.innerText || ""), null, { timeout: 180000 }).catch(() => {});
    const href = await pg.locator('#steps a[href^="coin.html"]').first().getAttribute("href").catch(() => null);
    await cap(href ? "Launched on Elysium" : "Launch didn't confirm", 2500);
    if (href) {
      fs.writeFileSync(`${OUT}.token.txt`, href.split("c=")[1].split("&")[0]);
      await pg.goto(`${BASE}/${href}${Q ? "&" + Q.slice(1) : ""}`, { waitUntil: "load" }); await pg.waitForTimeout(2500);
      await pg.waitForTimeout(4500);
      await cap("Latch Coin is live: priced in LATCH, tradable only on Latch", 3200);
      await into("#rules");
      await cap("Its rules, checked inside every transfer: a 2% wallet cap, FOMO-only buys, Latch-only trading, venue lock", 4200);
      await pg.evaluate(() => scrollTo({ top: 0, behavior: "smooth" }));
      await pg.waitForTimeout(1200);
      if (MODE === "fork") {
        // a newcomer with only HYPE: one transaction swaps it for LATCH on Montra and buys $LATCHED on Latch
        await pg.evaluate(() => scrollTo({ top: 0, behavior: "smooth" }));
        await into("#trade");
        await cap("New to LATCH? Pay with plain HYPE: it's swapped for LATCH on Montra and buys $LATCHED, in one transaction", 0);
        await pg.locator('#paywith button[data-pay="hype"]').click();
        await slow("#amt", "0.01");
        await pg.waitForFunction(() => /You get/.test(document.getElementById("quote")?.innerText || ""), null, { timeout: 60000 });
        await pg.waitForTimeout(2600);
        const quoted = await pg.locator("#quote").innerText();
        await cap("Sign and buy with HYPE", 1000);
        await pg.click("#go");
        await pg.waitForFunction(() => /Bought about|refus|Couldn|error/i.test(document.body.innerText), null, { timeout: 120000 }).catch(() => {});
        await pg.waitForTimeout(2500);
        const bal = await pg.locator("#bal").innerText().catch(() => "");
        console.log("zap quote:", quoted.replace(/\n/g, " | "));
        console.log("after zap:", bal);
        await cap("Bought with HYPE · the coin's rules ran on it like any other buy · holders of 1%+ earn LATCH every 30 minutes", 3600);
      }
      await cap("latchedpad.com", 2600);
    }
  }
  await cap("", 400);
  const v = pg.video();
  await ctx.close();
  await b.close();
  const src = await v.path();
  fs.copyFileSync(src, `${OUT}.webm`);
  try { execSync(`ffmpeg -y -loglevel error -i ${OUT}.webm -c:v libx264 -pix_fmt yuv420p -crf 20 -movflags +faststart ${OUT}.mp4`); console.log("video", `${OUT}.mp4`); }
  catch { console.log("video", `${OUT}.webm`, "(no ffmpeg mp4)"); }
  console.log(errs.length ? "page errors: " + errs.join(" / ") : "no page errors");
})().catch((e) => { console.error(e); process.exit(1); });
