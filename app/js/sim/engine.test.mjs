// Tests for the simulation engine. Run: node engine.test.mjs [quick]
// Every run of every case is checked for:
//   numbers      nothing NaN or infinite, nothing negative that can't be
//   coins        wallets + curve + burned = supply
//   HYPE         paid in - paid out = curve reserve + Latch + creator + Snowball + pots left + rewards paid to wallets
//   rules        every trade, read back from the trace, obeys every rule that was on at that moment (computed here,
//                independently of the engine): max per transfer, wallet cap, cooldown, one buy per window, daily cap,
//                the fee (sniper fee falling to the stage fee), the loyalty fee
//   stages       only move up, one at a time, at least 10 minutes apart; the run without rules never leaves stage 1
//   plain run    has no refusals, and doesn't change when only the rules change
//   determinism  the same settings give the same result twice
//   speed        a run finishes inside the event guard and in time
import { simulate, DEFAULTS, RULE_KEYS, HOUR, MIN, DAY } from "./engine.js";

const QUICK = process.argv.includes("quick");
const START = performance.now();
const SUPPLY = 1e9, EPS = 1e-6;
let cases = 0, runs = 0, fails = 0, slowest = 0;
const failures = [];
const clone = (x) => structuredClone(x);
const fail = (name, msg) => { fails++; if (failures.length < 40) failures.push(`${name}: ${msg}`); };
function mulberry(a) { return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

function finiteDeep(x, path = "") {
  if (typeof x === "number") return Number.isFinite(x) ? null : path;
  if (x && typeof x === "object") for (const [k, v] of Object.entries(x)) { const p = finiteDeep(v, `${path}.${k}`); if (p) return p; }
  return null;
}

function checkRun(name, cfg, r) {
  const B = r.books, R = cfg.rules, c = cfg.crowd;
  const bad = finiteDeep({ samples: r.samples, groups: r.groups, fees: r.fees, end: r.end, books: B });
  if (bad) return fail(name, `not a finite number at ${bad}`);
  if (r.log.some((l) => l.k === "cut")) fail(name, `hit the event guard (${r.events} events)`);
  // coins
  const coins = B.walletSum + B.curve + B.burned;
  if (Math.abs(coins - SUPPLY) > SUPPLY * 1e-9) fail(name, `coins don't add up: ${coins} vs ${SUPPLY}`);
  if (B.curve <= 0 || B.Q < -EPS) fail(name, `curve went empty or negative (tokens ${B.curve}, reserve ${B.Q})`);
  // HYPE
  const inOut = B.spent - B.got, held = B.Q + B.latch + B.creator + B.snowball + B.rewardPot + B.burnPot + B.rewardsGot + B.tips;
  if (Math.abs(inOut - held) > Math.max(1e-6, Math.abs(inOut) * 1e-9)) fail(name, `HYPE doesn't add up: ${inOut} paid in net vs ${held} accounted`);
  for (const k of ["latch", "creator", "snowball", "rewardPot", "burnPot"]) if (B[k] < -EPS) fail(name, `${k} negative`);
  // stages
  const st = r.samples.map((s) => s.stage);
  for (let i = 1; i < r.samples.length; i++) if (r.samples[i].t < r.samples[i - 1].t) { fail(name, "samples out of time order"); break; }
  if (r.end.sniperPeak > 1 || r.end.sniperPeak < 0) fail(name, "snipers' peak share outside 0-100%");
  for (let i = 1; i < st.length; i++) if (st[i] < st[i - 1]) { fail(name, "stage went down"); break; }
  for (let i = 1; i < r.stageAt.length; i++) if (r.stageAt[i] - r.stageAt[i - 1] < 10 * MIN - EPS) fail(name, `stages ${i} and ${i + 1} less than 10 minutes apart`);
  if (r.end.stage > (r.withRules ? cfg.stages.length : 0)) fail(name, "stage past the last one");
  if (!r.withRules) {
    if (Object.values(r.refused).some((v) => v)) fail(name, "the run without rules refused something");
    if (r.end.stage !== 0) fail(name, "the run without rules left stage 1");
  }
  // every trade against the rules, computed here
  const stages = [{ mark: 0, fee: cfg.fee.pct }, ...(r.withRules ? cfg.stages : [])];
  const on = (k, stage) => r.withRules && R[k].on && !(R[k].until && stage + 1 >= R[k].until);
  const lastBuy = new Map();
  if (r.withRules && ("until" in R.cap || "until" in R.max)) fail(name, "the wallet cap or max per transfer was given a stage window");
  for (const x of r.trace) {
    const base = stages[x.stage].fee / 100;
    let rate = base;
    if (on("sniper", x.stage)) { const s0 = R.sniper.pct / 100, secs = R.sniper.mins * MIN; if (x.t < secs && s0 > base) rate = s0 - ((s0 - base) * x.t) / secs; }
    if (Math.abs(rate - x.rate) > 1e-9) { fail(name, `fee at ${x.t.toFixed(0)}s was ${x.rate}, rules say ${rate}`); break; }
    if (on("max", x.stage) && x.coins > (SUPPLY * R.max.pct) / 100 * (1 + 1e-9)) { fail(name, `transfer of ${x.coins} over the max`); break; }
    if (x.side === "b") {
      if (on("cap", x.stage)) {
        const el = Math.min(x.t, R.cap.rampH * HOUR), cap = (SUPPLY * (R.cap.rampH ? R.cap.start + ((R.cap.end - R.cap.start) * el) / (R.cap.rampH * HOUR) : R.cap.end)) / 100;
        if (x.balBefore + x.coins > cap * (1 + 1e-9)) { fail(name, `wallet over the cap at ${x.t.toFixed(0)}s: ${x.balBefore + x.coins} > ${cap}`); break; }
      }
      const prev = lastBuy.get(x.id);
      if (on("bundle", x.stage) && prev != null && x.t - prev < R.bundle.secs - 1e-6) { fail(name, `two buys ${(x.t - prev).toFixed(3)}s apart`); break; }
      lastBuy.set(x.id, x.t);
    } else {
      if (on("cool", x.stage) && x.t - x.lastBuy < R.cool.mins * MIN - 1e-6) { fail(name, `sell ${(x.t - x.lastBuy).toFixed(1)}s after a buy`); break; }
      if (on("daily", x.stage) && x.daySoldBefore + x.coins > Math.max((x.dayBase * R.daily.pct) / 100, SUPPLY * 0.001) * (1 + 1e-9)) { fail(name, "sold past the daily cap"); break; }
      const loy = on("loyalty", x.stage) && x.t < x.lastBuyAt + R.loyalty.hours * HOUR ? R.loyalty.pct / 100 : 0;
      if (Math.abs(loy - x.loy) > 1e-12) { fail(name, `loyalty fee ${x.loy}, rules say ${loy}`); break; }
      if (x.coins > x.balBefore * (1 + 1e-9)) { fail(name, "sold more than the wallet held"); break; }
    }
  }
}

function runCase(name, cfg, { determinism = false, plainCheck = false } = {}) {
  cases++;
  const t0 = performance.now();
  let res;
  try { res = simulate(cfg, { trace: true }); } catch (e) { return fail(name, `threw ${e.stack?.split("\n")[0]}`); }
  const ms = performance.now() - t0;
  slowest = Math.max(slowest, ms);
  if (ms > 4000) fail(name, `took ${ms.toFixed(0)} ms`);
  runs += 2;
  checkRun(name + " [rules]", cfg, res.rules);
  checkRun(name + " [none]", cfg, res.plain);
  if (determinism) {
    const again = simulate(cfg, { trace: true });
    if (JSON.stringify(again) !== JSON.stringify(res)) fail(name, "same settings, different result");
  }
  if (plainCheck) {
    const other = clone(cfg);
    for (const k of RULE_KEYS) other.rules[k].on = !other.rules[k].on;
    other.stages = other.stages.length ? [] : clone(DEFAULTS.stages);
    const b = simulate(other, { trace: true });
    if (JSON.stringify(b.plain) !== JSON.stringify(res.plain)) fail(name, "the run without rules changed when only the rules changed");
  }
  return res;
}

// ── scenarios: the markets the rules are tried in ─────────────────────────────────────────────────────────────
const SCEN = {
  default: {},
  "sniper-heavy": { snipers: 30, sniperWallets: 5, hype: 120 },
  slow: { traders: 200, hype: 15, hours: 72, holdHours: 48 },
  viral: { traders: 2000, hype: 400, hours: 24 },
  dead: { traders: 40, hype: 4, snipers: 2 },
  flippers: { flippers: 95 },
  holders: { flippers: 5, holdHours: 120, hours: 168 },
  "no-snipers": { snipers: 0 },
  "thin-curve": { depth: 10 },
  "deep-curve": { depth: 100 },
  "one-hour": { hours: 1 },
};
const withCrowd = (over) => { const c = clone(DEFAULTS); Object.assign(c.crowd, over); return c; };

// 1. every scenario at the default rules, three seeds, with determinism and plain-run checks
for (const [s, over] of Object.entries(SCEN)) for (const seed of QUICK ? [1] : [1, 2, 3]) {
  const c = withCrowd({ ...over, seed });
  runCase(`scenario ${s} seed ${seed}`, c, { determinism: seed === 1, plainCheck: seed === 1 });
}

// 2. every combination of the seven rules (128), with and without stages, in a spread of scenarios. Each rule's
//    "until stage" and settings are drawn per combination so windows and parameters vary too.
const SC_KEYS = Object.keys(SCEN);
const R0 = mulberry(4242);
for (let mask = 0; mask < 1 << RULE_KEYS.length; mask++) for (const staged of [false, true]) {
  const scen = SC_KEYS[(mask * 2 + (staged ? 1 : 0)) % SC_KEYS.length];
  if (QUICK && mask % 8) continue;
  const c = withCrowd({ ...SCEN[scen], seed: 100 + mask });
  if (c.crowd.hours > 48) c.crowd.hours = 48;
  c.stages = staged ? clone(DEFAULTS.stages) : [];
  RULE_KEYS.forEach((k, i) => { c.rules[k].on = !!(mask & (1 << i)); if ("until" in c.rules[k]) c.rules[k].until = staged ? Math.floor(R0() * 5) : 0; });
  c.rules.sniper.pct = 2 + R0() * 23; c.rules.sniper.mins = 1 + R0() * 59;
  c.rules.cap.start = 0.2 + R0() * 2; c.rules.cap.end = c.rules.cap.start + R0() * 3; c.rules.cap.rampH = [0, 1, 6, 24][Math.floor(R0() * 4)];
  c.rules.max.pct = 0.05 + R0() * 2; c.rules.cool.mins = 1 + R0() * 120; c.rules.daily.pct = 10 + R0() * 90;
  c.rules.bundle.secs = 1 + R0() * 600; c.rules.loyalty.pct = 0.5 + R0() * 4.5; c.rules.loyalty.hours = [1 / 6, 1, 6, 24, 168][Math.floor(R0() * 5)];
  if (c.rules.sniper.pct <= c.fee.pct) c.rules.sniper.pct = c.fee.pct + 1;
  runCase(`combo ${mask.toString(2).padStart(7, "0")} ${staged ? "staged" : "flat"} ${scen}`, c);
}

// 3. edges: the limits the launch form allows, and settings at their extremes
const edge = (name, f, crowd = {}) => { const c = withCrowd(crowd); f(c); runCase(`edge ${name}`, c, { determinism: true }); };
edge("no traders at all", () => {}, { traders: 0, snipers: 0 });
edge("snipers only", () => {}, { traders: 0, snipers: 20 });
edge("one sniper, one wallet", () => {}, { snipers: 1, sniperWallets: 1 });
edge("2000 traders over 7 days", () => {}, { traders: 2000, hours: 168, hype: 500 });
edge("tiny budgets", () => {}, { hype: 0.5 });
edge("huge budgets", () => {}, { hype: 5000 });
edge("sniper fee just above the fee", (c) => { c.rules.sniper.pct = c.fee.pct + 0.01; c.rules.sniper.mins = 60; });
edge("sniper fee 25% for an hour", (c) => { c.rules.sniper.pct = 25; c.rules.sniper.mins = 60; });
edge("cap flat, no ramp", (c) => { c.rules.cap.start = c.rules.cap.end = 0.5; c.rules.cap.rampH = 0; });
edge("cap 0.01%", (c) => { c.rules.cap.start = 0.01; c.rules.cap.end = 0.01; });
edge("max 0.01% per transfer", (c) => { c.rules.max.pct = 0.01; });
edge("cooldown a full day", (c) => { c.rules.cool.mins = 1440; c.rules.cool.until = 0; });
edge("daily cap 10%", (c) => { c.rules.daily.on = true; c.rules.daily.pct = 10; });
edge("daily cap 100%", (c) => { c.rules.daily.on = true; c.rules.daily.pct = 100; });
edge("one buy an hour", (c) => { c.rules.bundle.secs = 3600; c.rules.bundle.until = 0; });
edge("loyalty 5% for 7 days", (c) => { c.rules.loyalty.pct = 5; c.rules.loyalty.hours = 168; }, { hours: 168 });
edge("fee 0.1%", (c) => { c.fee.pct = 0.1; c.stages = c.stages.map((s) => ({ ...s, fee: 0.1 })); });
edge("fee 3%", (c) => { c.fee.pct = 3; c.stages = c.stages.map((s) => ({ ...s, fee: 3 })); });
edge("all fee to the creator", (c) => { c.fee = { pct: 1, creator: 100, rewards: 0, burn: 0 }; });
edge("all fee to holders", (c) => { c.fee = { pct: 1, creator: 0, rewards: 100, burn: 0 }; });
edge("all fee to burn", (c) => { c.fee = { pct: 1, creator: 0, rewards: 0, burn: 100 }; });
edge("all fee to the Snowball pool", (c) => { c.fee = { pct: 1, creator: 0, rewards: 0, burn: 0 }; });
edge("five stages, marks close together", (c) => { c.stages = [{ mark: 31, fee: 0.9 }, { mark: 32, fee: 0.8 }, { mark: 33, fee: 0.7 }, { mark: 34, fee: 0.6 }]; });
edge("a mark nobody reaches", (c) => { c.stages = [{ mark: 1e9, fee: 0.5 }]; });
edge("every rule off at stage 2", (c) => { for (const k of RULE_KEYS) if ("until" in c.rules[k]) c.rules[k].until = 2; });
edge("everything on, everything strict", (c) => {
  Object.assign(c.rules.sniper, { on: true, pct: 25, mins: 60 }); Object.assign(c.rules.cap, { on: true, start: 0.1, end: 0.2, rampH: 24 });
  Object.assign(c.rules.max, { on: true, pct: 0.05 }); Object.assign(c.rules.cool, { on: true, mins: 240, until: 0 });
  Object.assign(c.rules.daily, { on: true, pct: 10, until: 0 }); Object.assign(c.rules.bundle, { on: true, secs: 1800, until: 0 }); Object.assign(c.rules.loyalty, { on: true, pct: 5, hours: 168 });
}, { hours: 72 });
edge("one-hour run, all rules", () => {}, { hours: 1 });

// 4. what each rule does on its own: averaged over seeds, compared with no rules (a report, not a pass/fail)
function effects() {
  const seeds = QUICK ? [1, 2] : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const none = clone(DEFAULTS); for (const k of RULE_KEYS) none.rules[k].on = false; none.stages = [];
  const rows = [];
  const avg = (cfg) => {
    const a = { sniper: 0, flipper: 0, holder: 0, sniperShare: 0, top10: 0, creator: 0, rewards: 0, burn: 0, mcap: 0 };
    for (const seed of seeds) {
      const c = clone(cfg); c.crowd.seed = seed; const r = simulate(c).rules;
      a.sniper += r.groups.sniper.pnl; a.flipper += r.groups.flipper.pnl; a.holder += r.groups.holder.pnl;
      a.sniperShare += r.end.sniperPeak; a.top10 += r.end.top10; a.creator += r.fees.creator; a.rewards += r.fees.rewards; a.burn += r.fees.burnHype; a.mcap += r.end.mcap;
    }
    for (const k in a) a[k] /= seeds.length;
    return a;
  };
  const show = (n, a) => rows.push(`${n.padEnd(20)} snipers ${a.sniper.toFixed(2).padStart(7)} | flippers ${a.flipper.toFixed(2).padStart(6)} | holders ${a.holder.toFixed(2).padStart(6)} | snipers' peak share ${(a.sniperShare * 100).toFixed(1).padStart(5)}% | creator ${a.creator.toFixed(2)} | to holders ${a.rewards.toFixed(2)} | burned ${a.burn.toFixed(2)} | end mcap ${a.mcap.toFixed(1)}`);
  show("no rules", avg(none));
  for (const k of RULE_KEYS) { const c = clone(none); c.rules[k].on = true; if ("until" in c.rules[k]) c.rules[k].until = 0; show(`only ${k}`, avg(c)); }
  const st = clone(none); st.stages = clone(DEFAULTS.stages); show("only stages", avg(st));
  show("default (all)", avg(clone(DEFAULTS)));
  return rows;
}

const rep = effects();
console.log(`${cases} cases, ${runs} runs, ${fails} failures, slowest case ${slowest.toFixed(0)} ms, total ${((performance.now() - START) / 1000).toFixed(1)} s`);
for (const f of failures) console.log("FAIL " + f);
console.log("\nGroup profit in HYPE, averaged over seeds (default market, 24 hours):");
for (const r of rep) console.log(r);
process.exit(fails ? 1 : 0);
