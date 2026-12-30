// LatchScan: every Latch coin on Elysium (scan/server.mjs at /api) and every DEX pool on Elysium plus Solana,
// Ethereum and Robinhood Chain (scan/market.mjs at /api/m).
//   scan            the list; scan?chain=elysium|solana|ethereum|robinhood|pons for the markets
//   scan?p=<chain>:<pool>  one pool on any chain: candles, trades, its other pools
//   scan?c=<coin>   one coin: candles, trades, holders, profile (its creator can edit it by signing)
//   scan?w=<wallet> one wallet: holdings, trades, coins launched
//   scan?v=<vault>  one post-quantum vault: mode, pending owner requests, history, alert feed
import { chrome, esc, toast } from "../ui.js";
import { wallet, fmtNum, short, ago } from "../chain.js";
import { explorer, SCAN_API } from "../config.js";
import { EVENT_T, EVENT_T2, until } from "../vaultevents.js";
import { sigil } from "../art.js";
import { hackTag } from "../hackathon.js";
import { latcherFeed } from "../latcher.js";
import { askAbout } from "../sitelatcher.js";
import { verifyScanDoc } from "../scansig.js";
import { LATCHSCAN_KEYS } from "../config.js";
import { checkWords, keyFromWords, signProfile } from "../pqprofile.js";
import { getAddress, toHex } from "viem";
import { coinWorldPanel } from "../coinworld.js";

await chrome("scan");
const $ = (i) => document.getElementById(i);
const q = new URLSearchParams(location.search);
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(a || "");
const api = async (path, opts) => {
  const r = await fetch(`${SCAN_API}${path}`, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || `LatchScan answered ${r.status}`), { status: r.status });
  return j;
};
const fail = (t) => { $("err-t").innerHTML = t; $("v-err").hidden = false; };
const usd = (v) => (!v ? "—" : v >= 1 ? `$${fmtNum(v, 2)}` : `$${fmtNum(v, 8)}`);
const usdTotal = (v) => (Number.isFinite(v) && v > 0 ? usd(v) : "$0"); // a stats box: a total, so zero shows as $0
const px = (v) => (!v ? "—" : fmtNum(v, 8));
const pct = (v) => `${v > 0 ? "+" : ""}${(v || 0).toFixed(2)}%`;
const KIND = { v1: "Rules", snowball: "Pool pad", pair: "Pairing", v3: "Latch v3", v4: "Latch v4" };
const WHERE = { curve: "Latch curve", pool: "Uniswap" };
const coinLink = (a) => `scan?c=${a}`;
// a hackathon entry or winner, from js/hackathon.js
const hkTag = (a) => { const t = hackTag(a); return t ? ` <a class="sc-tag hack" href="hackathon.html">${t === "winner" ? "Hackathon winner" : "Hackathon"}</a>` : ""; };
const walletLink = (a) => `scan?w=${a}`;
const IMG = /^https:\/\/latchedpad\.com\/meta\/[\w.-]+\.(png|jpg|webp)$/;
const sameOrigin = (u) => u.replace("https://latchedpad.com", "");

/** The coin's picture: its profile image, else the image in its metadata on latchedpad.com, else its sigil. */
const imgCache = new Map();
async function imageOf(c) {
  if (c.profile?.image && IMG.test(c.profile.image)) return sameOrigin(c.profile.image);
  if (!c.uri || !/^https:\/\/latchedpad\.com\/meta\/[\w.-]+\.json$/.test(c.uri)) return null;
  if (!imgCache.has(c.uri)) imgCache.set(c.uri, fetch(sameOrigin(c.uri)).then((r) => r.json()).then((m) => (typeof m.image === "string" && IMG.test(m.image) ? sameOrigin(m.image) : null)).catch(() => null));
  return imgCache.get(c.uri);
}
const avatar = (c, img) => (img ? `<img src="${esc(img)}" alt="">` : sigil(c.address, c.symbol));

// ── chains ──────────────────────────────────────────────────────────────────
const mapi = (path) => api(`/m${path}`);
const TABS = [["latch", "Latch"], ["elysium", "Elysium"], ["solana", "Solana"], ["ethereum", "Ethereum"], ["robinhood", "Robinhood"], ["pons", "Pons"]];
const CHAIN_NAME = { elysium: "Elysium", solana: "Solana", ethereum: "Ethereum", robinhood: "Robinhood Chain" };
const EXP = {
  elysium: (k, id) => explorer(k, id),
  solana: (k, id) => `https://solscan.io/${k === "address" ? "account" : k}/${id}`,
  ethereum: (k, id) => `https://etherscan.io/${k}/${id}`,
  robinhood: (k, id) => `https://robinhoodchain.blockscout.com/${k}/${id}`,
};
const DEX = { "pons-dot-family": "Pons V1", "pons-v2": "Pons V2", "pons-v2-dex": "Pons V2 DEX", uniswap: "Uniswap", raydium: "Raydium", "raydium-clmm": "Raydium CLMM", pumpswap: "PumpSwap", "pump-fun": "Pump.fun", meteora: "Meteora", meteoradbc: "Meteora DBC", orca: "Orca", "uniswap_v3": "Uniswap v3", "uniswap_v2": "Uniswap v2" };
const dexLabel = (d) => {
  if (!d) return "DEX";
  if (DEX[d]) return DEX[d];
  d = d.replace(/-(ethereum|robinhood|solana|eth)$/, "");
  if (DEX[d]) return DEX[d];
  if (/^v[34]:0x/.test(d)) return `${d.slice(0, 2)} · ${short(d.slice(3))}`;
  if (/^0x/.test(d)) return short(d);
  return d.replace(/[-_]/g, " ").replace(/\b[a-z]/g, (m) => m.toUpperCase()).replace(/\bV(\d)\b/g, "v$1");
};
const poolLink = (ch, id) => `scan?p=${ch}:${id}`;
const imgSrc = (u) => (u ? `${SCAN_API}/m/img?u=${encodeURIComponent(u)}` : null);
const mAvatar = (c) => (c.image ? `<img src="${esc(imgSrc(c.image))}" alt="" loading="lazy">` : sigil(c.base, c.symbol));
// a picture the feed lists but no longer serves leaves the space empty
document.addEventListener("error", (e) => { if (e.target.tagName === "IMG" && e.target.closest(".av, .coin-av")) e.target.remove(); }, true);
const age = (t) => (t ? ago(t).replace(" ago", "") : "—");
const SRC = `Elysium is read from the chain by LatchScan. Solana, Ethereum and Robinhood Chain come from <a href="https://www.geckoterminal.com" target="_blank" rel="noopener">GeckoTerminal</a> and <a href="https://dexscreener.com" target="_blank" rel="noopener">DexScreener</a>.`;

