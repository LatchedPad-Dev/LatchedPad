// The Latch wallet (PLAN-WALLET.md). Phase 1: what a Latch vault holds and what it is doing, from the chain (HYPE
// balance) and LatchScan (coins, vault state and events). Phase 2: trading from a v2 vault with a hot key kept in this
// browser, sent by a small gas account (js/hotwallet.js). Phase 3: everything else the 24 words sign (sends, exit, key
// changes, veto), by QR code with the offline vault signer v2 (pq/js/qrlink.mjs). It never asks for the 24 words.
import { renderSVG } from "uqr";
import { parseEther, parseUnits, formatUnits, parseAbi, keccak256, encodePacked, decodeEventLog } from "viem";
import * as Q from "../../../pq/js/qrlink.mjs";
import { KIND, payload as PL } from "../../../pq/js/signer-v2.mjs";
import * as H from "../hotwallet.js";
import * as L from "../walletlock.js";
import * as PV from "../privacy.js";
import { chrome, esc, toast } from "../ui.js";
import { pub, wallet, fmtNum, short, ago, getAddress, send, ERC20_ABI, policyV2, policyWords, zeroAddress } from "../chain.js";
import { VAULT2_FACTORY_ABI } from "../v6-abi.js";
import { explorer, SCAN_API, SIGNER, SIGNER2, CHAIN, MOVER, PQVAULT2, TEST, RPC, PRIVACY, PUBLIC_RPC, OWN_RPC_KEY, ownRpcOk } from "../config.js";
import { EVENT_T, EVENT_T2, until } from "../vaultevents.js";
import MANIFEST from "../../../pq/dist/manifest.json";  // the signers' hashes, as released

await chrome("wallet");
const $ = (id) => document.getElementById(id);
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a || "").trim());

async function api(path) {
  const r = await fetch(`${SCAN_API}${path}`);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || r.statusText); e.status = r.status; throw e; }
  return j;
}

// ── saved vaults: addresses only, in this browser ──
// with the lock on (walletlock.js) the list is kept encrypted under latch.wallet.vaults.enc
const KEY = "latch.wallet.vaults.v1", KEY_ENC = "latch.wallet.vaults.enc";
let VL = [];
const cleanList = (l) => [...new Set((Array.isArray(l) ? l : []).filter(isAddr).map((a) => getAddress(a.toLowerCase())))];
async function loadVaults() {
  try {
    if (L.lockOn()) { const box = localStorage.getItem(KEY_ENC); VL = box ? cleanList(await L.open(JSON.parse(box))) : []; }
    else VL = cleanList(JSON.parse(localStorage.getItem(KEY) || "[]"));
  } catch { VL = []; }
}
async function writeVaults() {
  if (L.lockOn()) { localStorage.setItem(KEY_ENC, JSON.stringify(await L.seal(VL))); localStorage.removeItem(KEY); }
  else { localStorage.setItem(KEY, JSON.stringify(VL)); localStorage.removeItem(KEY_ENC); }
}
const saved = () => VL;
const save = (list) => { VL = cleanList(list); writeVaults().catch((e) => toast(e.message || String(e), true)); };
let current = null;

function paintList() {
  const list = saved();
  $("wl-none").hidden = list.length > 0;
  $("wl-list").innerHTML = list.length
    ? list.map((a) => `<li><span><a href="?v=${a}" data-v="${a}"${a === current ? ' aria-current="true" style="font-weight:600"' : ""}>${esc(short(a))}</a></span><span><button type="button" class="btn ghost" data-del="${a}" style="padding:2px 10px;font-size:12px">Remove</button></span></li>`).join("")
    : "";
  $("wl-list").hidden = !list.length;
}
$("wl-list").addEventListener("click", (e) => {
  const v = e.target.closest("[data-v]"), d = e.target.closest("[data-del]");
  if (v) { e.preventDefault(); open(v.dataset.v); }
  if (d) { save(saved().filter((a) => a !== d.dataset.del)); if (current === d.dataset.del) { current = null; $("wv").hidden = true; history.replaceState(null, "", "wallet.html"); } paintList(); }
});

async function add(a) {
  a = String(a || "").trim();
  if (!isAddr(a)) return toast("That isn't an address.", true);
  a = getAddress(a.toLowerCase());
  try { await api(`/vault/${a}`); }
  catch (e) { if (e.status === 404 && (await H.readVault(a).catch(() => ({}))).v2) { save([...saved(), a]); $("wl-addr").value = ""; return open(a); }
    return toast(e.status === 404 ? "No Latch vault at that address. Vaults show here once the Latch vault factory has made them." : `Couldn't reach LatchScan: ${e.message}`, true); }
  save([...saved(), a]); $("wl-addr").value = ""; open(a);
}
$("wl-add").addEventListener("click", () => add($("wl-addr").value));
$("wl-addr").addEventListener("keydown", (e) => { if (e.key === "Enter") add($("wl-addr").value); });

// GUARDED vaults name their owner wallet, so a connected wallet can find the vaults it guards
$("wl-mine").addEventListener("click", async () => {
  try {
    if (!wallet.account) await wallet.connect();
    const me = wallet.account.toLowerCase();
    const mine = (await api("/vaults")).filter((v) => v.owner && v.owner.toLowerCase() === me).map((v) => getAddress(v.vault));
    if (!mine.length) return toast("No vault names this wallet as its owner. LOCKED vaults have no owner wallet: add those by address.");
    save([...saved(), ...mine]); open(mine[0]); toast(`Found ${mine.length} vault${mine.length > 1 ? "s" : ""}.`);
  } catch (e) { toast(e.message || String(e), true); }
});

