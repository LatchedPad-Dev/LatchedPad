import { chrome, esc, toast } from "../ui.js";
import { live, padInfo, launch, explain, fmtNum, RULES, FLAGS, ruleLines, WHYPE, LATCH, pairable, pairSymbol, pairSupply, getAddress, wallet, pub, oldCoinInfo, formatUnits, latchV6, isVaultV2 } from "../chain.js";
import { explorer, SCAN_API, HUB_ADDR } from "../config.js";
import { checkDrop } from "../dropcheck.js";
import * as PQ from "../pqvault.js";
import { SIGNER } from "../config.js";
import { checks as pfChecks, report as pfReport, simSummary } from "../preflight.js";
import { encodeAbiParameters, keccak256, bytesToHex } from "viem";
import { newWords, keyFromWords } from "../pqprofile.js";
const enc = (types, vals) => encodeAbiParameters(types.map((type) => ({ type })), vals);

await chrome("launch");
let info = null;
let latch6 = null; // the new LATCH (the v6 pad's latchV6), once it has launched
const isVaultsOnly = () => !!info?.v6 && form.elements.holders?.value === "vaults";
const onV6 = () => !!info?.v6 && (isVaultsOnly() || form.elements.pair?.value === "latch6");
// v6 controls: the vaults-only note and the migration window (v6 lets the launcher pick 90 to 365 days)
function v6Ui() {
  if (!info?.v6) return;
  document.getElementById("v6-note").hidden = !isVaultsOnly();
  document.getElementById("mig-days-f").hidden = !onV6();
  const days = onV6() ? form.elements.migDays.value : "90";
  for (const id of ["mig-days-t", "mig-days-t2"]) document.getElementById(id).textContent = days;
}
const form = document.getElementById("form");
const $ = (n) => form.elements[n];
const E = 10n ** 18n;
const local = (h) => new Date(Date.now() + h * 3600e3 - new Date().getTimezoneOffset() * 60e3).toISOString().slice(0, 16);
const hours = (sel) => Array.from({ length: 24 }, (_, h) => `<option value="${h}" ${h === sel ? "selected" : ""}>${String(h).padStart(2, "0")}:00</option>`).join("");
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const PARAMS = {
  max: `<div class="row"><label class="field"><span>Max per transfer, % of supply</span><input type="number" name="maxPct" value="1" min="0.0001" step="any"></label></div>`,
  cap: `<div class="row"><label class="field"><span>Cap at launch, %</span><input type="number" name="capStart" value="1" min="0.0001" step="any"></label><label class="field"><span>Cap after ramp, %</span><input type="number" name="capEnd" value="3" min="0.0001" step="any"></label><label class="field"><span>Ramp</span><select name="ramp"><option value="0">No ramp</option><option value="3600">1 hour</option><option value="21600" selected>6 hours</option><option value="86400">24 hours</option><option value="604800">7 days</option></select></label></div>`,
  open: `<div class="row"><label class="field"><span>Opens at (your time, within 30 days)</span><input type="datetime-local" name="openAt" value="${local(1)}"></label></div>`,
  hours: `<div class="row"><label class="field"><span>From (UTC)</span><select name="hStart">${hours(13)}</select></label><label class="field"><span>Until (UTC)</span><select name="hEnd">${hours(21)}</select></label></div>`,
  days: `<div class="days">${DAYS.map((d, i) => `<label><input type="checkbox" name="day" value="${i}" ${i < 5 ? "checked" : ""}>${d}</label>`).join("")}</div>`,
  lock: `<div class="row"><label class="field"><span>Holders unlock at (your time, within 90 days)</span><input type="datetime-local" name="unlockAt" value="${local(24)}"></label></div>`,
  lots: `<div class="row"><label class="field"><span>Lot size, coins</span><input type="text" name="lot" value="1,000" inputmode="numeric"></label></div>`,
};
const BLURB = {
  max: "No single transfer can move more than this.", cap: "No wallet can hold more than this; it can rise over time.", open: "Nothing moves before the opening time.",
  hours: "Transfers settle only inside a daily UTC window.", days: "Transfers settle only on chosen days.", lock: "Holders can buy but not sell or send until unlock (90 days at most).", lots: "Every amount must be a whole multiple of the lot.",
};
// the v3 rule library (ids are fixed in LatchPadV3's library, in this order)
const addrList = (s) => s.split(/[\s,]+/).filter(Boolean);
const MODS = [
  { id: 0, key: "fomo", name: "FOMO-only buys", blurb: "Every buy above a minimum size restarts a countdown. If it runs out, buying pauses for a while, then reopens. Selling never stops.",
    params: `<div class="row"><label class="field"><span>Countdown, minutes</span><input type="number" name="fomoWin" value="10" min="1" max="1440"></label><label class="field"><span>Pause, minutes</span><input type="number" name="fomoPause" value="60" min="1" max="10080"></label><label class="field"><span>Smallest buy that restarts it, % of supply</span><input type="number" name="fomoMin" value="0.05" min="0" max="10" step="0.01"></label></div>`,
    enc: () => enc(["uint32", "uint32", "uint32"], [Math.round($("fomoWin").value * 60), Math.round($("fomoPause").value * 60), Math.round(Number($("fomoMin").value || 0) * 10000)]), say: () => `${$("fomoWin").value} min countdown · ${$("fomoPause").value} min pause · buys of ${$("fomoMin").value}%+ restart it` },
  { id: 1, key: "cool", name: "Sell cooldown", blurb: "After a buy, a wallet waits before it can sell or send.",
    params: `<div class="row"><label class="field"><span>Wait, minutes (up to a day)</span><input type="number" name="coolMins" value="5" min="1" max="1440"></label></div>`,
    enc: () => enc(["uint32"], [Math.max(30, Math.round($("coolMins").value * 60))]), say: () => `${$("coolMins").value} min after a buy` },
  { id: 2, key: "daily", name: "Daily sell cap", blurb: "A wallet can sell or send at most a share of its balance per day (at least 10%), and always 0.1% of the supply. Can't be combined with whole lots.",
    params: `<div class="row"><label class="field"><span>Per day, % of balance (10–100)</span><input type="number" name="dailyPct" value="10" min="10" max="100"></label></div>`,
    enc: () => enc(["uint16"], [Math.round($("dailyPct").value * 100)]), say: () => `${$("dailyPct").value}% a day` },
  { id: 3, key: "bundle", name: "Anti-bundle", blurb: "A wallet can buy at most once per window.",
    params: `<div class="row"><label class="field"><span>Window, seconds (up to an hour)</span><input type="number" name="bundleSecs" value="60" min="1" max="3600"></label></div>`,
    enc: () => enc(["uint32"], [Math.round($("bundleSecs").value)]), say: () => `one buy per ${$("bundleSecs").value}s` },
  { id: 4, key: "gated", name: "Holder-gated buys", blurb: "Buyers must hold a set amount of another token, such as LATCH. Liquidity providers in its pool need it too to withdraw.",
    params: `<div class="row"><label class="field"><span>Token to hold</span><input type="text" name="gateAddr" value="${LATCH}" spellcheck="false"></label><label class="field"><span>At least</span><input type="text" name="gateMin" value="100,000" inputmode="numeric"></label></div>`,
    enc: () => enc(["address", "uint256"], [getAddress($("gateAddr").value.trim()), num($("gateMin").value) || 0n]), say: () => `hold ${$("gateMin").value}` },
  { id: 5, key: "block", name: "Blocklist", blurb: "Listed wallets (up to 50) can never hold or move the coin, not even through a lock.",
    params: `<div class="row"><label class="field"><span>Addresses, comma or space separated</span><input type="text" name="blockList" placeholder="0x…, 0x…" spellcheck="false"></label></div>`,
    enc: () => enc(["address[]"], [addrList($("blockList").value).map((a) => getAddress(a))]), say: () => `${addrList($("blockList").value).length} wallets` },
  { id: 6, key: "allow", name: "Allowlist", blurb: "Only listed wallets (up to 200) can buy or receive. Holders can always sell.",
    params: `<div class="row"><label class="field"><span>Addresses, comma or space separated</span><input type="text" name="allowList" placeholder="0x…, 0x…" spellcheck="false"></label></div>`,
    enc: () => enc(["address[]"], [addrList($("allowList").value).map((a) => getAddress(a))]), say: () => `${addrList($("allowList").value).length} wallets` },
  { id: 7, key: "wallets", name: "Wallets only", blurb: "Only plain wallets can hold it: it can't be sent to other contracts or DEXs. Its curve, its pool and Latch's own contracts always work.", params: "", enc: () => "0x", say: () => "on" },
  { id: 8, key: "venue", name: "Venue lock (DEX-only)", blurb: "The coin moves only through its curve, its pool and Latch's contracts: no wallet-to-wallet transfers, no other DEX.", params: "", enc: () => "0x", say: () => "on" },
  { id: 9, key: "dust", name: "No dust", blurb: "A balance is zero or at least a minimum (up to 0.1% of supply).",
    params: `<div class="row"><label class="field"><span>Minimum, coins</span><input type="text" name="dustMin" value="1,000" inputmode="numeric"></label></div>`,
    enc: () => enc(["uint256"], [num($("dustMin").value) || 0n]), say: () => `at least ${$("dustMin").value}` },
  { id: 10, key: "red", name: "Red light, green light", blurb: "Trading opens and closes on a fixed cycle. Transfers between wallets never stop.",
    params: `<div class="row"><label class="field"><span>Open, minutes</span><input type="number" name="redOpen" value="30" min="5" max="1440"></label><label class="field"><span>Closed, minutes (up to 60)</span><input type="number" name="redClosed" value="10" min="1" max="60"></label></div>`,
    enc: () => enc(["uint32", "uint32"], [Math.round($("redOpen").value * 60), Math.round($("redClosed").value * 60)]), say: () => `${$("redOpen").value} min open · ${$("redClosed").value} min closed` },
  { id: 11, key: "latchonly", name: "Latch-only trading", blurb: "Bought and sold only on Latch: its Uniswap pool, other DEXs and routers are refused. Pairs well with FOMO-only buys: the countdown only runs on Latch.", params: "", enc: () => "0x", say: () => "on" },
];
document.getElementById("mods").innerHTML = MODS.map((r) => `<li class="rule-opt border-b border-hairline" data-k="${r.key}"><label class="grid cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-4 py-3.5"><span class="min-w-0"><h3 class="font-serif text-2xl leading-tight">${r.name}</h3><p class="text-sm text-fg-2">${r.blurb}</p></span><input class="tg" type="checkbox" role="switch" name="mod" value="${r.id}" aria-label="${r.name}"></label>${r.params ? `<div class="params">${r.params}</div>` : ""}</li>`).join("");
const pre = new Set(new URLSearchParams(location.search).get("rules")?.split(",") || []);
document.getElementById("rules").innerHTML = RULES.map((r) => `<li class="rule-opt border-b border-hairline" data-k="${r.key}"><label class="grid cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-4 py-3.5"><span class="min-w-0"><h3 class="font-serif text-2xl leading-tight">${r.name}</h3><p class="text-sm text-fg-2">${BLURB[r.key]}</p></span><input class="tg" type="checkbox" role="switch" name="rule" value="${r.flag}" aria-label="${r.name}" ${pre.has(r.key) ? "checked" : ""}></label><div class="params">${PARAMS[r.key]}</div></li>`).join("");

