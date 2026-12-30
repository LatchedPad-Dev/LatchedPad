// Latch home, ported from the design. Markup and classes follow its components; rule data and
// maths come from its module (design/latch.ts). Live figures come from the existing chain code.
import { decodeEventLog } from "viem";
import { chrome, esc } from "../ui.js";
import { live, padInfo, listCoins, coinCount, recentTrades, WHYPE, pub, fmtNum, ago, short, RULES as CHAIN_RULES } from "../chain.js";
import { PAD_ABI, TOKEN_ABI, SNOW_PAD_ABI, PAIR_PAD_ABI, BUYBACK_ABI } from "../abi.js";
import { V5_PAD_ABI } from "../v5-abi.js";
import { V6_TOKEN_ABI } from "../v6-abi.js";
import { PAD_ADDRESS, SNOW_PAD, SNOWBALL, PAIRPAD, PAIR_PAD, IMPL, DEPLOYER, CHAIN, explorer, BUYBACK_ADDR, LATCH_ADDR, V3PAD, V3PADS_EARLIER, V4PAD, V5PAD, V6PAD, HUB, HUB2_ADDR, PQVAULT2, MOVER, RAISE } from "../config.js";
import { RULES, RULE_KEYS, CHECK_ORDER, SIM_DEFAULT_ENABLED, WEEKDAYS, FEES, fmt, refusalReason, simulateTransfer } from "../design/latch";
import { featured, coinPicture } from "../featured.js";
import { HACKATHON as HK, STATUS as HK_STATUS, fmtDate, winnerLabel, sortedWinners, nextMark, tickTo } from "../hackathon.js";

await chrome("home");
const $ = (id) => document.getElementById(id);

// the hackathon band: status, one line, and the winners once they are announced
if (HK.status !== "off") {
  const sec = $("hackathon");
  $("hk-h-status").textContent = HK.status === "soon" && HK.opens ? `Competition goes live ${fmtDate(HK.opens)}` : HK_STATUS[HK.status] || "";
  const mark = nextMark();
  if (mark) {
    const pad = (n) => String(n).padStart(2, "0");
    $("hk-h-count-l").textContent = mark.label;
    $("hk-h-count").hidden = false;
    tickTo(mark, (l) => { $("hk-h-count-v").textContent = `${l.d ? `${l.d}d ` : ""}${pad(l.h)}:${pad(l.m)}:${pad(l.s)}`; });
  }
  const until = (d, pre) => (d ? ` ${pre} ${fmtDate(d)}.` : ".");
  $("hk-h-line").textContent = {
    soon: `The competition goes live${HK.opens ? ` on ${fmtDate(HK.opens)}` : " soon"}. Design a coin with its own rules and launch it on Elysium, or build on the open-source repo.`,
    open: `Entries are open${HK.closes ? until(HK.closes, "until").slice(0, -1) : HK.until ? ` ${HK.until}` : ""}. Design a coin with its own rules and launch it on Elysium, or build on the open-source repo.`,
    judging: `Entries are closed and the judges are at work. Winners are announced${until(HK.results, "on")}`,
    done: "The 15 winners: the top three overall, then two in each category.",
  }[HK.status] || "";
  if (HK.winners.length) {
    const ol = $("hk-h-winners");
    ol.innerHTML = sortedWinners().map((w) => `<li class="border-r border-b border-ink-foreground/50 bg-background p-5 text-foreground md:p-6">
      <p class="eyebrow text-ink">${esc(winnerLabel(w))}</p>
      <p class="mt-3 font-serif text-3xl leading-none">${esc(w.name || "Unnamed coin")}${w.symbol ? ` <span class="font-mono text-sm text-fg-2">$${esc(w.symbol)}</span>` : ""}</p>
      ${w.team ? `<p class="mt-2 font-mono text-[0.72rem] text-fg-2">by ${esc(w.team)}</p>` : ""}
      ${/^0x[0-9a-fA-F]{40}$/.test(w.token || "") ? `<a href="scan?c=${w.token}" class="eyebrow mt-4 inline-block border-b border-foreground pb-0.5 hover:text-ink">LatchScan →</a>` : ""}</li>`).join("");
    ol.hidden = false;
  }
  sec.hidden = false;
}
const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;

