// Screenshot a coin page on the preview site against the v3 fork (scripts/rehearse-v3.sh): node scripts/shot-fork-coin.cjs <coin> <out.png>
const { chromium } = require("/srv/playwright/node_modules/playwright");
const V = require("/srv/latch/deployments/31337-v3.json"), H = require("/srv/latch/deployments/99901-hub.json");
const RPC = "http://127.0.0.1:18548", ME = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const Q = `?rpc=${encodeURIComponent(RPC)}&chain=31337&pad=0x587Fdf18E66eC6249270217a8d887bd4c83D38F9&snow=0xe509b40f366593E8B94c1273BF5A496E5337f9AA&pair=0x0670905cdeEbc82670b167115f9A2c5d0339BE67&whype=0xbA876237B0F021A6c6D852d6c26E107997cC5E81&latch=0x6940e31950470d61731a79bd0c9aa556b4aa8ef4&block=${V.deployedAtBlock}&factory=0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f&v3=${V.pad}&zap=${V.zap}&hub=${H.hub}&locks=${H.locks}&lend=${H.lend}&all=${H.alliances}&hubBlock=${V.deployedAtBlock}`;
(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 1280, height: 1400 } });
  await ctx.addInitScript(({ rpcUrl, me }) => {
    try { sessionStorage.setItem("latch.intro", "1"); localStorage.setItem("latch.wallet", "Browser wallet"); } catch {}
    let id = 0;
    window.ethereum = { on() {}, removeListener() {}, async request({ method, params }) {
      if (method === "eth_requestAccounts" || method === "eth_accounts") return [me];
      if (method === "eth_chainId") return "0x7a69";
      if (method.startsWith("wallet_")) return null;
      const r = await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) }).then((x) => x.json());
      if (r.error) { const e = new Error(r.error.message); e.code = r.error.code; throw e; }
      return r.result;
    } };
  }, { rpcUrl: RPC, me: ME });
  const pg = await ctx.newPage();
  const errs = []; pg.on("pageerror", (e) => errs.push(e.message));
  await pg.goto(`http://localhost:18600/coin.html${Q}&c=${process.argv[2]}`, { waitUntil: "networkidle" });
  await pg.waitForTimeout(6000);
  await pg.screenshot({ path: process.argv[3] });
  console.log("sub:", await pg.locator("#sub").innerText().catch(() => "?"), "| thr:", await pg.locator("#rw-thr").innerText().catch(() => "?"), "| errors:", errs.join(" / ") || "none");
  await b.close();
})();
