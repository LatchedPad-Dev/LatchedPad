// Latch home, ported from the design. Markup and classes follow its components; rule data and
// maths come from its module (design/latch.ts), drawings from its ASCII modules (copied as they
// are). Live figures come from the existing chain code.
import { decodeEventLog } from "viem";
import { chrome, esc } from "../ui.js";
import { live, padInfo, listCoins, coinCount, recentTrades, WHYPE, pub, fmtNum, ago, short, RULES as CHAIN_RULES } from "../chain.js";
import { PAD_ABI, TOKEN_ABI, SNOW_PAD_ABI, PAIR_PAD_ABI, BUYBACK_ABI } from "../abi.js";
import { PAD_ADDRESS, SNOW_PAD, SNOWBALL, PAIRPAD, PAIR_PAD, IMPL, DEPLOYER, CHAIN, explorer, BUYBACK_ADDR, BUYBACK_BLOCK, LATCH_ADDR } from "../config.js";
import { RULES, RULE_KEYS, CHECK_ORDER, SIM_DEFAULT_ENABLED, WEEKDAYS, FEES, fmt, refusalReason, simulateTransfer, buybackFigures, signedPct } from "../design/latch";
import { LATCH_ROWS, renderLatch } from "../design/ascii-latch";
import { GATE_END, GATE_START, gateCol, renderGates } from "../design/ascii-gates";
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
    open: `Entries are open${until(HK.closes, "until").slice(0, -1)}. Design a coin with its own rules and launch it on Elysium, or build on the open-source repo.`,
    judging: `Entries are closed and the judges are at work. Winners are announced${until(HK.results, "on")}`,
    done: "The 15 winners: the top three overall, then two in each category.",
  }[HK.status] || "";
  if (HK.winners.length) {
    const ol = $("hk-h-winners");
    ol.innerHTML = sortedWinners().map((w) => `<li class="border-r border-b border-foreground bg-background p-5 md:p-6">
      <p class="eyebrow text-ink">${esc(winnerLabel(w))}</p>
      <p class="mt-3 font-serif text-3xl leading-none">${esc(w.name || "Unnamed coin")}${w.symbol ? ` <span class="font-mono text-sm text-fg-2">$${esc(w.symbol)}</span>` : ""}</p>
      ${w.team ? `<p class="mt-2 font-mono text-[0.72rem] text-fg-2">by ${esc(w.team)}</p>` : ""}
      ${/^0x[0-9a-fA-F]{40}$/.test(w.token || "") ? `<a href="scan?c=${w.token}" class="eyebrow mt-4 inline-block border-b border-foreground pb-0.5 hover:text-ink">LatchScan →</a>` : ""}</li>`).join("");
    ol.hidden = false;
  }
  sec.hidden = false;
}
const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;