// ── styles: one pick sets the rules, the sniper fee, the fee split and the loyalty fee. Every field stays editable
//    under Advanced, and the summary in step 3 lists exactly what will be signed. Stages, payees, drops and migration
//    are left as they are.
const STYLES = [
  { key: "fair", name: "Fair launch", line: "Bots pay more at the start, and no wallet can grab too much early.",
    says: ["Sniper fee 15%, falling to the 1% fee over 10 min", "Wallet cap 1% of supply, rising to 3% over 24 hours", "One buy per wallet every 30 seconds", "Half of the fee to holders"],
    set: { rules: { cap: { capStart: 1, capEnd: 3, ramp: 86400 } }, mods: { bundle: { bundleSecs: 30 } }, sniper: [15, 10], fee: 1, split: [30, 50, 0], loy: null } },
  { key: "holders", name: "Holder rewards", line: "More of every trade goes to the people who hold.",
    says: ["2% fee, 60% of it to holders", "+2% on a sell within an hour of a buy, to holders", "Sniper fee 10%, falling to the fee over 10 min"],
    set: { sniper: [10, 10], fee: 2, split: [20, 60, 0], loy: [2, 3600] } },
  { key: "diamond", name: "Diamond hands", line: "Selling is slower, so a quick dump costs more.",
    says: ["A wallet sells at most 25% of its coins a day", "A 30 min wait after a buy before selling", "+3% on a sell within a day of a buy, to holders", "Sniper fee 15%; 10% of the fee buys back and burns"],
    set: { mods: { cool: { coolMins: 30 }, daily: { dailyPct: 25 } }, sniper: [15, 10], fee: 1, split: [30, 40, 10], loy: [3, 86400] } },
  { key: "none", name: "No rules", line: "Trades freely. The fee split still applies.",
    says: ["No rules on transfers", "1% fee, half of it to holders", "No sniper fee"],
    set: { sniper: [0, 10], fee: 1, split: [30, 50, 0], loy: null } },
];
let style = null, styleEdited = false, applying = false;
document.getElementById("styles").innerHTML = STYLES.map((t) => `<label class="style-card"><input type="radio" name="style" value="${t.key}"><b>${t.name}</b><small>${t.line}</small><ul>${t.says.map((x) => `<li>${x}</li>`).join("")}</ul></label>`).join("");
function applyStyle(key) {
  const t = STYLES.find((x) => x.key === key);
  if (!t) return;
  fromLatcher = false;
  applySet(t.set, key);
}
// a setup from the site Latcher (js/sitelatcher.js) comes in the link as ?plan=, base64url JSON {v:1, set}; every value
// is checked against this page's own limits here, and anything out of range drops the whole plan
function latcherPlan() {
  const raw = new URLSearchParams(location.search).get("plan");
  if (!raw || raw.length > 2000) return null;
  try {
    const o = JSON.parse(atob(raw.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((raw.length + 3) % 4)));
    const S = o && o.v === 1 ? o.set : null;
    if (!S) return null;
    const num = (v, a, b) => { v = Number(v); return Number.isFinite(v) && v >= a && v <= b ? v : NaN; };
    const SECS = [600, 3600, 21600, 86400, 604800], RAMP = [0, 3600, 21600, 86400, 604800];
    const rules = {}, mods = {};
    if (S.rules?.cap) rules.cap = { capStart: num(S.rules.cap.capStart, 0.0001, 100), capEnd: num(S.rules.cap.capEnd, 0.0001, 100), ramp: RAMP.includes(+S.rules.cap.ramp) ? +S.rules.cap.ramp : NaN };
    if (S.rules?.max) rules.max = { maxPct: num(S.rules.max.maxPct, 0.0001, 100) };
    if (S.mods?.cool) mods.cool = { coolMins: Math.round(num(S.mods.cool.coolMins, 1, 1440)) };
    if (S.mods?.daily) mods.daily = { dailyPct: Math.round(num(S.mods.daily.dailyPct, 10, 100)) };
    if (S.mods?.bundle) mods.bundle = { bundleSecs: Math.round(num(S.mods.bundle.bundleSecs, 1, 3600)) };
    if (S.mods?.latchonly) mods.latchonly = {};
    const split = Array.isArray(S.split) && S.split.length === 3 ? S.split.map((x) => num(x, 0, 100)) : [NaN];
    const out = { rules, mods, sniper: [Math.round(num(S.sniper?.[0], 0, 25)), Math.round(num(S.sniper?.[1], 1, 60))], fee: num(S.fee, 0.1, 3), split,
      loy: S.loy ? [num(S.loy[0], 0.5, 5), SECS.includes(+S.loy[1]) ? +S.loy[1] : NaN] : null };
    const all = [...Object.values(rules).flatMap(Object.values), ...Object.values(mods).flatMap(Object.values), ...out.sniper, out.fee, ...split, ...(out.loy || [])];
    if (all.some((v) => Number.isNaN(v)) || split.reduce((a, b) => a + b, 0) > 100) return null;
    // stages after launch, as [market cap mark, fee %, you %, holders %, burns %], and the stages a library rule is on for
    if (S.stages) {
      if (!Array.isArray(S.stages) || S.stages.length < 1 || S.stages.length > 4) return null;
      out.stages = S.stages.map((s) => [num(s?.[0], 0.0001, 1e9), num(s?.[1], 0.1, 3), num(s?.[2], 0, 100), num(s?.[3], 0, 100), num(s?.[4], 0, 100)]);
      if (out.stages.some((s, i) => s.some(Number.isNaN) || s[2] + s[3] + s[4] > 100 || (i && s[0] <= out.stages[i - 1][0]))) return null;
      out.win = {};
      for (const [k, w] of Object.entries(S.win || {})) {
        const [from, until] = [Number(w?.[0]), Number(w?.[1])], n = out.stages.length;
        if (!mods[k] || !Number.isInteger(from) || !Number.isInteger(until) || from < 0 || from > n || until < 0 || until > n || (until && until <= from)) return null;
        out.win[k] = [from, until];
      }
    }
    out.by = o.by === "link" ? "link" : "latcher"; // "link": a setup shared as a launch link
    return out;
  } catch { return null; }
}
let fromLatcher = false, latcherEdited = false, planBy = "latcher", planStages = false;
const NOTE_BY = { latcher: "Set up by the Latcher from your description.", link: "This setup came with the link you opened." };
// a plan's stages replace what's there; a style picked afterwards clears the plan's stages and leaves the creator's own
function setStages(S) {
  if (!S.stages && !planStages) return;
  planStages = !!S.stages;
  stagesEl.innerHTML = (S.stages || []).map((_, i) => stageRow(i)).join("");
  [...stagesEl.children].forEach((li, i) => ["mark", "fee", "cr", "rw", "bn"].forEach((k, j) => (li.querySelector(`[data-k="${k}"]`).value = String(S.stages[i][j]))));
  windowsUi();
  for (const [k, w] of Object.entries(S.win || {})) {
    const box = document.querySelector(`[data-win="${MODS.find((m) => m.key === k).id}"]`);
    box.querySelector('[data-k="from"]').value = w[0]; box.querySelector('[data-k="until"]').value = w[1];
  }
}
function applySet(S, key) {
  applying = true;
  for (const b of form.querySelectorAll('input[name="rule"]')) {
    const k = RULES.find((r) => String(r.flag) === b.value)?.key, v = S.rules?.[k];
    b.checked = !!v;
    for (const [n, x] of Object.entries(v || {})) $(n).value = x;
  }
  for (const b of form.querySelectorAll('input[name="mod"]')) {
    const k = MODS[Number(b.value)].key, v = S.mods?.[k];
    b.checked = !!v;
    for (const [n, x] of Object.entries(v || {})) $(n).value = x;
  }
  $("snBps").value = S.sniper[0]; $("snMins").value = S.sniper[1];
  $("fee").value = S.fee;
  [$("crShare").value, $("rwShare").value, $("bnShare").value] = S.split;
  $("loyPct").value = S.loy ? S.loy[0] : 0;
  if (S.loy) $("loySecs").value = S.loy[1];
  setStages(S);
  style = key; styleEdited = false; latcherEdited = false;
  for (const r of form.querySelectorAll('input[name="style"]')) r.checked = r.value === key;
  document.getElementById("latcher-note").hidden = !fromLatcher;
  document.getElementById("latcher-by").textContent = NOTE_BY[planBy];
  applying = false;
  paint();
}
// a change to anything a style sets means the creator is now signing their own settings
const STYLE_FIELDS = new Set(["rule", "mod", "snBps", "snMins", "fee", "crShare", "rwShare", "bnShare", "loyPct", "loySecs"]);
const styleTouched = (e) => {
  if (!applying && fromLatcher && e.target.closest?.("[data-stage], [data-win]")) latcherEdited = true;
  if (applying || !(STYLE_FIELDS.has(e.target.name) || e.target.closest?.(".rule-opt"))) return;
  if (style) styleEdited = true;
  if (fromLatcher) latcherEdited = true;
};
form.addEventListener("input", styleTouched); form.addEventListener("change", styleTouched);
document.getElementById("styles").addEventListener("click", (e) => { const i = e.target.closest('input[name="style"]'); if (i) applyStyle(i.value); });
document.getElementById("styles").addEventListener("change", (e) => { if (e.target.name === "style" && e.target.value !== style) applyStyle(e.target.value); });
const adv = document.getElementById("adv");
adv.addEventListener("toggle", () => (document.getElementById("adv-t").textContent = adv.open ? "close" : "open"));
function styleUi(d) {
  document.getElementById("style-edited").hidden = !styleEdited;
  for (const c of document.querySelectorAll(".style-card")) c.classList.toggle("on", c.querySelector("input").checked);
  const t = STYLES.find((x) => x.key === style);
  document.getElementById("bar-name").textContent = d.name || "Unnamed coin";
  const bits = [d.symbol ? `$${d.symbol}` : null, t ? `${t.name}${styleEdited ? ", edited" : ""}` : fromLatcher ? `${planBy === "link" ? "set up by your link" : "set up by the Latcher"}${latcherEdited ? ", edited" : ""}` : "your own rules", info?.pair ? `${Number($("fee").value).toFixed(1)}% fee` : null];
  document.getElementById("bar-sub").textContent = bits.filter(Boolean).join(" · ");
}