// ── one vault ──
async function open(addr) {
  current = addr; paintList();
  history.replaceState(null, "", `wallet.html?v=${addr}`);
  $("wv").hidden = false;
  $("wv-title").textContent = `Vault ${short(addr)}`;
  $("wv-addr").innerHTML = `<a href="scan?v=${esc(addr)}">${esc(addr)}</a> <a class="muted" href="${explorer("address", addr)}" target="_blank" rel="noopener noreferrer" title="Opens Kinetiq's explorer, which then sees your IP and this address">explorer ↗</a>`;
  $("wv-raddr").textContent = addr;
  $("wv-qr").innerHTML = renderSVG(addr, { border: 1, whiteColor: "#f4ecde", blackColor: "#1d1813" });
  $("wv-scan").href = `scan?v=${addr}`;
  $("wv-copy").onclick = () => navigator.clipboard.writeText(addr).then(() => toast("Address copied"));
  $("wv-save").hidden = saved().includes(addr);
  $("wv-save").onclick = () => { save([...saved(), addr]); $("wv-save").hidden = true; paintList(); toast("Saved to your vaults"); };
  const feed = new URL(`${SCAN_API}/vault/${addr.toLowerCase()}/feed.xml`, location.href).href;
  $("wv-feed").value = feed;
  $("wv-fcopy").onclick = () => navigator.clipboard.writeText(feed).then(() => toast("Feed address copied"));
  for (const id of ["wv-hype", "wv-val", "wv-leaves", "wv-hot"]) $(id).textContent = "—";
  $("wv-hold").innerHTML = `<tr><td colspan="3" class="empty">Reading…</td></tr>`;

  const [v, hold, hype] = await Promise.all([
    api(`/vault/${addr}`).catch((e) => ({ error: e })),
    api(`/wallet/${addr}`).catch(() => ({ holdings: [] })),
    pub.getBalance({ address: addr }).catch(() => null),
  ]);
  if (current !== addr) return;
  $("wt").hidden = $("wg").hidden = $("wc").hidden = true;
  stopCold();
  if (v.error) {
    // a vault made a moment ago may not be in LatchScan yet: the chain still says what it is, and trading works
    const c = v.error.status === 404 ? await H.readVault(addr).catch(() => ({})) : {};
    if (current !== addr) return;
    if (!c.v2) { $("wv-sum").textContent = `Couldn't read this vault from LatchScan: ${v.error.message}`; return; }
    $("wv-sum").textContent = `Vault v2${c.committed ? ", COMMITTED" : ""}. LatchScan hasn't indexed it yet, so holdings and activity show here once it has.`;
    $("wv-hype").textContent = fmtNum(Number(c.hype) / 1e18, 4);
    $("wv-hot").textContent = c.committed ? "none (COMMITTED)" : c.hot ? `${fmtNum(Number(c.hot.dailyHype) / 1e18, 4)} HYPE a day` : "not set";
    $("wv-hold").innerHTML = `<tr><td>HYPE</td><td class="r">${fmtNum(Number(c.hype) / 1e18, 6)}</td><td class="r">${fmtNum(Number(c.hype) / 1e18, 4)} HYPE</td></tr>`;
    $("wv-pend").innerHTML = `<tr><td colspan="4" class="empty">—</td></tr>`;
    $("wv-ev").innerHTML = `<tr><td colspan="2" class="empty">—</td></tr>`;
    paintSigners(true);
    openCold(addr, [], c.committed, c.hype, []);
    if (!c.committed) openTrade(addr, []);
    return;
  }
  const v2 = v.version === 2, ET = v2 ? EVENT_T2 : EVENT_T;

  // what kind of vault this is, in a sentence
  const who = v.mode === "LOCKED"
    ? "Only your 24 words can move funds out. Each move is signed with a one-time hash-based key."
    : v.ownerActive
      ? `Your 24 words can move funds at once. The owner wallet ${short(v.owner)} can also ask to, and each of its requests waits ${v.delayHours} hours, in which the 24 words can veto it.`
      : "The owner wallet is locked out, so only your 24 words can move funds now.";
  $("wv-sum").textContent = `${v2 ? "Vault v2" : "Vault v1"}, ${v.mode}${v.committed ? ", COMMITTED (every withdrawal and trade waits 30 days)" : ""}. ${who}`;

  // anything that needs the owner's attention now
  const warn = [];
  if (v.frozen) warn.push("<b>Frozen by a watcher.</b> Every queued request was cancelled and the owner wallet and hot key are stopped. Only the 24 words can act, and they can unfreeze the vault.");
  if (v.pending.length) warn.push(`<b>${v.pending.length} request${v.pending.length > 1 ? "s" : ""} waiting to run.</b> If you did not ask for ${v.pending.length > 1 ? "them" : "it"}, veto with your 24 words or freeze the vault before ${v.pending.length > 1 ? "they run" : "it runs"}.`);
  if (v.rotated) warn.push("Its signing key has changed since it was made. If you did not change it, act now.");
  if (v.leavesLeft < 64) warn.push(`Only ${v.leavesLeft} signatures left. Move to a new key or vault soon: the last ones are kept for an exit and a veto.`);
  $("wv-alert").hidden = !warn.length;
  $("wv-alert").innerHTML = warn.map((w) => `<p style="margin:0 0 8px">${w}</p>`).join("");

  // balances
  const coins = hold.holdings || [];
  const hypeN = hype === null ? null : Number(hype) / 1e18;
  const coinHype = coins.reduce((s, h) => s + (h.valueHype || 0), 0), coinUsd = coins.reduce((s, h) => s + (h.valueUsd || 0), 0);
  $("wv-hype").textContent = hypeN === null ? "—" : fmtNum(hypeN, 4);
  $("wv-val").textContent = coins.length ? `${fmtNum(coinHype, 4)} HYPE` : "none";
  $("wv-leaves").textContent = `${v.leavesLeft} of ${v.leavesTotal || 1024}`;
  $("wv-hot").textContent = !v2 ? "v2 only" : v.committed ? "none (COMMITTED)" : v.hot ? `${fmtNum(Number(v.hot.dailyHype) / 1e18, 4)} HYPE a day` : "not set";
  const rows = [];
  if (hypeN !== null) rows.push(`<tr><td>HYPE</td><td class="r">${fmtNum(hypeN, 6)}</td><td class="r">${fmtNum(hypeN, 4)} HYPE</td></tr>`);
  for (const h of coins) rows.push(`<tr><td><a href="scan?c=${h.token}">${esc(h.symbol)}</a> <span class="muted">${esc(h.name)}</span></td><td class="r">${fmtNum(h.balance, 4)}</td><td class="r">${fmtNum(h.valueHype, 6)} HYPE${h.valueUsd ? `<br><span class="muted">$${fmtNum(h.valueUsd, 2)}</span>` : ""}</td></tr>`);
  $("wv-hold").innerHTML = rows.join("") || `<tr><td colspan="3" class="empty">Nothing yet.</td></tr>`;
  if (coinUsd && coins.length > 1) $("wv-hold").innerHTML += `<tr><td class="muted">Latch coins in all</td><td></td><td class="r">$${fmtNum(coinUsd, 2)}</td></tr>`;

  // queued requests and history
  $("wv-pend").innerHTML = v.pending.map((p) => `<tr><td>${p.id}</td><td>${esc(p.kind)}${p.action ? `<br><span class="muted">${esc(p.action)}</span>` : ""}</td><td class="r">${until(p.readyAt)}</td><td class="r"><a href="${explorer("tx", p.tx)}" target="_blank" rel="noopener noreferrer">tx</a>${v2 && /24 words/.test(p.by || "") && p.readyAt * 1000 <= Date.now() ? `<br><button type="button" class="btn ghost" data-run="${p.id}" style="margin-top:6px">Run</button>` : ""}</td></tr>`).join("") || `<tr><td colspan="4" class="empty">None.</td></tr>`;
  const evs = v.events.slice().reverse().filter((e) => e.name !== "LeafUsed").slice(0, 15);
  $("wv-ev").innerHTML = evs.map((e) => `<tr><td>${esc((ET[e.name] || (() => e.name))(e.args))}</td><td class="r"><a href="${explorer("tx", e.tx)}" target="_blank" rel="noopener noreferrer">${ago(e.ts)}</a></td></tr>`).join("") || `<tr><td colspan="2" class="empty">Nothing yet. The vault was made ${ago(v.deployed.ts)}.</td></tr>`;

  paintSigners(v2);
  if (v2) openCold(addr, coins, v.committed, hype, v.pending);
  if (v2 && !v.committed) openTrade(addr, coins);
}

// the signers for this vault's version
function paintSigners(v2) {
  const sign = v2
    ? [["Vault signer v2", SIGNER2.file, SIGNER2.sha256, "Offline, from your 24 words. Every action."], ["Hot signer", MANIFEST.hotSigner.file || "latch-hot-signer.html", MANIFEST.hotSigner.sha256, "In this browser. Trades only, within the vault's daily limit."]]
    : [["Vault signer", SIGNER.file, SIGNER.sha256, "Offline, from your 24 words. Every action."]];
  $("wv-sign").innerHTML = sign.map(([t, f, h, d]) => `<div style="border-top:1px solid currentColor;padding:10px 0"><a class="btn ghost" href="${esc(f)}" download>${esc(t)}</a><p class="sub" style="margin:8px 0 0">${esc(d)}</p>${h ? `<p style="margin:6px 0 0;font-family:'IBM Plex Mono',monospace;font-size:11px;word-break:break-all">SHA-256 ${esc(h)}</p>` : ""}</div>`).join("");
}