// the opening: hanging ASCII hooks and the live trade feed
const WIDE_HOOKS = [
  { at: "left:calc(var(--u) * -1.5)", size: 1, line: 13, phase: 0, delay: 0.1, reacts: true },
  { at: "left:calc(var(--u) * 1)", size: 0.5, line: 5, phase: 2.1, delay: 0.45 },
  { at: "right:calc(var(--u) * -1)", size: 0.85, line: 7, phase: 3.7, delay: 0.25 },
  { at: "right:calc(var(--u) * 15.5)", size: 0.45, line: 16, phase: 5.2, delay: 0.6 },
];
const NARROW_HOOKS = [
  { at: "left:calc(50% - var(--u) * 12)", size: 1, line: 4, phase: 0, delay: 0.1, reacts: true },
  { at: "left:3%", size: 0.65, line: 2, phase: 2.1, delay: 0.35 },
  { at: "right:0", size: 0.65, line: 12, phase: 3.7, delay: 0.5 },
];
const REST = { time: 0, sway: 0, gate: 0.05 };
const hooks = [];
function hang(host, list, labelled) {
  host.innerHTML = list.map((h) => `<div class="hook-drop absolute top-0" style="${h.at};font-size:calc(var(--u) * ${h.size});animation-delay:${h.delay}s"><pre ${h.reacts && labelled ? 'role="img" aria-label="A latch-hook drawn in text characters. Its gate swings open when a transfer passes and stays shut when one is refused."' : 'aria-hidden="true"'} class="m-0 font-mono leading-none font-medium text-ink transition-colors duration-200 select-none data-[refused=true]:text-refuse"></pre></div>`).join("");
  [...host.querySelectorAll("pre")].forEach((pre, i) => {
    const h = list[i];
    pre.textContent = renderLatch({ ...REST, line: h.line });
    hooks.push({ pre, ...h, gate: REST.gate, lean: 0, openUntil: 0, shookAt: -10, reach: LATCH_ROWS / (LATCH_ROWS + h.line), visible: true });
  });
}
hang($("hooks-wide"), WIDE_HOOKS, true);
hang($("hooks-narrow"), NARROW_HOOKS, false);
if (!reduce) {
  let last = 0, pointer = 0;
  addEventListener("pointermove", (e) => { pointer = e.clientX / innerWidth - 0.5; }, { passive: true });
  const io = new IntersectionObserver((es) => { for (const e of es) { const h = hooks.find((x) => x.pre === e.target); if (h) h.visible = e.isIntersecting; } });
  hooks.forEach((h) => io.observe(h.pre));
  const frame = (ms) => {
    requestAnimationFrame(frame);
    if (ms - last < 33) return;
    last = ms;
    for (const h of hooks) {
      if (!h.visible || !h.pre.offsetParent) continue;
      const t = ms / 1000 + h.phase;
      const target = t < h.openUntil ? 1 : 0.05 + 0.04 * Math.sin(t * 0.8);
      h.gate += (target - h.gate) * 0.2;
      h.lean += (pointer * 0.07 - h.lean) * 0.06;
      const since = t - h.shookAt;
      const shake = since < 1.2 ? 0.045 * Math.exp(-since * 5) * Math.sin(since * 42) : 0;
      h.pre.textContent = renderLatch({ time: t, sway: (0.03 * Math.sin(t * 0.9) + h.lean + shake) * h.reach, gate: h.gate, line: h.line });
    }
  };
  requestAnimationFrame(frame);
}
// The live feed: real trades on Latch's curves, read from Elysium. Each one passed every rule its coin has (a refused
// transfer reverts, so it never reaches the chain). It cycles the latest dozen and checks for new ones every 30s.
const symbols = new Map();
const symbolOf = (t) => symbols.get(t.toLowerCase()) || pub.readContract({ address: t, abi: TOKEN_ABI, functionName: "symbol" }).then((s) => (symbols.set(t.toLowerCase(), s), s)).catch(() => short(t));
let feed = [], feedAt = 0, newest = null;
async function loadFeed() {
  if (!live() || document.hidden) return;
  try {
    const ts = (await recentTrades(undefined, 400_000n)).slice(0, 12);
    for (const t of ts) t.sym = await symbolOf(t.token);
    if (!ts.length) { $("feed-last").innerHTML = `<span class="text-fg-3">no trades yet · the first one shows here_</span>`; return; }
    if (ts[0].tx !== newest) { newest = ts[0].tx; feed = ts; feedAt = 0; feedTick(); }
  } catch { /* keep the last feed */ }
}
function feedTick() {
  if (document.hidden || !feed.length) return;
  const t = feed[feedAt % feed.length]; feedAt++;
  const el = $("feed-last");
  el.title = `Block ${t.block}`;
  el.innerHTML = `<span class="text-fg-3">&gt;</span> ${t.isBuy ? "buy" : "sell"} ${fmtNum(t.tokens)} $${esc(t.sym)} <span class="text-fg-3">------</span> <a class="text-ink" href="${explorer("tx", t.tx)}" target="_blank" rel="noopener">pass ↗︎</a>`;
  for (const h of hooks.filter((x) => x.reacts)) h.openUntil = performance.now() / 1000 + h.phase + 0.9;
}
loadFeed(); setInterval(loadFeed, 30_000); setInterval(feedTick, 3200);