// ── v4: stages, payees, referrals, loyalty fee, holder drop, rule windows ──
const stagesEl = document.getElementById("stages"), payeesEl = document.getElementById("payees");
const stageRow = (i) => `<li class="border border-hairline p-3" data-stage><p class="mb-2 flex items-baseline justify-between text-[0.95rem]"><b class="font-normal text-ink">Stage <span data-n>${i + 2}</span></b><button type="button" data-rm class="text-fg-2 hover:text-foreground">remove</button></p>
  <div class="grid gap-3 sm:grid-cols-5"><label class="field sm:col-span-5"><span>From a market cap of (<span data-unit>HYPE</span>)</span><input type="text" data-k="mark" inputmode="decimal" placeholder="e.g. 100"></label>
  <label class="field"><span>Fee %</span><input type="number" data-k="fee" value="1" min="0.1" max="3" step="0.1"></label>
  <label class="field"><span>You %</span><input type="number" data-k="cr" value="0" min="0" max="100" step="5"></label>
  <label class="field"><span>Holders %</span><input type="number" data-k="rw" value="0" min="0" max="100" step="5"></label>
  <label class="field"><span>Burns %</span><input type="number" data-k="bn" value="100" min="0" max="100" step="5"></label>
  <p class="field self-end pb-2 text-[0.95rem] text-fg-2">Locked pool <b data-sb class="font-normal">0%</b></p></div></li>`;
