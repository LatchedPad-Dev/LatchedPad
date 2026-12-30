import { chrome, esc, toast } from "../ui.js";
import { coinModules, priceHistory, feeNow, live, poolOf, rewardsInfo, payout, register, pairBalance, loadCoin, recentTrades, planBuy, quoteSell, buy, sell, wouldRefuseModule, fomoStatus, zapReady, zapQuote, zapBuy, balanceOf, wouldRefuse, creatorFeesOwed, claimFees, buybackQuote, runBuyback, wallet, explain, fmtNum, short, ago, ruleLines, ruleWords, padAddress, pub, parseEther, formatEther, RULES, bridgeAvailable, hyperBalance, bridgeToElysium, rememberReferrer, advanceStage, stageMcap, dropOpened, dropStatus, claimDrop, loyaltyFeeOf, oldCoinInfo, migrationQuote, migrateIn, releaseMigrated, formatUnits, zap6Ready, zap6Out, zap6Cost, zap6Buy, zap6Sell, zap6SellOut, migrateInto, migrateIntoNewVault, claimDropTo, canHold, policyV2, vaultV2For, vaultV2Key, policyWords, getAddress } from "../chain.js";
import { explorer, SCAN_API } from "../config.js";
import { tree } from "../merkle.js";
import { ask, TOPICS, latcherFeed } from "../latcher.js";
import { sendHype } from "../chain.js";
import { installDefs, sigil } from "../art.js";

import { featured, featuredFor, rulePart } from "../featured.js";
await chrome("coin");
installDefs();
const id = new URLSearchParams(location.search).get("c");
const $ = (i) => document.getElementById(i);
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
// stop this page here without an error: nothing further runs (no coin to show yet)
const halt = () => new Promise(() => {});
if (!live()) { $("title").textContent = "Coins trade here once Latch is live."; $("sub").textContent = "Latch is launching on Elysium. This page switches on by itself the moment it does."; await halt(); }
if (!id) { $("title").textContent = "No coin chosen."; $("sub").innerHTML = `Pick one on <a href="./#explore">the home page</a> or on <a href="scan">LatchScan</a>.`; await halt(); }