// the rule library
let active = "max";
const chosen = new Set();
const values = Object.fromEntries(RULE_KEYS.map((k) => [k, RULES[k].probe.initial]));
function paintRule() {
  const rule = RULES[active], value = values[active], ok = rule.probe.test(value), p = rule.probe;
  $("rl-title").textContent = `${String(RULE_KEYS.indexOf(active) + 1).padStart(2, "0")} · ${rule.name}`;
  let g = "";
  for (let v = p.min; v <= p.max; v += p.step) { const allowed = p.test(v), here = v === value; g += `<span class="min-w-0 flex-1 text-center ${here ? (allowed ? "text-ink" : "text-refuse") : allowed ? "text-ink/70" : "text-fg-3"}">${here ? "#" : allowed ? "|" : "."}</span>`; }
  $("rl-gauge").innerHTML = g;
  const r = $("rl-range"); r.min = p.min; r.max = p.max; r.step = p.step; r.value = value;
  $("rl-label").textContent = p.label; $("rl-out").textContent = p.show(value);
  $("rl-verdict").className = `mt-3 font-serif text-3xl ${ok ? "text-ink" : "text-refuse"}`;
  $("rl-verdict").innerHTML = `${ok ? "Settles." : "Refused."}<span class="ml-3 font-mono text-xs text-fg-2">${esc(rule.note)}</span>`;
  $("rl-code").textContent = rule.code;
  for (const li of $("rl-list").children) {
    const k = li.dataset.k, isActive = k === active, on = chosen.has(k);
    li.classList.toggle("bg-background", isActive);
    const bar = li.querySelector("i"); bar.classList.toggle("scale-y-100", isActive); bar.classList.toggle("scale-y-0", !isActive);
    const n = li.querySelector(".rl-n"); n.classList.toggle("text-ink", isActive); n.classList.toggle("text-fg-3", !isActive);
    const b = li.querySelector(".rl-add"); b.setAttribute("aria-pressed", String(on)); b.textContent = on ? "Added ✓" : "Add +";
    b.className = `rl-add eyebrow border px-3 py-2 transition-colors ${on ? "border-ink bg-ink text-ink-foreground" : "border-foreground hover:bg-foreground hover:text-background"}`;
  }
  const picked = RULE_KEYS.filter((k) => chosen.has(k));
  $("rl-count").textContent = picked.length; $("rl-count-l").textContent = picked.length === 1 ? "rule chosen" : "rules chosen";
  $("rl-go").href = picked.length ? `launch.html?rules=${picked.join(",")}` : "launch.html";
}
$("rl-list").innerHTML = RULE_KEYS.map((k, i) => { const r = RULES[k]; return `<li data-k="${k}" class="group relative grid grid-cols-[2.75rem_minmax(0,1fr)] items-start gap-x-4 gap-y-3 border-b border-foreground py-6 transition-colors md:grid-cols-[4rem_minmax(0,1fr)_auto] md:items-center md:gap-x-8 md:py-7">
  <i aria-hidden="true" class="absolute inset-y-0 left-0 w-1 origin-top bg-ink transition-transform duration-300 scale-y-0"></i>
  <span class="rl-n pl-3 font-cond text-4xl leading-none font-extralight transition-colors md:text-5xl text-fg-3">${String(i + 1).padStart(2, "0")}</span>
  <div class="min-w-0"><h3 class="font-serif text-3xl leading-tight md:text-4xl"><button type="button" class="rl-pick text-left">${esc(r.name)}</button></h3><p class="mt-2 max-w-xl text-fg-2">${esc(r.what)}</p></div>
  <div class="col-start-2 flex items-center justify-between gap-4 md:col-start-3 md:flex-col md:items-end md:pr-3"><span class="font-mono text-xs text-ink">${esc(r.note)}</span><button type="button" class="rl-add" aria-pressed="false" aria-label="Add ${esc(r.name)}">Add +</button></div>
</li>`; }).join("");
for (const li of $("rl-list").children) {
  const set = () => { if (active !== li.dataset.k) { active = li.dataset.k; paintRule(); } };
  li.addEventListener("pointerenter", set); li.addEventListener("focusin", set);
  li.querySelector(".rl-pick").addEventListener("click", set);
  li.querySelector(".rl-add").addEventListener("click", () => { active = li.dataset.k; chosen.has(active) ? chosen.delete(active) : chosen.add(active); paintRule(); });
}
$("rl-range").addEventListener("input", (e) => { values[active] = Number(e.target.value); paintRule(); });
paintRule();