const payeeRow = (first) => `<li class="grid grid-cols-[minmax(0,1fr)_6rem_auto] items-end gap-2" data-payee><label class="field"><span>${first ? "Wallet (blank = yours)" : "Wallet"}</span><input type="text" data-k="to" placeholder="${first ? "your wallet" : "0x…"}" spellcheck="false" autocomplete="off"></label><label class="field"><span>Share %</span><input type="number" data-k="pct" value="${first ? 100 : 0}" min="1" max="100" step="1"></label>${first ? "<span></span>" : `<button type="button" data-rm class="pb-2 text-[0.95rem] text-fg-2 hover:text-foreground">remove</button>`}</li>`;
payeesEl.innerHTML = payeeRow(true);
const renumber = () => stagesEl.querySelectorAll("[data-n]").forEach((n, i) => (n.textContent = i + 2));
document.getElementById("add-stage").addEventListener("click", () => {
  if (stagesEl.children.length >= 4) return;
  if (fromLatcher) latcherEdited = true;
  stagesEl.insertAdjacentHTML("beforeend", stageRow(stagesEl.children.length));
  paint();
});
// ── fee seat protection: a post-quantum vault as wallet 1 ──
if (PQ.available()) {
  const box = document.getElementById("pq-box"), out = document.getElementById("pq-out");
  box.hidden = false;
  document.getElementById("pq-sig").textContent = `SHA-256 ${SIGNER.sha256}`;
  document.getElementById("pq-dl").href = SIGNER.file;
  document.getElementById("pq-use").addEventListener("click", async () => {
    out.className = "mt-3 whitespace-pre-line text-[0.95rem]"; out.textContent = "Checking…";
    try {
      const r = await PQ.check(document.getElementById("pq-policy").value, document.getElementById("pq-addr").value.trim() || null, wallet.account);
      payeesEl.querySelector('[data-payee] [data-k="to"]').value = r.address;
      out.textContent = r.lines.join("\n") + "\nWallet 1 is now this vault.";
      paint();
    } catch (e) { out.className += " text-red-700"; out.textContent = e.shortMessage || e.message; }
  });
}
document.getElementById("add-payee").addEventListener("click", () => { if (payeesEl.children.length < 5) { payeesEl.insertAdjacentHTML("beforeend", payeeRow(false)); paint(); } });
form.addEventListener("click", (e) => {
  const rm = e.target.closest("[data-rm]");
  if (!rm) return;
  if (fromLatcher && rm.closest("[data-stage]")) latcherEdited = true;
  rm.closest("li").remove(); renumber(); paint();
});
// each library rule can switch on at one stage and off at a later one (shown once there are stages)
for (const li of document.querySelectorAll("#mods li")) {
  const id = li.querySelector('input[name="mod"]').value;
  li.insertAdjacentHTML("beforeend", `<div class="win row" hidden data-win="${id}"><label class="field"><span>Active from</span><select data-k="from"></select></label><label class="field"><span>Until</span><select data-k="until"></select></label></div>`);
}
function windowsUi() {
  const n = 1 + stagesEl.children.length;
  for (const w of document.querySelectorAll("[data-win]")) {
    w.hidden = n < 2 || !w.closest("li").querySelector('input[name="mod"]').checked;
    const f = w.querySelector('[data-k="from"]'), u = w.querySelector('[data-k="until"]');
    const fv = Math.min(Number(f.value || 0), n - 1), uv = Number(u.value || 0) < n ? Number(u.value || 0) : 0;
    const fo = Array.from({ length: n }, (_, i) => `<option value="${i}" ${i === fv ? "selected" : ""}>stage ${i + 1}${i ? "" : " (launch)"}</option>`).join("");
    const uo = `<option value="0">for good</option>` + Array.from({ length: n - 1 }, (_, i) => `<option value="${i + 1}" ${i + 1 === uv ? "selected" : ""}>stage ${i + 2} starts</option>`).join("");
    if (f.innerHTML !== fo) f.innerHTML = fo;
    if (u.innerHTML !== uo) u.innerHTML = uo;
  }
}
const pctBps = (v) => Math.round(Number(v || 0) * 100);
const dec = (s) => { const t = String(s || "").replace(/[, _]/g, ""); if (!/^\d+(\.\d+)?$/.test(t)) return null; const [w, f = ""] = t.split("."); return BigInt(w) * E + BigInt((f + "0".repeat(18)).slice(0, 18)); };
// v5's optional pqCommit: keccak-256 of the creator's ML-DSA-65 public key (FIPS 204: 1952 bytes), pasted as hex or base64
const MLDSA65_PK = 1952;
function pqCommitOf(text) {
  const s = String(text || "").replace(/\s+/g, "");
  if (!s) return { commit: null };
  let bytes = null;
  if (/^(0x)?[0-9a-f]+$/i.test(s) && s.replace(/^0x/i, "").length % 2 === 0) {
    const h = s.replace(/^0x/i, "");
    bytes = Uint8Array.from(h.match(/../g), (b) => parseInt(b, 16));
  } else if (/^[A-Za-z0-9+/]+={0,2}$/.test(s)) {
    try { bytes = Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); } catch { bytes = null; }
  }
  if (!bytes) return { err: "The ML-DSA-65 key isn't hex or base64." };
  if (bytes.length !== MLDSA65_PK) return { err: `An ML-DSA-65 public key is ${MLDSA65_PK} bytes; this one is ${bytes.length}.` };
  return { commit: keccak256(bytesToHex(bytes)) };
}
// v5's optional migration: the old coin is checked as it's typed (its supply, and whether this wallet created it)
const migState = { addr: "", info: null, err: "", who: null };
async function checkMig() {
  const raw = $("migFrom").value.trim();
  let addr = "";
  try { addr = raw ? getAddress(raw) : ""; } catch { addr = ""; }
  if (addr === migState.addr && migState.who === (wallet.account || null) && (migState.info || migState.err)) return;
  Object.assign(migState, { addr, info: null, err: "", who: wallet.account || null });
  if (!addr) { migState.err = raw ? "That isn't a valid address." : ""; return paint(); }
  paint();
  try { const i = await oldCoinInfo(addr, wallet.account || null); if (migState.addr === addr) migState.info = i; }
  catch (e) { if (migState.addr === addr) migState.err = `Couldn't read that coin: ${e.shortMessage || e.message}`; }
  paint();
}
// LatchDropV5.canMigrate's reasons, for an old coin (5: it has no steward; a wrong wallet is checked apart)
const MIG_WHY = {
  1: "The old coin isn't connected to the Latch Hub. Connect it on the Connect page first (anyone can, once); it can migrate 7 days later.",
  2: "The old coin was connected to the Latch Hub less than 7 days ago. It can migrate once it has been connected for 7 days.",
  3: "The Latch Hub has fewer than six hourly price snapshots of the old coin. Latch's runner takes one an hour; anyone can with the Hub's poke().",
  4: "The old coin's pool holds under 5 HYPE (the lowest of now and its last six hourly readings). A migration needs at least 5 HYPE in it.",
  5: "The old coin has no steward on the Latch Hub (it had no creator() or owner() when it was connected), so nobody can launch its migration.",
  6: "The old coin is already migrating to another coin. It can migrate again once that migration closes.",
};
function readMig(out, errs) {
  const bps = pctBps($("migPct").value), raw = $("migFrom").value.trim();
  out.migrate = null;
  if (!bps && !raw) return;
  if (!bps) return errs.push("Pick a share of the supply to set aside for the old coin's holders, or clear its address.");
  if (!raw) return errs.push("Enter the old coin's address, or set the migration share to off.");
  if (migState.err) return errs.push(migState.err);
  if (!migState.info) return errs.push("Checking the old coin…");
  if (!migState.info.circulating) return errs.push("The old coin has no circulating supply.");
  if (migState.info.why == null) return errs.push("Couldn't check the old coin with the migration contract right now.");
  if (migState.info.why) return errs.push(MIG_WHY[migState.info.why] || `The migration contract refuses this coin (${migState.info.why}).`);
  if (migState.info.allowed === false) return errs.push(`Only the old coin's steward on the Latch Hub can launch its migration (${migState.info.steward}). Connect that wallet.`);
  if (bps + (out.dropBps || 0) > 9000) errs.push("The migration and the holder drop together can't pass 90% of the supply.");
  out.migrate = { from: migState.info.address, bps };
}
function readV4(out, errs) {
  if (info?.v5) {
    const p = pqCommitOf($("pqcKey").value);
    if (p.err) errs.push(p.err);
    out.pqCommit = p.commit || null;
  }
  const stages = [{ mcap: 0n, feeBps: out.feeBps, creatorBps: out.creatorBps, rewardsBps: out.rewardsBps, burnBps: out.burnBps }];
  let prev = 0n;
  stagesEl.querySelectorAll("[data-stage]").forEach((li, i) => {
    const g = (k) => li.querySelector(`[data-k="${k}"]`).value;
    const mark = dec(g("mark"));
    const s = { mcap: mark || 0n, feeBps: pctBps(g("fee")), creatorBps: pctBps(g("cr")), rewardsBps: pctBps(g("rw")), burnBps: pctBps(g("bn")) };
    if (!mark) errs.push(`Stage ${i + 2} needs a market cap mark.`);
    else if (mark <= prev) errs.push(`Stage ${i + 2}'s mark must be above stage ${i + 1}'s.`);
    if (s.feeBps < 10 || s.feeBps > 300) errs.push(`Stage ${i + 2}'s fee must be between 0.1% and 3%.`);
    if (s.creatorBps + s.rewardsBps + s.burnBps > 10000) errs.push(`Stage ${i + 2}'s shares add up to more than 100%.`);
    li.querySelector("[data-sb]").textContent = `${Math.max(0, 100 - (s.creatorBps + s.rewardsBps + s.burnBps) / 100)}%`;
    prev = mark || prev;
    stages.push(s);
  });
  const payees = [];
  let sum = 0;
  payeesEl.querySelectorAll("[data-payee]").forEach((li, i) => {
    const raw = li.querySelector('[data-k="to"]').value.trim(), pct = Number(li.querySelector('[data-k="pct"]').value || 0);
    let to = null;
    if (!raw && i === 0) to = "me";
    else { try { to = getAddress(raw); } catch { errs.push(`Wallet ${i + 1} isn't a valid address.`); } }
    if (!(pct > 0)) errs.push(`Wallet ${i + 1} needs a share above zero.`);
    sum += pct;
    payees.push({ to, bps: Math.round(pct * 100) });
  });
  if (Math.round(sum * 100) !== 10000) errs.push(`The wallets' shares add up to ${sum}%: they must make 100%.`);
  const loy = pctBps($("loyPct").value);
  const extra = { refBps: pctBps($("refPct").value), loyaltyBps: loy, loyaltySecs: loy ? Number($("loySecs").value) : 0 };
  const dropBps = pctBps($("dropPct").value);
  const n = stages.length;
  for (const r of out.rules) {
    const w = document.querySelector(`[data-win="${r.id}"]`);
    r.fromStage = n > 1 ? Number(w.querySelector('[data-k="from"]').value || 0) : 0;
    r.untilStage = n > 1 ? Number(w.querySelector('[data-k="until"]').value || 0) : 0;
    if (r.untilStage && r.untilStage <= r.fromStage) errs.push(`${MODS[r.id].name}: it must switch off after the stage it switches on.`);
  }
  Object.assign(out, { stages, payees, extra, dropBps });
  if (info?.v5) readMig(out, errs);
}
// v6 (LatchPadV6): vaults-only coins and pairs with the new LATCH. The pad checks all of this too; the page says why first.
function readV6(out, errs, kind) {
  out.vaultsOnly = isVaultsOnly();
  out.windowDays = Number(form.elements.migDays.value);
  const stages = out.stages || [{ feeBps: out.feeBps, rewardsBps: out.rewardsBps }];
  if (kind === "latch6") {
    if (!latch6) errs.push("The new LATCH hasn't launched yet.");
    stages.forEach((s, i) => { if (s.feeBps <= 10) errs.push(`${i ? `Stage ${i + 1}'s fee` : "The trading fee"} must be above 0.1% on a new LATCH pair, so its pool can open.`); });
    if (!out.vaultsOnly) {
      if (stages.some((s) => s.rewardsBps)) errs.push("A new LATCH pair that wallets can hold has no holder rewards: set them to 0% in every stage.");
      if (out.extra?.loyaltyBps) errs.push("A new LATCH pair that wallets can hold has no loyalty fee: set it to off.");
    }
  }
  if (out.vaultsOnly && (out.payees || []).some((p) => p.to === "me")) errs.push("A vaults-only coin's fee seats must be vault v2s. Paste your vault v2's address as wallet 1.");
}
function paintV4(d) {
  windowsUi();
  const ref = Number($("refPct").value), loy = Number($("loyPct").value), dp = Number($("dropPct").value);
  document.getElementById("ref-o").textContent = ref ? `${ref}%` : "off";
  document.getElementById("loy-o").textContent = loy ? `+${loy}%` : "off";
  document.getElementById("loy-secs-f").hidden = !loy;
  document.getElementById("drop-o").textContent = dp ? `${dp}% of supply` : "off";
  const unit = $("pair").value === "hype" ? "HYPE" : pairState.sym || "pair tokens";
  stagesEl.querySelectorAll("[data-unit]").forEach((u) => (u.textContent = unit));
  document.getElementById("add-stage").hidden = stagesEl.children.length >= 4;
  document.getElementById("add-payee").hidden = payeesEl.children.length >= 5;
  const ns = d.stages?.length || 1, np = d.payees?.length || 1;
  const bits = [`${ns} stage${ns > 1 ? "s" : ""}`, `${np} wallet${np > 1 ? "s" : ""}`];
  if (ref) bits.push(`ref ${ref}%`);
  if (loy) bits.push(`loyalty +${loy}%`);
  if (dp) bits.push(`drop ${dp}%`);
  if (d.pqCommit) bits.push("PQ key recorded");
  if (d.migrate) bits.push(`migration ${d.migrate.bps / 100}%`);
  document.getElementById("sh-v4").textContent = bits.join(" · ");
  if (info?.v5) {
    const mp = Number($("migPct").value), mo = document.getElementById("mig-out"), mi = migState.info;
    document.getElementById("mig-o").textContent = mp ? `${mp}% of supply` : "off";
    const lines = [];
    if (migState.err) lines.push(migState.err);
    else if (mi) {
      lines.push(`${mi.name} ($${mi.symbol}): ${fmtNum(Number(formatUnits(mi.circulating, mi.decimals)))} circulating.`);
      if (mi.connectedAt) lines.push(`On the Latch Hub for ${Math.floor((Date.now() / 1000 - mi.connectedAt) / 86400)} days, ${mi.snaps} of 6 hourly snapshots, ${mi.depth == null ? "?" : fmtNum(Number(mi.depth) / 1e18, 4)} HYPE in its pool (5 needed).`);
      if (mi.why) lines.push(MIG_WHY[mi.why] || `The migration contract refuses this coin (${mi.why}).`);
      else lines.push(mi.allowed === true ? "This wallet is its Hub steward and can launch its migration." : mi.allowed === false ? `This wallet isn't its Hub steward (${mi.steward}), so it can't launch its migration.` : "Connect a wallet to check that you're its Hub steward.");
      if (mp && d.supply) {
        const per = (Number(d.supply) / 1e18) * (mp / 100) / Number(formatUnits(mi.circulating, mi.decimals));
        lines.push(`Each $${mi.symbol} swaps for ${+per.toPrecision(6)} $${d.symbol || "NEW"}.`);
        const left = 1 - (mp + Number($("dropPct").value || 0)) / 100;
        if (d.virtualQuote && left > 0) lines.push(`This coin opens at a market cap of about ${fmtNum(Number(d.virtualQuote) / 1e18 / left, 4)} ${$("pair").value === "hype" ? "HYPE" : "pair tokens"}. To start near the old coin's price, set the starting depth so this matches its market cap.`);
      }
    } else if ($("migFrom").value.trim()) lines.push("Checking the old coin…");
    mo.textContent = lines.join("\n");
    mo.className = `mt-1 whitespace-pre-line text-sm ${migState.err || mi?.allowed === false || mi?.why ? "text-red-700" : "text-fg-2"}`;
    const p = pqCommitOf($("pqcKey").value), o = document.getElementById("pqc-out");
    o.textContent = p.err || (p.commit ? `Recorded at launch: ${p.commit}` : "");
    o.className = `mt-1 text-sm break-all ${p.err ? "text-red-700" : "text-fg-2"}`;
  }
}
// the holder drop's snapshot, taken by LatchScan when the creator signs; the list is public at SCAN_API/drop/<root>
// (v5 launches ask for a v5 list, which counts Latch vaults as wallets; the check below refuses a list of the other kind)
async function snapshot(supply, dropBps) {
  const amount = (supply * BigInt(dropBps)) / 10000n, pad = info?.v5 ? "v5" : "v4";
  const r = await fetch(`${SCAN_API}/drop/snapshot`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ holdersOf: LATCH, amount: amount.toString(), pad }) }).catch(() => null);
  if (!r?.ok) throw new Error("Couldn't take the LATCH holder snapshot right now. Try again in a moment, or launch without a drop.");
  const j = await r.json();
  if (!/^0x[0-9a-f]{64}$/i.test(j.root || "")) throw new Error("The holder snapshot came back without a root.");
  // rebuild the list from the chain before anything is signed; any difference stops here, before the wallet opens
  try { await checkDrop({ api: SCAN_API, root: j.root, amount, holdersOf: LATCH, snapshotBlock: j.snapshotBlock, client: pub, locks: HUB_ADDR?.locks, pad }); }
  catch (e) { throw new Error(`The holder list didn't match the chain (${e.message}). Nothing was sent to your wallet. Try again, or launch without a drop.`); }
  return { bps: dropBps, root: j.root, holdersOf: LATCH, snapshotBlock: BigInt(j.snapshotBlock) };
}