// ── trading with the hot key (phase 2) ──
const T = { vault: null, st: null, rec: null, side: "buy", busy: false };
const tick = () => new Promise((r) => setTimeout(r, 30));
const wei = (w) => fmtNum(Number(w) / 1e18, 6);
const hhmm = (s) => new Date(s * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const wantCoin = new URLSearchParams(location.search).get("coin");

async function openTrade(addr, held) {
  T.vault = addr;
  $("wt").hidden = $("wg").hidden = false;
  paintGas();
  // coins the vault can trade: Latch's v5 and v6 curves, and whatever it holds
  const list = await api("/coins").catch(() => []);
  if (T.vault !== addr) return;
  const opts = new Map();
  for (const c of list) if (c.kind === "v5" || c.kind === "v6") opts.set(c.address.toLowerCase(), c.symbol);
  for (const h of held) opts.set(h.token.toLowerCase(), h.symbol);
  if (isAddr(wantCoin) && !opts.has(wantCoin.toLowerCase())) opts.set(wantCoin.toLowerCase(), short(wantCoin));
  $("wt-coin").innerHTML = [...opts].map(([a, sym]) => `<option value="${esc(a)}">${esc(sym)}</option>`).join("") + `<option value="other">Another coin…</option>`;
  if (isAddr(wantCoin)) $("wt-coin").value = wantCoin.toLowerCase();
  $("wt-other-f").hidden = $("wt-coin").value !== "other";
  await refreshTrade();
}

async function refreshTrade() {
  const addr = T.vault;
  let rec = await H.hotRecord(addr);
  if (rec) { $("wt-sum").textContent = "Opening this browser's hot key…"; await tick(); }
  let st;
  try { st = await H.readVault(addr, rec); } catch (e) { $("wt-sum").textContent = `Couldn't read the vault: ${e.shortMessage || e.message}`; return; }
  if (T.vault !== addr) return;
  if (rec && rec.fresh && st.next != null) rec = await H.syncJournal(addr, st.next);
  T.st = st; T.rec = rec;
  const limits = st.hot ? `The vault lets its hot key spend ${wei(st.hot.dailyHype)} HYPE a day (${wei(st.spentToday)} used today) and sell up to ${st.hot.sellBps / 100}% of each coin it holds a day. What it buys and sells stays in the vault.` : "The vault has no hot key yet.";
  $("wt-setup").hidden = $("wt-form").hidden = $("wt-pk").hidden = $("wt-key").hidden = true;
  if (st.frozen) { $("wt-sum").textContent = "The vault is frozen, so the hot key is stopped. Only the 24 words can act, and they can unfreeze it."; return; }
  $("wt-sum").textContent = limits;
  if (rec) {
    const pk = H.publicValues(rec);
    const text = `algorithm ${pk.alg}\nI    ${pk.I}\nroot ${pk.root}`;
    $("wt-pkv").textContent = $("wt-keyv").textContent = text;
    $("wt-pkcopy").onclick = () => navigator.clipboard.writeText(text).then(() => toast("Copied"));
    $("wt-key").hidden = false;
  }
  if (!rec) {
    $("wt-setup").hidden = false; $("wt-make").hidden = false;
    $("wt-setup-t").textContent = st.hot
      ? "The vault's hot key was made somewhere else. To trade from this browser, make a key here and set it on the vault; that replaces the other one."
      : "To trade from here, make a hot key in this browser, then set it on the vault with the vault signer.";
  } else if (!st.mine) {
    $("wt-setup").hidden = false; $("wt-make").hidden = true; $("wt-pk").hidden = false;
    $("wt-setup-t").textContent = "This browser's hot key isn't set on the vault yet.";
  } else $("wt-form").hidden = false;
  await paintFlight();
  quote();
}

async function paintFlight() {
  const f = T.rec && T.st ? await H.inFlight(T.vault, T.st) : null;
  const box = $("wt-flight");
  box.hidden = !f;
  $("wt-go").dataset.block = f ? "1" : "";
  if (!f) return;
  const what = f.text ? `“${esc(f.text)}”` : "";
  if (!f.expired) {
    box.innerHTML = `<p style="margin:0 0 8px">Signature ${f.index} ${what} is waiting to run, valid until ${hhmm(f.deadline)}. If it didn't go through, send it again: the same signature, so nothing extra is signed.</p><button type="button" class="btn" id="wf-send">Send it again</button>`;
    $("wf-send").onclick = () => act("Sending…", () => H.sendFromGas(T.vault, f.data), "Sent.");
  } else if (T.st.mine) {
    box.innerHTML = `<p style="margin:0 0 8px">Signature ${f.index} ${what} expired without running. Clear it before the next trade: it moves nothing, and the gas account pays.</p><button type="button" class="btn" id="wf-burn">Clear it</button>`;
    $("wf-burn").onclick = () => act("Clearing…", () => H.burn(T.vault), "Cleared.");
  } else if (f.abandonable) {
    box.innerHTML = `<p style="margin:0 0 8px">Signature ${f.index} expired, and the vault's hot key is no longer this one, so it can never run. Drop it from this browser.</p><button type="button" class="btn" id="wf-drop">Drop it</button>`;
    $("wf-drop").onclick = () => act("Dropping…", () => H.drop(T.vault, T.st), "Dropped.");
  } else box.innerHTML = `<p style="margin:0">Signature ${f.index} expired. It can be dropped from ${hhmm(f.deadline + 600)}.</p>`;
}

async function act(busy, fn, done) {
  if (T.busy) return;
  T.busy = true; $("wt-msg").textContent = busy;
  try { await fn(); $("wt-msg").textContent = done; toast(done); }
  catch (e) { $("wt-msg").textContent = e.message || String(e); toast(e.message || String(e), true); }
  finally { T.busy = false; await refreshTrade(); paintGas(); }
}

$("wt-make").onclick = async () => {
  $("wt-sum").textContent = "Making the hot key: about a million hashes, a few seconds…"; await tick();
  try { await H.makeHot(T.vault); } catch (e) { toast(e.message, true); }
  refreshTrade();
};
$("wt-replace").onclick = async () => {
  if (!$("wt-sure").checked) return toast("Tick the box first.", true);
  $("wt-sure").checked = false;
  $("wt-sum").textContent = "Making a new hot key…"; await tick();
  await H.makeHot(T.vault, true);
  refreshTrade();
};
for (const b of document.querySelectorAll("#wt .tabs2 button")) b.onclick = () => {
  T.side = b.dataset.side;
  for (const x of document.querySelectorAll("#wt .tabs2 button")) x.setAttribute("aria-selected", String(x === b));
  $("wt-go").textContent = T.side === "buy" ? "Buy" : "Sell";
  $("wt-amt").value = "";
  quote();
};
$("wt-coin").onchange = () => { $("wt-other-f").hidden = $("wt-coin").value !== "other"; quote(); };
let qTimer = 0, qSeq = 0;
for (const id of ["wt-amt", "wt-other", "wt-slip"]) $(id).addEventListener("input", () => { clearTimeout(qTimer); qTimer = setTimeout(quote, 350); });
const coinAddr = () => ($("wt-coin").value === "other" ? $("wt-other").value.trim() : $("wt-coin").value);

// the quote is the plan: the same checks run again just before signing
async function quote() {
  const seq = ++qSeq, go = $("wt-go");
  go.disabled = true; $("wt-quote").textContent = ""; $("wt-have").textContent = "";
  if ($("wt-form").hidden || !T.st?.mine || !isAddr(coinAddr())) return;
  try {
    const c = await H.tradeable(coinAddr());
    const b = await H.balances(T.vault, c);
    if (seq !== qSeq) return;
    $("wt-amt-l").textContent = T.side === "buy" ? `${c.quoteSymbol} to spend` : `${c.symbol} to sell`;
    $("wt-have").textContent = T.side === "buy"
      ? `The vault holds ${wei(b.quote)} ${c.quoteSymbol}.${c.quote ? "" : ` The hot key may spend ${wei(T.st.hot.dailyHype - T.st.spentToday)} more today.`}`
      : `The vault holds ${wei(b.coin)} ${c.symbol}.`;
    const raw = $("wt-amt").value.trim();
    if (!raw) return;
    let amt;
    try { amt = parseEther(raw); } catch { throw new Error("Enter a number."); }
    const t = await H.plan(T.vault, T.st, c, T.side, amt, Number($("wt-slip").value));
    if (seq !== qSeq) return;
    $("wt-quote").textContent = t.text + ".";
    go.disabled = !!go.dataset.block;
  } catch (e) { if (seq === qSeq) $("wt-quote").textContent = e.message || String(e); }
}

$("wt-go").onclick = () => act("Checking…", async () => {
  const c = await H.tradeable(coinAddr());
  const st = await H.readVault(T.vault, T.rec);
  const t = await H.plan(T.vault, st, c, T.side, parseEther($("wt-amt").value.trim()), Number($("wt-slip").value));
  $("wt-msg").textContent = "Signing with the hot key…"; await tick();
  const s = await H.signTrade(T.vault, t);
  $("wt-msg").textContent = `Signature ${s.index} made. Sending from the gas account…`;
  try { await H.sendFromGas(T.vault, s.data); }
  catch (e) { throw new Error(`Signed (signature ${s.index}) but not sent: ${e.message} It stays valid until ${hhmm(s.deadline)}; send it again from the box above.`); }
  $("wt-amt").value = "";
  if (s.warn) toast(s.warn);
  open(T.vault);  // balances and activity
}, "Done. The trade ran and what it bought or sold is in the vault.");

// ── gas account ──
async function paintGas() {
  pub.getGasPrice().then((g) => { $("wg-cost").textContent = fmtNum(Number(g * 400000n) / 1e18, 5); }).catch(() => {});  // a hot trade is about 383k gas
  if (!current) return;
  const a = await H.gasAccount(current);
  $("wg-none").hidden = !!a; $("wg-have").hidden = !a;
  if (!a) return;
  $("wg-addr").textContent = a.address;
  $("wg-qr").innerHTML = renderSVG(a.address, { border: 1, whiteColor: "#f4ecde", blackColor: "#1d1813" });
  $("wg-bal").textContent = await pub.getBalance({ address: a.address }).then((b) => fmtNum(Number(b) / 1e18, 6)).catch(() => "—");
}
$("wg-make").onclick = async () => { if (!current) return; await H.gasAccount(current, true); paintGas(); toast("Gas account made for this vault. Send it a little HYPE."); };
$("wg-top").onclick = async () => {
  if (!current) return;
  const a = await H.gasAccount(current).catch(() => null);
  if (!a) return;
  $("wc-act").value = "hype";
  await paintAct();
  $("wc-to").value = a.address;
  if (!$("wc-amt").value) $("wc-amt").value = "0.05";
  $("wc").scrollIntoView({ behavior: "smooth", block: "start" });
  $("wc-amt").focus();
  toast("The send is filled in below. Check the amount, then make the request for your 24 words.");
};
$("wg-out").onclick = async () => {
  const to = $("wg-to").value.trim();
  if (!isAddr(to)) return toast("That isn't an address.", true);
  try { const r = await H.withdrawGas(current, to); toast(`Sent ${fmtNum(Number(r.sent) / 1e18, 6)} HYPE.`); } catch (e) { toast(e.message || String(e), true); }
  paintGas();
};

// ── the lock and "forget this browser" (PLAN-PRIVACY P1) ──
const wkMsg = (t, bad = false) => { $("wk-msg").textContent = t; $("wk-msg").style.color = bad ? "#b4442c" : ""; };
function paintLock() {
  paintPrivate();
  const on = L.lockOn();
  $("wk-none").hidden = on; $("wk-on").hidden = !on;
  if (on) $("wk-state").textContent = `Locked with your passphrase, and open now. The page locks itself after ${L.idleMinutes()} minute${L.idleMinutes() === 1 ? "" : "s"} without input.`;
}
$("wk-set").onclick = async () => {
  const a = $("wk-new").value, b = $("wk-new2").value, m = Number($("wk-idle").value);
  if (a !== b) return wkMsg("The two passphrases differ.", true);
  if (!(m >= 1 && m <= 240)) return wkMsg("Lock after 1 to 240 minutes.", true);
  try { wkMsg("Encrypting…"); await H.relock(a, m, { after: writeVaults }); $("wk-new").value = $("wk-new2").value = ""; paintLock(); wkMsg("Locked. Everything the wallet keeps in this browser is now encrypted with your passphrase."); }
  catch (e) { wkMsg(e.message || String(e), true); }
};
$("wk-now").onclick = () => L.lockNow();
async function checkCurrent() { const c = $("wk-cur").value; if (!c) throw new Error("Enter the current passphrase."); await L.unlock(c); $("wk-cur").value = ""; }
$("wk-change").onclick = async () => {
  const a = $("wk-chg").value, b = $("wk-chg2").value;
  if (a !== b) return wkMsg("The two new passphrases differ.", true);
  try { await checkCurrent(); wkMsg("Encrypting…"); await H.relock(a, L.idleMinutes(), { after: writeVaults }); $("wk-chg").value = $("wk-chg2").value = ""; paintLock(); wkMsg("Changed. Other tabs of the wallet have locked themselves."); }
  catch (e) { wkMsg(e.message || String(e), true); }
};
$("wk-remove").onclick = async () => {
  try { await checkCurrent(); await H.relock(null, 0, { after: writeVaults }); paintLock(); wkMsg("The lock is off: the wallet's data in this browser is no longer encrypted."); }
  catch (e) { wkMsg(e.message || String(e), true); }
};
for (const b of document.querySelectorAll("[data-forget]")) b.onclick = async () => {
  const f = $("wk-forgetf");
  b.insertAdjacentElement("afterend", f); f.hidden = false; $("wk-fword").value = "";
  let t = "This deletes the wallet's data in this browser for good.";
  if (!L.lockOn() || L.unlocked()) {
    try {
      const g = await H.gasAccounts();
      const full = (await Promise.all(g.map(async (x) => ({ ...x, bal: await pub.getBalance({ address: x.address }) })))).filter((x) => x.bal > 0n);
      if (full.length) t += ` ${full.length === 1 ? "A gas account still holds" : `${full.length} gas accounts still hold`} HYPE: ${full.map((x) => `${x.address} (${fmtNum(Number(x.bal) / 1e18, 6)} HYPE)`).join(", ")}. Send it out from each vault's gas panel first, or it is lost.`;
      else t += " No gas account here holds any HYPE.";
    } catch { t += " The page couldn't check the gas accounts' balances: anything left in them is lost."; }
  } else t += " The wallet is locked, so the page can't see whether its gas accounts still hold HYPE: anything left in them is lost.";
  $("wk-ft").textContent = t;
};
$("wk-fgo").onclick = async () => {
  if ($("wk-fword").value.trim() !== "FORGET") { $("wk-ft").textContent = "Type FORGET, in capitals, to confirm."; return; }
  try { await H.forgetAll(); } catch (e) { $("wk-ft").textContent = `Couldn't delete the wallet's database: ${e.message || e}. Close the wallet's other tabs and try again.`; return; }
  for (const k of Object.keys(localStorage)) if (k.startsWith("latch.wallet")) localStorage.removeItem(k);
  location.replace("wallet.html");
};
// a locked wallet asks for the passphrase before anything is read
if (L.lockOn() && !L.unlocked()) {
  $("wl-panel").hidden = $("wp").hidden = true; $("wk-gate").hidden = false;
  await new Promise((res) => {
    const go = async () => {
      $("wk-gmsg").textContent = "Opening…"; $("wk-gmsg").style.color = "";
      try { await L.unlock($("wk-pass").value); $("wk-pass").value = ""; res(); }
      catch (e) { $("wk-gmsg").textContent = e.message; $("wk-gmsg").style.color = "#b4442c"; }
    };
    $("wk-open").onclick = go;
    $("wk-pass").addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
    $("wk-pass").focus();
  });
  $("wk-gate").hidden = true; $("wl-panel").hidden = $("wp").hidden = false;
}
await loadVaults();
paintLock();
paintList();
const q = new URLSearchParams(location.search).get("v");
if (isAddr(q)) open(getAddress(q.toLowerCase()));  // a shared link opens the vault without saving it
else if (saved().length) open(saved()[0]);

// ── signing with the 24 words by QR code (phase 3) ──
const C = { vault: null, coins: [], hype: null, committed: false, pending: [], req: null, got: null, show: null, cam: null, busy: false, col: Q.collector() };
const ERC20 = parseAbi(["function decimals() view returns (uint8)", "function symbol() view returns (string)"]);
const ACT_TEXT = {
  hype: "Sends HYPE from the vault.",
  coin: "Sends a coin from the vault.",
  exit: "Sends all of the vault's free HYPE, and the coins and locks listed, to one address. Use it to move to a new vault or out of Latch.",
  sethot: "Puts this browser's hot key on the vault, with the daily limits below. It replaces any hot key the vault had.",
  clearhot: "Takes the hot key off the vault. Trading stops until a hot key is set again.",
  veto: "Cancels every request waiting to run and moves the vault to LOCKED. Use it if a request you did not make is queued.",
  unfreeze: "Lifts a watcher's freeze so the hot key (and a GUARDED vault's owner wallet) can act again.",
  rotate: "Moves the vault to another key from your 24 words, for example when this key runs low on signatures or you fear it was seen.",
};
const FIELDS = { hype: ["to", "amt"], coin: ["to", "coin", "amt"], exit: ["to", "exit"], sethot: ["hot"], clearhot: [], veto: [], unfreeze: [], rotate: ["rot"] };
const lines = (s) => String(s).split(/[\s,]+/).filter(Boolean);
const coldMsg = (t, bad = false) => { $("wc-msg").textContent = t; $("wc-msg").style.color = bad ? "#b4442c" : ""; };

function stopCold() {
  if (C.cam) C.cam(); C.cam = null;
  if (C.show) C.show.stop(); C.show = null;
  if ($("wc-video")) { $("wc-video").hidden = $("wc-stop").hidden = $("wc-prog").hidden = true; }
}
function openCold(addr, coins, committed, hype, pending) {
  stopCold();
  Object.assign(C, { vault: addr, coins, committed, hype, pending: pending || [], req: null, got: null });
  $("wc").hidden = $("wg").hidden = false;
  paintGas();
  $("wc-req").hidden = $("wc-got").hidden = $("wc-pastef").hidden = true;
  $("wc-back").hidden = false;
  coldMsg("");
  $("wc-coin").innerHTML = coins.map((h) => `<option value="${esc(h.token)}">${esc(h.symbol)}</option>`).join("") + `<option value="other">Another coin…</option>`;
  $("wc-coin-other-f").hidden = $("wc-coin").value !== "other";
  $("wc-tokens").value = coins.map((h) => h.token).join("\n");
  paintAct();
}
async function paintAct() {
  const act = $("wc-act").value, f = FIELDS[act];
  $("wc-f-to").hidden = !f.includes("to");
  $("wc-f-amt").hidden = !f.includes("amt");
  $("wc-f-coin").hidden = !f.includes("coin");
  $("wc-f-exit").hidden = !f.includes("exit");
  $("wc-f-hot").hidden = !f.includes("hot");
  $("wc-f-rot").hidden = !f.includes("rot");
  $("wc-amt-l").textContent = act === "hype" ? "HYPE to send" : "Coins to send";
  const held = act === "coin" ? C.coins.find((h) => h.token.toLowerCase() === $("wc-coin").value) : null;
  $("wc-have").textContent = act === "hype" && C.hype != null ? `The vault holds ${fmtNum(Number(C.hype) / 1e18, 6)} HYPE.` : held ? `The vault holds ${fmtNum(held.balance, 6)} ${held.symbol}.` : "";
  const wait = C.committed && !["clearhot", "veto", "unfreeze"].includes(act) ? " This vault is COMMITTED, so it waits 30 days after it is sent, and can be vetoed until then." : act === "rotate" ? "" : " It runs as soon as it is sent.";
  $("wc-what").textContent = ACT_TEXT[act] + wait;
  if (act === "sethot") {
    const rec = await H.hotRecord(C.vault);
    $("wc-hot-t").textContent = rec ? `This browser's hot key is ${H.publicValues(rec).I}.` : "This browser has no hot key for this vault yet. Make one in the Trade section, then come back.";
  }
}
$("wc-act").onchange = () => { paintAct(); };
$("wc-coin").onchange = () => { $("wc-coin-other-f").hidden = $("wc-coin").value !== "other"; paintAct(); };

async function makeReq() {
  const act = $("wc-act").value, vault = C.vault;
  let dest = null;
  const to = () => { const v = $("wc-to").value.trim(); if (!isAddr(v)) throw new Error("Enter the address to send to."); return (dest = getAddress(v)); };
  const amount = () => { const v = $("wc-amt").value.trim(); if (!/^\d*\.?\d+$/.test(v) || Number(v) <= 0) throw new Error("Enter an amount."); return v; };
  let kind, data = "0x", rotateTo = null, extra = {};
  if (act === "hype") { kind = KIND.SEND_HYPE; data = PL.sendHype(to(), parseEther(amount())); }
  else if (act === "coin") {
    const t = $("wc-coin").value === "other" ? $("wc-coin-other").value.trim() : $("wc-coin").value;
    if (!isAddr(t)) throw new Error("Enter the coin's address.");
    const token = getAddress(t);
    const [decimals, symbol] = await Promise.all([pub.readContract({ address: token, abi: ERC20, functionName: "decimals" }), pub.readContract({ address: token, abi: ERC20, functionName: "symbol" }).catch(() => "coins")]);
    kind = KIND.SEND_ERC20; data = PL.sendErc20(token, to(), parseUnits(amount(), decimals)); extra = { symbol, decimals };
  } else if (act === "exit") {
    let tokens;
    try { tokens = lines($("wc-tokens").value).map((a) => getAddress(a)); } catch { throw new Error("One of the coin addresses is not an address."); }
    const locks = lines($("wc-locks").value);
    if (locks.some((x) => !/^\d+$/.test(x))) throw new Error("Lock ids are whole numbers.");
    kind = KIND.EXIT; data = PL.exit(to(), tokens, locks);
  } else if (act === "sethot") {
    const rec = await H.hotRecord(vault);
    if (!rec) throw new Error("Make a hot key in the Trade section first, then come back.");
    const d = $("wc-daily").value.trim(), sh = Number($("wc-share").value);
    if (!/^\d*\.?\d+$/.test(d)) throw new Error("Enter the HYPE it may spend a day.");
    if (!(sh >= 0 && sh <= 100)) throw new Error("The share it may sell is a percentage from 0 to 100.");
    kind = KIND.SET_HOT; data = PL.setHot(H.publicValues(rec), parseEther(d), Math.round(sh * 100));
  } else if (act === "clearhot") kind = KIND.CLEAR_HOT;
  else if (act === "veto") kind = KIND.VETO;
  else if (act === "unfreeze") kind = KIND.UNFREEZE;
  else if (act === "rotate") {
    rotateTo = Number($("wc-rot").value);
    if (!(Number.isInteger(rotateTo) && rotateTo >= 0)) throw new Error("Enter a vault number on your 24 words.");
    kind = KIND.ROTATE; data = null;
  }
  const mined = await H.coldNext(vault);
  const msg = { t: "req", v: 1, chain: CHAIN.id, vault, kind, data: data || "0x", mined, hours: 1, ...(rotateTo != null ? { rotateTo } : {}) };
  stopCold();
  C.req = { kind, data, rotateTo, extra };
  C.got = null;
  C.show = Q.show($("wc-code"), msg, { size: 340 });
  $("wc-copy").onclick = () => navigator.clipboard.writeText(C.show.text).then(() => toast("Copied"));
  $("wc-req").hidden = $("wc-back").hidden = false;
  $("wc-got").hidden = true;
  // sending between your own vaults links them on chain (PLAN-PRIVACY P1)
  const link = dest && dest !== getAddress(vault) && saved().includes(dest) ? ` Note: ${dest} is one of your saved vaults, and this send links the two vaults on chain for anyone to see.` : "";
  coldMsg(`Asking the signer for: ${Q.describe(kind, data, { rotateTo, ...extra })} The signer shows the same in its own words; sign only if they match.${link}`);
}
$("wc-make").onclick = async () => { try { await makeReq(); } catch (e) { coldMsg(e.shortMessage || e.message, true); } };

function tookSig(m) {
  if (m.t === "req") throw new Error("That is a request, not a signature. Scan the code the signer shows after you press Sign.");
  if (Number(m.chain) !== CHAIN.id) throw new Error(`That signature is for chain ${m.chain}. This page is on chain ${CHAIN.id}.`);
  if (!isAddr(m.vault) || getAddress(m.vault) !== getAddress(C.vault)) throw new Error(`That signature is for vault ${m.vault}, not this one.`);
  const now = Date.now() / 1000;
  let words;
  if (m.t === "burn") {
    if (now <= m.deadline) throw new Error("That burn code is for a signature that hasn't expired yet.");
    words = "Burn the signer's expired signature. It moves nothing; once it runs, the signer can sign again.";
  } else {
    if (now > m.deadline) throw new Error("That signature has expired. Make a new code and sign again (the signer will ask you to burn the old one first).");
    if (C.req && (m.kind !== C.req.kind || (C.req.data && m.data.toLowerCase() !== C.req.data.toLowerCase()))) throw new Error("That signature is for a different action from the one this page asked for. Nothing was sent.");
    words = (C.req ? "" : "This page did not ask for this signature (the page may have been reloaded), so check what it does. ") + Q.describe(m.kind, m.data, { rotateTo: C.req?.rotateTo, ...(C.req?.extra || {}) });
    words += ` Signature ${m.index}, valid until ${new Date(m.deadline * 1000).toLocaleString()}.`;
  }
  C.got = m;
  $("wc-got-t").textContent = words;
  $("wc-got").hidden = false;
  $("wc-send").textContent = m.t === "burn" ? "Send the burn" : "Send it";
  coldMsg("");
}
const readBack = (text) => {
  let r; try { r = C.col.add(text); } catch (e) { coldMsg(e.message, true); return; }
  if (!r) return;
  $("wc-prog").hidden = false; $("wc-prog").textContent = `Read ${r.have} of ${r.n} parts.`;
  if (r.msg) { if (C.cam) C.cam(); C.cam = null; $("wc-video").hidden = $("wc-stop").hidden = true; try { tookSig(r.msg); } catch (e) { coldMsg(e.message, true); } }
};
$("wc-scan").onclick = async () => {
  if (C.cam) C.cam(); C.col.reset();
  try { $("wc-video").hidden = $("wc-stop").hidden = false; C.cam = await Q.scan($("wc-video"), readBack); }
  catch (e) { $("wc-video").hidden = $("wc-stop").hidden = true; C.cam = null; coldMsg((e.name === "NotAllowedError" ? "The camera was not allowed. " : e.name === "NotFoundError" ? "No camera found. " : "") + (e.message || String(e)) + " You can paste the signer's text instead.", true); }
};
$("wc-stop").onclick = () => { if (C.cam) C.cam(); C.cam = null; $("wc-video").hidden = $("wc-stop").hidden = $("wc-prog").hidden = true; };
$("wc-pastebtn").onclick = () => { $("wc-pastef").hidden = false; $("wc-text").focus(); };
$("wc-read").onclick = () => { try { tookSig(Q.readText($("wc-text").value)); $("wc-text").value = ""; } catch (e) { coldMsg(e.message, true); } };
$("wc-send").onclick = async () => {
  if (C.busy || !C.got) return;
  C.busy = true; $("wc-send").disabled = true; coldMsg("Sending from the gas account…");
  const vault = C.vault;
  try {
    const r = await H.sendCold(vault, C.got);
    const done = r.queued
      ? `Sent. The vault queued it as request ${r.queued.id}; it can run from ${new Date(r.queued.readyAt * 1000).toLocaleString()}. Run it from Waiting to run once the wait is over.`
      : C.got.t === "burn" ? "Burned. The signer can sign again once it reads the chain." : "Done. It ran.";
    stopCold(); C.req = C.got = null;
    $("wc-req").hidden = $("wc-got").hidden = true;
    coldMsg(done);
    setTimeout(() => { if (current === vault) open(vault).then(() => coldMsg(done)); }, 4000);
  } catch (e) { coldMsg(e.gasShort ? e.message : `Not sent: ${e.shortMessage || e.message}`, true); }
  finally { C.busy = false; $("wc-send").disabled = false; }
};
$("wv-pend").addEventListener("click", async (ev) => {
  const b = ev.target.closest("[data-run]");
  if (!b || C.busy) return;
  const p = C.pending.find((x) => String(x.id) === b.dataset.run);
  if (!p || KIND[p.kind] == null) return toast("Couldn't read that request.", true);
  C.busy = true; b.disabled = true; b.textContent = "Running…";
  try { await H.runQueued(C.vault, p.id, KIND[p.kind], p.payload); toast(`Request ${p.id} ran.`); setTimeout(() => open(C.vault), 4000); }
  catch (e) { toast(e.gasShort ? e.message : `Not run: ${e.shortMessage || e.message}`, true); b.disabled = false; b.textContent = "Run"; }
  finally { C.busy = false; }
});
$("wc-freeze").onclick = async () => {
  const code = $("wc-fcode").value.trim(), payee = $("wc-fpayee").value.trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(code)) return coldMsg("A freeze code is 0x and 64 hex characters.", true);
  if (!isAddr(payee)) return coldMsg("Enter the watcher address the code was made for.", true);
  if (C.busy) return;
  C.busy = true; coldMsg("Freezing…");
  try { await H.sendFreeze(C.vault, code, payee); coldMsg("Frozen. The owner wallet and hot key are stopped until your 24 words unfreeze the vault."); setTimeout(() => open(C.vault), 4000); }
  catch (e) { coldMsg(e.gasShort ? e.message : `Not frozen: ${e.shortMessage || e.message}`, true); }
  finally { C.busy = false; }
};