// the simulator
const enabled = { ...SIM_DEFAULT_ENABLED };
const t = { kind: "buy", amount: 2_500_000, receiverHolds: 4_000_000, daysSinceLaunch: 20, weekday: 2, hourUtc: 15 };
const KINDS = [["buy", "Buy from curve"], ["send", "Wallet to wallet"], ["sell", "Sell to curve"]];
const range = (id, label) => `<label class="block"><span class="flex items-baseline justify-between gap-3 font-mono text-xs"><span class="text-fg-2">${label}</span><output id="${id}-o" class="text-sm"></output></span><input id="${id}" type="range" class="mt-1 text-foreground"></label>`;
$("sim-rules").innerHTML = RULE_KEYS.map((k) => `<label class="flex cursor-pointer items-center gap-3 border-b border-hairline py-2.5"><input type="checkbox" data-k="${k}" class="size-4 accent-(--ink)" ${enabled[k] ? "checked" : ""}><span class="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-3"><b class="truncate font-medium">${esc(RULES[k].name)}</b><small class="font-mono text-[0.7rem] text-fg-2">${esc(RULES[k].simSetting)}</small></span></label>`).join("");
$("sim-kind").innerHTML = KINDS.map(([k, l]) => `<button type="button" data-k="${k}" class="px-2 py-3 font-mono text-[0.68rem] leading-tight not-last:border-r not-last:border-foreground">${l}</button>`).join("");
$("sim-r1").innerHTML = `<div class="space-y-5">${range("s-amt", "Amount")}${range("s-bal", "Receiver already holds")}</div>`;
$("sim-r2").innerHTML = range("s-age", "Days since launch") + range("s-day", "Day") + range("s-hr", "Hour, UTC");
const RNG = { "s-amt": ["amount", 500, 8_000_000, 500, (v) => fmt(v)], "s-bal": ["receiverHolds", 0, 24_000_000, 500_000, (v) => fmt(v)], "s-age": ["daysSinceLaunch", 0, 40, 1, (v) => `day ${v}`], "s-day": ["weekday", 0, 6, 1, (v) => WEEKDAYS[v] ?? ""], "s-hr": ["hourUtc", 0, 23, 1, (v) => `${String(v).padStart(2, "0")}:00`] };
for (const [id, [key, min, max, step]] of Object.entries(RNG)) { const el = $(id); el.min = min; el.max = max; el.step = step; el.value = t[key]; el.addEventListener("input", () => { t[key] = Number(el.value); runId++; simPaint(null); }); }
$("sim-rules").addEventListener("change", (e) => { const c = e.target.closest("input"); if (c) { enabled[c.dataset.k] = c.checked; runId++; simPaint(null); } });
$("sim-kind").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) { t.kind = b.dataset.k; runId++; simPaint(null); } });
let runId = 0;
function simPaint(x) {
  for (const [id, [key, , , , show]] of Object.entries(RNG)) $(`${id}-o`).textContent = show(t[key]);
  for (const b of $("sim-kind").children) { const on = b.dataset.k === t.kind; b.setAttribute("aria-pressed", String(on)); b.classList.toggle("bg-foreground", on); b.classList.toggle("text-background", on); b.classList.toggle("hover:bg-paper-2", !on); }
  const steps = simulateTransfer(t, enabled), failIndex = steps.findIndex((s) => s.result === "fail"), failed = failIndex >= 0;
  const restX = failed ? gateCol(failIndex) - 5 : GATE_END, running = x !== null;
  const scene = renderGates({
    gates: CHECK_ORDER.map((key, i) => ({ label: `${String(i + 1).padStart(2, "0")} ${RULES[key].tag.toUpperCase()}`, on: enabled[key], result: steps[i]?.result })),
    x: x ?? restX, running, from: t.kind === "buy" ? "from the curve" : "from a wallet", to: t.kind === "sell" ? "to the curve" : "to a wallet",
  });
  $("sim-base").textContent = scene.base; $("sim-alert").textContent = scene.alert;
  const passCount = steps.filter((s) => s.result === "pass").length, failRule = failed ? steps[failIndex]?.rule : undefined;
  $("sim-out").innerHTML = running ? `<span class="font-mono text-sm">Checking…</span>` : failRule
    ? `<b class="mr-2 bg-refuse px-2 py-0.5 font-serif text-xl font-normal text-ink-foreground">Refused by ${esc(RULES[failRule].name.toLowerCase())}.</b>${esc(refusalReason(failRule, t))}. The transfer reverts and nothing moves.`
    : `<b class="mr-2 bg-ink px-2 py-0.5 font-serif text-xl font-normal text-ink-foreground">Settles.</b>${passCount} ${passCount === 1 ? "rule" : "rules"} checked, in the contract's order, and every one passed.`;
  return restX;
}
$("sim-go").addEventListener("click", () => {
  if (reduce) return;
  const id = ++runId, started = performance.now(), restX = simPaint(null);
  const tick = (now) => { if (id !== runId) return; const next = GATE_START + (now - started) * 0.03; if (next < restX) { simPaint(next); requestAnimationFrame(tick); } else simPaint(null); };
  requestAnimationFrame(tick);
});
simPaint(null);