const num = (s) => { const t = String(s).replace(/[, _]/g, ""); if (!/^\d+(\.\d+)?$/.test(t)) return null; const [w, f = ""] = t.split("."); return BigInt(w) * E + BigInt((f + "0".repeat(18)).slice(0, 18)); };

function read() {
  const errs = [];
  const supply = num($("supply").value);
  const pct = (v) => { const p = Number(v); return supply && p > 0 && p <= 100 ? (supply * BigInt(Math.round(p * 1e6))) / 100_000_000n : null; };
  const c = { flags: 0, maxTx: 0n, capStart: 0n, capEnd: 0n, rampSecs: 0, openTs: 0n, unlockTs: 0n, hoursStart: 0, hoursEnd: 0, weekdayMask: 0, lot: 0n };
  for (const b of form.querySelectorAll('input[name="rule"]:checked')) c.flags |= Number(b.value);
  if (c.flags & FLAGS.MAX_TX) { c.maxTx = pct($("maxPct").value); if (!c.maxTx) errs.push("Max per transfer needs a percentage above zero."); }
  if (c.flags & FLAGS.WALLET_CAP) {
    c.capStart = pct($("capStart").value); c.capEnd = pct($("capEnd").value); c.rampSecs = Number($("ramp").value);
    if (!c.capStart || !c.capEnd) errs.push("The wallet cap needs both percentages above zero.");
    else if (c.capEnd < c.capStart) errs.push("The later wallet cap must be at least the launch cap.");
    if (!c.rampSecs && c.capStart) c.capEnd = c.capStart;
  }
  if (c.flags & FLAGS.OPEN_AT) { c.openTs = BigInt(Math.floor(new Date($("openAt").value).getTime() / 1000) || 0); if (!c.openTs) errs.push("Pick an opening time."); }
  if (c.flags & FLAGS.HOURS) { c.hoursStart = Number($("hStart").value); c.hoursEnd = Number($("hEnd").value); if (c.hoursStart === c.hoursEnd) errs.push("Trading hours must start and end at different times."); }
  if (c.flags & FLAGS.WEEKDAYS) { for (const d of form.querySelectorAll('input[name="day"]:checked')) c.weekdayMask |= 1 << Number(d.value); if (!c.weekdayMask) errs.push("Pick at least one trading day."); }
  if (c.flags & FLAGS.LOCKUP) { c.unlockTs = BigInt(Math.floor(new Date($("unlockAt").value).getTime() / 1000) || 0); if (!c.unlockTs) errs.push("Pick an unlock time."); }
  if (c.flags & FLAGS.LOTS) {
    c.lot = num($("lot").value) || 0n;
    if (!c.lot) errs.push("The lot size must be above zero.");
    else if (supply && c.lot > supply) errs.push("The lot can't be bigger than the supply.");
    else if (c.flags & FLAGS.MAX_TX && c.maxTx && c.lot > c.maxTx) errs.push("The lot must fit inside the max per transfer, or nothing could ever move.");
    else if (c.flags & FLAGS.WALLET_CAP && c.capStart && c.lot > c.capStart) errs.push("The lot must fit inside the wallet cap, or nobody could ever hold one.");
  }
  const nowS = Math.floor(Date.now() / 1000);
  if (c.flags & FLAGS.OPEN_AT && Number(c.openTs) > nowS + 30 * 86400) errs.push("The coin must open within 30 days.");
  if (c.flags & FLAGS.LOCKUP && Number(c.unlockTs) > nowS + 90 * 86400) errs.push("A lock-up can last at most 90 days.");
  const name = $("name").value.trim(), symbol = $("symbol").value.trim().toUpperCase(), uri = $("uri").value.trim();
  const bytes = (x) => new TextEncoder().encode(x).length;
  if (!name) errs.push("Give the coin a name."); else if (bytes(name) > 32) errs.push("The name can be at most 32 characters.");
  if (!symbol) errs.push("Give the coin a symbol."); else if (bytes(symbol) > 10) errs.push("The symbol can be at most 10 characters.");
  if (uri && !/^(ipfs:\/\/|https:\/\/)[^\s<>"']+$/.test(uri)) errs.push("The metadata link must start with ipfs:// or https://.");
  if (bytes(uri) > 200) errs.push("The metadata link can be at most 200 characters.");
  if (!supply || supply < E) errs.push("Supply must be at least 1 coin.");
  else if (supply > 10n ** 36n) errs.push("Supply can be at most 1,000,000,000,000,000,000 coins.");
  const out = { name, symbol, uri, supply: supply || 0n, claims: c, virtualHype: BigInt($("virtual").value) * E, creatorShareBps: Number($("share").value) * 100, errs };
  if (info?.pair) {
    const kind = $("pair").value;
    out.feeBps = Math.round(Number($("fee").value) * 100);
    out.creatorBps = Number($("crShare").value) * 100;
    out.rewardsBps = Number($("rwShare").value) * 100;
    out.burnBps = Number($("bnShare").value) * 100;
    if (out.creatorBps + out.rewardsBps + out.burnBps > 10000) errs.push("Your share, holder rewards and burns can't add up to more than 100%.");
    if (info?.v3) {
      out.rules = [];
      for (const b of form.querySelectorAll('input[name="mod"]:checked')) {
        const m = MODS[Number(b.value)];
        try { out.rules.push({ id: m.id, params: m.enc() }); } catch { errs.push(`Check the settings for ${m.name}.`); }
      }
      if (out.rules.length > 6) errs.push("Pick at most six rules from the library.");
      const sn = Number($("snBps").value);
      out.sniperBps = sn ? sn * 100 : 0;
      out.sniperSecs = sn ? Number($("snMins").value) * 60 : 0;
      if (sn && out.sniperBps <= out.feeBps) errs.push("The sniper fee must start above your trading fee.");
      if (info?.v4) readV4(out, errs);
    }
    if (kind === "hype") { out.quote = WHYPE; out.virtualQuote = out.virtualHype; }
    else {
      out.quote = kind === "latch" ? LATCH : pairState.addr;
      if (!out.quote) errs.push(pairState.msg || "Paste the Latch coin's address.");
      out.virtualQuote = pairState.supply ? (pairState.supply * BigInt($("pdepth").value)) / 10000n : 0n;
      if (out.quote && !out.virtualQuote) errs.push("Couldn't read the pair token's supply yet; try again in a moment.");
    }
    if (info?.v6) readV6(out, errs, kind);
  }
  return out;
}
// the pair token, checked on chain when it changes
const pairState = { key: "", addr: null, supply: 0n, sym: "", msg: "" };
async function checkPair() {
  if (!info?.pair) return;
  const kind = $("pair").value;
  document.getElementById("pair-addr-f").hidden = kind !== "coin";
  document.getElementById("pair-depth-f").hidden = kind === "hype";
  document.getElementById("pair-latch-note").hidden = kind !== "latch";
  document.getElementById("pair-latch6-note").hidden = kind !== "latch6";
  document.querySelector('select[name="virtual"]').closest("label").hidden = kind !== "hype";
  const fixed = kind === "latch" ? LATCH : kind === "latch6" ? latch6 || "" : null;
  const raw = fixed != null ? fixed : kind === "coin" ? $("pairAddr").value.trim() : "";
  if (kind === "hype") { Object.assign(pairState, { key: "hype", addr: null, supply: 0n, sym: "HYPE", msg: "" }); return paint(); }
  if (raw === pairState.key) return;
  Object.assign(pairState, { key: raw, addr: null, supply: 0n, sym: "", msg: "" });
  const ok = document.getElementById("pair-ok");
  if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) { pairState.msg = "Paste the Latch coin's address (0x followed by 40 hex characters)."; ok.textContent = ""; return paint(); }
  ok.textContent = "· checking…";
  try {
    const a = getAddress(raw);
    if (kind !== "latch6" && !(await pairable(a, onV6()))) { pairState.msg = "That can't be a pair: it isn't a Latch coin, or its rules could hold up payments in it (a cap per transfer or per wallet, trading hours, weekdays, a lock-up or whole lots)."; ok.textContent = "· not allowed"; return paint(); }
    const [sup, sym] = await Promise.all([pairSupply(a), pairSymbol(a)]);
    if ($("pair").value === kind && (fixed != null ? fixed : $("pairAddr").value.trim()) === raw) Object.assign(pairState, { addr: a, supply: sup, sym });
    ok.textContent = `· $${sym} ✓`;
  } catch { pairState.msg = "Couldn't read that token."; ok.textContent = ""; }
  paint();
}

// what stages and the loyalty fee do, spelled out on the sheet the creator signs from
const SPAN = (s) => (s % 86400 === 0 ? [s / 86400, "day"] : s % 3600 === 0 ? [s / 3600, "hour"] : [s / 60, "minute"]), span = (s) => { const [n, u] = SPAN(s); return n === 1 ? `${u === "hour" ? "an" : "a"} ${u}` : `${n} ${u}s`; };
function ruleStages(id) {
  if (!stagesEl.children.length) return "";
  const w = document.querySelector(`[data-win="${id}"]`), f = Number(w.querySelector('[data-k="from"]').value || 0), u = Number(w.querySelector('[data-k="until"]').value || 0);
  return (f ? `, from stage ${f + 1}` : "") + (u ? `, until stage ${u + 1}` : "");
}
function v4Lines(d) {
  const out = [], x = d.extra, unit = $("pair").value === "hype" ? "HYPE" : pairState.sym || "pair tokens";
  if (x?.loyaltyBps) out.push(["loy", "Loyalty fee", `+${x.loyaltyBps / 100}% on a sell within ${span(x.loyaltySecs)} of a buy, to holders`]);
  (d.stages || []).slice(1).forEach((s, i) => {
    const pool = 10000 - s.creatorBps - s.rewardsBps - s.burnBps, parts = [["holders", s.rewardsBps], ["burns", s.burnBps], ["locked pool", pool], ["you", s.creatorBps]].filter(([, v]) => v > 0).map(([k, v]) => `${k} ${v / 100}%`);
    out.push(["stage", `Stage ${i + 2}, from ${s.mcap ? fmtNum(Number(formatUnits(s.mcap, 18))) : "?"} ${unit}`, `${s.feeBps / 100}% fee · ${parts.join(", ")}`]);
  });
  return out;
}

function paint() {
  for (const o of form.querySelectorAll(".rule-opt")) o.classList.toggle("on", !!o.querySelector('input[name="rule"], input[name="mod"]')?.checked);
  const d = read();
  document.getElementById("sh-name").textContent = d.name || "Unnamed coin";
  document.getElementById("sh-sym").textContent = `$${d.symbol || "—"}`;
  document.getElementById("sh-supply").textContent = d.supply ? fmtNum(d.supply) : "—";
  document.getElementById("sh-curve").textContent = `${$("virtual").value} HYPE`;
  const lines = ruleLines(d.claims);
  const row = (k, v) => `<li class="flex items-baseline gap-2 py-1"><span class="shrink-0">${esc(k)}</span><i aria-hidden="true" class="min-w-4 flex-1 border-b border-dotted border-fg-3"></i><span class="min-w-0 text-right text-ink">${esc(v)}</span></li>`;
  const modLines = info?.v3 ? [...form.querySelectorAll('input[name="mod"]:checked')].map((b) => { const m = MODS[Number(b.value)]; let t = "on"; try { t = m.say(); } catch {} return [m.key, m.name, t + ruleStages(m.id)]; }) : [];
  const snOn = info?.v3 ? Number($("snBps").value) : 0;
  const all = [...lines, ...modLines, ...(snOn ? [["sniper", "Sniper fee", `${snOn}%, falling to the fee over ${$("snMins").value} min`]] : []), ...(info?.v4 ? v4Lines(d) : [])];
  document.getElementById("sh-rules").innerHTML = all.length ? all.map(([, n, t]) => row(n, t)).join("") : `<li class="py-1 text-fg-2">No rules. This coin moves freely.</li>`;
  if (info?.v3) {
    const sn = Number($("snBps").value);
    document.getElementById("sn-o").textContent = sn ? `${sn}%` : "off";
    document.getElementById("sn-s-o").textContent = `${$("snMins").value} min`;
    document.getElementById("sn-secs-f").hidden = !sn;
  }
  if (info?.pair) {
    const fee = Number($("fee").value), cr = Number($("crShare").value), rw = Number($("rwShare").value), bn = Number($("bnShare").value);
    document.getElementById("fee-o").textContent = `${fee.toFixed(1)}%`;
    document.getElementById("cr-o").textContent = `${cr}%`;
    document.getElementById("rw-o").textContent = `${rw}%`;
    document.getElementById("bn-o").textContent = `${bn}%`;
    document.getElementById("sb-o").textContent = cr + rw + bn > 100 ? "over 100%" : `${100 - cr - rw - bn}%`;
    const sym = $("pair").value === "hype" ? "HYPE" : pairState.sym || "…";
    document.getElementById("sh-pair").textContent = `${sym} · ${fee.toFixed(1)}%`;
    document.getElementById("sh-rw").textContent = `${rw}%`;
    document.getElementById("sh-bn").textContent = `${bn}%`;
    document.getElementById("sh-me").textContent = `${cr}%`;
    document.getElementById("sh-bb").textContent = `${Math.max(0, 100 - cr - rw - bn)}%`;
    document.getElementById("sh-curve").textContent = $("pair").value === "hype" ? `${$("virtual").value} HYPE` : `${(Number($("pdepth").value) / 100).toFixed(1)}% of ${sym} supply`;
    if (info?.v4) { paintV4(d); paintPreflight(d); }
    return syncUrl(d);
  }
  const me = Number($("share").value);
  document.getElementById("share-o").textContent = document.getElementById("split-me-l").textContent = document.getElementById("sh-me").textContent = me + "%";
  document.getElementById("split-bb-l").textContent = document.getElementById("sh-bb").textContent = 100 - me + "%";
  syncUrl(d);
}
function syncUrl(d) {
  styleUi(d);
  const keys = RULES.filter((r) => d.claims.flags & r.flag).map((r) => r.key);
  { const q = new URLSearchParams(location.search); keys.length ? q.set("rules", keys.join(",")) : q.delete("rules"); style && !styleEdited ? q.set("style", style) : q.delete("style"); if (!fromLatcher || latcherEdited) q.delete("plan"); history.replaceState(null, "", q.toString() ? `?${q}` : location.pathname); }
}
// ── preflight: the setup as plain numbers, checked by js/preflight.js (the same checks the signed reports use) ──
const coins = (b) => String(Number((BigInt(b || 0n) * 1000000n) / E) / 1e6);
const PF_PARAMS = {
  0: () => ({ win: Math.round($("fomoWin").value * 60), pause: Math.round($("fomoPause").value * 60), minPpm: Math.round(Number($("fomoMin").value || 0) * 10000) }),
  1: () => ({ secs: Math.max(30, Math.round($("coolMins").value * 60)) }),
  2: () => ({ bps: Math.round($("dailyPct").value * 100) }),
  3: () => ({ secs: Math.round($("bundleSecs").value) }),
  4: () => ({ token: $("gateAddr").value.trim(), min: coins(num($("gateMin").value) || 0n) }),
  5: () => ({ n: addrList($("blockList").value).length }),
  6: () => ({ n: addrList($("allowList").value).length }),
  9: () => ({ min: coins(num($("dustMin").value) || 0n) }),
  10: () => ({ open: Math.round($("redOpen").value * 60), closed: Math.round($("redClosed").value * 60) }),
};
function pfConfig(d) {
  const c = d.claims, sp = (k) => String(Number($(k).value) || 0);
  return {
    v: 1, pad: info?.v5 ? "v5" : "v4", pair: $("pair").value, at: Math.floor(Date.now() / 1000),
    name: d.name, symbol: d.symbol, supply: coins(d.supply), virtual: coins(d.virtualQuote || 0n),
    claims: { flags: c.flags, maxTxPct: c.flags & FLAGS.MAX_TX ? sp("maxPct") : "0", capStartPct: c.flags & FLAGS.WALLET_CAP ? sp("capStart") : "0", capEndPct: c.flags & FLAGS.WALLET_CAP ? (c.rampSecs ? sp("capEnd") : sp("capStart")) : "0", rampSecs: c.rampSecs, openTs: Number(c.openTs), unlockTs: Number(c.unlockTs), hoursStart: c.hoursStart, hoursEnd: c.hoursEnd, weekdayMask: c.weekdayMask, lot: coins(c.lot) },
    sniperBps: d.sniperBps || 0, sniperSecs: d.sniperSecs || 0,
    rules: (d.rules || []).map((r) => ({ id: r.id, p: PF_PARAMS[r.id] ? PF_PARAMS[r.id]() : {}, fromStage: r.fromStage || 0, untilStage: r.untilStage || 0 })),
    stages: (d.stages || []).map((s) => ({ mcap: coins(s.mcap), feeBps: s.feeBps, creatorBps: s.creatorBps, rewardsBps: s.rewardsBps, burnBps: s.burnBps })),
    payees: (d.payees || []).map((p) => ({ to: p.to === "me" ? "creator" : String(p.to || ""), bps: p.bps })),
    extra: d.extra || { refBps: 0, loyaltyBps: 0, loyaltySecs: 0 }, dropBps: d.dropBps || 0, pqCommit: !!d.pqCommit,
    ...(d.migrate ? { migrateBps: d.migrate.bps, migrateFrom: d.migrate.from } : {}),
  };
}
const PF_MARK = { fail: ["✕", "text-red-700"], warn: ["!", "text-amber-700"], info: ["i", "text-fg-2"], pass: ["✓", "text-ink"] };
function paintPreflight(d) {
  const box = document.getElementById("pf");
  box.hidden = !info?.v4;
  if (box.hidden) return [];
  const list = pfChecks(pfConfig(d));
  const nf = list.filter((x) => x.status === "fail").length, nw = list.filter((x) => x.status === "warn").length;
  document.getElementById("pf-sum").textContent = nf ? `${nf} would stop the launch` : nw ? `${nw} to look at` : "no conflicts found";
  if (nf || nw) document.getElementById("pf-more").open = true;
  document.getElementById("pf-list").innerHTML = list.map((x) => `<li class="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-2 py-1.5"><b class="${PF_MARK[x.status][1]}" aria-label="${x.status}">${PF_MARK[x.status][0]}</b><span><span class="text-foreground">${esc(x.title)}</span><br><span class="text-fg-2">${esc(x.detail)}</span></span></li>`).join("");
  return list;
}
document.getElementById("pf-run").addEventListener("click", () => {
  const out = document.getElementById("pf-sim"), d = read();
  if (d.errs.length) { out.textContent = "Fix the setup first: " + d.errs[0]; return; }
  out.textContent = "Running…";
  setTimeout(() => {
    const s = simSummary(pfConfig(d));
    if (!s) { out.textContent = "The crowd model trades in HYPE, so it runs on HYPE pairs only."; return; }
    const rows = [["Snipers' share of supply at 10 min", "sniperAt10", "%"], ["Holders after 24 h", "holders", ""], ["Top 10 wallets' share", "top10", "%"], ["Stage reached", "stage", ""], ["Snipers' result, HYPE", "sniperPnl", ""], ["Holders' result, HYPE", "holderPnl", ""]];
    out.innerHTML = `<table class="w-full"><tr class="text-fg-2"><th class="text-left font-normal"></th><th class="text-right font-normal">your rules</th><th class="text-right font-normal">no rules</th></tr>${rows.map(([t, k, u]) => `<tr><td class="py-0.5">${t}</td><td class="text-right text-ink">${s.withRules[k]}${u}</td><td class="text-right">${s.noRules[k]}${u}</td></tr>`).join("")}</table><p class="mt-1 text-[0.7rem] text-fg-2">${esc(s.note)} Same crowd in both columns (${esc(s.model)}).</p>`;
  }, 30);
});
document.getElementById("pf-dl").addEventListener("click", async () => {
  const d = read();
  const r = await pfReport(pfConfig(d));
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(r, null, 1)], { type: "application/json" }));
  a.download = `preflight-${(d.symbol || "coin").replace(/[^A-Za-z0-9]/g, "")}-${r.configHash.slice(0, 12)}.json`;
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});