// ── moving in from an ordinary wallet (phase 4): LatchVaultMover makes the vault and moves HYPE and coins in ──
const POLICY_T = { type: "tuple", components: [{ name: "alg", type: "uint8" }, { name: "lmsI", type: "bytes16" }, { name: "lmsRoot", type: "bytes32" }, { name: "owner", type: "address" }, { name: "delay", type: "uint32" }, { name: "startLocked", type: "bool" }, { name: "lockOnCanary", type: "bool" }, { name: "committed", type: "bool" }, { name: "bounty", type: "uint128" }, { name: "freezeHashes", type: "bytes32[]" }] };
const MOVER_ABI = [
  { type: "function", name: "moveIn", stateMutability: "payable", inputs: [{ name: "P", ...POLICY_T }, { name: "tokens", type: "address[]" }, { name: "amounts", type: "uint256[]" }], outputs: [{ type: "address" }] },
  { type: "error", name: "LengthMismatch", inputs: [] }, { type: "error", name: "NotVault", inputs: [] }, { type: "error", name: "HypeRefused", inputs: [] },
  { type: "error", name: "SafeERC20FailedOperation", inputs: [{ type: "address" }] },
  { type: "event", name: "MovedIn", inputs: [{ name: "from", type: "address", indexed: true }, { name: "vault", type: "address", indexed: true }, { name: "made", type: "bool" }, { name: "hype", type: "uint256" }, { name: "tokens", type: "address[]" }, { name: "amounts", type: "uint256[]" }] },
];
const TRANSFER_ABI = parseAbi(["function transfer(address to, uint256 amount) returns (bool)"]);
const GAS_KEEP = parseEther("0.01");
const M = { P: null, vault: null, exists: false, known: false, cam: null, col: Q.collector(), coins: new Map(), busy: false };
const moveMsg = (t, bad = false) => { $("wm-msg").textContent = t; $("wm-msg").style.color = bad ? "#b4442c" : ""; };
const F = (functionName, args) => pub.readContract({ address: PQVAULT2.factory, abi: VAULT2_FACTORY_ABI, functionName, args });
// Move in shows only when the mover's code is the deployed one and it is wired to Latch's vault factory (review 29 L-4)
(async () => {
  if (!MOVER || !PQVAULT2) return;
  try {
    const code = await pub.getCode({ address: MOVER.address });
    if (!code || code === "0x") return;
    if (MOVER.codehash ? keccak256(code) !== MOVER.codehash : !TEST) return;
    const f = await pub.readContract({ address: MOVER.address, abi: parseAbi(["function factory() view returns (address)"]), functionName: "factory" });
    if (getAddress(f) !== getAddress(PQVAULT2.factory)) return;
    $("wm-sha").textContent = SIGNER2.sha256;
    $("wm").hidden = false;
  } catch {}
})();