let coin;
const ruleRow = (n, t, attr = "") => `<li${attr}><span class="part">${rulePart(n)}</span><div><b>${esc(n)}</b><p>${esc(t)}</p></div></li>`;
let z6 = false; // paired with the new LATCH and holdable by wallets: wallets trade it through the v6 zap, in HYPE
const VAULTS_NOTE = () => `Only Latch vaults can hold $${esc(coin.symbol)}. Trade it from your vault: the vault v2 signer's "Buy a coin on a Latch curve" (pad version 6), or the hot signer for day-to-day trades. Its Uniswap pool moves it only through Latch's pad, so it trades on its curve. That pool takes liquidity only from the pad: a position anyone else opens there loses whatever fills with $${esc(coin.symbol)}.`;
async function refresh() {
  coin = await loadCoin(id);
  z6 = !coin.vaultsOnly && (await zap6Ready(coin).catch(() => false));
  if (coin.vaultsOnly) { $("amt").disabled = true; $("go").disabled = true; $("quote").innerHTML = `<div><span>${VAULTS_NOTE()}</span></div>`; }
  document.title = `${coin.name} ($${coin.symbol}) · Latch`;
  if (!$("av").querySelector("img")) $("av").innerHTML = sigil(coin.address, coin.symbol, RULES.map((r) => !!(coin.claims.flags & r.flag)));
  // the coin's own image, when its metadata is hosted on latchedpad.com (other hosts aren't fetched)
  if (/^https:\/\/latchedpad\.com\/meta\/[\w.-]+\.json$/.test(coin.uri || "") && !$("av").querySelector("img"))
    fetch(coin.uri.replace("https://latchedpad.com", ""), { cache: "no-cache" }).then((r) => r.json()).then((m) => {
      if (typeof m.image === "string" && /^https:\/\/latchedpad\.com\/meta\/[\w.-]+\.(png|jpg|webp)$/.test(m.image))
        $("av").innerHTML = `<img src="${m.image.replace("https://latchedpad.com", "")}" alt="${esc(coin.symbol)}" >`;
    }).catch(() => {});
  $("title").textContent = coin.name;
  // a coin with a drawing of its own shows it at full height, standing on the line
  featuredFor(coin.address).then((f) => {
    if (!f || $("av").classList.contains("own")) return;
    $("av").className = "coin-av own"; $("av").innerHTML = `<img src="${f.img}" alt="Engraving of ${esc(coin.name)}">`;
    if (f.tag) $("sub").insertAdjacentHTML("beforebegin", `<p class="coin-tag">${esc(f.tag)}</p>`);
    featured().then(async (all) => {
      const others = await Promise.all(all.filter((x) => x !== f).slice(0, 4).map(async (x) => ({ x, c: await loadCoin(x.address).catch(() => null) })));
      const kin = others.filter((o) => o.c); if (!kin.length) return;
      $("kin").innerHTML = `<div class="wrap"><h2>${kin.length === 1 ? "Also by the Latch team" : `The other ${["", "", "two", "three", "four"][kin.length]}`}</h2><div class="kin-row">${kin.map(({ x, c }) => `<a href="coin.html?c=${c.address}"><span><img src="${x.img}" alt="" loading="lazy" style="height:${Number(x.h) || 96}%"></span><b>${esc(c.name)}</b><small>${esc(x.tag || "")}</small></a>`).join("")}</div></div>`;
      $("kin").hidden = false;
    });
  });
  $("kick").textContent = `$${coin.symbol} · Latch coin · Elysium`;
  $("sub").innerHTML = `Supply ${fmtNum(coin.supply)} · <span id="rule-n">${plural(ruleLines(coin.claims).length + (globalThis.__latchMods || 0), "rule")}</span> · <a href="${explorer("address", coin.address)}" target="_blank" rel="noopener">${short(coin.address)} ↗︎</a>`;
  // its Uniswap pool (a Snowball coin's own, opened at launch or by its first roll): DexScreener's chart of it.
  // A coin with no pool yet gets a chart drawn from its curve trades instead.
  const forCoin = coin;
  // A pool only the pad trades (a vaults-only coin's, or a LATCH pair's) can be pushed by anyone for almost nothing,
  // so those coins chart their curve trades (review 24b L-1).
  poolOf(coin)
    .then(async (pool) => {
      if (forCoin !== coin) return;
      if (!pool || coin.vaultsOnly || (await zap6Ready(coin).catch(() => false))) return forCoin === coin && paintChart();
      const frame = $("chart-frame");
      frame.style.cssText = "position:relative;width:100%;height:440px;border:1px solid var(--line-2)";
      frame.innerHTML = `<iframe title="${esc(coin.symbol)} price chart on DexScreener" src="https://dexscreener.com/elysium/${pool.toLowerCase()}?embed=1&loadChartSettings=0&trades=0&tabs=0&info=0&chartLeftToolbar=0&chartTheme=light&theme=light&chartStyle=1&chartType=usd&interval=15" style="position:absolute;inset:0;width:100%;height:100%;border:0" loading="lazy"></iframe>`;
      $("chart-sub").textContent = "Its Uniswap pool on DexScreener.";
      $("chart").hidden = false;
      if (!$("dex-link")) $("sub").insertAdjacentHTML("beforeend", ` · <a id="dex-link" href="https://dexscreener.com/elysium/${pool.toLowerCase()}" target="_blank" rel="noopener">DexScreener ↗︎</a>`);
    })
    .catch(() => paintChart());
  const U = coin.unit;
  $("st-price").textContent = `${fmtPrice(coin.priceE18)} ${U}`;
  $("st-mcap").textContent = `${fmtNum(coin.mcapE18)} ${U}`;
  $("th-unit").textContent = U;
  $("paywith").hidden = !zapReady(coin) || side !== "buy";
  if (zapReady(coin)) $("pay-pair").textContent = U;
  if (side === "buy") $("unit").textContent = payUnit();
  if (coin.pair) {
    const f = coin.curve.feeBps / 100, cr = coin.curve.creatorBps / 100, rw = coin.curve.rewardsBps / 100, bn = (coin.curve.burnBps || 0) / 100, sb = 100 - cr - rw - bn;
    $("kick").textContent = `$${coin.symbol} · paired with ${U} · Elysium`;
    $("fee-sub").textContent = `${f}% of every buy and sell, in ${U}. Latch keeps 0.1% of volume; the rest splits:`;
    $("fee-me").style.width = cr + "%";
    $("fee-me-l").textContent = cr + "%";
    $("fee-bb-n").innerHTML = `Holders <strong>${rw}%</strong>${bn ? ` · Burns <strong>${bn}%</strong>` : ""} · Locked pool <strong>${sb}%</strong>${coin.curve.burned > 0n ? ` · ${fmtNum(coin.curve.burned)} $${coin.symbol} burned` : ""}`;
    paintRewards();
  }
  $("st-sold").textContent = `${coin.sold.toFixed(1)}%`;
  $("st-trades").textContent = String(coin.curve.trades);
  const me = coin.curve.creatorShareBps / 100;
  if (!coin.pair) { $("fee-me").style.width = me + "%"; $("fee-me-l").textContent = me + "%"; $("fee-bb-l").textContent = 100 - me + "%"; }
  $("ab-addr").innerHTML = `<a href="${explorer("address", coin.address)}" target="_blank" rel="noopener">${short(coin.address)}</a>`;
  $("ab-scan").href = `scan?c=${coin.address}`;
  $("ab-creator").textContent = short(coin.creator);
  $("ab-when").textContent = ago(coin.launched);
  $("ab-venues").textContent = coin.venues.map((v, i) => (v.toLowerCase() === coin.pad.toLowerCase() ? "Latch curve" : coin.snowball && i === 1 ? `Uniswap pool ${short(v)}` : short(v))).join(", ");
  const rl = ruleLines(coin.claims);
  const lib = [...$("rules").querySelectorAll("li[data-lib]")]; // library rules are read once, further down: a refresh keeps them
  $("rules").innerHTML = rl.length || lib.length ? rl.map(([, n, t]) => ruleRow(n, t)).join("") : `<li><div>No rules. This coin moves freely.</div></li>`;
  $("rules").append(...lib);
  $("bb-pool").textContent = `${fmtNum(coin.curve.buybackPool, 6)} ${coin.unit}`;
  if (coin.snowball && !(coin.claims.flags & 64)) {
    $("bb-h").textContent = "Locked pool";
    $("bb-sub").textContent = "This coin's fees roll into its own Uniswap pool as liquidity that's locked for good. Nobody can take it out, and the pool's own fees roll back in, so it only gets deeper. Anyone can roll it and earn 0.5%.";
    if (!coin.pair) $("fee-bb-n").firstChild.textContent = "Locked pool ";
    $("bb-l1").textContent = "In the pot"; $("bb-l2").textContent = "Next roll adds"; $("bb-l3").textContent = "Rolled into the pool";
    $("bb-burned").textContent = `${fmtNum(coin.curve.rolledHype, 6)} ${coin.unit}`;
    $("bb-hint").textContent = "Each roll spends at most 0.06% of the curve's depth: half buys the coin, half pairs it in the pool. Once an hour, never in the same second as a trade. If the pool has drifted from the curve's price, the roll trades it back first.";
  } else $("bb-burned").textContent = `${fmtNum(coin.curve.burned)} $${coin.symbol} (${coin.burnedPct.toFixed(2)}%)`;
  paintBuyback();
  $("stats").hidden = false; $("body").hidden = false; $("trade").hidden = false;
  paintWallet();
  quote();
  // LatchScan holds the coin's whole history (curve and pool); the chain lookback (about an hour of Elysium blocks) is the fallback
  fetch(`${SCAN_API}/coin/${coin.address}/trades?n=20`).then((r) => (r.ok ? r.json() : Promise.reject()))
    .then((rows) => { if (!Array.isArray(rows)) throw 0; return rows.map((t) => ({ isBuy: !!t.buy, tokens: t.tokens, hype: t.quote, trader: t.trader, tx: t.tx })); })
    .catch(() => recentTrades(coin.address)).then((ts) => {
    $("trades").innerHTML = ts.length ? ts.slice(0, 20).map((t) => `<tr><td class="${t.isBuy ? "b" : "s"}">${t.isBuy ? "Buy" : "Sell"}</td><td>${fmtNum(t.tokens)}</td><td>${fmtNum(t.hype, 4)}</td><td><a href="${explorer("tx", t.tx)}" target="_blank" rel="noopener">${short(t.trader)}</a></td></tr>`).join("") : `<tr><td colspan="4" class="empty">No trades yet.</td></tr>`;
  }).catch(() => ($("trades").innerHTML = `<tr><td colspan="4" class="empty">Couldn't read recent trades.</td></tr>`));
}