{ const q = new URLSearchParams(location.search); { const dp = Number(q.get("drop")); if (dp > 0 && dp <= 10) { $("dropPct").value = dp; adv.open = true; } } for (const k of ["name", "symbol", "uri"]) if (q.get(k)) $(k).value = q.get(k).slice(0, k === "uri" ? 200 : 32); if (q.get("uri")) form.querySelector("details")?.setAttribute("open", ""); }
form.addEventListener("input", paint); form.addEventListener("change", paint);
// the style to start from: one named in the link, else Advanced open on rules named in the link, else Fair launch
{ const s0 = new URLSearchParams(location.search).get("style"), lp = latcherPlan();
  if (lp) { fromLatcher = true; planBy = lp.by; applySet(lp, null); }
  else if (STYLES.some((x) => x.key === s0)) applyStyle(s0);
  else if (pre.size) { adv.open = true; for (const b of form.querySelectorAll('input[name="mod"]')) b.checked = false; }
  else applyStyle("fair"); }
paint();
// the bar keeps the coin and the way to step 3 on screen until step 3 is in view
{ const bar = document.getElementById("bar"), sign = document.getElementById("sign-sec");
  document.getElementById("bar-go").addEventListener("click", () => sign.scrollIntoView({ behavior: "smooth", block: "start" }));
  new IntersectionObserver(([e]) => { bar.hidden = e.isIntersecting || e.boundingClientRect.top < 0; }).observe(sign); }