async function tookVault(P, shown) {
  if (!(await F("valid", [P]))) throw new Error("The factory refuses this policy. Build the key again in the signer.");
  const addr = getAddress(await F("vaultAddress", [P]));
  if (shown && getAddress(shown) !== addr) throw new Error(`The factory gives ${addr} for this policy, and the signer showed ${shown}. Don't use either until they agree.`);
  M.P = P; M.vault = addr; M.exists = await F("isVault", [addr]); M.known = saved().includes(addr);
  const k = keccak256(encodePacked(["uint8", "bytes16", "bytes32"], [P.alg, P.lmsI, P.lmsRoot]));
  $("wm-vt").innerHTML = `Key <b>${esc(k.slice(0, 10))}…${esc(k.slice(-8))}</b>, vault <b>${esc(addr)}</b>.<br>${esc(policyWords(P))}<br>${M.exists ? "This vault exists already: the move adds to it." : "This vault doesn't exist yet: the move makes it."} Check that the signer shows the same key and address before you move anything.`;
  $("wm-vault").hidden = $("wm-from").hidden = false;
  paintWarn();
  moveMsg("");
}
// What a code from someone else would look like (review 29 L-1): a vault made before that isn't saved here, or a GUARDED
// vault whose owner wallet isn't the one connected. Either needs a tick before Move in.
function warnings() {
  const w = [];
  if (!M.P) return w;
  if (M.exists && !M.known) w.push("This vault was made before, and it isn't one of the vaults saved in this browser. Only continue if you made it with your own 24 words: anyone who sends you a vault code can be sending you their vault.");
  if (M.P.owner !== zeroAddress && (!wallet.account || getAddress(M.P.owner) !== wallet.account)) w.push(`This vault is GUARDED by the wallet ${M.P.owner}, which ${wallet.account ? "isn't the wallet connected here" : "can also move its funds"}. Only continue if that wallet is yours.`);
  return w;
}
function paintWarn() {
  const w = warnings();
  $("wm-warn").hidden = !w.length; $("wm-ok").checked = false;
  $("wm-wt").textContent = w.join(" ");
  $("wm-okt").textContent = "I made this vault with my own 24 words, and I've checked its key and address on the signer's screen.";
}
// Only the signer's vault code (it carries the chain the key was built for): a bare Policy box doesn't, and a key built for
// another chain can't sign for a mainnet vault (review 29 M-1)
async function readVaultCode(text) {
  const t = String(text).trim();
  if (!t.startsWith("LQ1:")) throw new Error("Paste the vault code from the signer (it starts LQ1:): in the signer, build the key, press Show this vault to the Latch wallet, then Copy as text.");
  return tookPolMsg(Q.readText(t));
}
async function tookPolMsg(m) {
  if (m.t !== "pol") throw new Error("That code isn't a vault. In the signer, build the key, then press Show this vault to the Latch wallet.");
  if (Number(m.chain) !== CHAIN.id) throw new Error(`That vault is for chain ${m.chain}. This page is on chain ${CHAIN.id}.`);
  if (!isAddr(m.vault) || !isAddr(m.factory)) throw new Error("That vault code is incomplete. Show it again from the signer.");
  if (getAddress(m.factory) !== getAddress(PQVAULT2.factory)) throw new Error(`The signer uses vault factory ${m.factory}, not Latch's (${PQVAULT2.factory}).`);
  const P = policyV2(JSON.stringify(m.policy));
  if (P.freezeHashes.length > 64 || P.freezeHashes.some((h) => !/^0x[0-9a-fA-F]{64}$/.test(h))) throw new Error("That vault code's watcher list isn't valid. Show it again from the signer.");
  return tookVault(P, m.vault);
}
$("wm-pastebtn").onclick = () => { $("wm-pastef").hidden = false; $("wm-text").focus(); };
$("wm-read").onclick = async () => { if (M.busy) return; try { await readVaultCode($("wm-text").value); $("wm-text").value = ""; } catch (e) { moveMsg(e.shortMessage || e.message, true); } };
const stopMoveCam = () => { if (M.cam) M.cam(); M.cam = null; $("wm-video").hidden = $("wm-stop").hidden = $("wm-prog").hidden = true; };
$("wm-stop").onclick = stopMoveCam;
$("wm-scan").onclick = async () => {
  if (M.busy) return;
  stopMoveCam(); M.col.reset();
  try {
    $("wm-video").hidden = $("wm-stop").hidden = false;
    M.cam = await Q.scan($("wm-video"), (text) => {
      let r; try { r = M.col.add(text); } catch (e) { moveMsg(e.message, true); return; }
      if (!r) return;
      $("wm-prog").hidden = false; $("wm-prog").textContent = `Read ${r.have} of ${r.n} parts.`;
      if (r.msg) { stopMoveCam(); if (M.busy) return; tookPolMsg(r.msg).catch((e) => moveMsg(e.shortMessage || e.message, true)); }
    });
  } catch (e) { stopMoveCam(); moveMsg((e.name === "NotAllowedError" ? "The camera was not allowed. " : e.name === "NotFoundError" ? "No camera found. " : "") + (e.message || String(e)) + " You can paste the signer's text instead.", true); }
};