// a price to 4 significant figures (0.01035), so the price box never wraps
function fmtPrice(x) {
  const n = Number(formatEther(x));
  if (!n || n >= 1000 || n < 1e-6) return fmtNum(x, 4);
  return String(Number(n.toPrecision(4)));
}
// The price chart: every trade and buyback-burn on the coin's curve, read from Elysium (each logs the price after it)
async function paintChart() {
  const box = $("chart-frame"), c = coin;
  $("chart").hidden = false;
  box.style.height = "auto";
  let pts;
  try { pts = await priceHistory(c); } catch { box.innerHTML = `<p class="empty" style="padding:18px">Couldn't read this coin's trades from Elysium. Reload to try again.</p>`; return; }
  if (c !== coin) return;
  const W = 800, H = 380, L = 74, R = 18, T = 18, B = 34;
  const xs = pts.map((p) => p.t), ys = pts.map((p) => Number(formatEther(p.p)));
  let t0 = Math.min(...xs), t1 = Math.max(...xs); if (t1 - t0 < 60) t1 = t0 + 60;
  let y0 = Math.min(...ys), y1 = Math.max(...ys); const pad = (y1 - y0) * 0.12 || y1 * 0.05 || 1; y0 = Math.max(0, y0 - pad); y1 += pad;
  const X = (t) => L + ((t - t0) / (t1 - t0)) * (W - L - R), Y = (v) => T + (1 - (v - y0) / (y1 - y0)) * (H - T - B);
  let d = `M${X(xs[0]).toFixed(1)},${Y(ys[0]).toFixed(1)}`;
  for (let i = 1; i < pts.length; i++) d += `H${X(xs[i]).toFixed(1)}V${Y(ys[i]).toFixed(1)}`;
  const day = t1 - t0 > 2 * 86400;
  const tl = (t) => new Date(t * 1000).toLocaleString("en-US", day ? { month: "short", day: "numeric" } : { hour: "2-digit", minute: "2-digit", hour12: false });
  const yt = [0, 1, 2, 3].map((i) => y0 + ((y1 - y0) * i) / 3), xt = [0, 1, 2, 3].map((i) => t0 + ((t1 - t0) * i) / 3);
  const lbl = (v) => fmtPrice(BigInt(Math.round(v * 1e18)));
  const col = { buy: "var(--ink)", sell: "var(--no)", burn: "var(--fg2)" };
  const dots = pts.filter((p) => col[p.kind]).map((p) => `<circle cx="${X(p.t).toFixed(1)}" cy="${Y(Number(formatEther(p.p))).toFixed(1)}" r="3.2" fill="${col[p.kind]}"><title>${p.kind === "burn" ? "Buyback-burn" : p.kind === "buy" ? "Buy" : "Sell"} · ${fmtPrice(p.p)} ${c.unit} · ${new Date(p.t * 1000).toLocaleString()}</title></circle>`).join("");
  const trades = pts.filter((p) => p.kind === "buy" || p.kind === "sell").length;
  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="${esc(c.symbol)} price in ${esc(c.unit)} over time" style="display:block;font:11px var(--f-mono);overflow:visible">
    ${yt.map((v) => `<line x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}" stroke="var(--line)"/><text x="${L - 8}" y="${Y(v) + 4}" text-anchor="end" fill="var(--fg3)">${lbl(v)}</text>`).join("")}
    ${xt.map((t, i) => `<text x="${X(t)}" y="${H - 10}" text-anchor="${i === 0 ? "start" : i === 3 ? "end" : "middle"}" fill="var(--fg3)">${tl(t)}</text>`).join("")}
    <path d="${d}" fill="none" stroke="var(--ink)" stroke-width="2" stroke-linejoin="round"/>${dots}
  </svg>
  <p style="margin:8px 0 0;font:11px/1.5 var(--f-mono);color:var(--fg2)">Price in ${esc(c.unit)} · ${trades ? `${plural(trades, "trade")} since launch` : "no trades yet"} · <span style="color:var(--ink)">●</span> buy <span style="color:var(--no)">●</span> sell <span style="color:var(--fg2)">●</span> buyback-burn · read from Elysium</p>`;
}

let side = "buy", pay = "hype";
// LATCH-paired v3 coins can also be bought with plain HYPE: the zap buys LATCH on Montra first, in the same transaction
const viaZap = () => side === "buy" && pay === "hype" && zapReady(coin);
const payUnit = () => (viaZap() || z6 ? "HYPE" : coin.unit);
$("paywith").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-pay]"); if (!b) return;
  pay = b.dataset.pay;
  document.querySelectorAll("#paywith button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
  $("unit").textContent = payUnit(); $("amt").value = ""; quote(); paintWallet();
});
document.querySelector(".tabs2").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-side]"); if (!b) return;
  side = b.dataset.side;
  document.querySelectorAll(".tabs2 button").forEach((x) => x.setAttribute("aria-selected", String(x === b)));
  $("unit").textContent = side === "buy" ? payUnit() : `$${coin.symbol}`;
  $("paywith").hidden = !zapReady(coin) || side !== "buy";
  $("go").textContent = side === "buy" ? "Buy" : "Sell";
  $("amt").value = ""; quote();
});

const toWei = (s) => { const t = String(s).replace(/[, ]/g, ""); if (!/^\d*\.?\d+$/.test(t)) return null; try { return parseEther(t); } catch { return null; } };
let plan = null, qseq = 0;
async function quote() {
  const q = ++qseq, amt = toWei($("amt").value), v = $("verdict");
  plan = null; v.hidden = true; $("go").disabled = true;
  if (coin?.vaultsOnly) { $("quote").innerHTML = `<div><span>${VAULTS_NOTE()}</span></div>`; return; }
  if (!amt) { $("quote").innerHTML = ""; return; }
  try {
    if (z6 && side === "buy") { // HYPE -> the new LATCH -> the coin, in one transaction through LatchZapV6
      const out = ((await zap6Out(coin, amt)) * 99n) / 100n;
      const cost = out ? await zap6Cost(coin, out) : 0n;
      if (q !== qseq) return;
      if (!out || cost > amt) { $("quote").innerHTML = `<div><span>That's too little HYPE to buy any $${esc(coin.symbol)} right now.</span></div>`; return; }
      plan = { kind: "zap6buy", amt, out };
      $("quote").innerHTML = `<div><span>You get</span><b>${fmtNum(out)} $${esc(coin.symbol)}</b></div><div><span>How</span><b>HYPE → new LATCH → $${esc(coin.symbol)} on Latch, in one transaction</b></div><div><span>Cost now, fees included</span><b>${fmtNum(cost, 6)} HYPE</b></div><div><span>Most you pay (the rest comes back)</span><b>${fmtNum(amt, 6)} HYPE</b></div>`;
      if (wallet.account) { const r = await wouldRefuse(coin.address, coin.pad, wallet.account, out); if (q !== qseq) return; verdict(r); } else $("go").disabled = false;
    } else if (z6) { // the wallet's own sale (its loyalty fee), then the LATCH sold for HYPE
      const net = await zap6SellOut(coin, amt);
      if (q !== qseq) return;
      plan = { kind: "zap6sell", amt, net, min: (net * 99n) / 100n };
      $("quote").innerHTML = `<div><span>You receive</span><b>${fmtNum(net, 6)} HYPE</b></div><div><span>How</span><b>$${esc(coin.symbol)} → new LATCH → HYPE, in one transaction</b></div><div><span>Least, with 1% slippage</span><b>${fmtNum(plan.min, 6)} HYPE</b></div>`;
      if (wallet.account) { const r = await wouldRefuse(coin.address, wallet.account, coin.pad, amt); if (q !== qseq) return; verdict(r); } else $("go").disabled = false;
    } else if (viaZap()) {
      const out = await zapQuote(coin, amt); // a dry run of the real transaction: it also runs every rule
      if (q !== qseq) return;
      plan = { kind: "zap", amt, out, min: (out * 99n) / 100n };
      $("quote").innerHTML = `<div><span>You get</span><b>${fmtNum(out)} $${esc(coin.symbol)}</b></div><div><span>How</span><b>HYPE → ${esc(coin.unit)} on Montra → $${esc(coin.symbol)} on Latch</b></div><div><span>Least, with 1% slippage</span><b>${fmtNum(plan.min)} $${esc(coin.symbol)}</b></div>`;
      verdict(0);
    } else if (side === "buy") {
      const p = await planBuy(coin, amt);
      if (q !== qseq) return;
      if (!p) { $("quote").innerHTML = `<div><span>That's less than one lot.</span></div>`; return; }
      plan = { kind: "buy", ...p, max: (p.total * 101n) / 100n };
      $("quote").innerHTML = `<div><span>You get${p.capped ? ` (capped by this coin's ${p.capped})` : ""}</span><b>${fmtNum(p.out)} $${esc(coin.symbol)}</b></div><div><span>Cost + ${feePct()}% fee</span><b>${fmtNum(p.total, 6)} ${coin.unit}</b></div><div><span>Max with 1% slippage</span><b>${fmtNum(plan.max, 6)} ${coin.unit}</b></div>`;
      if (wallet.account) {
        const r = await wouldRefuse(coin.address, coin.pad, wallet.account, p.out);
        const m = r ? 0 : await wouldRefuseModule(coin.address, coin.pad, wallet.account, p.out);
        if (q !== qseq) return;
        verdict(r, m);
      } else $("go").disabled = false;
    } else {
      const [gross, fee] = await quoteSell(coin.address, amt);
      // v4: selling soon after buying adds the coin's loyalty fee, which the pad's quote leaves out (it depends on the seller)
      const loy = coin.v4 && wallet.account ? await loyaltyFeeOf(coin.address, wallet.account, gross).catch(() => 0n) : 0n;
      if (q !== qseq) return;
      const net = gross - fee - loy;
      plan = { kind: "sell", amt, net, min: (net * 99n) / 100n };
      $("quote").innerHTML = `<div><span>You receive</span><b>${fmtNum(net, 6)} ${coin.unit}</b></div><div><span>Fee (${feePct()}%)</span><b>${fmtNum(fee, 6)} ${coin.unit}</b></div>${loy ? `<div><span>Loyalty fee (+${+(coin.v4x.loyaltyBps / 100).toFixed(2)}%, sold soon after your last buy)</span><b>${fmtNum(loy, 6)} ${coin.unit}</b></div>` : ""}<div><span>Least, with 1% slippage</span><b>${fmtNum(plan.min, 6)} ${coin.unit}</b></div>`;
      if (wallet.account) {
        const r = await wouldRefuse(coin.address, wallet.account, coin.pad, amt);
        const m = r ? 0 : await wouldRefuseModule(coin.address, wallet.account, coin.pad, amt);
        if (q !== qseq) return;
        verdict(r, m);
      } else $("go").disabled = false;
    }
  } catch (e) { if (q === qseq) { $("quote").innerHTML = `<div><span>${esc(explain(e))}</span></div>`; } }
}
function verdict(code, mod = 0) {
  const v = $("verdict"); v.hidden = false;
  if (mod) {
    const m = (globalThis.__latchModList || [])[mod - 1];
    v.className = "verdict no"; v.textContent = `This coin's rules would refuse it right now: ${m ? (MOD_WORDS[m.name] || [m.name])[0] : "one of its rules"}${m?.name === "RuleFomoBuys" ? " (buying is paused; selling stays open)" : ""}.`;
    $("go").disabled = true; return;
  }
  if (code) { v.className = "verdict no"; v.textContent = `This coin's rules would refuse it right now: ${ruleWords[code - 1]}.`; $("go").disabled = true; }
  else { v.className = "verdict ok"; v.textContent = "Passes every rule this coin carries."; $("go").disabled = false; }
}
let t; $("amt").addEventListener("input", () => { clearTimeout(t); t = setTimeout(quote, 250); });