// The live feed: real trades on Latch's curves, read from Elysium. Each one passed every rule its coin has (a refused
// transfer reverts, so it never reaches the chain). It cycles the latest dozen and checks for new ones every 30s.
const symbols = new Map();
const symbolOf = (t) => symbols.get(t.toLowerCase()) || pub.readContract({ address: t, abi: TOKEN_ABI, functionName: "symbol" }).then((s) => (symbols.set(t.toLowerCase(), s), s)).catch(() => short(t));
let feed = [], feedAt = 0, newest = null;
async function loadFeed() {
  if (!live() || document.hidden) return;
  try {
    // the last half day or so first; on a quiet day, everything since the first launch, so the strip shows the latest trades there are
    let ts = (await recentTrades(undefined, 400_000n)).slice(0, 12);
    if (!ts.length && !newest) ts = (await recentTrades(undefined, 10n ** 12n)).slice(0, 12);
    for (const t of ts) t.sym = await symbolOf(t.token);
    if (!ts.length) { if (newest) return; $("feed-last").innerHTML = `<span class="opacity-70">No trades yet. The first one shows here.</span>`; return; }
    if (ts[0].tx !== newest) { newest = ts[0].tx; feed = ts; feedAt = 0; feedTick(); }
  } catch { /* keep the last feed */ }
}
function feedTick() {
  if (document.hidden || !feed.length) return;
  const t = feed[feedAt % feed.length]; feedAt++;
  const el = $("feed-last");
  el.title = `Block ${t.block}`;
  el.innerHTML = `<a href="${explorer("tx", t.tx)}" target="_blank" rel="noopener" title="See it in the explorer">${t.isBuy ? "Buy" : "Sell"} ${fmtNum(t.tokens)} $${esc(t.sym)}</a>`;
}
loadFeed(); setInterval(loadFeed, 30_000); setInterval(feedTick, 4500);

// the rule library
let active = "max";
const chosen = new Set();
const values = Object.fromEntries(RULE_KEYS.map((k) => [k, RULES[k].probe.initial]));
function paintRule() {
  const rule = RULES[active], value = values[active], ok = rule.probe.test(value), p = rule.probe;
  $("rl-title").textContent = rule.name;
  const r = $("rl-range"); r.min = p.min; r.max = p.max; r.step = p.step; r.value = value;
  $("rl-label").textContent = p.label; $("rl-out").textContent = p.show(value);
  $("rl-verdict").className = `mt-1 font-serif text-[2.6rem] leading-[1.05] ${ok ? "text-ink" : "text-refuse"}`;
  $("rl-verdict").textContent = ok ? "It settles." : "Refused.";
  $("rl-say").textContent = `The coin's setting: ${rule.note}`;
  $("rl-code").textContent = rule.code;
  for (const li of $("rl-list").children) {
    const k = li.dataset.k, isActive = k === active, on = chosen.has(k);
    li.querySelector("h3").classList.toggle("text-ink", isActive);
    const b = li.querySelector(".rl-add"); b.setAttribute("aria-pressed", String(on)); b.textContent = on ? "Added" : "Add";
    b.className = `rl-add border-[1.5px] px-3.5 py-1.5 text-[0.95rem] font-medium transition-colors ${on ? "border-ink bg-ink text-ink-foreground" : "border-foreground hover:bg-foreground hover:text-background"}`;
  }
  const picked = RULE_KEYS.filter((k) => chosen.has(k));
  $("rl-count").textContent = picked.length; $("rl-count-l").textContent = picked.length === 1 ? "rule chosen" : "rules chosen";
  $("rl-go").href = picked.length ? `launch.html?rules=${picked.join(",")}` : "launch.html";
}
$("rl-list").innerHTML = RULE_KEYS.map((k) => { const r = RULES[k]; return `<li data-k="${k}" class="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-6 gap-y-1 border-t border-hairline py-4 md:grid-cols-[13rem_minmax(0,1fr)_auto]">
  <h3 class="font-serif text-[1.85rem] leading-tight"><button type="button" class="rl-pick text-left">${esc(r.name)}</button></h3><p class="text-fg-2 max-md:order-3 max-md:col-span-2">${esc(r.what)}</p>
  <button type="button" class="rl-add" aria-pressed="false" aria-label="Add ${esc(r.name)}">Add</button>
</li>`; }).join("");
for (const li of $("rl-list").children) {
  const set = () => { if (active !== li.dataset.k) { active = li.dataset.k; paintRule(); } };
  li.addEventListener("pointermove", (e) => { if (e.movementX || e.movementY) set(); }); // a real move: scrolling under a still mouse picks nothing
  li.addEventListener("focusin", set);
  li.querySelector(".rl-pick").addEventListener("click", set);
  li.querySelector(".rl-add").addEventListener("click", () => { active = li.dataset.k; chosen.has(active) ? chosen.delete(active) : chosen.add(active); paintRule(); });
}
$("rl-range").addEventListener("input", (e) => { values[active] = Number(e.target.value); paintRule(); });
paintRule();

