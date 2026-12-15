// /simulation: one crowd trades a coin twice, with the rules you pick and with none (engine: ../sim/engine.js).
// Settings live in the address (#s=...), so a setup can be shared as a link.
import { chrome, esc, toast } from "../ui.js";
import { simulate, DEFAULTS, RULE_KEYS, RULE_NAMES, HOUR, MIN } from "../sim/engine.js";

chrome("sim"); // the header checks the chain in the background; the simulator needs nothing from it
const $ = (i) => document.getElementById(i);
const form = $("cfg");
const clone = (x) => structuredClone(x);
form.addEventListener("submit", (e) => e.preventDefault());

// ── presets ──────────────────────────────────────────────────────────────────────────────────────────────────
const off = (c) => { for (const k of RULE_KEYS) c.rules[k].on = false; return c; };
const PRESETS = {
  v4: () => clone(DEFAULTS),
  snipers: () => { const c = off(clone(DEFAULTS)); Object.assign(c.rules.sniper, { on: true, pct: 25, mins: 20 }); Object.assign(c.rules.cap, { on: true, start: 0.5, end: 2, rampH: 6 }); Object.assign(c.rules.max, { on: true, pct: 0.5 }); Object.assign(c.rules.bundle, { on: true, secs: 120, until: 2 }); Object.assign(c.rules.cool, { on: true, mins: 10, until: 2 }); return c; },
  holders: () => { const c = clone(DEFAULTS); c.fee = { pct: 1.5, creator: 30, rewards: 50, burn: 20 }; Object.assign(c.rules.loyalty, { on: true, pct: 5, hours: 24 }); Object.assign(c.rules.cool, { on: true, mins: 30, until: 0 }); c.stages = [{ mark: 150, fee: 1.2 }, { mark: 600, fee: 1 }, { mark: 2000, fee: 0.75 }]; return c; },
  slow: () => { const c = clone(DEFAULTS); Object.assign(c.rules.cap, { on: true, start: 0.5, end: 1.5, rampH: 24 }); Object.assign(c.rules.max, { on: true, pct: 0.25 }); Object.assign(c.rules.cool, { on: true, mins: 30, until: 0 }); Object.assign(c.rules.daily, { on: true, pct: 25, until: 3 }); Object.assign(c.rules.bundle, { on: true, secs: 300, until: 0 }); Object.assign(c.rules.loyalty, { on: true, pct: 2, hours: 6 }); c.crowd.hours = 72; return c; },
  strict: () => { const c = clone(DEFAULTS); Object.assign(c.rules.sniper, { on: true, pct: 25, mins: 60 }); Object.assign(c.rules.cap, { on: true, start: 0.25, end: 0.5, rampH: 24 }); Object.assign(c.rules.max, { on: true, pct: 0.1 }); Object.assign(c.rules.cool, { on: true, mins: 240, until: 0 }); Object.assign(c.rules.daily, { on: true, pct: 10, until: 0 }); Object.assign(c.rules.bundle, { on: true, secs: 1800, until: 0 }); Object.assign(c.rules.loyalty, { on: true, pct: 5, hours: 168 }); return c; },
  none: () => { const c = off(clone(DEFAULTS)); c.stages = []; return c; },
};