// ── the list ────────────────────────────────────────────────────────────────
async function listView() {
  $("v-list").hidden = false;
  let tab = TABS.some(([k]) => k === q.get("chain")) ? q.get("chain") : "latch";
  let sort = "vol24", coins = [], status = null, mstatus = null, off = 0, found = null;
  const latchSet = new Map();
  const market = () => tab !== "latch";
  const chainOf = () => (tab === "pons" ? "robinhood" : tab);
  const SORTS = { latch: [["vol24", "Volume"], ["mcap", "Market cap"], ["change", "24h move"], ["holders", "Holders"], ["new", "Newest"]], market: [["vol24", "Volume"], ["mcap", "Market cap"], ["change", "24h move"], ["liq", "Liquidity"], ["new", "Newest"]] };
  const head = () => {
    $("l-head").innerHTML = market()
      ? `<tr><th>#</th><th>Coin</th><th class="r">Price</th><th class="r">Market cap</th><th class="r">24h</th><th class="r">24h volume</th><th class="r">Liquidity</th><th class="r">Pool age</th><th>Where</th></tr>`
      : `<tr><th>#</th><th>Coin</th><th class="r">Price</th><th class="r">Market cap</th><th class="r">24h</th><th class="r">24h volume</th><th class="r">Holders</th><th class="r">Age</th><th>Launched on</th></tr>`;
    const ss = SORTS[market() ? "market" : "latch"];
    if (!ss.some(([k]) => k === sort)) sort = "vol24";
    $("sorts").innerHTML = ss.map(([k, t]) => `<button type="button" data-sort="${k}" aria-pressed="${k === sort}">${t}</button>`).join("");
    $("chains").innerHTML = TABS.map(([k, t]) => `<a href="scan?chain=${k}" role="tab" data-tab="${k}" aria-selected="${k === tab}">${t}${mstatus && k !== "latch" ? `<small>${fmtNum(k === "pons" ? mstatus.chains.robinhood.pons || 0 : mstatus.chains[k]?.active || 0, 0)}</small>` : ""}</a>`).join("");
    $("l-k").textContent = tab === "latch" ? "Latch coins on Elysium" : tab === "pons" ? "Pons on Robinhood Chain" : CHAIN_NAME[tab];
    $("l-src").innerHTML = market() ? SRC : "";
    document.title = `LatchScan · ${tab === "latch" ? "every Latch coin" : tab === "pons" ? "Pons coins" : `${CHAIN_NAME[tab]} coins`}`;
  };
  const stats = (pairs) => { $("l-stats").innerHTML = pairs.map(([k, v]) => `<div><small>${k}</small><b>${v}</b></div>`).join(""); };
  const latchRow = (c, i) => `<tr data-href="${coinLink(c.address)}">
      <td>${i + 1}</td>
      <td><a class="sc-coin" href="${coinLink(c.address)}"><span class="av" data-img="${c.address}">${sigil(c.address, c.symbol)}</span><span><b>${esc(c.name)}</b><small>$${esc(c.symbol)} · ${esc(c.quoteSymbol)} pair</small></span></a></td>
      <td class="r">${usd(c.priceUsd)}<br><small style="color:var(--fg3)">${px(c.price)} ${esc(c.quoteSymbol)}</small></td>
      <td class="r">${usd(c.mcapUsd)}</td>
      <td class="r ${c.change24 > 0 ? "up" : c.change24 < 0 ? "dn" : ""}">${pct(c.change24)}</td>
      <td class="r">${usd(c.vol24Usd)}<br><small style="color:var(--fg3)">${c.trades24} trade${c.trades24 === 1 ? "" : "s"}</small></td>
      <td class="r">${fmtNum(c.holders, 0)}</td>
      <td class="r">${age(c.created)}</td>
      <td><span class="sc-tag">${esc(KIND[c.kind] || c.kind)}</span>${hkTag(c.address)}</td></tr>`;
  const marketRow = (c, i) => {
    const lt = c.chain === "elysium" && latchSet.get(c.base?.toLowerCase());
    const href = lt ? coinLink(lt) : poolLink(c.chain, c.id);
    return `<tr data-href="${href}">
      <td>${i + 1}</td>
      <td><a class="sc-coin" href="${href}"><span class="av">${mAvatar(c)}</span><span><b>${esc(c.name)}</b><small>$${esc(c.symbol)} · ${esc(c.quoteSymbol)} pair${found ? ` · ${esc(CHAIN_NAME[c.chain])}` : ""}</small></span></a></td>
      <td class="r">${usd(c.priceUsd)}${c.src === "chain" ? `<br><small style="color:var(--fg3)">${px(c.price)} ${esc(c.quoteSymbol)}</small>` : ""}</td>
      <td class="r">${usd(c.mcapUsd)}</td>
      <td class="r ${c.change24 > 0 ? "up" : c.change24 < 0 ? "dn" : ""}">${pct(c.change24)}</td>
      <td class="r">${usd(c.vol24Usd)}<br><small style="color:var(--fg3)">${fmtNum(c.trades24 || 0, 0)} trade${c.trades24 === 1 ? "" : "s"}</small></td>
      <td class="r">${usd(c.liquidityUsd)}</td>
      <td class="r">${age(c.created)}</td>
      <td>${lt ? `<span class="sc-tag latch">Latch</span> ` : ""}<span class="sc-tag">${esc(dexLabel(c.dex))}</span>${lt ? hkTag(lt) : ""}</td></tr>`;
  };
  const paint = () => {
    const f = $("find").value.trim().toLowerCase();
    const list = found || coins;
    const rows = found ? list : list.filter((c) => !f || c.name.toLowerCase().includes(f) || c.symbol.toLowerCase().includes(f) || (c.address || c.base || "").toLowerCase() === f || (c.id || "").toLowerCase() === f);
    const row = market() || found ? marketRow : latchRow;
    $("l-rows").innerHTML = rows.length ? rows.map(row).join("")
      : `<tr><td colspan="9" class="empty">${f && isAddr(f) ? `No coin listed at that address here. Press Enter to search every chain, or <a href="${walletLink(f)}">look it up as a wallet</a>.` : f ? "No coin matches. Press Enter to search every chain." : "Nothing listed yet. The index is catching up."}</td></tr>`;
    if (!market() && !found) for (const c of rows) imageOf(c).then((img) => { const el = document.querySelector(`[data-img="${c.address}"]`); if (img && el) el.innerHTML = avatar(c, img); });
    $("l-more").hidden = !market() || !!found || coins.length < off + 100;
  };
  const load = async () => {
    try {
      if (!market()) {
        [coins, status] = await Promise.all([api(`/coins?sort=${sort}`), api("/status")]);
        stats([["Coins", coins.length], ["24h volume", usdTotal(coins.reduce((s, c) => s + (c.vol24Usd || 0), 0))], ["HYPE", status.hypeUsd ? `$${status.hypeUsd.toFixed(2)}` : "—"], ["Indexed to block", status.block.toLocaleString("en-US")]]);
      } else {
        const tag = tab === "pons" ? "&tag=pons" : "";
        coins = await mapi(`/coins?chain=${chainOf()}&sort=${sort}&n=${off + 100}${tag}`);
        const ms = mstatus, ch = ms?.chains[chainOf()] || {};
        const last = chainOf() === "elysium" ? [["Indexed to block", ms?.elysium.block ? ms.elysium.block.toLocaleString("en-US") : ms?.elysium.backfill ? `catching up · ${ms.elysium.backfill.pct.toFixed(0)}%` : "starting"]] : [["Updated", ms?.feeds.refreshed ? ago(ms.feeds.refreshed) : ms?.feeds.discovered ? ago(ms.feeds.discovered) : "—"]];
        stats([["Coins trading", fmtNum(tab === "pons" ? ch.pons || 0 : ch.active || 0, 0)], ["24h volume", usdTotal(tab === "pons" ? ch.ponsVol ?? 0 : ch.vol24 ?? coins.reduce((s, c) => s + (c.vol24Usd || 0), 0))], chainOf() === "elysium" ? ["Swaps, 7 days", fmtNum(ms?.elysium.swaps7d || 0, 0)] : ["Pools tracked", fmtNum(ch.pools || 0, 0)], ...last]);
      }
      paint();
    } catch (e) { $("l-rows").innerHTML = `<tr><td colspan="9" class="empty">Couldn't reach the LatchScan index: ${esc(e.message)}. Reload to try again.</td></tr>`; }
  };
  const loadStatus = async () => { try { mstatus = await mapi("/status"); head(); } catch {} };
  $("sorts").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-sort]"); if (!b) return;
    sort = b.dataset.sort; off = 0; found = null;
    document.querySelectorAll("#sorts button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    load();
  });
  $("chains").addEventListener("click", (e) => {
    const a = e.target.closest("a[data-tab]"); if (!a || e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    tab = a.dataset.tab; off = 0; found = null; coins = []; $("find").value = "";
    history.replaceState(null, "", tab === "latch" ? "scan" : `scan?chain=${tab}`);
    head(); $("l-rows").innerHTML = `<tr><td colspan="9" class="empty">Reading the index…</td></tr>`; load();
  });
  $("l-more").addEventListener("click", () => { off += 100; load(); });
  $("find").addEventListener("input", () => { if (!$("find").value.trim()) found = null; paint(); });
  $("find").addEventListener("keydown", async (e) => {
    const v = $("find").value.trim();
    if (e.key !== "Enter" || !v) return;
    if (!market() && isAddr(v) && coins.some((c) => c.address.toLowerCase() === v.toLowerCase())) return (location.href = coinLink(v));
    $("l-rows").innerHTML = `<tr><td colspan="9" class="empty">Searching every chain…</td></tr>`;
    try { found = await mapi(`/search?q=${encodeURIComponent(v)}`); } catch { found = []; }
    if (!found.length && isAddr(v)) return (location.href = walletLink(v));
    paint();
  });
  $("l-rows").addEventListener("click", (e) => { const tr = e.target.closest("tr[data-href]"); if (tr && !e.target.closest("a")) location.href = tr.dataset.href; });
  api("/coins").then((cs) => { for (const c of cs) latchSet.set(c.address.toLowerCase(), c.address); if (market()) paint(); }).catch(() => {});
  head();
  await loadStatus(); await load();
  setInterval(() => { loadStatus(); if (!found) load(); }, 15_000);
}

