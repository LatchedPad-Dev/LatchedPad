// Renders the four $LATCHED launch cards (1600x900 PNG) in the site's paper style.
//   node scripts/cards-latched.cjs /srv/shots/cards
const fs = require("fs");
const { chromium } = require("/srv/playwright/node_modules/playwright");
const OUT = process.argv[2] || "/srv/shots/cards";
fs.mkdirSync(OUT, { recursive: true });
const coin = "data:image/png;base64," + fs.readFileSync("/srv/latch-preview/app/meta/latched.png").toString("base64");

const CSS = `
*{box-sizing:border-box;margin:0;padding:0}
:root{--bg:#F3F0E7;--ink:#14151A;--fg2:#55575F;--blue:#1B25A6;--line:#14151A}
body{width:1600px;height:900px;background:var(--bg);color:var(--ink);font-family:Inter,sans-serif;position:relative;overflow:hidden}
body:after{content:"";position:absolute;inset:0;background-image:repeating-linear-gradient(135deg,rgba(20,21,26,.025) 0 1px,transparent 1px 7px);pointer-events:none}
.frame{position:absolute;inset:40px;border:1.5px solid var(--line)}
.head{position:absolute;left:40px;right:40px;top:40px;height:64px;border-bottom:1.5px solid var(--line);display:flex;align-items:center;justify-content:space-between;padding:0 32px;font:500 17px 'IBM Plex Mono',monospace;letter-spacing:.18em;text-transform:uppercase}
.head .brand{display:flex;align-items:center;gap:14px;font:400 30px 'Instrument Serif',serif;letter-spacing:0;text-transform:none}
.head .brand svg{width:22px;height:30px}
.head .no{color:var(--blue)}
.foot{position:absolute;left:40px;right:40px;bottom:40px;height:56px;border-top:1.5px solid var(--line);display:flex;align-items:center;justify-content:space-between;padding:0 32px;font:500 15px 'IBM Plex Mono',monospace;letter-spacing:.16em;text-transform:uppercase;color:var(--fg2)}
.foot b{color:var(--blue);font-weight:500}
.body{position:absolute;left:40px;right:40px;top:104px;bottom:96px;display:flex}
.kick{font:500 17px 'IBM Plex Mono',monospace;letter-spacing:.2em;text-transform:uppercase;color:var(--blue);margin-bottom:22px}
h1{font:400 112px/0.95 'Instrument Serif',serif;letter-spacing:-.01em}
h1 i{font-style:italic;color:var(--blue)}
.lede{font:400 27px/1.45 Inter,sans-serif;color:var(--fg2);margin-top:28px;max-width:720px}
.mono{font-family:'IBM Plex Mono',monospace}
`;
const hook = `<svg viewBox="0 0 22 30" fill="none" stroke="#1B25A6" stroke-width="3" stroke-linecap="round"><path d="M13 2c4 0 5 5 1 7v10a7 7 0 1 1-12-5l3-2"/></svg>`;
const page = (n, body, foot = "Live on Elysium · latchedpad.com") => `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&family=Inter:wght@400;500;600&family=IBM+Plex+Mono:wght@400;500&display=swap">
<style>${CSS}</style></head><body><div class="frame"></div>
<div class="head"><span class="brand">${hook}Latch</span><span>Latch Coin · $LATCHED</span><span class="no">No. ${n} / 4</span></div>
<div class="body">${body}</div>
<div class="foot"><span>${foot}</span><b>$LATCHED</b></div></body></html>`;