// ── the rule list ────────────────────────────────────────────────────────────────────────────────────────────
const RAMP = [[0, "No ramp"], [1, "1 hour"], [6, "6 hours"], [24, "24 hours"], [168, "7 days"]];
const LOYH = [[1 / 6, "10 minutes"], [1, "1 hour"], [6, "6 hours"], [24, "24 hours"], [168, "7 days"]];
const sel = (name, opts) => `<select name="${name}">${opts.map(([v, t]) => `<option value="${v}">${t}</option>`).join("")}</select>`;
const num = (name, label, min, max, step) => `<label class="field"><span>${label}</span><input type="number" name="${name}" min="${min}" max="${max}" step="${step}"></label>`;
const RULES = {
  sniper: { blurb: "The fee starts high and falls in a straight line to the normal fee. What it charges above the normal fee buys the coin back and burns it.", p: num("sniper.pct", "Starts at, %", 1, 25, 0.5) + num("sniper.mins", "Falls over, minutes", 1, 60, 1) },
  cap: { blurb: "No wallet can hold more than this share of the supply. It can rise over a ramp and stays on for the coin's life.", p: num("cap.start", "At launch, %", 0.01, 100, 0.05) + num("cap.end", "After the ramp, %", 0.01, 100, 0.05) + `<label class="field"><span>Ramp</span>${sel("cap.rampH", RAMP)}</label>` },
  max: { blurb: "No single buy or sell can move more than this share of the supply. It stays on for the coin's life.", p: num("max.pct", "Per transfer, %", 0.01, 100, 0.05) },
  cool: { blurb: "After a buy, a wallet waits this long before it can sell.", p: num("cool.mins", "Wait, minutes", 1, 1440, 1) },
  daily: { blurb: "A wallet can sell at most this share of its balance each day, and always 0.1% of the supply.", p: num("daily.pct", "Per day, % of balance", 10, 100, 5) },
  bundle: { blurb: "A wallet can buy at most once per window.", p: num("bundle.secs", "Window, seconds", 1, 3600, 1) },
  loyalty: { blurb: "A sell soon after the seller's last buy pays extra, and the extra goes to holders.", p: num("loyalty.pct", "Extra, %", 0.1, 5, 0.1) + `<label class="field"><span>For sells within</span>${sel("loyalty.hours", LOYH)}</label>` },
};
const WINDOWED = ["cool", "daily", "bundle"];
$("rules").innerHTML = RULE_KEYS.map((k) => `<li data-k="${k}"><label class="sim-rule-h"><span><b>${RULE_NAMES[k]}</b><small>${RULES[k].blurb}</small></span><input class="tg" type="checkbox" role="switch" name="${k}.on" aria-label="${RULE_NAMES[k]}"></label>
  <div class="sim-rule-p"><div class="row">${RULES[k].p}${WINDOWED.includes(k) ? `<label class="field" data-until><span>Switches off</span><select name="${k}.until"></select></label>` : ""}</div></div></li>`).join("");