// ── candles ─────────────────────────────────────────────────────────────────
function candles(box, rows, unit, note = "curve and Uniswap trades together") {
  if (!rows.length) { box.innerHTML = `<p class="empty" style="padding:18px">No trades yet.</p>`; return; }
  const cs = rows.slice(-90);
  const W = 800, H = 400, L = 78, R = 12, T = 14, VB = 70, B = 30, gap = 10;
  const ph = H - T - B - VB - gap;
  let lo = Math.min(...cs.map((c) => c.l)), hi = Math.max(...cs.map((c) => c.h));
  const padY = (hi - lo) * 0.08 || hi * 0.05 || 1e-12; lo = Math.max(0, lo - padY); hi += padY;
  const vmax = Math.max(...cs.map((c) => c.v)) || 1;
  const slot = (W - L - R) / Math.max(cs.length, 24), bw = Math.max(2, Math.min(14, slot * 0.64));
  const X = (i) => L + slot * (i + 0.5), Y = (v) => T + (1 - (v - lo) / (hi - lo)) * ph;
  const span = cs.at(-1).t - cs[0].t, day = span > 2 * 86400;
  const tl = (t) => new Date(t * 1000).toLocaleString("en-US", day ? { month: "short", day: "numeric" } : { hour: "2-digit", minute: "2-digit", hour12: false });
  const yt = [0, 1, 2, 3, 4].map((i) => lo + ((hi - lo) * i) / 4);
  const xi = cs.length < 4 ? cs.map((_, i) => i) : [0, Math.floor(cs.length / 3), Math.floor((2 * cs.length) / 3), cs.length - 1];
  const vy = H - B;
  const bars = cs.map((c, i) => {
    const up = c.c >= c.o, col = up ? "var(--ink)" : "var(--no)";
    const y1 = Y(Math.max(c.o, c.c)), y2 = Y(Math.min(c.o, c.c)), vh = (c.v / vmax) * VB;
    return `<g><title>${new Date(c.t * 1000).toLocaleString()} · open ${px(c.o)} · high ${px(c.h)} · low ${px(c.l)} · close ${px(c.c)} ${esc(unit)} · volume ${fmtNum(c.v, 4)} ${esc(unit)}</title>
      <line x1="${X(i)}" x2="${X(i)}" y1="${Y(c.h)}" y2="${Y(c.l)}" stroke="${col}"/>
      <rect x="${X(i) - bw / 2}" y="${y1}" width="${bw}" height="${Math.max(1, y2 - y1)}" fill="${up ? "var(--bg)" : col}" stroke="${col}"/>
      <rect x="${X(i) - bw / 2}" y="${vy - vh}" width="${bw}" height="${vh}" fill="${col}" opacity=".35"/></g>`;
  }).join("");
  const last = cs.at(-1).c;
  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Price candles in ${esc(unit)}">
    ${yt.map((v) => `<line x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}" stroke="var(--line)"/><text x="${L - 8}" y="${Y(v) + 4}" text-anchor="end" fill="var(--fg3)">${px(v)}</text>`).join("")}
    <line x1="${L}" x2="${W - R}" y1="${vy}" y2="${vy}" stroke="var(--line-2)"/>
    ${xi.map((i, k) => `<text x="${X(i)}" y="${H - 9}" text-anchor="${k === 0 ? "start" : k === xi.length - 1 ? "end" : "middle"}" fill="var(--fg3)">${tl(cs[i].t)}</text>`).join("")}
    ${bars}
    <line x1="${L}" x2="${W - R}" y1="${Y(last)}" y2="${Y(last)}" stroke="var(--ink)" stroke-dasharray="3 3" opacity=".6"/>
  </svg>
  <p style="margin:8px 0 0;font:11px/1.5 var(--f-mono);color:var(--fg2)">${note.startsWith("Price") ? esc(note) : `Price in ${esc(unit)} · bars under the candles are volume · ${esc(note)}`}</p>`;
}

// ── one coin ────────────────────────────────────────────────────────────────
async function coinView(addr) {
  let c;
  try { c = await api(`/coin/${addr}`); }
  catch (e) { return fail(e.status === 404 ? `That address isn't a Latch coin. <a href="${walletLink(addr)}">Look it up as a wallet</a> or <a href="scan">see every coin</a>.` : `Couldn't reach the LatchScan index: ${esc(e.message)}.`); }
  $("v-coin").hidden = false;
  document.title = `$${c.symbol} · LatchScan`;
  $("c-title").textContent = `${c.name} · $${c.symbol}`;
  $("c-kind").textContent = `${KIND[c.kind] || c.kind} coin`;
  $("c-kind").insertAdjacentHTML("afterend", hkTag(c.address));
  $("c-addr").innerHTML = `<a href="${explorer("address", c.address)}" target="_blank" rel="noopener">${c.address}</a>`;
  $("c-trade").href = `coin.html?c=${c.address}`;
  if (c.kind === "v5" || c.kind === "v6") { $("c-vtrade").href = `wallet.html?coin=${c.address}`; $("c-vtrade").hidden = false; } // a v2 vault's hot key trades v5 and v6 curves
  askAbout({ c: c.address, symbol: c.symbol }); // the site Latcher answers about this coin when asked
  latcherFeed({ address: c.address }).then((f) => {
    if (!f) return;
    $("c-ltc").hidden = false;
    $("c-ltc-l").innerHTML = f.reports.slice(0, 8).map((x) => `<li><b>${esc(x.title)}</b> ${esc(x.detail || "")} <small>${esc(x.at.replace("T", " ").slice(0, 16))} UTC${x.tx ? ` · <a href="${explorer("tx", x.tx)}" target="_blank" rel="noopener">tx</a>` : ""} · ${x.check.ok ? "signature valid" : `not checked: ${esc(x.check.why)}`}</small></li>`).join("") || `<li class="empty">Nothing to report yet.</li>`;
  }).catch(() => {});
  $("c-unit").textContent = c.quoteSymbol;
  imageOf(c).then((img) => ($("c-av").innerHTML = avatar(c, img)));
  const paintSummary = (c) => {
    $("c-price").textContent = usd(c.priceUsd);
    $("c-mcap").textContent = usd(c.mcapUsd);
    $("c-chg").textContent = pct(c.change24); $("c-chg").className = c.change24 > 0 ? "up" : c.change24 < 0 ? "dn" : "";
    $("c-holders").textContent = fmtNum(c.holders, 0);
    $("m-usd").textContent = `${usd(c.priceUsd)} · ${px(c.price)} ${c.quoteSymbol}`;
    $("m-mcap").textContent = usd(c.mcapUsd);
    $("m-vol").textContent = `${usd(c.vol24Usd)} · ${fmtNum(c.vol24, 4)} ${c.quoteSymbol}`;
    $("m-n").textContent = c.trades24;
    $("m-supply").textContent = fmtNum(Number(BigInt(c.supply) / 10n ** 12n) / 1e6);
    $("m-creator").innerHTML = `<a href="${walletLink(c.creator)}">${short(c.creator)}</a>`;
    $("m-when").textContent = `${new Date(c.created * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })} · ${ago(c.created)}`;
    $("m-pool").innerHTML = c.pool ? `<a href="${explorer("address", c.pool)}" target="_blank" rel="noopener">${short(c.pool)}</a>` : "not open yet";
    const p = c.profile || {}, links = [];
    if (p.website) links.push(`<a href="${esc(p.website)}" target="_blank" rel="noopener nofollow">${esc(p.website.replace(/^https:\/\//, ""))} ↗</a>`);
    if (p.x) links.push(`<a href="https://x.com/${esc(p.x)}" target="_blank" rel="noopener nofollow">X @${esc(p.x)} ↗</a>`);
    if (p.telegram) links.push(`<a href="https://t.me/${esc(p.telegram)}" target="_blank" rel="noopener nofollow">Telegram ↗</a>`);
    links.push(`<a href="${explorer("token", c.address)}" target="_blank" rel="noopener">Explorer ↗</a>`);
    if (c.pool) links.push(`<a href="https://dexscreener.com/elysium/${c.pool.toLowerCase()}" target="_blank" rel="noopener">DexScreener ↗</a>`);
    $("c-links").innerHTML = links.join("");
    $("c-desc").textContent = p.description || ""; $("c-desc").hidden = !p.description;
    const ps = $("c-prof-sig");
    ps.hidden = !c.profile && !c.pqCommit;
    ps.innerHTML = c.profile?.signedWith === "ml-dsa-65" ? "Profile signed with the <b>post-quantum key named at launch</b> (ML-DSA-65)."
      : c.profile ? `Profile signed with the creator's wallet key.${c.pqCommit ? " This coin's launch named a post-quantum profile key; once the profile is signed with it, a wallet signature alone can't change it." : ""}`
      : "This coin's launch named a post-quantum profile key (ML-DSA-65).";
  };
  paintSummary(c);

  // chart
  let tf = "15m";
  const chart = async () => { try { candles($("c-chart"), await api(`/coin/${c.address}/candles?tf=${tf}`), c.quoteSymbol); } catch { $("c-chart").innerHTML = `<p class="empty" style="padding:18px">Couldn't load the chart.</p>`; } };
  $("tf").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-tf]"); if (!b) return;
    tf = b.dataset.tf;
    document.querySelectorAll("#tf button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    chart();
  });

  // trades
  let trades = [], paged = false;
  const tradeRow = (t) => `<tr><td class="${t.buy ? "b" : "s"}">${t.buy ? "Buy" : "Sell"}</td><td class="r">${fmtNum(t.tokens)}</td><td class="r">${fmtNum(t.quote, 6)}</td><td class="r">${px(t.price)}</td><td><a href="${walletLink(t.trader)}">${short(t.trader)}</a></td><td>${WHERE[t.venue] || esc(t.venue)}</td><td class="r"><a href="${explorer("tx", t.tx)}" target="_blank" rel="noopener" title="${new Date(t.ts * 1000).toLocaleString()}">${ago(t.ts)}</a></td></tr>`;
  const paintTrades = () => {
    $("c-trades").innerHTML = trades.length ? trades.map(tradeRow).join("") : `<tr><td colspan="7" class="empty">No trades yet.</td></tr>`;
    $("c-more").hidden = trades.length < 50 || trades.length % 50 !== 0;
  };
  const loadTrades = async () => { if (paged) return; try { trades = await api(`/coin/${c.address}/trades?n=50`); paintTrades(); } catch {} };
  $("c-more").addEventListener("click", async () => {
    paged = true;
    const older = await api(`/coin/${c.address}/trades?n=50&before=${trades.at(-1).block}`).catch(() => []);
    trades = trades.concat(older); paintTrades();
    if (!older.length) $("c-more").hidden = true;
  });

  // holders
  const loadHolders = async () => {
    try {
      const hs = await api(`/coin/${c.address}/holders`), top = hs[0]?.pct || 1;
      $("c-holders-l").innerHTML = hs.map((h, i) => `<li><span>${i + 1}</span><span><a href="${walletLink(h.holder)}">${short(h.holder)}</a>${h.tag ? ` <span class="sc-tag">${esc(h.tag)}</span>` : ""}</span><span>${h.pct.toFixed(2)}%</span><span class="bar"><i style="width:${Math.max(0.5, (h.pct / top) * 100).toFixed(1)}%"></i></span></li>`).join("") || `<li class="empty">No holders yet.</li>`;
    } catch { $("c-holders-l").innerHTML = `<li class="empty">Couldn't load holders.</li>`; }
  };

  findings("cf-list", "elysium", "coin", c.address);
  coinWorldPanel(c);
  exposurePanel(c);
  await Promise.all([chart(), loadTrades(), loadHolders()]);
  setInterval(async () => { try { c = await api(`/coin/${c.address}`); paintSummary(c); } catch {} loadTrades(); }, 10_000);
  setInterval(() => { chart(); loadHolders(); }, 60_000);

  // the creator's profile editor
  const editor = () => {
    const mine = wallet.account && wallet.account.toLowerCase() === c.creator.toLowerCase();
    const locked = c.profile?.signedWith === "ml-dsa-65";
    // with a launch key, whoever holds its 12 words can edit without a wallet; once used, only the key can
    $("p-edit").hidden = !mine && !c.pqCommit;
    $("p-pq").hidden = !c.pqCommit;
    $("p-save").hidden = !mine || locked;
    if ($("p-edit").hidden) return;
    const p = c.profile || {};
    $("p-desc").value = p.description || ""; $("p-web").value = p.website || ""; $("p-x").value = p.x || ""; $("p-tg").value = p.telegram || "";
  };
  wallet.on(editor); editor();
  $("p-save-pq").addEventListener("click", async () => {
    const b = $("p-save-pq"); b.disabled = true; b.textContent = "Signing…";
    try {
      const bad = await checkWords($("p-words").value);
      if (bad) throw new Error(bad);
      const key = await keyFromWords($("p-words").value);
      if (key.commit.toLowerCase() !== String(c.pqCommit).toLowerCase()) throw new Error("Those words make a different key from the one named at this coin's launch.");
      const prof = cleanProfile({ description: $("p-desc").value, website: $("p-web").value, x: $("p-x").value, telegram: $("p-tg").value, image: c.profile?.image || "" });
      if ($("p-web").value.trim() && !prof.website) throw new Error("The website must start with https://");
      const ts = Math.floor(Date.now() / 1000);
      const message = `LatchScan profile\nCoin: ${getAddress(c.address)}\nTime: ${ts}\n${JSON.stringify(prof)}`;
      const r = await api("/profile", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: c.address, profile: prof, ts, pq: signProfile(key, message) }) });
      $("p-words").value = "";
      c.profile = r.profile; paintSummary(c); editor(); toast("Profile saved, signed with the post-quantum key named at launch.");
    } catch (e) { toast(e?.message || String(e), true); }
    b.disabled = false; b.textContent = "Sign with the profile key";
  });
  $("p-save").addEventListener("click", async () => {
    const b = $("p-save"); b.disabled = true; b.textContent = "Sign in your wallet…";
    try {
      if (!wallet.account) await wallet.connect();
      const prof = cleanProfile({ description: $("p-desc").value, website: $("p-web").value, x: $("p-x").value, telegram: $("p-tg").value, image: c.profile?.image || "" });
      if ($("p-web").value.trim() && !prof.website) throw new Error("The website must start with https://");
      if ($("p-x").value.trim() && !prof.x) throw new Error("That isn't an X handle.");
      if ($("p-tg").value.trim() && !prof.telegram) throw new Error("That isn't a Telegram name.");
      const ts = Math.floor(Date.now() / 1000);
      const message = `LatchScan profile\nCoin: ${getAddress(c.address)}\nTime: ${ts}\n${JSON.stringify(prof)}`;
      const signature = await wallet.provider.request({ method: "personal_sign", params: [toHex(message), wallet.account] });
      const r = await api("/profile", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: c.address, profile: prof, ts, signature }) });
      c.profile = r.profile; paintSummary(c); toast("Profile saved.");
    } catch (e) { toast(e?.shortMessage || e?.message || String(e), true); }
    b.disabled = false; b.textContent = "Sign and save";
  });
}
// the same cleaning LatchScan applies before it checks the signature, so the signed text matches
function cleanProfile(p) {
  const s = (v, n) => (typeof v === "string" ? v.trim().slice(0, n) : "");
  const url = (v) => (/^https:\/\/[^\s<>"']{3,200}$/.test(s(v, 200)) ? s(v, 200) : "");
  return {
    description: s(p.description, 600).replace(/[<>]/g, ""),
    website: url(p.website),
    x: /^[A-Za-z0-9_]{1,15}$/.test(s(p.x, 15).replace(/^@/, "")) ? s(p.x, 16).replace(/^@/, "") : "",
    telegram: /^[A-Za-z0-9_]{4,32}$/.test(s(p.telegram, 33).replace(/^@/, "")) ? s(p.telegram, 33).replace(/^@/, "") : "",
    image: IMG.test(s(p.image, 200)) ? s(p.image, 200) : "",
  };
}

// ── one pool, any chain ─────────────────────────────────────────────────────
async function poolView(ch, id) {
  let c;
  try { c = await mapi(`/pool/${ch}/${id}`); }
  catch (e) { return fail(e.status === 404 ? `LatchScan has no pool at that address on ${esc(CHAIN_NAME[ch] || ch)}. <a href="scan?chain=${esc(ch)}">See the coins it lists</a>.` : `Couldn't reach the LatchScan index: ${esc(e.message)}.`); }
  const ex = EXP[ch];
  $("v-pool").hidden = false;
  document.title = `$${c.symbol} on ${CHAIN_NAME[ch]} · LatchScan`;
  $("p-back").href = `scan?chain=${c.tag === "pons" ? "pons" : ch}`;
  $("p-kind").textContent = `${CHAIN_NAME[ch]} · ${dexLabel(c.dex)}`;
  $("p-title").textContent = `${c.name} · $${c.symbol}`;
  askAbout({ p: `${c.chain || ch}:${c.id || id}`, symbol: c.symbol }); // the site Latcher answers about this coin when asked
  $("p-av").innerHTML = mAvatar(c);
  $("p-addr").innerHTML = `Coin <a href="${ex("token", c.base)}" target="_blank" rel="noopener">${esc(c.base)}</a>`;
  $("p-unit").textContent = c.quoteSymbol;
  $("p-tsub").textContent = ch === "elysium" ? "Every swap in this pool, read from Elysium. Swaps older than 7 days are kept compressed." : "The latest trades in this pool, from GeckoTerminal.";
  $("p-src").innerHTML = ch === "elysium" ? "" : SRC;
  const links = [`<a href="${ex("token", c.base)}" target="_blank" rel="noopener">Explorer ↗</a>`];
  if (c.url) links.push(`<a href="${esc(c.url)}" target="_blank" rel="noopener">DexScreener ↗</a>`);
  else links.push(`<a href="https://dexscreener.com/${ch}/${esc(c.id)}" target="_blank" rel="noopener">DexScreener ↗</a>`);
  if (ch !== "elysium") links.push(`<a href="https://www.geckoterminal.com/${{ solana: "solana", ethereum: "eth", robinhood: "robinhood" }[ch]}/pools/${esc(c.id)}" target="_blank" rel="noopener">GeckoTerminal ↗</a>`);
  $("p-links").innerHTML = links.join("");
  const paint = (c) => {
    $("p-price").textContent = usd(c.priceUsd);
    $("p-mcap").textContent = usd(c.mcapUsd);
    $("p-chg").textContent = pct(c.change24); $("p-chg").className = c.change24 > 0 ? "up" : c.change24 < 0 ? "dn" : "";
    $("p-liq").textContent = usd(c.liquidityUsd);
    $("pm-usd").textContent = usd(c.priceUsd);
    $("pm-px").textContent = c.price ? `${px(c.price)} ${c.quoteSymbol}` : "—";
    $("pm-vol").textContent = usd(c.vol24Usd);
    $("pm-n").textContent = fmtNum(c.trades24 || 0, 0);
    $("pm-dex").innerHTML = `${esc(dexLabel(c.dex))}${c.tag === "pons" ? ` <span class="sc-tag">Pons</span>` : ""}`;
    $("pm-when").textContent = c.created ? `${new Date(c.created * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })} · ${ago(c.created)}` : "—";
    $("pm-last").textContent = c.lastTrade ? ago(c.lastTrade) : "—";
    $("p-others").innerHTML = (c.others || []).map((o) => `<li><a href="${poolLink(o.chain, o.id)}">$${esc(o.symbol)} / ${esc(o.quoteSymbol)}</a> · ${esc(dexLabel(o.dex))} · ${usd(o.vol24Usd)} today</li>`).join("") || `<li class="empty">This is its only pool LatchScan lists.</li>`;
  };
  paint(c);

  let tf = "15m";
  const chart = async () => {
    try {
      const r = await mapi(`/pool/${ch}/${c.id}/candles?tf=${tf}`);
      const unit = r.unit === "usd" ? "USD" : c.quoteSymbol;
      candles($("p-chart"), r.candles, unit, ch === "elysium" ? `Price in ${unit} · bars under the candles are volume · every swap in this pool` : `Price in USD · bars under the candles are volume · from GeckoTerminal`);
    } catch { $("p-chart").innerHTML = `<p class="empty" style="padding:18px">Couldn't load the chart.</p>`; }
  };
  $("p-tf").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-tf]"); if (!b) return;
    tf = b.dataset.tf;
    document.querySelectorAll("#p-tf button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    chart();
  });
  let trades = [], paged = false;
  const who = (t) => (!t.trader ? "—" : ch === "elysium" ? `<a href="${walletLink(getAddress(t.trader))}">${short(t.trader)}</a>` : `<a href="${ex("address", t.trader)}" target="_blank" rel="noopener">${short(t.trader)}</a>`);
  const row = (t) => `<tr><td class="${t.buy ? "b" : "s"}">${t.buy ? "Buy" : "Sell"}</td><td class="r">${fmtNum(t.tokens)}</td><td class="r">${fmtNum(t.quote, 6)}</td><td class="r">${usd(t.usd)}</td><td>${who(t)}</td><td class="r">${t.tx ? `<a href="${ex("tx", t.tx)}" target="_blank" rel="noopener" title="${new Date(t.ts * 1000).toLocaleString()}">${ago(t.ts)}</a>` : ago(t.ts)}</td></tr>`;
  const paintTrades = () => {
    $("p-trades").innerHTML = trades.length ? trades.map(row).join("") : `<tr><td colspan="6" class="empty">No trades yet.</td></tr>`;
    $("p-more").hidden = ch !== "elysium" || trades.length < 50 || trades.length % 50 !== 0;
  };
  const loadTrades = async () => { if (paged) return; try { trades = await mapi(`/pool/${ch}/${c.id}/trades?n=50`); paintTrades(); } catch {} };
  $("p-more").addEventListener("click", async () => {
    paged = true;
    const older = await mapi(`/pool/${ch}/${c.id}/trades?n=50&before=${trades.at(-1).block}`).catch(() => []);
    trades = trades.concat(older); paintTrades();
    if (!older.length) $("p-more").hidden = true;
  });
  findings("pf-list", ch, "coin", c.base);
  await Promise.all([chart(), loadTrades()]);
  setInterval(async () => { try { c = { ...c, ...(await mapi(`/pool/${ch}/${c.id}`)) }; paint(c); } catch {} loadTrades(); }, ch === "elysium" ? 10_000 : 60_000);
  setInterval(chart, ch === "elysium" ? 60_000 : 120_000);
}