const cards = [
  // 1. the coin
  ["latched-1-coin", page(1, `
  <div style="flex:1;padding:70px 0 0 72px">
    <div class="kick">The launchpad's own coin</div>
    <h1>Latch Coin.<br><i>$LATCHED</i></h1>
    <p class="lede">Launched on Latch, on Elysium, paired with the original LATCH. Every rule is written into the contract at launch, and nobody can change it after.</p>
  </div>
  <div style="width:640px;border-left:1.5px solid var(--line);display:flex;align-items:center;justify-content:center">
    <div style="width:434px;height:434px;border-radius:50%;overflow:hidden;display:flex;align-items:center;justify-content:center"><img src="${coin}" style="width:500px;height:500px;flex:none"></div>
  </div>`)],
  // 2. the rules
  ["latched-2-rules", page(2, `
  <div style="width:560px;padding:70px 0 0 72px;border-right:1.5px solid var(--line)">
    <div class="kick">Four rules · fixed for good</div>
    <h1 style="font-size:96px">Checked inside <i>every</i> transfer.</h1>
  </div>
  <div style="flex:1;display:grid;grid-template-rows:repeat(4,1fr)">
    ${[["01", "2% wallet cap", "No wallet can ever hold more than 2% of the supply."],
       ["02", "FOMO-only buys", "Every buy of 0.05%+ restarts a 10-minute countdown. Let it run out and buying pauses for an hour. Selling never stops."],
       ["03", "Latch-only trading", "Bought and sold only on its Latch curve. Other DEXs and routers are refused."],
       ["04", "Venue lock", "No wallet-to-wallet transfers. The coin only moves on Latch."]]
      .map(([n, t, d], i) => `<div style="display:flex;align-items:center;gap:40px;padding:0 64px;${i ? "border-top:1px solid rgba(20,21,26,.35)" : ""}">
        <span class="mono" style="font-size:20px;color:var(--blue);letter-spacing:.12em">${n}</span>
        <div><div style="font:400 46px/1 'Instrument Serif',serif">${t}</div><div style="font:400 21px/1.45 Inter;color:var(--fg2);margin-top:8px;max-width:700px">${d}</div></div></div>`).join("")}
  </div>`)],
  // 3. buy with HYPE
  ["latched-3-buy-with-hype", page(3, `
  <div style="flex:1;padding:70px 72px 0">
    <div class="kick">New to LATCH? Pay with HYPE</div>
    <h1 style="font-size:92px">One transaction. <i>Every rule still applies.</i></h1>
    <div style="display:flex;align-items:stretch;margin-top:48px;border:1.5px solid var(--line)">
      ${[["You pay", "HYPE", "from your wallet"], ["Swapped on Montra", "LATCH", "LATCH's own pool"], ["Bought on Latch", "$LATCHED", "straight to your wallet"]]
        .map(([k, v, s], i) => `<div style="flex:1;padding:30px 34px;${i ? "border-left:1.5px solid var(--line)" : ""};position:relative">
          <div class="mono" style="font-size:15px;letter-spacing:.18em;text-transform:uppercase;color:var(--fg2)">${k}</div>
          <div style="font:400 64px/1.1 'Instrument Serif',serif;color:${i === 2 ? "var(--blue)" : "var(--ink)"};margin-top:10px">${v}</div>
          <div style="font:400 20px Inter;color:var(--fg2);margin-top:6px">${s}</div>
          ${i < 2 ? `<div style="position:absolute;right:-22px;top:50%;transform:translateY(-50%);width:42px;height:42px;background:var(--bg);border:1.5px solid var(--line);border-radius:50%;display:flex;align-items:center;justify-content:center;font:500 22px 'IBM Plex Mono';z-index:2">→</div>` : ""}
        </div>`).join("")}
    </div>
    <div style="display:flex;gap:56px;margin-top:52px">
      ${[["Same coin, same rules", "The FOMO countdown, the 2% cap and Latch-only trading are checked on the buy itself."], ["See it before you sign", "The site shows what you get and the least you'll accept (1% slippage)."], ["Nothing left behind", "Any LATCH not spent comes straight back to your wallet."]]
        .map(([t, d]) => `<div style="flex:1;border-top:1.5px solid var(--line);padding-top:18px"><div style="font:400 32px 'Instrument Serif',serif">${t}</div><div style="font:400 19px/1.45 Inter;color:var(--fg2);margin-top:6px">${d}</div></div>`).join("")}
    </div>
  </div>`, "On the $LATCHED page at latchedpad.com · or pay with LATCH")],
  // 4. holders earn LATCH
  ["latched-4-holders-earn-latch", page(4, `
  <div style="flex:1;padding:70px 0 0 72px">
    <div class="kick">Hold $LATCHED, earn LATCH</div>
    <h1 style="font-size:104px">Every 30 minutes, <i>paid in LATCH.</i></h1>
    <p class="lede">Hold at least 1% of the circulating supply for a whole half hour and you share the reward pot, in proportion to what you hold. Anyone can trigger the payout.</p>
  </div>
  <div style="width:560px;border-left:1.5px solid var(--line);padding:70px 60px 0">
    <div class="kick" style="color:var(--fg2)">Where the 1% fee goes</div>
    ${[["Holders", 40, true], ["Creator", 30], ["Snowball pool", 20], ["Burns", 10]].map(([k, v, hi]) => `
      <div style="margin-bottom:26px"><div style="display:flex;justify-content:space-between;font:400 34px 'Instrument Serif',serif"><span>${k}</span><span class="mono" style="font-size:22px;${hi ? "color:var(--blue)" : ""}">${v}%</span></div>
      <div style="height:12px;border:1.5px solid var(--line);margin-top:8px"><div style="height:100%;width:${v * 2.5}%;background:${hi ? "var(--blue)" : "var(--ink)"}"></div></div></div>`).join("")}
    <div style="font:400 17px/1.5 Inter;color:var(--fg2)">After Latch's 0.1% of volume. The Snowball share becomes locked $LATCHED/LATCH liquidity; burns buy $LATCHED back and burn it.</div>
  </div>`)],
];

(async () => {
  const b = await chromium.launch();
  const pg = await b.newPage({ viewport: { width: 1600, height: 900 } });
  for (const [name, html] of cards) {
    await pg.setContent(html, { waitUntil: "networkidle" });
    await pg.evaluate(() => document.fonts.ready);
    await pg.waitForTimeout(400);
    await pg.screenshot({ path: `${OUT}/${name}.png` });
    console.log("card", `${OUT}/${name}.png`);
  }
  await b.close();
})();