// buyback
const fees = { ...FEES };
function flow(share, pool) {
  const head = `[ trade ]--->[ fee ${fees.feeBps / 100}% ]--`, pad = " ".repeat(head.length);
  const tail = `${pad}+--->[ pool ${String(pool).padStart(3)}% ]--->[ buyback ]`;
  return [`${head}+--->[ creator ${String(share).padStart(2)}% ]  claimable any time`, `${pad}|`, `${tail}--->[ burn ]---> supply falls`, `${" ".repeat(tail.length - 11)}${(fees.buybackMaxBps / 100).toFixed(2)}% max, hourly`].join("\n");
}
function bbPaint() {
  const maxShare = fees.maxCreatorShareBps / 100; $("bb-share").max = String(maxShare);
  const share = Math.min(Number($("bb-share").value), maxShare), hours = Number($("bb-hours").value), pool = 100 - share, f = buybackFigures(share, hours);
  $("bb-share-o").textContent = `${share}%`; $("bb-hours-o").textContent = String(hours);
  $("bb-flow").textContent = flow(share, pool);
  $("bb-flow").setAttribute("aria-label", `Each trade pays a ${fees.feeBps / 100}% fee. ${share}% of it goes to the creator and ${pool}% to the coin's own pool, which buys the coin back and burns it.`);
  $("bb-price").textContent = signedPct(f.priceMovePct);
  $("bb-front").textContent = signedPct(f.frontRunPct); $("bb-front").className = `mt-2 font-cond text-6xl font-extralight ${f.frontRunPct < 0 ? "text-refuse" : "text-ink"}`;
  $("bb-split").textContent = `${f.fee.toFixed(2)} fee · ${f.creator.toFixed(3)} creator · ${f.pool.toFixed(3)} pool`;
  $("bb-note").textContent = `Figures fixed at deploy · launch fee ${fees.launchFeeHype} HYPE seeds each pool`;
}
// the LATCH buyback wallet: live totals, timers and recent activity, all read from chain
const ERC20_BAL = [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] }];
let lbbTimer;
async function lbbPaint() {
  if (!BUYBACK_ADDR) return;
  const B = (functionName) => pub.readContract({ address: BUYBACK_ADDR, abi: BUYBACK_ABI, functionName });
  try {
    const [hype, spent, bought, burned, shared, buys, lastBuy, burnedHour, buyEvery, hourLen, held, blk] = await Promise.all([
      pub.getBalance({ address: BUYBACK_ADDR }), B("totalHypeSpent"), B("totalLatchBought"), B("totalLatchBurned"), B("totalLatchShared"), B("buys"), B("lastBuy"), B("burnedHour"), B("BUY_INTERVAL"), B("HOUR"),
      pub.readContract({ address: LATCH_ADDR, abi: ERC20_BAL, functionName: "balanceOf", args: [BUYBACK_ADDR] }), pub.getBlock(),
    ]);
    $("lbb").hidden = false;
    $("lbb-addr").textContent = `${short(BUYBACK_ADDR)} on the explorer ↗`;
    $("lbb-addr").href = explorer("address", BUYBACK_ADDR);
    $("lbb-hype").textContent = fmtNum(hype, 4);
    $("lbb-spent").textContent = fmtNum(spent, 4);
    $("lbb-bought").textContent = fmtNum(bought);
    $("lbb-held").textContent = fmtNum(held);
    $("lbb-burned").textContent = fmtNum(burned);
    $("lbb-shared").textContent = fmtNum(shared);
    $("lbb-buys").textContent = String(buys);
    const skew = Number(blk.timestamp) - Math.floor(Date.now() / 1000);
    const nextBuy = Number(lastBuy) + Number(buyEvery), nextBurn = (Number(burnedHour) + 1) * Number(hourLen);
    const left = (at) => { const s = at - (Math.floor(Date.now() / 1000) + skew); if (s <= 0) return "due now"; const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? `in ${h}h ${m}m` : `in ${m}:${String(s % 60).padStart(2, "0")}`; };
    clearInterval(lbbTimer);
    const tick = () => { $("lbb-next").textContent = hype > 0n ? left(nextBuy) : "when HYPE arrives"; $("lbb-burn").textContent = held > 0n ? left(nextBurn) : "once it holds LATCH"; };
    tick(); lbbTimer = setInterval(tick, 1000);
    const evs = await pub.getContractEvents({ address: BUYBACK_ADDR, abi: BUYBACK_ABI, fromBlock: BUYBACK_BLOCK, toBlock: blk.number }).catch(() => []);
    const rows = evs.filter((e) => ["Bought", "Burned", "Shared", "Received"].includes(e.eventName)).slice(-8).reverse();
    $("lbb-log").innerHTML = rows.length ? rows.map((e) => {
      const what = e.eventName === "Bought" ? `Bought ${fmtNum(e.args.latchBought)} LATCH for ${fmtNum(e.args.hypeSpent, 4)} HYPE` : e.eventName === "Burned" ? `Burned ${fmtNum(e.args.latchBurned)} LATCH` : e.eventName === "Shared" ? `Shared ${fmtNum(e.args.latchShared)} LATCH among ${e.args.holders} holders` : `Received ${fmtNum(e.args.hype, 4)} HYPE`;
      return `<li class="flex items-baseline gap-2 border-b border-foreground/20 py-2"><span class="min-w-0 flex-1 text-ink">${esc(what)}</span><a class="shrink-0 text-fg-2 underline underline-offset-4" href="${explorer("tx", e.transactionHash)}" target="_blank" rel="noopener">tx ↗</a></li>`;
    }).join("") : `<li class="py-2 text-fg-2">Nothing yet. The first buy happens within minutes of HYPE arriving.</li>`;
  } catch { /* the panel stays hidden if the chain can't be read */ }
}
lbbPaint(); setInterval(lbbPaint, 60_000);
$("bb-share").addEventListener("input", bbPaint); $("bb-hours").addEventListener("input", bbPaint);
bbPaint();