// ── findings, recalled from the spine (scan/spine.py at /api/s) ────────────────
const KIND_T = { bundle: "Bundled launch", sniper: "Sniper wallet", dump: "Dump", collapse: "Collapse" };
const NODE_T = (n) => n.charAt(0).toUpperCase() + n.slice(1);
function findText(f) {
  const e = f.evidence || {};
  if (f.kind === "bundle") return `${e.wallets} wallets bought in its first two seconds, ${((e.supplyShare || 0) * 100).toFixed(1)}% of the supply between them.`;
  if (f.kind === "sniper") return `Bought in the first two seconds of ${e.coins} new coins on Elysium this week.`;
  if (f.kind === "dump") return `One sell of ${usd(e.usd)} took ${((e.drop || 0) * 100).toFixed(0)}% off the price${e.wallet ? `, from <a href="${walletLink(getAddress(e.wallet))}">${short(e.wallet)}</a>` : ""}.`;
  if (f.kind === "collapse") return `Down ${((e.fromHigh || 0) * 100).toFixed(0)}% from its high of the last seven days.`;
  return "";
}
async function findings(id, chain, subject, addr) {
  const box = $(id);
  try {
    const doc = await api(`/findings/${chain}/${subject}/${chain === "solana" ? addr : addr.toLowerCase()}`), fs = doc.findings || [];
    const sig = verifyScanDoc(doc);
    const sigLine = `<li class="sc-finds-sig">${sig.ok ? "Signed by LatchScan: Ed25519 and ML-DSA-65 checked in this browser against the keys in this site's signed release." : !LATCHSCAN_KEYS ? "LatchScan's signing keys aren't published yet, so this list isn't checked against them." : doc.signatures ? `LatchScan's signature didn't check here: ${esc(sig.why)}.` : "This list came back unsigned."}</li>`;
    box.innerHTML = (fs.length ? fs.map((f) => `<li><div><b>${esc(KIND_T[f.kind] || f.kind)}</b> <span class="sc-tag sev-${esc(f.severity || "")}">${esc(f.severity || "")}</span></div>
      <p>${findText(f)}</p>
      <small>${f.recalled ? `Recalled from the spine · ${esc(f.route)} · ${f.nodes.map(NODE_T).join(" → ")} · confidence ${f.confidence.toFixed(2)}` : "In the ledger; it has faded from the spine's working memory"}${f.hash ? ` · ledger ${f.hash.slice(0, 10)}` : ""}${f.ts ? ` · ${ago(f.ts)}` : ""}</small></li>`).join("")
      : `<li class="empty">Nothing found. LatchScan checks for bundled launches, sniper wallets, dumps and collapses every ten minutes.</li>`) + sigLine;
  } catch { box.innerHTML = `<li class="empty">Couldn't reach the findings.</li>`; }
}