const go = document.getElementById("go"), notice = document.getElementById("notice"), steps = document.getElementById("steps");

if (!live()) {
  notice.hidden = false;
  notice.innerHTML = "<b>Launching opens the moment Latch goes live on Elysium.</b> Everything here already works except the final signature: build your rule sheet now, and this page switches on by itself.";
  go.disabled = true; go.textContent = "Opens at launch";
} else {
  info = await padInfo().catch(() => null);
  if (info) {
    document.getElementById("sh-fee").textContent = info.launchFee ? `${fmtNum(info.launchFee, 4)} HYPE` : "free";
    $("share").max = String(info.maxCreatorShareBps / 100);
    if (info.v3) document.getElementById("v3-sec").hidden = false;
    if (info.v4) { document.getElementById("v4-sec").hidden = false; document.getElementById("sh-v4-row").hidden = false; }
    if (info.v5) {
      document.getElementById("pqc-box").hidden = false;
      // a profile key from 12 fresh words, made here; only its public key goes into the form
      document.getElementById("pqc-make").addEventListener("click", async () => {
        if ($("pqcKey").value.trim() && !confirm("Replace the key already in the box with a new one?")) return;
        const words = newWords(), k = await keyFromWords(words);
        document.getElementById("pqc-words").textContent = words.split(" ").map((w, i) => `${i + 1}. ${w}`).join("   ");
        document.getElementById("pqc-words-box").hidden = false;
        $("pqcKey").value = k.publicB64;
        form.dispatchEvent(new Event("input", { bubbles: true }));
      });
      document.getElementById("mig-box").hidden = false;
      form.addEventListener("input", (e) => { if (e.target.name === "migFrom") checkMig(); });
      wallet.on?.(() => { migState.addr = null; checkMig(); });
      document.getElementById("drop-note").textContent = "A snapshot of LATCH holders is taken when you sign (wallets and Latch vaults; locked LATCH counts for its owner). Each claims their share from the coin page within 30 days; what's left is burned. The drop is off the curve, so the curve sells the rest.";
    }
    if (info.pair) {
      document.getElementById("pair-sec").hidden = false;
      document.getElementById("share-sec").hidden = true;
      for (const id of ["sh-pair-row", "sh-rw-row", "sh-bn-row"]) document.getElementById(id).hidden = false;
      document.getElementById("sh-bb-n").textContent = "Fee to locked pool";
      document.getElementById("lf-note").textContent = info.v3
        ? "The launch fee fills the coin's locked-pool pot (for LATCH pairs it's swapped for LATCH on Montra first), and the launch itself opens the coin's Uniswap pool with it, so DEX sites can list the coin from its first block. Every roll after deepens the pool, locked for good. Pairs with another Latch coin: the fee goes to Latch and the pool opens on the first trade. Gas is paid in HYPE."
        : "HYPE pairs: the launch fee seeds the coin's locked-pool pot. Other pairs: it goes to Latch. Every coin's pot opens its Uniswap pool on the first roll and deepens it after, locked for good. Gas is paid in HYPE.";
      form.addEventListener("change", (e) => { if (["pair", "pairAddr"].includes(e.target.name)) checkPair(); });
      form.addEventListener("input", (e) => { if (e.target.name === "pairAddr") checkPair(); });
      if (info.v6) {
        document.getElementById("v6-box").hidden = false;
        latch6 = await latchV6().catch(() => null);
        if (latch6) form.querySelector('select[name="pair"] option[value="latch6"]').hidden = false;
        form.addEventListener("change", (e) => { if (["holders", "pair", "migDays"].includes(e.target.name)) { if (e.target.name === "holders") pairState.key = ""; v6Ui(); checkPair(); } }); // a pair is checked again against the pad the launch goes to
        v6Ui();
      }
      checkPair();
    } else if (info.snowball) {
      document.getElementById("split-bb-w").textContent = "rolls into the coin's locked Uniswap pool";
      document.getElementById("sh-bb-n").textContent = "Fee to locked pool";
      document.getElementById("lf-note").textContent = "The launch fee seeds the coin's locked-pool pot: its first roll opens the coin's Uniswap pool, so DEX sites list it, and every roll after deepens it. That liquidity is locked for good. Gas is paid in HYPE and shown by your wallet.";
    }
  }
}
const say = (items) => (steps.innerHTML = items.map(([c, t]) => `<li class="${c}">${t}</li>`).join(""));
form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const d = read();
  if (d.errs.length) return say(d.errs.map((t) => ["err", esc(t)]));
  if (info?.v4) { const bad = pfChecks(pfConfig(d)).filter((x) => x.status === "fail"); if (bad.length) return say(bad.map((x) => ["err", esc(`${x.title}: ${x.detail}`)])); }
  go.disabled = true;
  say([["now", "Confirm in your wallet"]]);
  try {
    if (info?.v4) {
      if (!wallet.account) await wallet.connect();
      d.payees = d.payees.map((p) => ({ ...p, to: p.to === "me" ? wallet.account : p.to }));
      if (d.vaultsOnly) { // the v6 pad takes only vault v2s from its factory as fee seats
        for (const [i, p] of d.payees.entries()) if (!(await isVaultV2(p.to))) throw new Error(`Wallet ${i + 1} (${p.to}) isn't a vault v2. A vaults-only coin's fee seats must be vault v2s made with the vault v2 signer.`);
      }
      d.dropCfg = { bps: 0, root: "0x" + "00".repeat(32), holdersOf: "0x0000000000000000000000000000000000000000", snapshotBlock: 0n };
      if (d.dropBps) { say([["now", "Taking the LATCH holder snapshot"]]); d.dropCfg = await snapshot(d.supply, d.dropBps); say([["done", "Snapshot taken"], ["now", "Confirm in your wallet"]]); }
      if (d.migrate) { // the wallet may have changed since the check: ask again for the wallet that signs
        const i = await oldCoinInfo(d.migrate.from, wallet.account);
        if (i.why) throw new Error(MIG_WHY[i.why] || "The migration contract refuses this coin.");
        if (i.allowed !== true) throw new Error("This wallet isn't the old coin's steward on the Latch Hub, so the pad would refuse the migration.");
      }
    }
    const r = await launch({ ...d, launchFee: info?.launchFee ?? 0n });
    say([["done", "Launched on Elysium"], ["done", `<a href="coin.html?c=${r.token}">Open your coin →</a> · <a href="${explorer("tx", r.tx)}" target="_blank" rel="noopener">transaction ↗︎</a>`]]);
    toast("Launched. Your coin is trading.");
  } catch (err) {
    say([["err", esc(explain(err))]]);
    go.disabled = false;
  }
});