// documentation
const sig = (f) => `${f.name}(${f.inputs.map((i) => i.type).join(", ")})${f.outputs?.length ? ` → ${f.outputs.map((o) => o.type).join(", ")}` : ""}`;
const fnItems = (abi) => abi.filter((x) => x.type === "function" && !/^[A-Z_]+$/.test(x.name)).sort((a, b) => a.name.localeCompare(b.name)).map((f) => [f.stateMutability === "view" || f.stateMutability === "pure" ? "read" : "write", sig(f)]);
const fnList = (title, items) => `<div><h3 class="mb-3 font-serif text-2xl">${title}</h3><ul class="border-t border-foreground font-mono text-[0.72rem]">${items.map(([kind, s]) => `<li class="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-3 border-b border-hairline py-2 transition-colors hover:bg-paper-2"><span class="${kind === "read" ? "text-fg-3" : kind === "event" ? "text-foreground" : "text-ink"}">${kind}</span><code class="break-words">${esc(s)}</code></li>`).join("")}</ul></div>`;
$("fns").innerHTML = fnList("LatchPad · functions", fnItems(PAD_ABI))
  + fnList("LatchToken · functions", [...fnItems(TOKEN_ABI.filter((f) => !["initialize", "padPull", "padBurn"].includes(f.name))), ["pad only", "initialize · padPull · padBurn: callable by LatchPad alone"]])
  + fnList("Events", PAD_ABI.filter((x) => x.type === "event").map((e) => ["event", `${e.name}(${e.inputs.map((i) => i.name).join(", ")})`]));