// ── one wallet ──────────────────────────────────────────────────────────────
// ── post-quantum exposure ───────────────────────────────────────────────────
const PQ_KINDS = [["vault", "In Latch vaults", "move only with a hash-based signature"], ["contract", "In contracts", "the curve, pools, locks, burned"], ["fresh", "Wallets with no public key on chain", "never sent a transaction"], ["exposed", "Wallets with a public key on chain", "have sent a transaction"], ["unchecked", "Smaller holders, not checked", ""]];
async function exposurePanel(c) {
  const box = $("c-pq-b");
  try {
    const e = await api(`/coin/${c.address}/exposure`), p = e.pct;
    box.innerHTML = `<div class="sc-pq-bar" role="img" aria-label="${PQ_KINDS.map(([k, l]) => `${l} ${p[k] || 0}%`).join(", ")}">${PQ_KINDS.map(([k]) => (p[k] ? `<i class="${k}" style="width:${p[k]}%"></i>` : "")).join("")}</div>
      <ul class="sc-pq-l">${PQ_KINDS.filter(([k]) => p[k] || k !== "unchecked").map(([k, l, d]) => `<li><span class="sc-pq-key ${k}" title="${esc(d)}">${l}</span><span>${(p[k] || 0).toFixed(2)}%</span></li>`).join("")}</ul>
      <p class="sc-finds-sig">Shares of the supply, from the ${e.checked} largest of ${e.holders} holders. Checked ${ago(e.at)}.</p>`;
  } catch { box.innerHTML = `<p class="empty">Couldn't read this right now.</p>`; }
}