$("go").addEventListener("click", async () => {
  if (!plan) return;
  $("go").disabled = true;
  try {
    if (plan.kind === "zap6buy") { await zap6Buy(coin.address, plan.out, plan.amt); toast(`Bought ${fmtNum(plan.out)} $${coin.symbol}; unspent HYPE came back.`); }
    else if (plan.kind === "zap6sell") { await zap6Sell(coin.address, plan.amt, plan.min); toast(`Sold for about ${fmtNum(plan.net, 6)} HYPE.`); }
    else if (plan.kind === "zap") { await zapBuy(coin.address, plan.amt, plan.min); toast(`Bought about ${fmtNum(plan.out)} $${coin.symbol} with ${fmtNum(plan.amt, 4)} HYPE.`); }
    else if (plan.kind === "buy") { await buy(coin.address, plan.out, plan.max, (s) => s === "approve" && toast(`First, let the pad take your ${coin.unit} (one approval), then confirm the buy.`)); toast(`Bought ${fmtNum(plan.out)} $${coin.symbol}.`); }
    else { await sell(coin.address, plan.amt, plan.min); toast(`Sold for ${fmtNum(plan.net, 6)} ${coin.unit}.`); }
    $("amt").value = ""; await refresh();
  } catch (e) { toast(explain(e), true); $("go").disabled = false; }
});

async function paintWallet() {
  if (!coin) return;
  if (!wallet.account) { $("bal").textContent = "Connect a wallet to trade."; $("creator").hidden = true; return; }
  const [bal, hype] = await Promise.all([balanceOf(coin.address, wallet.account), coin.pair ? pairBalance(coin.quote, wallet.account) : pub.getBalance({ address: wallet.account })]);
  const native = zapReady(coin) ? ` · ${fmtNum(await pub.getBalance({ address: wallet.account }), 4)} HYPE` : "";
  $("bal").textContent = `You hold ${fmtNum(bal)} $${coin.symbol} · ${fmtNum(hype, 4)} ${coin.unit}${native}`;
  if (coin.pair) paintRewards();
  if (wallet.account.toLowerCase() === coin.creator.toLowerCase()) {
    const owed = await creatorFeesOwed(wallet.account, coin.address);
    $("creator").hidden = false; $("owed").textContent = `You've earned ${fmtNum(owed, 6)} ${coin.unit} in creator fees${coin.pair ? ` across your ${coin.unit}-paired coins` : " across your coins"}.`;
    $("claim").disabled = owed === 0n;
  } else $("creator").hidden = true;
  quote();
}
wallet.on(paintWallet);
$("claim").addEventListener("click", async () => {
  $("claim").disabled = true;
  try { await claimFees(undefined, coin.address); toast("Creator fees sent to your wallet."); paintWallet(); } catch (e) { toast(explain(e), true); $("claim").disabled = false; }
});

async function paintBuyback() {
  try {
    const [hype] = await buybackQuote(coin.address);
    $("bb-next").textContent = hype ? `${fmtNum(hype, 6)} ${coin.unit}` : "nothing yet";
    const wait = coin.curve.lastBuybackTime + 3600 - Math.floor(Date.now() / 1000);
    $("bb-run").disabled = !hype || wait > 0;
    const verb = coin.snowball && !(coin.claims.flags & 64) ? "Roll the snowball" : "Run buyback";
    $("bb-run").textContent = !hype ? verb : wait > 0 ? `Next run in ${Math.ceil(wait / 60)} min` : verb;
  } catch { $("bb-next").textContent = "—"; }
}
// A buyback never shares a second with a trade on its coin, and runs at most once an hour (the
// anti-sandwich pacing). The pre-check reads the latest block; on a quiet chain that can still be
// the last trade's block, whose second a new transaction can't share, so it is sent unchecked.
$("bb-run").addEventListener("click", async () => {
  $("bb-run").disabled = true;
  try {
    const c = await loadCoin(coin.address);
    const [[hype, ready], blk] = await Promise.all([buybackQuote(coin.address), pub.getBlock()]);
    const head = Number(blk.timestamp);
    if (!hype) throw new Error("Nothing in this coin's pot yet.");
    if (!ready && head < c.curve.lastBuybackTime + 3600) throw new Error(`This coin's next run can happen in ${Math.ceil((c.curve.lastBuybackTime + 3600 - Math.floor(Date.now() / 1000)) / 60)} min.`);
    const afterTrade = !ready && head <= c.curve.lastTradeTime;
    if (afterTrade && Math.floor(Date.now() / 1000) <= c.curve.lastTradeTime) await new Promise((r) => setTimeout(r, 2000));
    await runBuyback(coin.address, { afterTrade, firstRoll: c.snowball && !c.curve.positionId });
    toast(c.snowball && !(c.claims.flags & 64) ? "Rolled into the pool. Thanks: 0.5% of it is yours." : "Bought back and burned."); await refresh();
  } catch (e) { toast(explain(e), true); $("bb-run").disabled = false; paintBuyback(); }
});