// the simulator
const enabled = { ...SIM_DEFAULT_ENABLED };
const t = { kind: "buy", amount: 2_500_000, receiverHolds: 4_000_000, daysSinceLaunch: 20, weekday: 2, hourUtc: 15 };
const KINDS = [["buy", "Buy from curve"], ["send", "Wallet to wallet"], ["sell", "Sell to curve"]];
const range = (id, label) => `<label class="block"><span class="rg"><span>${label}</span><output id="${id}-o"></output></span><input id="${id}" type="range" class="mt-1 text-foreground"></label>`;
$("sim-rules").innerHTML = RULE_KEYS.map((k) => `<label class="flex cursor-pointer items-center gap-3 border-b border-hairline py-2.5"><input type="checkbox" data-k="${k}" class="size-4 accent-(--ink)" ${enabled[k] ? "checked" : ""}><span class="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-3"><b class="truncate font-medium">${esc(RULES[k].name)}</b><small class="text-sm text-fg-2">${esc(RULES[k].simSetting)}</small></span></label>`).join("");
$("sim-kind").innerHTML = KINDS.map(([k, l]) => `<button type="button" data-k="${k}" class="px-2 py-3 text-sm font-medium leading-tight not-last:border-r not-last:border-foreground">${l}</button>`).join("");
$("sim-r1").innerHTML = `<div class="space-y-5">${range("s-amt", "Amount")}${range("s-bal", "Receiver already holds")}</div>`;
$("sim-r2").innerHTML = range("s-age", "Days since launch") + range("s-day", "Day") + range("s-hr", "Hour, UTC");
const RNG = { "s-amt": ["amount", 500, 8_000_000, 500, (v) => fmt(v)], "s-bal": ["receiverHolds", 0, 24_000_000, 500_000, (v) => fmt(v)], "s-age": ["daysSinceLaunch", 0, 40, 1, (v) => `day ${v}`], "s-day": ["weekday", 0, 6, 1, (v) => WEEKDAYS[v] ?? ""], "s-hr": ["hourUtc", 0, 23, 1, (v) => `${String(v).padStart(2, "0")}:00`] };
for (const [id, [key, min, max, step]] of Object.entries(RNG)) { const el = $(id); el.min = min; el.max = max; el.step = step; el.value = t[key]; el.addEventListener("input", () => { t[key] = Number(el.value); runId++; simPaint(null); }); }
$("sim-rules").addEventListener("change", (e) => { const c = e.target.closest("input"); if (c) { enabled[c.dataset.k] = c.checked; runId++; simPaint(null); } });
$("sim-kind").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) { t.kind = b.dataset.k; runId++; simPaint(null); } });
let runId = 0;
// the drawing: a coin on a rail, one gate per rule. A gate lifts for a pass, stays down in vermilion for a refusal, and
// is only dotted when its rule is off.
const GATE_START = 30, GATE_END = 872, gateX = (i) => 112 + i * 112;
function drawGates(gates, x, from, to) {
  const post = (c, on) => [c - 32, c + 26].map((p) => `<rect x="${p}" y="44" width="6" height="86" ${on ? 'fill="url(#gh)"' : 'stroke-dasharray="2 4"'}/>`).join("");
  const body = gates.map((g, i) => {
    const c = gateX(i), open = g.result === "pass" && x > c - 26, bad = g.result === "fail" && x > c - 60, y = open ? 30 : 92, ink = bad ? "var(--refuse)" : "currentColor";
    return `<text x="${c}" y="18" text-anchor="middle" stroke="none" class="g-t ${g.on ? "" : "off"}">${esc(g.label)}</text><g ${g.on ? "" : 'opacity=".45"'}>${post(c, g.on)}${g.on ? `<rect x="${c - 36}" y="${y}" width="72" height="11" fill="${bad ? "url(#gr)" : "url(#gh)"}" stroke="${ink}" stroke-width="1.6"/>` : ""}</g>`;
  }).join("");
  $("sim-scene").innerHTML = `<svg viewBox="0 0 900 176" fill="none" stroke="currentColor" stroke-width="1.2" class="text-ink"><defs><pattern id="gh" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="4" height="4" fill="var(--field)" stroke="none"/><path d="M0 0V4" stroke-width="1.1"/></pattern><pattern id="gr" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="4" height="4" fill="var(--field)" stroke="none"/><path d="M0 0V4" stroke="var(--refuse)" stroke-width="1.8"/></pattern></defs>
<rect x="6" y="130" width="888" height="9" fill="url(#gh)"/>${body}<image href="img/art/coin.webp" x="${x - 24}" y="84" width="48" height="48"/><text x="6" y="164" stroke="none" class="g-s">${from}</text><text x="894" y="164" text-anchor="end" stroke="none" class="g-s">${to}</text></svg>`;
  const box = $("sim-scene"); // on a phone the track is wider than the screen: it slides along with the coin
  if (box.scrollWidth > box.clientWidth) box.scrollLeft = (x / 900) * box.scrollWidth - box.clientWidth / 2;
}
function simPaint(x) {
  for (const [id, [key, , , , show]] of Object.entries(RNG)) $(`${id}-o`).textContent = show(t[key]);
  for (const b of $("sim-kind").children) { const on = b.dataset.k === t.kind; b.setAttribute("aria-pressed", String(on)); b.classList.toggle("bg-foreground", on); b.classList.toggle("text-background", on); b.classList.toggle("hover:bg-paper-2", !on); }
  const steps = simulateTransfer(t, enabled), failIndex = steps.findIndex((s) => s.result === "fail"), failed = failIndex >= 0;
  const restX = failed ? gateX(failIndex) - 52 : GATE_END, running = x !== null;
  drawGates(CHECK_ORDER.map((key, i) => ({ label: RULES[key].name, on: enabled[key], result: steps[i]?.result })), x ?? restX, t.kind === "buy" ? "From the curve" : "From a wallet", t.kind === "sell" ? "To the curve" : "To a wallet");
  const passCount = steps.filter((s) => s.result === "pass").length, failRule = failed ? steps[failIndex]?.rule : undefined;
  $("sim-out").innerHTML = running ? "Checking…" : failRule
    ? `<b class="mr-2 bg-refuse px-2 py-0.5 font-serif text-xl font-normal text-ink-foreground">Refused by ${esc(RULES[failRule].name.toLowerCase())}.</b>${esc(refusalReason(failRule, t))}. The transfer reverts and nothing moves.`
    : `<b class="mr-2 bg-ink px-2 py-0.5 font-serif text-xl font-normal text-ink-foreground">Settles.</b>${passCount} ${passCount === 1 ? "rule" : "rules"} checked, in the contract's order, and every one passed.`;
  return restX;
}
$("sim-go").addEventListener("click", () => {
  if (reduce) return;
  const id = ++runId, started = performance.now(), restX = simPaint(null);
  const tick = (now) => { if (id !== runId) return; const next = GATE_START + (now - started) * 0.34; if (next < restX) { simPaint(next); requestAnimationFrame(tick); } else simPaint(null); };
  requestAnimationFrame(tick);
});
simPaint(null);
$("sim-scene").setAttribute("aria-label", "A coin on a rail with seven gates, one for each rule. The result is written below.");

// the fee: what a launch on today's launchers lets a creator choose (0.1% to 3%, split four ways after Latch's 0.1% of volume)
const LATCH_CUT = 0.1;
const bbVal = (id) => Number($(id).value);
function bbPaint(moved) {
  // the three shares can't pass 100%: whichever was moved wins, and the others give way
  const ids = ["bb-me", "bb-hold", "bb-burn"];
  let over = ids.reduce((a, k) => a + bbVal(k), 0) - 100;
  for (const k of [...ids].reverse()) if (over > 0 && k !== moved) { const cut = Math.min(over, bbVal(k)); $(k).value = String(bbVal(k) - cut); over -= cut; }
  const fee = bbVal("bb-fee"), [me, hold, burn] = ids.map(bbVal), pool = 100 - me - hold - burn, rest = Math.max(0, fee - LATCH_CUT);
  $("bb-fee-o").textContent = `${fee.toFixed(1)}%`;
  ids.forEach((k) => { $(`${k}-o`).textContent = `${bbVal(k)}%`; });
  const row = (l, d, v) => `<div class="fee-r"><h3 class="h3">${l}</h3><p class="text-fg-2">${d}</p><span class="num">${v.toFixed(3).replace(/0$/, "")}</span></div>`;
  $("bb-split").innerHTML = row("Latch", "0.1% of the trade, taken first", Math.min(fee, LATCH_CUT)) + row("Holders", "Paid every half hour to wallets with at least 1% of the coins in circulation", (rest * hold) / 100)
    + row("Creator", "Split between up to five wallets", (rest * me) / 100) + row("Burn", "Buys the coin back and burns it", (rest * burn) / 100) + row("Locked pool", "What you don't assign, added as liquidity nobody can take out", (rest * pool) / 100);
}
for (const id of ["bb-fee", "bb-me", "bb-hold", "bb-burn"]) $(id).addEventListener("input", () => bbPaint(id));
bbPaint();
// the LATCH buyback wallets: totals read from chain
async function lbbPaint() {
  if (!BUYBACK_ADDR) return;
  const second = V5PAD?.buyback, B = (address, functionName) => pub.readContract({ address, abi: BUYBACK_ABI, functionName });
  try {
    const of = (a) => Promise.all([B(a, "buys"), B(a, "totalHypeSpent"), B(a, "totalLatchBought"), B(a, "totalLatchBurned"), pub.getBalance({ address: a })]);
    const [a, b, shared] = await Promise.all([of(BUYBACK_ADDR), second ? of(second).catch(() => null) : null, B(BUYBACK_ADDR, "totalLatchShared")]);
    const sum = (i) => a[i] + (b ? b[i] : 0n);
    $("lbb").hidden = false;
    $("lbb-addr").href = explorer("address", BUYBACK_ADDR);
    if (second) $("lbb2-addr").href = explorer("address", second);
    $("lbb-buys").textContent = String(sum(0));
    $("lbb-spent").textContent = fmtNum(sum(1), 4);
    $("lbb-bought").textContent = fmtNum(sum(2));
    $("lbb-burned").textContent = fmtNum(sum(3));
    $("lbb-shared").textContent = fmtNum(shared);
    $("lbb-hype").textContent = fmtNum(sum(4), 4);
  } catch { /* the panel stays hidden if the chain can't be read */ }
}
lbbPaint();

// documentation
const sig = (f) => `${f.name}(${f.inputs.map((i) => i.type).join(", ")})${f.outputs?.length ? ` → ${f.outputs.map((o) => o.type).join(", ")}` : ""}`;
const fnItems = (abi) => abi.filter((x) => x.type === "function" && !/^[A-Z_]+$/.test(x.name)).sort((a, b) => a.name.localeCompare(b.name)).map((f) => [f.stateMutability === "view" || f.stateMutability === "pure" ? "read" : "write", sig(f)]);
const fnList = (title, items) => `<div><h3 class="h3 mb-3">${title}</h3><ul class="border-t border-foreground font-mono text-[0.72rem]">${items.map(([kind, s]) => `<li class="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-3 border-b border-hairline py-2 transition-colors hover:bg-paper-2"><span class="${kind === "read" ? "text-fg-3" : kind === "event" ? "text-foreground" : "text-ink"}">${kind}</span><code class="break-words">${esc(s)}</code></li>`).join("")}</ul></div>`;
$("fns").innerHTML = fnList("LatchPadV5 · functions", fnItems(V5_PAD_ABI))
  + fnList("The coin · functions", fnItems(V6_TOKEN_ABI.filter((f) => !/^(initialize|pad[A-Z]\w*)$/.test(f.name || ""))))
  + fnList("Events", V5_PAD_ABI.filter((x) => x.type === "event").map((e) => ["event", `${e.name}(${e.inputs.map((i) => i.name).join(", ")})`]));
async function contracts() {
  const v = (name, o, k) => (o?.[k] ? [[name, o[k]]] : []);
  const rows = [...v("Launcher v5", V5PAD, "pad"), ...v("Launcher v6", V6PAD, "pad"), ...v("Hub v2", HUB2_ADDR, "hub"), ...v("The Hub", HUB, "hub"), ["LATCH", LATCH_ADDR], ...v("Holder drops", V5PAD, "drop"), ...v("LATCH buyback", V5PAD, "buyback"), ...v("Vault factory", PQVAULT2, "factory"), ...v("Move in", MOVER, "address"), ...v("Raise", RAISE, "raise"),
    ...v("Launcher v4", V4PAD, "pad"), ...v("Launcher v3", V3PAD, "pad"), ...V3PADS_EARLIER.map((o) => ["First v3", o.pad]), ...v("Pairing", PAIRPAD, "pad"), ...v("Snowball", SNOWBALL, "pad"), ["Launcher v1", PAD_ADDRESS], ...(BUYBACK_ADDR ? [["First buyback", BUYBACK_ADDR]] : []), ["Deployer", DEPLOYER]];
  const codes = await Promise.all(rows.map(([, a]) => pub.getCode({ address: a }).catch(() => null)));
  $("contracts").innerHTML = rows.map(([k, a], i) => `<div class="grid gap-x-6 gap-y-1 border-b border-hairline py-3 sm:grid-cols-[7rem_minmax(0,1fr)]"><dt class="pt-0.5 text-fg-2">${k}</dt><dd class="min-w-0"><a href="${explorer("address", a)}" target="_blank" rel="noopener" class="font-mono text-xs break-all underline-offset-4 hover:text-ink hover:underline">${a} ↗</a><small data-slot="contract-status-${k}" class="block font-mono text-[0.7rem] text-fg-3">${k === "Deployer" ? "deployed the contracts · receives Latch's fee on the earlier launchers" : codes[i] && codes[i] !== "0x" ? `deployed · ${(codes[i].length - 2) / 2} bytes of code` : "not deployed yet"}</small></dd></div>`).join("")
    + `<div class="grid gap-x-6 gap-y-1 border-b border-hairline py-3 sm:grid-cols-[7rem_minmax(0,1fr)]"><dt class="pt-0.5 text-fg-2">Chain</dt><dd class="font-mono text-xs">${esc(CHAIN.name)} · ${CHAIN.id} · gas in HYPE</dd></div>`;
}
$("verify").addEventListener("submit", async (e) => {
  e.preventDefault();
  const h = $("v-hash").value.trim(), out = $("v-out");
  if (!/^0x[0-9a-fA-F]{64}$/.test(h)) { out.innerHTML = `<p class="text-refuse">That isn't a transaction hash: 0x followed by 64 hex characters.</p>`; return; }
  out.innerHTML = `<p class="text-fg-2">Reading Elysium…</p>`;
  try {
    const r = await pub.getTransactionReceipt({ hash: h });
    const abiOf = { [PAD_ADDRESS.toLowerCase()]: PAD_ABI, ...(SNOW_PAD ? { [SNOW_PAD.toLowerCase()]: SNOW_PAD_ABI } : {}), ...(PAIR_PAD ? { [PAIR_PAD.toLowerCase()]: PAIR_PAD_ABI } : {}) };
    const ev = r.logs.filter((l) => abiOf[l.address.toLowerCase()]).map((l) => { try { return decodeEventLog({ abi: abiOf[l.address.toLowerCase()], data: l.data, topics: l.topics }); } catch { return null; } }).filter(Boolean);
    const say = (x) => { const a = x.args;
      if (x.eventName === "Launched") return `Launched <b>${esc(a.name)}</b> ($${esc(a.symbol)}) at <a class="underline" href="coin.html?c=${a.token}">${short(a.token)}</a>`;
      if (x.eventName === "Trade") return `${a.isBuy ? "Bought" : "Sold"} ${fmtNum(a.tokens)} of ${short(a.token)} for ${fmtNum(a.hype, 6)} HYPE (fee ${fmtNum(a.fee, 6)})`;
      if (x.eventName === "PaidOut") return `Paid ${fmtNum(a.paid, 6)} in holder rewards for ${short(a.token)} to ${a.holders} holder${a.holders === 1n ? "" : "s"}`;
      if (x.eventName === "Rolled") return `Rolled ${fmtNum(a.hype ?? a.amount, 6)} of ${short(a.token)}'s locked-pool pot into its Uniswap pool (${fmtNum(a.tokensAdded)} coins + ${fmtNum(a.whypeAdded ?? a.quoteAdded, 6)} pair tokens added)`;
      if (x.eventName === "BoughtBack") return `Bought back and burned ${fmtNum(a.tokensBurned)} of ${short(a.token)} for ${fmtNum(a.hype, 6)} HYPE`;
      if (x.eventName === "CreatorPaid") return `Paid ${fmtNum(a.amount, 6)} HYPE in creator fees to ${short(a.to)}`;
      return x.eventName; };
    out.innerHTML = `<dl class="border-t border-foreground">${[["Status", `${r.status === "success" ? "Succeeded" : "Reverted"} · block ${r.blockNumber}`], ["From", r.from], ["To", r.to ?? "contract creation"], ["LatchPad", ev.length ? ev.map(say).join("<br>") : "No LatchPad events in this transaction."]].map(([k, v]) => `<div class="grid gap-3 border-b border-hairline py-2 sm:grid-cols-[7rem_minmax(0,1fr)]"><dt class="text-fg-2">${k}</dt><dd class="break-all">${v}</dd></div>`).join("")}</dl><p class="mt-3"><a class="underline" href="${explorer("tx", h)}" target="_blank" rel="noopener">Open in the explorer ↗</a></p>`;
  } catch { out.innerHTML = `<p class="text-refuse">Elysium has no transaction with that hash.</p>`; }
});

// live chain state into the slots
let coins = [];
const capOf = (c) => `${fmtNum(c.mcapE18)} ${c.unit || "HYPE"}`;
const rulesOf = (c) => { const r = CHAIN_RULES.filter((x) => c.claims.flags & x.flag).map((x) => x.name || x.short), n = (c.modules || 0); if (n) r.push(`${n} from the library`); return r.length ? r.join(", ") : "No transfer rules"; };
const coinRow = (c) => `<a href="coin.html?c=${c.address}" class="coin-r"><span class="pic" data-pic="${c.address}"></span><span><b class="n">${esc(c.name)}</b><small>$${esc(c.symbol)}, ${ago(c.launched)}</small></span><span class="rules">${esc(rulesOf(c))}</span><span class="cap"><span class="num">${capOf(c)}</span></span><span class="vol">${plur(c.curve.trades, "trade")}<small>${fmtNum(c.curve.volume)} ${esc(c.unit || "HYPE")} traded</small></span><span class="sold text-fg-2">${c.sold.toFixed(1)}% sold<span class="bar block"><i style="width:${Math.min(100, c.sold)}%"></i></span></span><span class="go">Open</span></a>`;
const plur = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
// the coins that have a drawing of their own stand on the line above the list
function lineup(own) {
  const box = $("lineup"); box.hidden = !own.length; if (!own.length) return;
  const text = ({ f, c }) => `<div class="line-c"><h3 class="h3"><a href="coin.html?c=${c.address}" class="hover:text-ink">${esc(c.name)}</a></h3><p class="mt-1 text-ink">${esc(f.tag || "")}</p><dl>${(f.rows || []).slice(0, 4).map(([a, b]) => `<div><dt>${esc(a)}</dt><dd>${esc(b)}</dd></div>`).join("")}</dl><p class="foot"><span class="mc"><span class="text-fg-2">Market cap</span><span class="num text-[1.65rem] leading-none">${capOf(c)}</span></span><a href="coin.html?c=${c.address}" class="text-ink">Open</a></p></div>`;
  const pic = ({ f, c }) => `<a href="coin.html?c=${c.address}" class="pic" aria-label="${esc(c.name)}" style="--h:${Number(f.h) || 96}%"><img src="${f.img}" alt="Engraving of ${esc(c.name)}" loading="lazy"></a>`;
  if (own.length === 1) { box.innerHTML = `<div class="wrap"><div class="line-one">${pic(own[0])}${text(own[0])}</div></div>`; return; }
  // on phones two stand side by side; on wide screens up to four
  const cols = matchMedia("(max-width:52rem)").matches ? 2 : Math.min(4, own.length);
  box.innerHTML = Array.from({ length: Math.ceil(own.length / cols) }, (_, i) => own.slice(i * cols, i * cols + cols)).map((g) => `<div class="line-art${cols === 2 ? " mt-8" : ""}"><div class="wrap line-grid" style="--n:${cols}">${g.map(pic).join("")}</div></div><div class="wrap line-grid" style="--n:${cols}">${g.map(text).join("")}</div>`).join("");
}
let mine = [];
matchMedia("(max-width:52rem)").addEventListener("change", () => lineup(mine));
async function paintCoins() {
  const g = $("coin-grid"), fs = await featured();
  mine = fs.map((f) => ({ f, c: coins.find((c) => c.address.toLowerCase() === f.address.toLowerCase()) })).filter((x) => x.c);
  const rest = coins.filter((c) => !mine.some((m) => m.c === c));
  $("ex-note").textContent = mine.length ? "The rules are the lock on the collar. Each coin wears its own, and nobody can take them off." : coins.length ? "Read live from Elysium. Open one to see its rules, its market and its agent." : "Waiting for the first launch.";
  lineup(mine);
  g.className = "coins";
  g.innerHTML = rest.map(coinRow).join("") || (coins.length ? "" : `<div class="py-8"><h3 class="h3">No coins to show right now.</h3><p class="mt-3 max-w-xl text-lg text-fg-2">Every coin launched shows up here within a block, with its market and the rules it carries.</p><a href="launch.html" class="btn mt-6">Launch a coin</a></div>`);
  for (const c of rest) coinPicture(c).then((h) => { const e = g.querySelector(`[data-pic="${c.address}"]`); if (e) e.innerHTML = h; });
}
// shrink a big stat number until it fits its box (long figures used to spill into the next box)
function fit(el) {
  if (!el) return;
  el.style.fontSize = "";
  let px = parseFloat(getComputedStyle(el).fontSize);
  while (el.scrollWidth > el.clientWidth && px > 20) { px -= 2; el.style.fontSize = px + "px"; el.style.lineHeight = "1.1"; }
}
addEventListener("resize", () => { for (const id of ["lv-coins", "lv-rules", "lv-trades", "lv-fees", "lv-burn"]) fit($(id)); });
async function loadLive() {
  if (!live()) { $("lv-note").textContent = "LatchPad isn't on Elysium yet, so there is nothing to count. These figures read from the chain from its first block; none of them is simulated."; paintCoins(); return; }
  const [list, total] = await Promise.all([listCoins(48).catch(() => []), coinCount().catch(() => null)]);
  coins = list.sort((a, b) => b.launched - a.launched);
  const sum = (f) => coins.reduce((a, c) => a + f(c), 0n);
  const pop = (x) => { let n = 0; while (x) { n += x & 1; x >>= 1; } return n; };
  $("lv-coins").textContent = (total ?? coins.length).toLocaleString("en-US");
  // built-in rules (claims) plus each v3 coin's rule modules
  $("lv-rules").textContent = coins.reduce((a, c) => a + pop(c.claims.flags) + (c.modules || 0), 0).toLocaleString("en-US");
  $("lv-trades").textContent = coins.reduce((a, c) => a + c.curve.trades, 0).toLocaleString("en-US");
  $("feed-pass").textContent = $("lv-trades").textContent;
  // fees are paid in each coin's own pair token at its own rate (volume is counted before the fee): HYPE here,
  // other pairs (LATCH, …) listed under it, never added in as HYPE
  const feeOf = (c) => (c.curve.volume * BigInt(c.pair ? c.curve.feeBps : 100)) / 10_000n;
  const isHype = (c) => !c.pair || c.quote?.toLowerCase() === WHYPE.toLowerCase();
  $("lv-fees").textContent = fmtNum(sum((c) => (isHype(c) ? feeOf(c) : 0n)), 4);
  const other = new Map();
  for (const c of coins) if (!isHype(c) && c.curve.volume > 0n) other.set(c.unit, (other.get(c.unit) || 0n) + feeOf(c));
  $("lv-fees-x").textContent = [...other].map(([u, v]) => `+ ${fmtNum(v)} ${String(u).toUpperCase()}`).join(" · ");
  $("lv-burn").textContent = fmtNum(sum((c) => c.curve.burned));
  for (const id of ["lv-coins", "lv-rules", "lv-trades", "lv-fees", "lv-burn"]) fit($(id));
  const shown = coins.length < (total ?? 0) ? `the ${coins.length} newest coins` : "every coin";
  $("lv-note").textContent = `Read from Elysium just now, across ${shown}. A refused transfer reverts, so the chain keeps no record of it to count.`;
  paintCoins();
}
loadLive().catch(() => { $("lv-note").textContent = "Elysium didn't answer. Reload to try again."; paintCoins(); });
// fifteen addresses to check: only once the section is near
new IntersectionObserver((es, o) => { if (es.some((e) => e.isIntersecting)) { o.disconnect(); contracts(); } }, { rootMargin: "600px" }).observe($("contracts"));
