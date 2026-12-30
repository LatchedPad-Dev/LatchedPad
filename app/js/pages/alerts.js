// /alerts.html: sign in with a wallet, pick wallets and coins, see alerts (service: scan/alerts/).
import { toHex } from "viem";
import { chrome, esc, toast } from "../ui.js";
import { wallet, short, ago } from "../chain.js";
import { TEST } from "../config.js";

await chrome("alerts");
const $ = (id) => document.getElementById(id), qs = new URLSearchParams(location.search);
const API = (TEST && qs.get("api")) || "/api";
const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* private mode: signs in again next time */ } } };
let token = store.get("latch.alerts"), info = null, S = null, rev = 0, first = true, rows = new Map(), ideas = null, lastMe = 0;
const usd = (x) => "$" + Math.round(x).toLocaleString("en-US");
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(a);

async function api(path, body) {
  const r = await fetch(`${API}/alerts/${path}`, { method: body ? "POST" : "GET", headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || "LatchScan didn't answer. Try again in a minute."), { status: r.status });
  return j;
}

// ── signed out ──
function signedOut(err = "") {
  $("desk").hidden = true; $("signin").hidden = false;
  const left = info?.left, coins = info?.coins || [], open = info && info.mode !== "off";
  $("si-text").innerHTML = err ? `<span class="err">${esc(err)}</span>` : !info ? "LatchScan didn't answer. Try again in a minute."
    : info.mode === "off" ? "Alerts aren't open yet."
    : [coins.length ? `Open to wallets holding ${coins.map((c) => `${Number(c.min).toLocaleString("en-US")} <a href="scan?c=${esc(c.a)}">${esc(c.symbol)}</a>`).join(" or ")}.` : "",
      info.mode === "trial" ? `${coins.length ? "There's also" : "This is"} a free trial for ${info.seats} wallets. ${left ? `${left} ${left === 1 ? "place is" : "places are"} left.` : "All the places are taken, but anyone already in can still sign in."} It's open to wallets that traded on Elysium on 3 of the last 7 days, or that hold LATCH.` : ""].filter(Boolean).join(" ");
  $("si-btn").hidden = !open; $("si-hint").hidden = !open;
  $("si-btn").textContent = wallet.account ? `Sign in as ${short(wallet.account)}` : "Connect a wallet";
}
wallet.on(() => { if (!S) signedOut(); });
$("si-btn").addEventListener("click", async () => {
  try {
    if (!wallet.account) { await wallet.connect(); return; }
    const { nonce, expires } = await api("nonce"), address = wallet.account;
    const message = `Sign in to LatchScan alerts\nSite: latchedpad.com\nAddress: ${address}\nNonce: ${nonce}\nExpires: ${expires}\n\nThis signature only shows the address is yours. It sends nothing and costs nothing.`;
    const signature = await wallet.provider.request({ method: "personal_sign", params: [toHex(message), address] });
    token = (await api("in", { address, nonce, expires, signature })).token;
    store.set("latch.alerts", token);
    await load();
  } catch (e) { if (e?.code !== 4001) signedOut(e.message || String(e)); }
});