async function contracts() {
  const rows = [["LatchPad", PAD_ADDRESS], ["LatchToken", IMPL], ...(SNOWBALL ? [["Pool pad", SNOWBALL.pad], ["Pool token", SNOWBALL.impl]] : []), ...(PAIRPAD ? [["Pair pad", PAIRPAD.pad], ["Pair token", PAIRPAD.impl]] : []), ...(BUYBACK_ADDR ? [["Buyback wallet", BUYBACK_ADDR]] : []), ["Deployer", DEPLOYER]];
  const codes = await Promise.all(rows.map(([, a]) => pub.getCode({ address: a }).catch(() => null)));
  $("contracts").innerHTML = rows.map(([k, a], i) => `<div class="grid gap-x-6 gap-y-1 border-b border-hairline py-3 sm:grid-cols-[7rem_minmax(0,1fr)]"><dt class="eyebrow pt-1 text-fg-2">${k}</dt><dd class="min-w-0"><a href="${explorer("address", a)}" target="_blank" rel="noopener" class="font-mono text-xs break-all underline-offset-4 hover:text-ink hover:underline">${a} ↗</a><small data-slot="contract-status-${k}" class="block font-mono text-[0.7rem] text-fg-3">${k === "Deployer" ? "pays the deploy gas · controls nothing" : codes[i] && codes[i] !== "0x" ? `deployed · ${(codes[i].length - 2) / 2} bytes of code` : "not deployed yet"}</small></dd></div>`).join("")
    + `<div class="grid gap-x-6 gap-y-1 border-b border-hairline py-3 sm:grid-cols-[7rem_minmax(0,1fr)]"><dt class="eyebrow pt-1 text-fg-2">Chain</dt><dd class="font-mono text-xs">${esc(CHAIN.name)} · ${CHAIN.id} · gas in HYPE</dd></div>`;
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
function coinCard(c) {
  const lines = CHAIN_RULES.filter((r) => c.claims.flags & r.flag).map((r) => r.short);
  return `<a href="coin.html?c=${c.address}" class="block border border-foreground bg-field p-5 transition-transform hover:-translate-x-[3px] hover:-translate-y-[3px] hover:shadow-[3px_3px_0_var(--ink)]">
  <h3 class="font-serif text-2xl">${esc(c.name)}</h3><p class="font-mono text-xs text-fg-2">$${esc(c.symbol)} · ${ago(c.launched)}</p>
  <dl class="mt-4 grid grid-cols-2 gap-3 font-mono text-xs">${[["Price", `${fmtNum(c.priceE18, 8)} ${c.unit || "HYPE"}`], ["Mkt cap", `${fmtNum(c.mcapE18)} ${c.unit || "HYPE"}`], ["Volume", `${fmtNum(c.curve.volume)} ${c.unit || "HYPE"}`], ["Trades", String(c.curve.trades)]].map(([k, v]) => `<div><dt class="text-fg-3">${k}</dt><dd class="text-sm">${v}</dd></div>`).join("")}</dl>
  <p class="mt-4 font-mono text-xs text-ink">${lines.length ? lines.join(" · ") : "no rules"}</p>
  <div class="mt-3 h-1.5 border border-ink"><i class="hatch block h-full" style="width:${Math.min(100, c.sold)}%"></i></div>
  <p class="mt-2 flex justify-between font-mono text-[0.68rem] text-fg-2"><span>${c.sold.toFixed(1)}% of the curve sold</span><span>${c.snowball ? "Locked pool" : "pool"} ${fmtNum(c.curve.buybackPool, 4)} ${c.unit || "HYPE"}${c.pair ? ` · paired with ${c.unit}` : ""}</span></p></a>`;
}
function paintCoins() {
  const g = $("coin-grid");
  $("ex-note").textContent = coins.length ? `${coins.length} on Latch · live from Elysium` : "Waiting for the first launch";
  if (coins.length) { g.className = "grid gap-5 sm:grid-cols-2 lg:grid-cols-3"; g.innerHTML = coins.map(coinCard).join(""); return; }
  g.className = "reveal border border-dashed border-foreground/40 p-6 md:p-10";
  g.innerHTML = `<p aria-hidden="true" class="mb-5 overflow-hidden font-mono text-xs whitespace-nowrap text-fg-3">[ 0 coins ] ${"- ".repeat(80)}</p><div><h3 class="font-serif text-3xl leading-tight md:text-4xl">No coins on Latch yet.</h3><p class="mt-4 max-w-xl text-lg text-fg-2">${live() ? "The pad is live. The first coin launched shows up here within a block, with its price, its market and the rules it carries." : "LatchPad isn't deployed on Elysium yet. When it is, every coin launched shows up here within a block, with its price, its market and the rules it carries."}</p><a href="launch.html" class="btn mt-8">Write the first rule sheet</a></div>`;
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
  const [info, list, total] = await Promise.all([padInfo().catch(() => null), listCoins(48).catch(() => []), coinCount().catch(() => null)]);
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
  if (info) { fees.feeBps = info.feeBps; fees.maxCreatorShareBps = info.maxCreatorShareBps; fees.launchFeeHype = fmtNum(info.launchFee, 4); bbPaint(); }
  paintCoins();
}
loadLive().catch(() => { $("lv-note").textContent = "Elysium didn't answer. Reload to try again."; paintCoins(); });
contracts();