// ── settings in and out of the form ────────────────────────────────────────────────────────────────────────────
let cfg = PRESETS.v4();
const fields = () => [...form.elements].filter((e) => e.name);
const get = (o, path) => path.split(".").reduce((x, k) => x?.[k], o);
const setp = (o, path, v) => { const ks = path.split("."); const last = ks.pop(); ks.reduce((x, k) => x[k], o)[last] = v; };
const CROWD = ["traders", "snipers", "sniperWallets", "flippers", "holdHours", "hype", "hours", "depth"];
const FEE = { feePct: "pct", creator: "creator", rewards: "rewards", burn: "burn" };
function paintStages() {
  $("stages").innerHTML = cfg.stages.map((s, i) => `<li><b>Stage ${i + 2}</b><label class="field"><span>From a market cap of, HYPE</span><input type="number" data-s="${i}" data-f="mark" min="1" step="any" value="${s.mark}"></label><label class="field"><span>Fee, %</span><input type="number" data-s="${i}" data-f="fee" min="0.1" max="3" step="0.05" value="${s.fee}"></label><button type="button" data-rm="${i}" aria-label="Remove stage ${i + 2}">Remove</button></li>`).join("");
  $("add-stage").hidden = cfg.stages.length >= 4;
  const opts = [[0, "never"], ...cfg.stages.map((_, i) => [i + 2, `at stage ${i + 2}`])];
  for (const k of WINDOWED) {
    const s = form.elements[`${k}.until`]; s.innerHTML = opts.map(([v, t]) => `<option value="${v}">${t}</option>`).join("");
    if (cfg.rules[k].until > cfg.stages.length + 1) cfg.rules[k].until = 0;
    s.value = String(cfg.rules[k].until || 0);
    s.closest("[data-until]").hidden = !cfg.stages.length;
  }
}
function toForm() {
  for (const k of CROWD) form.elements[k].value = String(cfg.crowd[k]);
  for (const [f, k] of Object.entries(FEE)) form.elements[f].value = String(cfg.fee[k]);
  for (const k of RULE_KEYS) for (const [p, v] of Object.entries(cfg.rules[k])) {
    const el = form.elements[`${k}.${p}`]; if (!el || p === "until") continue; // stage windows are set by paintStages
    if (el.type === "checkbox") el.checked = !!v; else if (el.tagName === "SELECT") el.value = String([...el.options].reduce((b, o) => (Math.abs(+o.value - v) < Math.abs(+b - v) ? o.value : b), el.options[0].value)); else el.value = String(v);
  }
  $("seed-n").textContent = cfg.crowd.seed;
  paintStages(); outputs(); ruleState();
}
function outputs() { for (const r of form.querySelectorAll(".sim-r")) r.querySelector("output").textContent = r.querySelector("input").value; }
function ruleState() { for (const li of $("rules").children) li.classList.toggle("on", form.elements[`${li.dataset.k}.on`].checked); }
function fromForm() {
  const c = clone(cfg), errs = [];
  for (const k of CROWD) c.crowd[k] = Number(form.elements[k].value);
  for (const [f, k] of Object.entries(FEE)) c.fee[k] = Number(form.elements[f].value);
  for (const k of RULE_KEYS) for (const p of Object.keys(c.rules[k])) {
    const el = form.elements[`${k}.${p}`]; if (!el) continue;
    c.rules[k][p] = el.type === "checkbox" ? el.checked : Number(el.value);
  }
  c.stages = cfg.stages.map((s) => ({ ...s }));
  // the launch form's limits
  if (!(c.fee.pct >= 0.1 && c.fee.pct <= 3)) errs.push("The fee must be between 0.1% and 3%.");
  if (c.fee.creator + c.fee.rewards + c.fee.burn > 100) errs.push("The creator, holder and burn shares add up to more than 100%.");
  if (c.rules.sniper.on && !(c.rules.sniper.pct > c.fee.pct && c.rules.sniper.pct <= 25)) errs.push("The sniper fee must start above the fee and at most at 25%.");
  if (c.rules.sniper.on && !(c.rules.sniper.mins >= 1 && c.rules.sniper.mins <= 60)) errs.push("The sniper fee falls over 1 to 60 minutes.");
  if (c.rules.cap.on && !(c.rules.cap.start > 0 && c.rules.cap.end >= c.rules.cap.start && c.rules.cap.end <= 100)) errs.push("The wallet cap after the ramp must be at least the cap at launch.");
  if (c.rules.max.on && !(c.rules.max.pct > 0 && c.rules.max.pct <= 100)) errs.push("Max per transfer must be above 0%.");
  if (c.rules.cool.on && !(c.rules.cool.mins >= 1 && c.rules.cool.mins <= 1440)) errs.push("The cooldown is 1 minute to a day.");
  if (c.rules.daily.on && !(c.rules.daily.pct >= 10 && c.rules.daily.pct <= 100)) errs.push("The daily sell cap is 10% to 100% of a balance.");
  if (c.rules.bundle.on && !(c.rules.bundle.secs >= 1 && c.rules.bundle.secs <= 3600)) errs.push("The buy window is 1 second to an hour.");
  if (c.rules.loyalty.on && !(c.rules.loyalty.pct > 0 && c.rules.loyalty.pct <= 5)) errs.push("The loyalty fee is at most 5%.");
  let prev = 0;
  c.stages.forEach((s, i) => {
    if (!(s.mark > prev)) errs.push(`Stage ${i + 2}'s mark must be above stage ${i + 1}'s.`);
    if (!(s.fee >= 0.1 && s.fee <= 3)) errs.push(`Stage ${i + 2}'s fee must be between 0.1% and 3%.`);
    prev = s.mark;
  });
  if (prev && c.stages[0] && c.stages[0].mark <= c.crowd.depth) errs.push(`Stage 2's mark must be above the market cap at launch (${c.crowd.depth} HYPE).`);
  return { c, errs };
}
const snowNote = () => { const s = 100 - cfg.fee.creator - cfg.fee.rewards - cfg.fee.burn; $("snow-note").textContent = s > 0 ? `The other ${s}% goes to the coin's locked pool. Latch's 0.1% of volume comes out first.` : "Latch's 0.1% of volume comes out first."; };