const feePct = () => (coin.pair ? (globalThis.__latchFeeNow ?? coin.curve.feeBps) / 100 : 1); // a v3 sniper fee while it lasts

// holder rewards (paired coins)
let rwTimer;
async function paintRewards() {
  if (!coin?.pair) return;
  $("rw").hidden = false;
  try {
    const r = await rewardsInfo(coin.address, wallet.account);
    $("rw-pot").textContent = `${fmtNum(r.pot, 6)} ${coin.unit}`;
    $("rw-n").textContent = String(r.holders);
    const live1 = (coin.supply - coin.curve.tokenReserve) / 100n, thr = r.threshold > live1 ? r.threshold : live1;
    $("rw-thr").textContent = thr > 0n ? `${fmtNum(thr)} $${coin.symbol}` : "set by the first buys";
    $("rw-paid").textContent = `${fmtNum(coin.curve.rewardsPaid, 6)} ${coin.unit}`;
    clearInterval(rwTimer);
    const tickNext = () => { const s = Math.max(0, r.nextAt - Math.floor(Date.now() / 1000)); $("rw-next").textContent = r.ready ? "ready now" : `in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
    tickNext(); rwTimer = setInterval(tickNext, 1000);
    $("rw-run").disabled = !r.ready;
    $("rw-run").textContent = r.ready ? `Pay out ${fmtNum(r.pot, 6)} ${coin.unit}` : "Pay out (opens when this half hour ends)";
    const me = $("rw-me"), join = $("rw-join");
    join.hidden = true;
    if (!wallet.account) me.textContent = "Connect a wallet to see whether you're earning.";
    else if (wallet.account.toLowerCase() === coin.creator.toLowerCase()) me.textContent = "As the creator you earn your fee share, not holder rewards.";
    else if (r.listed && r.over) me.textContent = r.low >= r.threshold ? "You're earning: keep at least 1% through the half hour to get paid at its end." : "You're on the list. You dipped under 1% this half hour, so you'll earn from the next one.";
    else if (r.over) { me.textContent = "You hold over 1% but aren't on the list yet."; join.hidden = false; }
    else me.textContent = `Hold at least ${fmtNum(thr)} $${coin.symbol} (1% of the circulating supply) for a whole half hour to earn.`;
  } catch { $("rw-pot").textContent = "—"; }
}
$("rw-run").addEventListener("click", async () => {
  $("rw-run").disabled = true;
  try { await payout(coin.address); toast(`Rewards paid. 0.5% of the pot came to you.`); await refresh(); } catch (e) { toast(explain(e), true); paintRewards(); }
});
$("rw-join").addEventListener("click", async () => {
  $("rw-join").disabled = true;
  try { await register(coin.address); toast("You're on the list: you earn from the next full half hour."); paintRewards(); } catch (e) { toast(explain(e), true); } finally { $("rw-join").disabled = false; }
});

refresh().catch((e) => { console.error(e); $("title").textContent = "Couldn't read this coin."; $("sub").textContent = explain(e); });

// Pay with HYPE from HyperEVM: bridge it to this wallet on Elysium, then buy as usual.
if (bridgeAvailable()) {
  $("bridge").hidden = false;
  let hyperBal = 0n;
  const paintBridge = async () => {
    if (!wallet.account) { $("br-bal").textContent = "Connect a wallet to see your HyperEVM balance."; return; }
    hyperBal = await hyperBalance(wallet.account).catch(() => 0n);
    $("br-bal").innerHTML = `On HyperEVM: <b>${fmtNum(hyperBal, 4)} HYPE</b> · <a href="#" id="br-max">use max</a>`;
    $("br-max")?.addEventListener("click", (e) => { e.preventDefault(); const keep = parseEther("0.0005"); $("br-amt").value = hyperBal > keep ? formatEther(hyperBal - keep) : "0"; });
  };
  wallet.on(paintBridge); paintBridge();
  const say = (items) => ($("br-steps").innerHTML = items.map(([c, t]) => `<li class="${c}">${t}</li>`).join(""));
  $("br-go").addEventListener("click", async () => {
    const amt = toWei($("br-amt").value);
    if (!amt) return say([["err", "Enter how much HYPE to bridge."]]);
    if (wallet.account && hyperBal && amt > hyperBal) return say([["err", "That's more than you hold on HyperEVM."]]);
    $("br-go").disabled = true;
    const hx = (h) => `<a href="https://hyperevmscan.io/tx/${h}" target="_blank" rel="noopener">deposit ↗︎</a>`;
    try {
      const r = await bridgeToElysium(amt, (step, h) => {
        if (step === "switch") say([["now", "Switching your wallet to HyperEVM"]]);
        if (step === "sent") say([["done", "Deposit signed"], ["now", `Waiting for HyperEVM · ${hx(h)}`]]);
        if (step === "confirmed") say([["done", "Deposit confirmed on HyperEVM"], ["now", `Arriving on Elysium, usually a few minutes · ${hx(h)}`]]);
        if (step === "arrived") say([["done", "Deposit confirmed on HyperEVM"], ["done", `Arrived on Elysium. You can buy now · ${hx(h)}`]]);
        if (step === "slow") say([["done", "Deposit confirmed on HyperEVM"], ["now", `Still on its way to Elysium. It will arrive; check back shortly · ${hx(h)}`]]);
      });
      if (r.arrived) { toast("Your HYPE is on Elysium."); $("br-amt").value = ""; paintWallet(); quote(); }
    } catch (err) { say([["err", esc(explain(err))]]); }
    finally { $("br-go").disabled = false; paintBridge(); }
  });
}

// v3 coins: their rule modules join the rules list, and the sniper fee shows while it lasts
const MOD_WORDS = {
  RuleFomoBuys: ["FOMO-only buys", "Every real buy restarts a countdown (specks don't count); when it runs out, buying pauses, then reopens. Selling never stops."],
  RuleSellCooldown: ["Sell cooldown", "After a buy, a wallet waits before it can sell or send."],
  RuleDailySellCap: ["Daily sell cap", "A wallet sells or sends at most a share of its balance per day."],
  RuleAntiBundle: ["Anti-bundle", "One buy per wallet per window."],
  RuleHolderGated: ["Holder-gated buys", "Buyers must hold a set amount of another token."],
  RuleBlocklist: ["Blocklist", "Listed wallets can never hold or move the coin."],
  RuleAllowlist: ["Allowlist", "Only listed wallets can buy or receive; holders can always sell."],
  RuleWalletsOnly: ["Wallets only", "Only plain wallets can buy or receive."],
  RuleVenueLock: ["Venue lock", "Moves only through its curve, its pool and Latch's contracts: no wallet-to-wallet transfers, no other DEX."],
  RuleNoDust: ["No dust", "Balances are zero or at least a minimum."],
  RuleRedLight: ["Red light, green light", "Trading opens and closes on a fixed cycle."],
  RuleLatchOnly: ["Latch-only trading", "Bought and sold only here on Latch: its Uniswap pool, other DEXs and routers are refused."],
};
(async () => {
  while (!coin) await new Promise((r) => setTimeout(r, 250)); // the coin can take a while on a slow connection
  if (!coin) return;
  const mods = await coinModules(coin.address).catch(() => []);
  if (mods.length) {
    const ul = document.getElementById("rules");
      for (const li of [...ul.querySelectorAll("li")]) if (/No rules/.test(li.textContent)) li.remove();
    globalThis.__latchMods = mods.length; globalThis.__latchModList = mods;
    const fomo = mods.find((m) => m.name === "RuleFomoBuys");
    if (fomo) {
      $("trade").insertAdjacentHTML("afterbegin", `<p class="hint" id="fomo-clock"></p>`);
      let st = null;
      const pull = () => fomoStatus(fomo.address, coin.address).then((x) => (st = x)).catch(() => {});
      const paint = () => {
        if (!st) return;
        const s = Math.max(0, st.until - Math.floor(Date.now() / 1000)), mm = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
        $("fomo-clock").textContent = !st.until ? "FOMO-only: the first buy starts the countdown." : st.open ? s ? `FOMO-only: buying open, countdown ${mm}` : "FOMO-only: buying is open. A buy starts the countdown." : `FOMO-only: buying paused · reopens in ${mm} · selling stays open`;
      };
      await pull(); paint(); setInterval(paint, 1000); setInterval(pull, 15_000);
    }
    if ($("rule-n")) $("rule-n").textContent = plural(ruleLines(coin.claims).length + mods.length, "rule");
    ul.insertAdjacentHTML("beforeend", mods.map((m) => { const [n, t] = MOD_WORDS[m.name] || [m.name, ""]; return ruleRow(n, t, " data-lib"); }).join(""));
  }
  const f = await feeNow(coin.address).catch(() => null);
  if (f != null) { globalThis.__latchFeeNow = f; setInterval(() => feeNow(coin.address).then((x) => (globalThis.__latchFeeNow = x)).catch(() => {}), 30_000); }
  if (f != null && coin.curve?.sniperBps && f > coin.curve.feeBps) document.getElementById("fee-sub").insertAdjacentHTML("afterbegin", `<b>Sniper fee now ${(f / 100).toFixed(2)}%</b>, falling to ${(coin.curve.feeBps / 100).toFixed(1)}%. `);
})();

// ── v4 coins: stages, payees, referrals, the loyalty fee and the holder drop ──
{
  const ref = new URLSearchParams(location.search).get("ref");
  if (ref && id) rememberReferrer(id, ref);
}
(async () => {
  while (!coin) await new Promise((r) => setTimeout(r, 250)); // the coin can take a while on a slow connection
  if (!coin?.v4) return;
  const x = coin.v4x, U = coin.unit, pct = (b) => `${+(b / 100).toFixed(2)}%`;
  // stages
  const paintStages = async () => {
    const c = coin.curve, st = x.stages;
    $("stg-list").innerHTML = st.map((s, i) => {
      const sb = 100 - (s.creatorBps + s.rewardsBps + s.burnBps) / 100;
      const now = i === c.stage ? " <b>· now</b>" : i < c.stage ? " · passed" : "";
      return `<li><span>${i + 1}</span><span><b>${i ? `From ${fmtNum(s.mcap)} ${esc(U)}` : "From launch"}</b>${now} · fee ${pct(s.feeBps)} · creator ${pct(s.creatorBps)} · holders ${pct(s.rewardsBps)} · burns ${pct(s.burnBps)} · locked pool ${+sb.toFixed(2)}%</span></li>`;
    }).join("");
    $("stg").hidden = st.length < 2 && !x.payees.length;
    $("stg-go").hidden = true;
    if (c.stage + 1 < st.length) {
      const mark = st[c.stage + 1].mcap, m = (await stageMcap(coin.address).catch(() => null)) ?? coin.mcapE18;
      const at = m >= mark ? Math.round(Number((m * 1000n) / (mark || 1n)) / 10) : Math.round(Number((m * 1000n) / (mark || 1n)) / 10);
      if (m < mark) $("stg-next").textContent = `Market cap ${fmtNum(m)} ${U}: ${at}% of the way to stage ${c.stage + 2} at ${fmtNum(mark)} ${U}.`;
      else if (!c.crossedAt) { $("stg-next").textContent = `At stage ${c.stage + 2}'s mark. Its 10-minute clock starts with the next trade, or now:`; $("stg-go").hidden = false; }
      else {
        const chainNow = Number((await pub.getBlock().catch(() => null))?.timestamp ?? Math.floor(Date.now() / 1000)); // the chain's clock, not the visitor's
        const left = c.crossedAt + x.stageHold - chainNow;
        $("stg-next").textContent = left > 0 ? `Holding stage ${c.stage + 2}'s mark: it moves up in ${Math.ceil(left / 60)} min if it holds.` : `Held stage ${c.stage + 2}'s mark for 10 minutes. Anyone can move it up:`;
        $("stg-go").hidden = left > 0;
      }
    } else $("stg-next").textContent = st.length > 1 ? "At its last stage." : "";
    // payees, referrals and the loyalty fee
    const bits = [];
    if (x.payees.length > 1 || x.payees[0]?.to.toLowerCase() !== coin.creator.toLowerCase()) bits.push(`<p class="hint">The creator's part goes to ${x.payees.map((p) => `${short(p.to)} ${pct(p.bps)}`).join(" · ")}.</p>`);
    if (x.refBps) bits.push(`<p class="hint">Referrals: whoever brings a trader earns ${pct(x.refBps)} of the creator's part of that trade's fee.${wallet.account ? ` Your link: <a href="coin.html?c=${coin.address}&ref=${wallet.account}">coin.html?c=…&amp;ref=${short(wallet.account)}</a>` : " Connect a wallet for your link."}</p>`);
    if (x.loyaltyBps) bits.push(`<p class="hint">Loyalty fee: selling within ${x.loyaltySecs >= 86400 ? `${x.loyaltySecs / 86400} day${x.loyaltySecs > 86400 ? "s" : ""}` : x.loyaltySecs >= 3600 ? `${x.loyaltySecs / 3600} hour${x.loyaltySecs > 3600 ? "s" : ""}` : `${x.loyaltySecs / 60} minutes`} of your last buy adds ${pct(x.loyaltyBps)}, paid to holder rewards. A small top-up barely moves the clock.</p>`);
    $("stg-x").innerHTML = bits.join("");
    if (bits.length) $("stg").hidden = false;
  };
  $("stg-go").addEventListener("click", async () => {
    $("stg-go").disabled = true;
    try { await advanceStage(coin.address); toast("Stage clock checked."); await refresh(); } catch (e) { toast(explain(e)); }
    $("stg-go").disabled = false;
    paintStages();
  });
  await paintStages();
  setInterval(paintStages, 30_000);
  // rule windows: say which stages each library rule is on for
  if (x.windows.some((w) => w.from || w.until)) {
    const lis = [...$("rules").querySelectorAll("li")].slice(-x.windows.length);
    x.windows.forEach((w, i) => {
      if (!lis[i] || (!w.from && !w.until)) return;
      lis[i].querySelector("p").insertAdjacentHTML("beforeend", ` <span class="hint">· on ${w.until ? (w.until === w.from + 1 ? `in stage ${w.until}` : `in stages ${w.from + 1}–${w.until}`) : `from stage ${w.from + 1}`}</span>`);
    });
  }
  // the holder drop
  if (!x.drop) return;
  const d = x.drop, ev = await dropOpened(coin).catch(() => null);
  const left = d.deadline - Math.floor(Date.now() / 1000);
  $("drp").hidden = false;
  $("drp-sub").textContent = `${fmtNum(d.amount)} $${coin.symbol} set aside at launch for LATCH holders (snapshot at block ${ev ? ev.snapshotBlock : "—"}). ${fmtNum(d.claimed)} claimed. ${d.swept ? "Closed: the rest was burned." : left > 0 ? `Claims close in ${Math.ceil(left / 86400)} days; what's left is then burned.` : "Claims are closed; the rest can be burned."}`;
  let list = null, unpublished = false;
  try {
    const r = await fetch(`${SCAN_API}/drop/${d.root}`);
    if (r.ok) list = (await r.json()).list;
    else if (r.status === 404) unpublished = true;
  } catch {}
  // the launcher picks the root: one LatchScan never made can pay anyone, up to 10% of the supply (review 19, N-3)
  if (unpublished) { $("drp-me").textContent = "Warning: LatchScan never published a list for this drop's root, so nobody can check who it pays. It may not go to LATCH holders. Don't rely on this drop."; return; }
  if (!list) { $("drp-me").textContent = "Couldn't load the drop list right now."; return; }
  const t = tree(list);
  if (t.root?.toLowerCase() !== d.root.toLowerCase()) { $("drp-me").textContent = "Warning: the published list doesn't match the root in the contract. Don't rely on this drop."; return; }
  const mine = async () => {
    if (!wallet.account) { $("drp-me").textContent = `${list.length} wallets are on the list (it checks out against the contract). Connect a wallet to see your share.`; return; }
    const i = list.findIndex(([w]) => w.toLowerCase() === wallet.account.toLowerCase());
    if (i < 0) { $("drp-me").textContent = "This wallet isn't on the list."; $("drp-go").hidden = true; return; }
    const amount = BigInt(list[i][1]), proof = t.proof(i);
    const s = await dropStatus(coin.address, list[i][0], amount, proof).catch(() => null);
    $("drp-me").textContent = s?.claimed ? `Claimed: ${fmtNum(amount)} $${coin.symbol}.` : `Your share: ${fmtNum(amount)} $${coin.symbol}.`;
    $("drp-go").hidden = !s?.can;
    $("drp-to-f").hidden = !s?.can || !coin.vaultsOnly;
    $("drp-go").onclick = async () => {
      $("drp-go").disabled = true;
      try {
        if (coin.vaultsOnly) { // a vaults-only coin's share goes to a vault the wallet names (LatchDropV6.claimTo)
          let to; try { to = getAddress($("drp-to").value.trim()); } catch { throw new Error("Paste your Latch vault's address."); }
          if (!(await canHold(coin.address, to))) throw new Error("That address can't hold this coin. Use a Latch vault's address.");
          await claimDropTo(coin.address, amount, proof, to);
        } else await claimDrop(coin.address, list[i][0], amount, proof);
        toast("Claimed."); await mine(); paintWallet();
      } catch (e) { toast(explain(e)); }
      $("drp-go").disabled = false;
    };
  };
  await mine();
  wallet.on?.(mine);
})();