// the ordinary wallet: its HYPE and coins
async function addCoin(token) {
  token = getAddress(token);
  if (M.coins.has(token.toLowerCase())) return;
  const r = (functionName, args = []) => pub.readContract({ address: token, abi: ERC20_ABI, functionName, args });
  const [symbol, decimals, bal] = await Promise.all([r("symbol").catch(() => "?"), r("decimals"), r("balanceOf", [wallet.account])]);
  M.coins.set(token.toLowerCase(), { token, symbol, decimals, bal });
}
function paintCoins() {
  const rows = [...M.coins.values()].map((c) => `<tr><td><label style="display:flex;gap:8px;align-items:center"><input type="checkbox" data-c="${c.token}" ${c.bal > 0n ? "" : "disabled"}> ${esc(c.symbol)}</label></td><td class="r">${fmtNum(Number(formatUnits(c.bal, c.decimals)), 6)}</td><td class="r"><input type="text" inputmode="decimal" data-amt="${c.token}" value="${c.bal > 0n ? formatUnits(c.bal, c.decimals) : "0"}" style="width:9em;text-align:right"></td></tr>`);
  $("wm-coins").innerHTML = rows.join("") || `<tr><td colspan="3" class="empty">No Latch coins in this wallet. Add any coin by its address below.</td></tr>`;
}
async function loadFrom() {
  const me = wallet.account;
  $("wm-acct").textContent = `From ${me}.`;
  const [hype, hold] = await Promise.all([pub.getBalance({ address: me }), api(`/wallet/${me}`).catch(() => ({ holdings: [] }))]);
  M.hype = hype;
  $("wm-hhave").textContent = `The wallet holds ${fmtNum(Number(hype) / 1e18, 6)} HYPE. Leave at least 0.01 for the gas of the approvals and the move.`;
  $("wm-hype").value = "";
  $("wm-hype").placeholder = hype > GAS_KEEP ? `up to ${fmtNum(Number(hype - GAS_KEEP) / 1e18, 6)}` : "0";
  M.coins.clear();
  for (const h of hold.holdings || []) { try { await addCoin(h.token); } catch {} }
  paintCoins();
  $("wm-what").hidden = false;
  $("wm-public").textContent = `This move is public: anyone can see on chain that ${me} sent it to the vault, and how much. Coins in the vault can't be traced to anything else you do unless you link them yourself.`;
  paintWarn();
}
$("wm-connect").onclick = async () => { if (M.busy) return; try { if (!wallet.account) await wallet.connect(); await loadFrom(); } catch (e) { moveMsg(e.shortMessage || e.message, true); } };
$("wm-add").onclick = async () => {
  const a = $("wm-other").value.trim();
  if (!isAddr(a)) return moveMsg("That isn't an address.", true);
  try { await addCoin(a); paintCoins(); $("wm-other").value = ""; moveMsg(""); } catch { moveMsg("That address isn't a coin on Elysium.", true); }
};