// ── the address holds the settings ─────────────────────────────────────────────────────────────────────────────
const enc = (c) => btoa(unescape(encodeURIComponent(JSON.stringify(c)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function fromHash() {
  const m = location.hash.match(/s=([\w-]+)/); if (!m) return null;
  try {
    const c = JSON.parse(decodeURIComponent(escape(atob(m[1].replace(/-/g, "+").replace(/_/g, "/")))));
    const base = clone(DEFAULTS);
    Object.assign(base.crowd, c.crowd); Object.assign(base.fee, c.fee);
    for (const k of RULE_KEYS) Object.assign(base.rules[k], c.rules?.[k]);
    if (Array.isArray(c.stages)) base.stages = c.stages.slice(0, 4).map((s) => ({ mark: +s.mark, fee: +s.fee }));
    return base;
  } catch { return null; }
}

// ── running ──────────────────────────────────────────────────────────────────────────────────────────────────
let res = null, timer = 0;
function schedule() { clearTimeout(timer); timer = setTimeout(go, 160); }
function go() {
  const { c, errs } = fromForm();
  $("cfg-err").textContent = errs.join(" ");
  if (errs.length) return;
  cfg = c; snowNote();
  history.replaceState(null, "", `#s=${enc(cfg)}`);
  $("busy").hidden = false;
  requestAnimationFrame(() => setTimeout(() => {
    res = simulate(cfg);
    $("busy").hidden = true;
    paint();
  }, 0));
}

// ── drawing ──────────────────────────────────────────────────────────────────────────────────────────────────
const f2 = (x) => (Math.abs(x) >= 1000 ? Math.round(x).toLocaleString("en-US") : Math.abs(x) >= 10 ? x.toFixed(1) : x.toFixed(2));
const fm = (x) => (x >= 100 ? Math.round(x).toLocaleString("en-US") : f2(x)); // marks and axis labels
const sg = (x) => `${x > 0.005 ? "+" : ""}${f2(x)}`;
const pc = (x) => `${(x * 100).toFixed(1)}%`;
const dur = (s) => (s < HOUR ? `${Math.round(s / MIN)}m` : s < 48 * HOUR ? `${Math.floor(s / HOUR)}h ${String(Math.round((s % HOUR) / MIN)).padStart(2, "0")}m` : `${(s / 86400).toFixed(1)} days`);
const sampleAt = (r, t) => { let best = r.samples[0]; for (const s of r.samples) { if (s.t <= t) best = s; else break; } return best; };

function paint() {
  const R = res.rules, N = res.plain;
  const stat = (label, a, b, fmt, better) => {
    const d = better ? (better === "up" ? a > b * 1.02 : a < b * 0.98) : false;
    return `<div><small>${label}</small><b class="${d ? "up" : ""}">${fmt(a)}</b><span class="sim-vs">no rules ${fmt(b)}</span></div>`;
  };
  $("stats").innerHTML = stat("Market cap at the end", R.end.mcap, N.end.mcap, f2, "up") + stat("Snipers' largest share", R.end.sniperPeak, N.end.sniperPeak, pc, "down")
    + stat("Holders at the end", R.end.holders, N.end.holders, (x) => String(x), "up") + stat("Top 10 hold", R.end.top10, N.end.top10, pc, "down");
  drawMcap();
  drawHold("ch-hold-r", R); drawHold("ch-hold-n", N);
  scrubTo();
  // profit
  const G = [["sniper", "Snipers"], ["flipper", "Flippers"], ["holder", "Holders"]];
  const row = (k, n) => { const a = R.groups[k], b = N.groups[k]; const d = a.pnl - b.pnl; return `<tr><td>${n}</td><td class="r">${a.wallets}</td><td class="r">${f2(a.spent)}</td><td class="r">${f2(a.got + a.rewards)}</td><td class="r">${f2(a.value)}</td><td class="r"><b class="${a.pnl >= 0 ? "b" : "s"}">${sg(a.pnl)}</b></td><td class="r">${sg(b.pnl)}</td><td class="r ${d >= 0 ? "b" : "s"}">${sg(d)}</td></tr>`; };
  $("pnl").innerHTML = `<thead><tr><th>Group</th><th class="r">Wallets</th><th class="r">Paid in</th><th class="r">Took out</th><th class="r">Coins left, worth</th><th class="r">Profit</th><th class="r">No rules</th><th class="r">Difference</th></tr></thead><tbody>${G.map(([k, n]) => row(k, n)).join("")}</tbody>`;
  const lim = cfg.rules.daily.on && (!cfg.rules.daily.until || R.end.stage + 1 < cfg.rules.daily.until);
  $("pnl-note").hidden = !lim;
  $("pnl-note").textContent = lim ? `The daily sell cap is still on at the end, so coins left can only be sold ${cfg.rules.daily.pct}% a day. Their worth here assumes the price holds while they are sold.` : "";
  const F = [["creator", "The creator's wallets"], ["rewards", "Holder rewards"], ["burnHype", "Buy and burn"], ["snowball", "Locked pool"], ["latch", "Latch"]];
  $("fees").innerHTML = `<thead><tr><th>To</th><th class="r">With your rules</th><th class="r">No rules</th></tr></thead><tbody>${F.map(([k, n]) => `<tr><td>${n}</td><td class="r">${f2(R.fees[k])}</td><td class="r">${f2(N.fees[k])}</td></tr>`).join("")}<tr><td>Coins burned</td><td class="r">${pc(R.fees.burnedCoins / 1e9)}</td><td class="r">${pc(N.fees.burnedCoins / 1e9)}</td></tr></tbody>`;
  // what the rules did
  const did = [];
  const n = R.refused;
  if (cfg.rules.sniper.on) did.push(["Sniper", n.sniper ? `${n.sniper} early buys waited for the fee to fall. The fee above the normal one put ${f2(R.fees.burnHype)} HYPE toward buy and burn.` : "No sniper waited: every early buyer paid the fee."]);
  if (cfg.rules.cap.on) did.push(["Cap", `Cut ${n.cap} buy${n.cap === 1 ? "" : "s"} to stay under the wallet cap.`]);
  if (cfg.rules.max.on) did.push(["Max", `Split ${n.max} trade${n.max === 1 ? "" : "s"} into smaller pieces.`]);
  if (cfg.rules.cool.on) did.push(["Cool", `Held back ${n.cool} sell${n.cool === 1 ? "" : "s"} until the wait after a buy had passed.`]);
  if (cfg.rules.daily.on) did.push(["Daily", `Stopped ${n.daily} sell${n.daily === 1 ? "" : "s"} at the day's limit.`]);
  if (cfg.rules.bundle.on) did.push(["Window", n.bundle ? `Pushed ${n.bundle} buy${n.bundle === 1 ? "" : "s"} to the next window.` : "No wallet tried to buy twice inside a window."]);
  if (cfg.rules.loyalty.on) did.push(["Loyal", `${n.loyalty} seller${n.loyalty === 1 ? "" : "s"} waited out the loyalty window. Holders received ${f2(R.fees.rewards)} HYPE in rewards (${f2(N.fees.rewards)} with no rules).`]);
  R.stageAt.slice(1).forEach((t, i) => did.push([`Stage ${i + 2}`, `Reached at ${dur(t)}; the fee became ${R.stages[i + 1].fee}%.${WINDOWED.filter((k) => cfg.rules[k].on && cfg.rules[k].until === i + 2).map((k) => ` ${RULE_NAMES[k]} switched off.`).join("")}`]));
  if (cfg.stages.length && R.stageAt.length === 1) did.push(["Stages", `The coin never held stage 2's mark (${fm(cfg.stages[0].mark)} HYPE) for 10 minutes.`]);
  if (!did.length) did.push(["None", "No rules are on, so both runs are the same coin."]);
  $("did").innerHTML = did.map(([a, b]) => `<li><span>${esc(a)}</span><span>${esc(b)}</span></li>`).join("");
}

let W = 760, H = 260; const PL = 46, PR = 12, PT = 10, PB = 24;
function axisT(T) { const steps = [MIN * 10, HOUR / 2, HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, 86400, 2 * 86400]; const most = W < 520 ? 4 : 8; const st = steps.find((s) => T / s <= most) || 86400; const out = []; for (let t = 0; t <= T + 1; t += st) out.push(t); return out; }
function drawMcap() {
  const R = res.rules, N = res.plain, T = R.T;
  W = Math.max(300, Math.round($("ch-mcap").clientWidth) || 760); H = W < 520 ? 220 : 260; // drawn at its real width, so the labels stay readable
  const all = [...R.samples, ...N.samples].map((s) => s.mcap).concat(cfg.stages.map((s) => s.mark).filter((m) => m < 1e6));
  const lo = Math.max(1e-3, Math.min(...all) * 0.9), hi = Math.max(...all) * 1.1;
  const x = (t) => PL + ((W - PL - PR) * t) / T, y = (m) => PT + (H - PT - PB) * (1 - (Math.log(m) - Math.log(lo)) / (Math.log(hi) - Math.log(lo)));
  const line = (r) => r.samples.map((s, i) => `${i ? "L" : "M"}${x(s.t).toFixed(1)},${y(Math.max(lo, s.mcap)).toFixed(1)}`).join("");
  const ticks = []; for (let e = Math.floor(Math.log10(lo)); e <= Math.ceil(Math.log10(hi)); e++) for (const m of [1, 2, 5]) { const v = m * 10 ** e; if (v >= lo && v <= hi) ticks.push(v); }
  const marks = cfg.stages.map((s, i) => (s.mark > lo && s.mark < hi ? `<line x1="${PL}" x2="${W - PR}" y1="${y(s.mark)}" y2="${y(s.mark)}" class="mk"/><text x="${W - PR - 2}" y="${y(s.mark) - 4}" text-anchor="end" class="mk-t">stage ${i + 2} · ${fm(s.mark)}</text>` : "")).join("");
  const reached = R.stageAt.slice(1).map((t, i) => { const s = sampleAt(R, t); return `<circle cx="${x(t)}" cy="${y(Math.max(lo, s.mcap))}" r="4" class="st"/>`; }).join("");
  $("ch-mcap").innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Market cap over time, with your rules and with none">
    ${ticks.map((v) => `<line x1="${PL}" x2="${W - PR}" y1="${y(v)}" y2="${y(v)}" class="gl"/><text x="${PL - 6}" y="${y(v) + 4}" text-anchor="end" class="ax">${fm(v)}</text>`).join("")}
    ${axisT(T).map((t, i, a) => `<text x="${x(t)}" y="${H - 6}" text-anchor="${i === a.length - 1 && x(t) > W - 40 ? "end" : i ? "middle" : "start"}" class="ax">${t ? dur(t) : "launch"}</text>`).join("")}
    ${marks}
    <path d="${line(N)}" class="ln-n"/><path d="${line(R)}" class="ln-r"/>${reached}
    <line id="cur" x1="0" x2="0" y1="${PT}" y2="${H - PB}" class="cur"/></svg>`;
  drawMcap.x = x;
}
function drawHold(id, r) {
  const T = r.T, w = 360, h = 150, x = (t) => (w * t) / T, y = (v) => h * (1 - v);
  const keys = ["sniper", "flipper", "holder"], cls = ["a-sn", "a-fl", "a-ho"];
  let base = r.samples.map(() => 0), out = "";
  keys.forEach((k, j) => {
    const top = r.samples.map((s, i) => base[i] + s[k]);
    const d = r.samples.map((s, i) => `${i ? "L" : "M"}${x(s.t).toFixed(1)},${y(top[i]).toFixed(1)}`).join("") + r.samples.slice().reverse().map((s, i) => `L${x(s.t).toFixed(1)},${y(base[r.samples.length - 1 - i]).toFixed(1)}`).join("") + "Z";
    out += `<path d="${d}" class="${cls[j]}"/>`; base = top;
  });
  $(id).innerHTML = `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="Share of the supply by group over time">${out}<line x1="0" x2="${w}" y1="${h - 0.5}" y2="${h - 0.5}" class="gl"/></svg>`;
}
function scrubTo() {
  if (!res) return;
  const R = res.rules, N = res.plain, t = (R.T * Number($("scrub").value)) / 1000;
  const a = sampleAt(R, t), b = sampleAt(N, t);
  const cur = document.getElementById("cur"); if (cur && drawMcap.x) { const X = drawMcap.x(a.t); cur.setAttribute("x1", X); cur.setAttribute("x2", X); }
  const bar = (s) => `<span class="sim-bar"><i class="a-sn" style="width:${s.sniper * 100}%"></i><i class="a-fl" style="width:${s.flipper * 100}%"></i><i class="a-ho" style="width:${s.holder * 100}%"></i></span>`;
  const col = (n, s) => `<div><h3>${n}</h3><dl><dt>Market cap</dt><dd>${f2(s.mcap)} HYPE</dd><dt>Fee right now</dt><dd>${(s.fee * 100).toFixed(2)}%</dd><dt>Stage</dt><dd>${s.stage + 1}</dd><dt>Wallets holding</dt><dd>${s.holders}</dd><dt>Snipers hold</dt><dd>${pc(s.sniper)}</dd></dl>${bar(s)}</div>`;
  $("at").innerHTML = `<p class="sim-at-t">At ${a.t ? dur(a.t) : "launch"}</p><div class="sim-at-g">${col("With your rules", a)}${col("With no rules", b)}</div>`;
}

// ── wiring ───────────────────────────────────────────────────────────────────────────────────────────────────
form.addEventListener("input", (e) => { outputs(); ruleState(); if (e.target.dataset.s != null) cfg.stages[+e.target.dataset.s][e.target.dataset.f] = Number(e.target.value); schedule(); });
form.addEventListener("change", schedule);
$("stages").addEventListener("click", (e) => { const i = e.target.dataset?.rm; if (i == null) return; cfg = fromForm().c; cfg.stages.splice(+i, 1); toForm(); schedule(); });
$("add-stage").addEventListener("click", () => { cfg = fromForm().c; const last = cfg.stages[cfg.stages.length - 1]; cfg.stages.push({ mark: Math.round((last?.mark || cfg.crowd.depth * 4) * 3), fee: Math.max(0.1, +((last?.fee ?? cfg.fee.pct) * 0.75).toFixed(2)) }); toForm(); schedule(); });
$("reseed").addEventListener("click", () => { cfg = fromForm().c; cfg.crowd.seed = 1 + Math.floor(Math.random() * 9999); toForm(); schedule(); });
$("scrub").addEventListener("input", scrubTo);
let rw = 0; addEventListener("resize", () => { clearTimeout(rw); rw = setTimeout(() => { if (res) { drawMcap(); scrubTo(); } }, 150); });
document.querySelector(".sim-presets").addEventListener("click", (e) => {
  const p = e.target.dataset?.preset; if (!p) return;
  const seed = cfg.crowd.seed; cfg = PRESETS[p](); cfg.crowd.seed = seed;
  for (const b of document.querySelectorAll(".sim-presets button")) b.setAttribute("aria-pressed", String(b === e.target));
  toForm(); schedule();
});
$("copy").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(location.href); toast("Link copied: it opens this exact setup and crowd"); }
  catch { toast("Copy the address bar: it holds this setup", true); }
});

cfg = fromHash() || PRESETS.v4();
toForm(); go();