// ── v5 coins: the migration from an old coin ──
(async () => {
  while (!coin) await new Promise((r) => setTimeout(r, 250));
  const m = coin.v4x?.migration;
  if (!m) return;
  const old = await oldCoinInfo(m.from).catch(() => null);
  const sym = old ? old.symbol : short(m.from), dec = old?.decimals ?? 18;
  const fmtOld = (v) => fmtNum(Number(formatUnits(v, dec)));
  const per = Number(formatUnits(m.amount, 18)) / Number(formatUnits(m.oldSupply, dec));
  const left = m.deadline - Math.floor(Date.now() / 1000), open = !m.swept && left > 0;
  $("mig").hidden = false;
  $("mig-unit").textContent = `$${sym}`;
  $("mig-sub").innerHTML = `This coin is the new home of <a href="${explorer}/address/${m.from}" target="_blank" rel="noopener">$${esc(sym)}</a>. ${fmtNum(m.amount)} $${esc(coin.symbol)} were set aside at launch for its holders: every $${esc(sym)} swaps for ${+per.toPrecision(6)} $${esc(coin.symbol)}, fixed at launch. Swapped $${esc(sym)} go to the burn address, and the new coins are released to the swapper over 30 days. At launch the creator's wallet held ${fmtOld(m.creatorHeld)} $${esc(sym)} (${+((Number(formatUnits(m.creatorHeld, dec)) / Number(formatUnits(m.oldSupply, dec))) * 100).toFixed(2)}% of its circulating supply), so it can swap for up to ${fmtNum((m.creatorHeld * m.amount) / m.oldSupply)} $${esc(coin.symbol)}; its other wallets aren't counted. ${fmtNum(m.paid)} $${esc(coin.symbol)} swapped for so far. ${m.swept ? "Closed: the rest was burned." : open ? `Swaps close in ${Math.ceil(left / 86400)} days; what's left is then burned.` : "Swaps are closed; the rest can be burned."}`;
  let have = 0n;
  const v6 = !!coin.vaultsOnly;
  $("mig-v6").hidden = !v6;
  // a vaults-only coin's swap is released to a vault: one the holder names, or a new vault v2 made in the same transaction
  const target = async () => {
    const raw = $("mig-to").value.trim(), pol = $("mig-pol").value.trim();
    if (raw) return { to: getAddress(raw) };
    if (pol) { const P = policyV2(pol); return { P, to: await vaultV2For(P) }; }
    return null;
  };
  let vestOf = () => wallet.account;
  if (v6) {
    vestOf = () => { try { return getAddress($("mig-to").value.trim()); } catch { return null; } };
    // review 24b N-5: show what the coins are going to, so a mistyped vault or a swapped policy is caught before the swap
    const showTo = async () => {
      const out = $("mig-to-out"), raw = $("mig-to").value.trim();
      if (!raw) return (out.textContent = "");
      let a; try { a = getAddress(raw); } catch { return (out.textContent = "That isn't an address."); }
      const k = await vaultV2Key(a).catch(() => null);
      if (k) return (out.textContent = `This vault v2 signs with key ${k}. Check that it matches the key id your vault v2 signer shows. Coins sent to someone else's vault can't come back.`);
      out.textContent = (await canHold(coin.address, a).catch(() => false)) ? "This address can hold the coin. Check it carefully: coins sent to someone else's vault can't come back." : `This address can't hold $${coin.symbol}: only Latch vaults can.`;
    };
    $("mig-to").addEventListener("input", () => { mine(); showTo(); });
    $("mig-pol").addEventListener("input", async () => {
      try { const t = await target(); $("mig-pol-out").textContent = t?.P ? `This policy makes the vault ${t.to}. ${policyWords(t.P)} Check that this is the vault and the terms your signer showed.` : ""; }
      catch (e) { $("mig-pol-out").textContent = e.message; }
    });
  }
  const amt = () => {
    const v = $("mig-amt").value.trim();
    if (!v) return 0n;
    if (!/^\d*\.?\d*$/.test(v)) return -1n;
    const [i, f = ""] = v.split(".");
    return BigInt(i || "0") * 10n ** BigInt(dec) + BigInt((f + "0".repeat(dec)).slice(0, dec) || "0");
  };
  const quote = async () => {
    const a = amt();
    if (a <= 0n) { $("mig-out").textContent = a < 0n ? "Enter a number." : ""; $("mig-go").disabled = true; return; }
    const q = await migrationQuote(coin.address, m.from, wallet.account, a).catch(() => null);
    if (!q) { $("mig-out").textContent = "Couldn't get a quote right now."; $("mig-go").disabled = true; return; }
    $("mig-out").textContent = a > have ? `More than this wallet holds (${fmtOld(have)} $${sym}).` : `You get ${fmtNum(q.out)} $${coin.symbol}, released to ${v6 ? "the vault" : "this wallet"} over 30 days${vest.waiting ? " (joined with the coins already on their way, finishing at the amount-weighted average of the two end dates)" : ""}. Once here they follow this coin's rules.`;
    $("mig-go").disabled = a > have || q.out === 0n;
  };
  let vest = { waiting: 0n, ready: 0n, end: 0 };
  const paintVest = () => {
    const box = $("mig-vest");
    box.hidden = !vest.waiting;
    if (!vest.waiting) return;
    const days = Math.max(0, Math.ceil((vest.end - Date.now() / 1000) / 86400));
    $("mig-vest-t").textContent = `On their way to ${v6 ? "this vault" : "this wallet"}: ${fmtNum(vest.waiting)} $${coin.symbol}, all released ${days ? `in ${days} day${days === 1 ? "" : "s"}` : "now"}. Ready now: ${fmtNum(vest.ready)} $${coin.symbol}.`;
    $("mig-rel").disabled = !vest.ready;
  };
  const mine = async () => {
    if (!wallet.account) { $("mig-me").textContent = open ? `Connect a wallet that holds $${sym} to swap.` : ""; $("mig-form").hidden = true; vest = { waiting: 0n, ready: 0n, end: 0 }; return paintVest(); }
    const q0 = await migrationQuote(coin.address, m.from, wallet.account, 0n, vestOf()).catch(() => null);
    have = q0?.have ?? 0n;
    vest = q0 ? { waiting: q0.waiting, ready: q0.ready, end: q0.end } : { waiting: 0n, ready: 0n, end: 0 };
    paintVest();
    if (!open) { $("mig-form").hidden = true; $("mig-me").textContent = ""; return; }
    $("mig-me").textContent = have ? `This wallet holds ${fmtOld(have)} $${sym}.` : `This wallet holds no $${sym}.`;
    $("mig-form").hidden = !have;
    $("mig-go").textContent = `Swap for $${coin.symbol}`;
    await quote();
  };
  $("mig-amt").addEventListener("input", quote);
  $("mig-go").addEventListener("click", async () => {
    const a = amt();
    if (a <= 0n) return;
    $("mig-go").disabled = true;
    try {
      const q = await migrationQuote(coin.address, m.from, wallet.account, a);
      const step = (s) => s === "approve" && toast(`First, let the migration take your $${sym} (one approval), then confirm the swap.`);
      if (v6) {
        const t = await target();
        if (!t) throw new Error("Name the Latch vault the new coins go to, or paste a vault v2 policy to make one.");
        if (t.P) await migrateIntoNewVault(coin.address, m.from, a, q.out, t.P, step);
        else await migrateInto(coin.address, m.from, a, q.out, t.to, step);
        if (t.P) { $("mig-to").value = t.to; $("mig-pol").value = ""; }
        toast(`Swapped. ${fmtNum(q.out)} $${coin.symbol} are on their way to the vault ${short(t.to)}, released over 30 days.`);
      } else {
        await migrateIn(coin.address, m.from, a, q.out, step);
        toast(`Swapped. ${fmtNum(q.out)} $${coin.symbol} are on their way to your wallet, released over 30 days.`);
      }
      $("mig-amt").value = "";
      await mine(); paintWallet();
    } catch (e) { toast(explain(e), true); $("mig-go").disabled = false; }
  });
  $("mig-rel").addEventListener("click", async () => {
    $("mig-rel").disabled = true;
    try {
      const r = vest.ready;
      const who = vestOf();
      await releaseMigrated(coin.address, who);
      toast(`Released ${fmtNum(r)} $${coin.symbol} to ${v6 ? short(who) : "your wallet"}.`);
      await mine(); paintWallet();
    } catch (e) { toast(explain(e), true); $("mig-rel").disabled = false; }
  });
  setInterval(() => { if (vest.waiting && wallet.account) mine(); }, 60_000);
  await mine();
  wallet.on?.(mine);
})();