async function walletView(addr) {
  if (await api(`/vault/${addr}`).then(() => true, () => false)) return (location.href = vaultLink(addr));
  let w;
  try { w = await api(`/wallet/${addr}`); } catch (e) { return fail(`Couldn't reach the LatchScan index: ${esc(e.message)}.`); }
  $("v-wallet").hidden = false;
  document.title = `${short(w.address)} · LatchScan`;
  $("w-title").textContent = short(w.address);
  $("w-addr").innerHTML = `<a href="${explorer("address", w.address)}" target="_blank" rel="noopener">${w.address}</a>`;
  api(`/key/${w.address}`).then((k) => {
    const t = { exposed: "This wallet has sent a transaction, so <b>its public key is on chain</b>. A large enough quantum computer could work its private key out from that; none is known to exist today. Coins kept in a Latch vault move only with a hash-based signature.",
      fresh: "This wallet has never sent a transaction, so only a hash of its public key is on chain. Its first transaction will reveal the key.", contract: "This address is a contract, not a key-held wallet." }[k.kind];
    if (t) { $("w-key").innerHTML = t; $("w-key").hidden = false; }
  }).catch(() => {});
  const val = w.holdings.reduce((s, h) => s + (h.valueUsd || 0), 0);
  $("w-n").textContent = w.holdings.length; $("w-val").textContent = usd(val);
  $("w-trades").textContent = w.trades.length >= 100 ? "100+" : w.trades.length; $("w-made").textContent = w.created.length;
  $("w-hold").innerHTML = w.holdings.map((h) => `<tr><td><a href="${coinLink(h.token)}">$${esc(h.symbol)}</a> <small style="color:var(--fg3)">${esc(h.name)}</small></td><td class="r">${fmtNum(h.balance)}</td><td class="r">${usd(h.valueUsd)}<br><small style="color:var(--fg3)">${fmtNum(h.valueHype, 4)} HYPE</small></td></tr>`).join("") || `<tr><td colspan="3" class="empty">No Latch coins in this wallet.</td></tr>`;
  $("w-tr").innerHTML = w.trades.map((t) => `<tr><td class="${t.buy ? "b" : "s"}">${t.buy ? "Buy" : "Sell"}</td><td><a href="${coinLink(t.token)}">$${esc(t.symbol)}</a></td><td class="r">${fmtNum(t.tokens)}</td><td class="r">${fmtNum(t.quote, 6)}</td><td>${WHERE[t.venue] || esc(t.venue)}</td><td class="r"><a href="${explorer("tx", t.tx)}" target="_blank" rel="noopener">${ago(t.ts)}</a></td></tr>`).join("") || `<tr><td colspan="6" class="empty">No trades.</td></tr>`;
  findings("wf-list", "elysium", "wallet", w.address);
  mapi(`/wallet/elysium/${w.address}`).then((sw) => {
    $("w-sw").innerHTML = sw.map((t) => `<tr><td class="${t.buy ? "b" : "s"}">${t.buy ? "Buy" : "Sell"}</td><td><a href="${poolLink("elysium", t.pool)}">$${esc(t.symbol)}</a></td><td class="r">${fmtNum(t.tokens)}</td><td class="r">${fmtNum(t.quote, 6)} ${esc(t.quoteSymbol)}</td><td class="r">${usd(t.usd)}</td><td class="r"><a href="${explorer("tx", t.tx)}" target="_blank" rel="noopener">${ago(t.ts)}</a></td></tr>`).join("") || `<tr><td colspan="6" class="empty">No swaps in the last 7 days.</td></tr>`;
  }).catch(() => { $("w-sw").innerHTML = `<tr><td colspan="6" class="empty">Couldn't load swaps.</td></tr>`; });
  $("w-made-l").innerHTML = w.created.map((c) => `<li><a href="${coinLink(c.token)}">$${esc(c.symbol)}</a> · ${esc(c.name)}</li>`).join("") || `<li class="empty">None.</li>`;
}