const lockMove = (on) => { M.busy = on; for (const id of ["wm-go", "wm-read", "wm-scan", "wm-pastebtn", "wm-connect", "wm-add"]) $(id).disabled = on; };
$("wm-go").onclick = async () => {
  if (M.busy || !M.P) return;
  // what was shown when Move in was pressed is what the move uses, whatever is read meanwhile (review 29 L-2)
  const P = M.P, vault = M.vault, me = wallet.account;
  if (!me) return moveMsg("Connect a wallet first.", true);
  if (warnings().length && !$("wm-ok").checked) return moveMsg("Read the warning above the wallet, and tick the box if this vault is yours.", true);
  lockMove(true);
  let hype, items = [], approved = [];
  try {
    // fresh balances (review 29 N-6)
    M.hype = await pub.getBalance({ address: me });
    const h = $("wm-hype").value.trim() || "0";
    if (!/^\d*\.?\d+$/.test(h)) throw new Error("Enter the HYPE to move as a number (0 for none).");
    hype = parseEther(h);
    if (hype + GAS_KEEP > M.hype) throw new Error(M.hype > GAS_KEEP ? `That leaves less than 0.01 HYPE for gas. Move at most ${fmtNum(Number(M.hype - GAS_KEEP) / 1e18, 6)} HYPE.` : "This wallet holds less than 0.01 HYPE: it needs that for gas. Leave the HYPE at 0, or add HYPE to the wallet.");
    for (const box of $("wm-coins").querySelectorAll("input[data-c]:checked")) {
      const c = M.coins.get(box.dataset.c.toLowerCase());
      const v = $("wm-coins").querySelector(`input[data-amt="${c.token}"]`).value.trim();
      if (!/^\d*\.?\d+$/.test(v)) throw new Error(`Enter an amount of ${c.symbol}.`);
      const amt = parseUnits(v, c.decimals);
      if (amt === 0n) continue;
      const bal = await pub.readContract({ address: c.token, abi: ERC20_ABI, functionName: "balanceOf", args: [me] });
      if (amt > bal) throw new Error(`The wallet holds only ${formatUnits(bal, c.decimals)} ${c.symbol}.`);
      items.push({ ...c, amt });
    }
    if (hype === 0n && !items.length) throw new Error("Choose some HYPE or tick a coin to move.");
  } catch (e) { lockMove(false); return moveMsg(e.message, true); }
  try {
    // each coin's rules first, before any approval
    for (const c of items) {
      moveMsg(`Checking ${c.symbol}'s rules…`);
      await pub.simulateContract({ account: me, address: c.token, abi: TRANSFER_ABI, functionName: "transfer", args: [vault, c.amt] })
        .catch((e) => { throw new Error(`${c.symbol} refuses to move to the vault (${e.shortMessage || e.message}). Untick it to move the rest.`); });
    }
    for (const c of items) {
      const have = await pub.readContract({ address: c.token, abi: ERC20_ABI, functionName: "allowance", args: [me, MOVER.address] });
      if (have < c.amt) {
        moveMsg(`Approve ${formatUnits(c.amt, c.decimals)} ${c.symbol} for the move, in your wallet…`);
        await send(c.token, ERC20_ABI, "approve", [MOVER.address, c.amt]);
        approved.push(c.symbol);
      }
    }
    if (wallet.account !== me) throw new Error("The connected wallet changed during the move. Connect the wallet you started with, then press Move in again.");
    moveMsg("Confirm the move in your wallet…");
    const rc = await send(MOVER.address, MOVER_ABI, "moveIn", [P, items.map((c) => c.token), items.map((c) => c.amt)], hype);
    // whether this transaction made the vault (someone may have made it in between)
    let made = false;
    for (const l of rc.logs) if (l.address.toLowerCase() === MOVER.address.toLowerCase()) { try { made = decodeEventLog({ abi: MOVER_ABI, data: l.data, topics: l.topics }).args.made; } catch {} }
    save([...saved(), vault]); paintList();
    if (M.vault === vault) { M.exists = true; M.known = true; }
    moveMsg(`Moved in. ${made ? "The vault was made, and " : ""}${fmtNum(Number(hype) / 1e18, 6)} HYPE${items.length ? ` and ${items.map((c) => c.symbol).join(", ")}` : ""} are in ${vault}. It's saved to your vaults.`);
    open(vault);
    loadFrom().catch(() => {});
  } catch (e) {
    // approvals given before a failed or rejected move stay; only this wallet can use them (review 29 N-4)
    moveMsg((e.shortMessage || e.message) + (approved.length ? ` The approval${approved.length > 1 ? "s" : ""} for ${approved.join(", ")} stay${approved.length > 1 ? "" : "s"} with the mover; only this wallet can use ${approved.length > 1 ? "them" : "it"}, and you can set ${approved.length > 1 ? "them" : "it"} back to 0 in your wallet.` : ""), true);
  }
  finally { lockMove(false); }
};