// ── signed in ──
async function load() {
  const m = await api("me"); S = m.settings; lastMe = Date.now();
  const go = qs.get("go");
  if (/^0x([0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(go || "")) { location.replace(`scan?p=elysium:${go}`); return; }
  $("signin").hidden = true; $("desk").hidden = false;
  $("al-k").textContent = `LatchScan alerts · ${short(m.address)}`;
  paint(); await feed();
  api("ideas").then((x) => { ideas = x; paintIdeas(); }).catch(() => {});
}
let saving = Promise.resolve(), edits = 0;
// saves go out one at a time, and a reply never replaces a change made after it was sent
const save = () => { const mine = ++edits; return (saving = saving.then(async () => { const m = await api("save", S); if (S && mine === edits) { S = m.settings; paint(); } }).catch((e) => toast(e.message, true))); };
function paint() {
  if (document.activeElement !== $("wmin")) $("wmin").value = S.walletMin;
  $("wallets").innerHTML = S.wallets.map((w, i) => `<li><a href="scan?w=${w.a}">${w.name ? `${esc(w.name)} · ` : ""}${short(w.a)}</a><button type="button" class="al-x" data-w="${i}" aria-label="Stop following ${esc(w.name || short(w.a))}">×</button></li>`).join("");
  $("coins").innerHTML = S.coins.map((c, i) => `<li><a href="scan?q=${c.a}" data-find="${c.a}">${esc(c.symbol || short(c.a))}</a><button type="button" class="al-x" data-c="${i}" aria-label="Stop watching ${esc(c.symbol || short(c.a))}">×</button><label>trade $<input type="number" min="10" max="1000000" step="10" value="${c.min}" data-min="${i}"></label><label>move <input type="number" class="pc" min="0" max="1000" value="${c.move}" data-move="${i}">%</label></li>`).join("");
  $("sw-fresh").checked = S.fresh; notice(); paintIdeas(); paintFeed();
}
$("wmin").addEventListener("change", (e) => { S.walletMin = Number(e.target.value) || 0; save(); });
$("sw-fresh").addEventListener("change", (e) => { S.fresh = e.target.checked; save(); });
document.addEventListener("click", async (e) => {
  const x = e.target.closest("[data-w],[data-c],[data-addc],[data-addw],[data-find]"); if (!x) return;
  const d = x.dataset;
  if (d.find) { // a coin's page is its busiest pool
    e.preventDefault();
    try { const r = (await search(d.find))[0]; if (r) location.href = `scan?p=elysium:${r.id}`; else toast("LatchScan has no pool for that coin", true); } catch { toast("LatchScan didn't answer", true); }
    return;
  }
  if (d.w !== undefined) S.wallets.splice(Number(d.w), 1);
  else if (d.c !== undefined) S.coins.splice(Number(d.c), 1);
  else if (d.addc) { if (!addCoin(d.addc)) return; }
  else if (!addWallet(d.addw, "")) return;
  save();
});
$("coins").addEventListener("change", (e) => { const { min, move } = e.target.dataset; if (min !== undefined) S.coins[min].min = Number(e.target.value); else if (move !== undefined) S.coins[move].move = Number(e.target.value); else return; save(); });
function addWallet(a, name) {
  a = a.trim().toLowerCase();
  if (!isAddr(a)) return toast("That isn't a wallet address", true), false;
  if (S.wallets.some((w) => w.a === a)) return toast("You already follow that wallet"), false;
  if (S.wallets.length >= 20) return toast("20 wallets at most. Remove one first.", true), false;
  S.wallets.push({ a, name }); return true;
}
function addCoin(a) {
  if (S.coins.some((c) => c.a === a)) return toast("You already watch that coin"), false;
  if (S.coins.length >= 20) return toast("20 coins at most. Remove one first.", true), false;
  S.coins.push({ a, min: 250, move: 20 }); $("found").innerHTML = ""; $("c-a").value = ""; return true;
}
$("addw").addEventListener("submit", (e) => { e.preventDefault(); if (addWallet($("w-a").value, $("w-n").value)) { $("w-a").value = $("w-n").value = ""; save(); } });
const search = async (q) => { const r = await fetch(`${API}/m/search?q=${encodeURIComponent(q)}`); if (!r.ok) throw new Error(); return (await r.json()).filter((p) => p.chain === "elysium" && isAddr(p.base)); };
$("addc").addEventListener("submit", async (e) => {
  e.preventDefault(); const q = $("c-a").value.trim(); if (!q) return;
  try {
    const by = new Map(); for (const p of await search(q)) if (!by.has(p.base)) by.set(p.base, p);
    $("found").innerHTML = [...by.values()].slice(0, 8).map((p) => `<li><button type="button" data-addc="${esc(p.base)}"><span>${esc(p.symbol)} · ${short(p.base)}</span><small>${usd(p.vol24Usd || 0)} today</small></button></li>`).join("") || `<li class="hint">No coin on Elysium matches that.</li>`;
  } catch { toast("LatchScan didn't answer. Try again in a minute.", true); }
});
function paintIdeas() {
  if (!ideas || !S) return;
  const c = ideas.coins.filter((x) => !S.coins.some((y) => y.a === x.a)), w = ideas.wallets.filter((x, i, l) => !S.wallets.some((y) => y.a === x.a) && l.findIndex((y) => y.a === x.a) === i);
  $("ideas-box").hidden = !c.length && !w.length;
  $("ideas").innerHTML = c.map((x) => `<button type="button" data-addc="${esc(x.a)}">+ ${esc(x.symbol)}</button>`).join("") + w.map((x) => `<button type="button" data-addw="${esc(x.a)}">+ ${short(x.a)} <small>bought ${usd(x.bought)}, sold ${usd(x.sold)} of ${esc(x.symbol)}</small></button>`).join("");
}

// ── the feed ──
const text = (a) => { const n = S.wallets.find((w) => w.a === a.wallet)?.name, who = n || short(a.wallet || ""); return a.kind === "move" ? `${a.symbol} is ${a.move > 0 ? "up" : "down"} ${Math.abs(a.move).toFixed(0)}% in 10 minutes` : a.kind === "new" ? `New coin ${a.symbol} reached 20 buyers` : `${who} ${a.buy ? "bought" : "sold"} ${usd(a.usd)} of ${a.symbol}`; };
const why = (a) => (a.kind === "wallet" ? "A wallet you follow" : a.kind === "trade" ? "Over your limit for this coin" : a.kind === "move" ? "A coin you watch" : `${usd(a.usd)} traded in its first day`) + (a.n > 1 && a.kind !== "move" ? ` · ${a.n} trades` : "");
let seen = Number(store.get("latch.alerts.seen") || 0);
function paintFeed() {
  const l = [...rows.values()].sort((a, b) => b.last - a.last || b.id - a.id).slice(0, 100);
  $("feed").innerHTML = l.map((a) => `<li class="${a.rev > seen ? "new" : ""}"><a href="scan?p=elysium:${esc(a.pool)}"><b>${esc(text(a))}</b><time>${ago(a.last)}</time><small>${esc(why(a))}</small></a></li>`).join("");
  $("feed-sub").textContent = l.length ? "Newest first, kept for 7 days." : S.wallets.length || S.coins.length || S.fresh ? "Nothing yet. This fills in as your wallets and coins trade." : "Add a wallet or a coin and its trades show up here.";
}
async function feed() {
  const r = await api(`feed?rev=${rev}`), fresh = r.alerts.filter((a) => !rows.has(a.id));
  for (const a of r.alerts) rows.set(a.id, a);
  rev = r.rev;
  if (!first && fresh.length && document.hidden && store.get("latch.alerts.notice") === "1" && !(await subscription())) {
    const reg = await navigator.serviceWorker?.getRegistration();
    for (const a of fresh.slice(0, 5)) reg?.showNotification(text(a), { body: "LatchScan", tag: `a${a.id}`, data: { url: `/alerts.html?go=${a.pool}` } });
  }
  first = false; paintFeed();
}
async function poll() {
  if (S) try { await feed(); if (!document.hidden) { store.set("latch.alerts.seen", String(rev)); } $("feed-sub").classList.remove("err"); } catch (e) { if (e.status === 401 || e.status === 403) { S = null; if (e.status === 401) { token = null; store.set("latch.alerts", null); } signedOut(e.message); } else $("feed-sub").textContent = "LatchScan didn't answer. Trying again."; }
  setTimeout(poll, document.hidden ? 10_000 : 4000);
}
document.addEventListener("visibilitychange", () => { if (document.hidden) { seen = rev; return; } if (S && Date.now() - lastMe > 600_000) { lastMe = Date.now(); api("me").catch(() => {}); } });

// ── notices ──
const can = () => "Notification" in window && "serviceWorker" in navigator;
const subscription = async () => (can() && "PushManager" in window ? (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription() : null) || null;
async function notice() {
  const on = can() && Notification.permission === "granted" && store.get("latch.alerts.notice") === "1", sub = on ? await subscription() : null;
  $("sw-notice").checked = on; $("sw-notice").disabled = !can();
  $("notice-note").textContent = !can() ? "This browser can't show notices. On an iPhone, add this page to the Home Screen first." : Notification.permission === "denied" ? "Blocked in this browser's settings for latchedpad.com."
    : sub ? "On, also when this page is closed. Your browser's maker delivers them, encrypted." : info?.pushKey ? "Works when this page is closed." : "Works while this page is open in a tab.";
}
$("sw-notice").addEventListener("change", async (e) => {
  try {
    if (e.target.checked) {
      if ((await Notification.requestPermission()) !== "granted") throw new Error("Notices are blocked in this browser's settings.");
      await navigator.serviceWorker.register("/alerts-sw.js"); const reg = await navigator.serviceWorker.ready;
      store.set("latch.alerts.notice", "1");
      if (info?.pushKey && "PushManager" in window) {
        const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: info.pushKey });
        await api("push", { subscription: sub.toJSON() }); S.push = true; await save();
      }
    } else await noticesOff();
  } catch (x) { toast(x.message || String(x), true); }
  notice();
});
async function noticesOff() {
  store.set("latch.alerts.notice", null);
  const sub = await subscription(); if (!sub) return;
  await api("push", { off: true, endpoint: sub.endpoint }).catch(() => {}); await sub.unsubscribe();
}
const forget = () => { token = null; S = null; rows.clear(); rev = 0; first = true; ideas = null; store.set("latch.alerts", null); store.set("latch.alerts.seen", null); seen = 0; $("al-k").textContent = "LatchScan alerts"; };
$("out").addEventListener("click", async () => { await noticesOff().catch(() => {}); forget(); signedOut(); });
let sure = 0;
$("leave").addEventListener("click", async () => {
  if (Date.now() - sure > 5000) { sure = Date.now(); $("leave").textContent = "Click again to delete"; setTimeout(() => ($("leave").textContent = "Delete my data"), 5000); return; }
  try { await noticesOff(); await api("leave", {}); forget(); info = await api("info").catch(() => info); signedOut(); toast("Deleted"); } catch (e) { toast(e.message, true); }
});

// ── start ──
info = await api("info").catch(() => null);
const r = info?.record;
$("rec").innerHTML = r ? `<div><b>${r.coins}</b><span>coins since ${new Date(r.since * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric" })}</span></div><div><b>${r.up}</b><span>were up a day later</span></div><div><b>${r.median > 0 ? "+" : r.median < 0 ? "−" : ""}${Math.abs(100 * r.median).toFixed(0)}%</b><span>the middle result</span></div>` : `<span>No coins on the record yet.</span>`;
if (r) document.querySelector(".rec").textContent = `Of the last ${r.coins}, ${r.up} ${r.up === 1 ? "was" : "were"} up a day later.`;
if (token) { try { await load(); } catch (e) { if (e.status === 401) { token = null; store.set("latch.alerts", null); } S = null; signedOut(e.status === 401 ? "" : e.message); } } else signedOut();
poll();