// ── the coin's Latcher (v4, v5 and v6 coins): questions answered from the chain, signed reports, its gas wallet ──
(async () => {
  while (!coin) await new Promise((r) => setTimeout(r, 250));
  if (!coin.v4) return;
  $("ltc").hidden = false;
  const show = async (q) => {
    $("ltc-a").innerHTML = `<div><span>Reading the chain…</span></div>`;
    const r = await ask(coin, q, { modWords: MOD_WORDS });
    $("ltc-a").innerHTML = r.lines.map((l) => `<div><span>${esc(l)}</span></div>`).join("");
  };
  $("ltc-chips").innerHTML = TOPICS.map((t) => `<button type="button" class="btn ghost" data-t="${t.id}" style="padding:4px 10px;font-size:12px">${esc(t.q)}</button>`).join("");
  $("ltc-chips").addEventListener("click", (e) => { const b = e.target.closest("button[data-t]"); if (b) show(b.dataset.t); });
  $("ltc-form").addEventListener("submit", (e) => { e.preventDefault(); const q = $("ltc-q").value.trim(); if (q) show(q); });
  const paint = async () => {
    const f = await latcherFeed(coin).catch(() => null);
    if (!f) { $("ltc-keys").textContent = "No reports yet. Latchers start watching once they are switched on for this coin's launcher."; return; }
    const keyless = f.reports.some((x) => /no Latcher key/.test(x.check.why || ""));
    $("ltc-keys").textContent = keyless ? "Reports below aren't checked yet: the Latcher's public keys aren't published." : "Each report is checked here against the Latcher's published keys (Ed25519 and ML-DSA-65) and must name this coin.";
    $("ltc-reports").innerHTML = f.reports.slice(0, 12).map((x) => `<li><b>${esc(x.title)}</b> <span>${esc(x.detail || "")} <small>${esc(x.at.replace("T", " ").slice(0, 16))} UTC${x.tx ? ` · <a href="${explorer("tx", x.tx)}" target="_blank" rel="noopener">tx</a>` : ""} · ${x.check.ok ? "signature valid" : `not valid: ${esc(x.check.why)}`}</small></span></li>`).join("") || "<li><span>Nothing to report yet.</span></li>";
    const s = f.status;
    if (s.gasWallet) {
      $("ltc-gasbox").hidden = !s.runsRoutines;
      $("ltc-gas").innerHTML = `Its gas wallet <a href="${explorer("address", s.gasWallet)}" target="_blank" rel="noopener">${short(s.gasWallet)}</a> holds ${fmtNum(+s.gasBalance, 4)} HYPE. Rolls, payouts and stage moves cost about 0.01 HYPE a day for a busy coin; anyone can top it up, and each roll, payout and burn tips it 0.5% of what it moves.`;
    }
  };
  $("ltc-top").addEventListener("click", async () => {
    const f = await latcherFeed(coin).catch(() => null), to = f?.status?.gasWallet;
    const v = toWei($("ltc-amt").value);
    if (!to || !v) return toast("Enter an amount of HYPE.");
    $("ltc-top").disabled = true;
    try { await sendHype(to, v); toast(`Sent ${fmtNum(+$("ltc-amt").value, 4)} HYPE to the Latcher's gas wallet.`); await paint(); }
    catch (e) { toast(explain(e)); }
    finally { $("ltc-top").disabled = false; }
  });
  await paint();
  setInterval(paint, 60_000);
})();