// ── what is private (PLAN-PRIVACY P1): each line says what is hidden and from whom, as things stand today ──
function paintPrivate() {
  const lines = [PV.wallet()[0], PV.wallet()[1], PV.wallet()[2], PV.reads(), ...PV.site().slice(0, 3), PV.wallet()[3], ...PV.latcher(), ...PV.chain()];
  $("wp-list").innerHTML = lines.map((l) => `<li>${esc(l)}</li>`).join("");
  try { $("wp-rpc").value = localStorage.getItem(OWN_RPC_KEY) || ""; } catch {}
}
const wpMsg = (t, bad = false) => { $("wp-msg").textContent = t; $("wp-msg").style.color = bad ? "#b4442c" : ""; };
async function chainIdOf(url) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) });
  return Number((await r.json()).result);
}
$("wp-save").onclick = async () => {
  const u = $("wp-rpc").value.trim();
  if (!ownRpcOk(u)) return wpMsg("Use an https address, or http://localhost / http://127.0.0.1 for a node on this computer.", true);
  try {
    const id = await chainIdOf(u);
    if (id !== CHAIN.id) return wpMsg(`That RPC is for chain ${id}, not Elysium (${CHAIN.id}).`, true);
  } catch (e) { return wpMsg(`That RPC didn't answer from this page (${e.message}). Check the address, and that it allows requests from latchedpad.com.`, true); }
  localStorage.setItem(OWN_RPC_KEY, u);
  wpMsg("Saved. Reloading to read from it…");
  setTimeout(() => location.reload(), 600);
};
$("wp-reset").onclick = () => { localStorage.removeItem(OWN_RPC_KEY); wpMsg("Back to the default. Reloading…"); setTimeout(() => location.reload(), 600); };
// an own RPC that has since moved to another chain is dropped, not trusted
if (RPC.kind === "own") chainIdOf(RPC.url).then((id) => { if (id !== CHAIN.id) { localStorage.removeItem(OWN_RPC_KEY); toast(`Your RPC now answers for chain ${id}, not Elysium: it was dropped. Reload to read from the default.`, true); } }).catch(() => toast("Your own RPC didn't answer. Change it or go back to the default under What is private.", true));
paintPrivate();