// ── one post-quantum vault ──────────────────────────────────────────────────
const vaultLink = (a) => `scan?v=${a}`;
async function vaultView(addr) {
  let v;
  try { v = await api(`/vault/${addr}`); }
  catch (e) { return fail(e.status === 404 ? "No Latch vault at this address. Vaults appear here once they are made through the Latch vault factory." : `Couldn't reach the LatchScan index: ${esc(e.message)}.`); }
  $("v-vault").hidden = false;
  document.title = `Vault ${short(addr)} · LatchScan`;
  $("vt-title").textContent = `Vault ${short(addr)}`;
  $("vt-addr").innerHTML = `<a href="${explorer("address", addr)}" target="_blank" rel="noopener">${esc(addr)}</a>`;
  const v2 = v.version === 2, ET = v2 ? EVENT_T2 : EVENT_T;
  $("vt-sum").textContent = (v2 ? `Vault v2${v.committed ? ", COMMITTED: every withdrawal and trade waits 30 days" : ""}${v.frozen ? ". FROZEN by a watcher: only the 24 words can act until they unfreeze it" : ""}${v.hot ? `. A hot key may trade up to ${fmtNum(Number(v.hot.dailyHype) / 1e18, 4)} HYPE a day` : ""}${v.rotated ? ". Its signing key has been changed since it was made" : ""}. ` : "") + (v.mode === "LOCKED"
    ? "Only the 24 words can move funds out of this vault. Each move is signed with a one-time hash-based key."
    : v.ownerActive
      ? `The owner wallet can ask to move funds; each request waits ${v.delayHours} hours, and the 24 words can veto it in that time. The 24 words can also move funds directly.`
      : "The owner wallet is locked out. Only the 24 words can move funds now.");
  $("vt-mode").textContent = v.mode;
  $("vt-owner").innerHTML = v.owner ? `<a href="${walletLink(getAddress(v.owner))}">${short(v.owner)}</a> · ${v.ownerActive ? "active" : "locked out"}` : "none";
  $("vt-leaves").textContent = `${v.leavesLeft} of ${v.leavesTotal || 1024}` + (v.sharesKeyWith?.length ? ` (this key also signs for ${v.sharesKeyWith.length} other vault${v.sharesKeyWith.length > 1 ? "s" : ""}: ${v.sharesKeyWith.join(", ")})` : "");
  $("vt-hype").textContent = fmtNum(Number(v.receivedHype) / 1e18, 4);
  $("vt-pending").innerHTML = v.pending.map((p) => `<tr><td>${p.id}</td><td>${esc(p.kind)}${p.action ? `<br><span class="muted">${esc(p.action)}</span>` : ""}</td><td class="r">${until(p.readyAt)}</td><td class="r"><a href="${explorer("tx", p.tx)}" target="_blank" rel="noopener">tx</a></td></tr>`).join("") || `<tr><td colspan="4" class="empty">None.</td></tr>`;
  $("vt-events").innerHTML = v.events.slice().reverse().filter((e) => e.name !== "LeafUsed").map((e) => `<tr><td>${esc((ET[e.name] || (() => e.name))(e.args))}</td><td class="r"><a href="${explorer("tx", e.tx)}" target="_blank" rel="noopener">${ago(e.ts)}</a></td></tr>`).join("") || `<tr><td colspan="2" class="empty">Nothing yet.</td></tr>`;
  const feed = new URL(`${SCAN_API}/vault/${addr.toLowerCase()}/feed.xml`, location.href).href;
  $("vt-feed").value = feed;
  $("vt-copy").onclick = () => navigator.clipboard.writeText(feed).then(() => toast("Feed address copied"));
  $("vt-delay").textContent = v.mode === "LOCKED" ? "no owner" : `${v.delayHours} hours`;
  $("vt-canary").textContent = v.mode === "LOCKED" ? "no owner" : v.lockOnCanary ? "yes" : "no";
  $("vt-freeze").textContent = /^0x0{64}$/.test(v.freezeHead) ? "off" : "on";
  $("vt-key").textContent = short(v.lmsRoot);
  $("vt-made").innerHTML = `<a href="${explorer("tx", v.deployed.tx)}" target="_blank" rel="noopener">${ago(v.deployed.ts)}</a>`;
}

const c = q.get("c"), w = q.get("w"), vq = q.get("v"), pm = (q.get("p") || "").match(/^(elysium|solana|ethereum|robinhood):([0-9A-Za-z]{32,66})$/);
if (isAddr(c)) await coinView(getAddress(c.toLowerCase()));
else if (pm) await poolView(pm[1], pm[2]);
else if (isAddr(vq)) await vaultView(getAddress(vq.toLowerCase()));
else if (isAddr(w)) await walletView(getAddress(w.toLowerCase()));
else await listView();
