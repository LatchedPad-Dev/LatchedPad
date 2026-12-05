// Latch simulation engine: one crowd of traders runs a launch twice, once with the rules you pick and once with
// none, from the same random draws, so every difference between the two runs comes from the rules.
//
// The coin follows LatchPadV4's own maths (contracts/LatchPadV4*.sol, LatchTokenV4.sol):
//   curve       price = (virtual + reserve) / tokens left; buys pay a fee on top, sells pay it out of the proceeds
//   sniper fee  starts at sniperBps and falls in a straight line to the stage's fee over sniperSecs; the premium
//               over the stage's fee buys the coin back and burns it
//   fee split   0.1% of volume to Latch; the rest of the stage's fee to the creator, holder rewards and burn by the
//               stage's shares; what is left goes to the Snowball pool
//   stages      the market cap must hold the next mark for 10 minutes; one stage per hold; never back down
//   loyalty     a sell within loyaltySecs of the seller's last buy (buy time blended by amount) pays loyaltyBps more,
//               to holder rewards
//   rewards     every 30 minutes, wallets that held 1% of the circulating supply for the whole window share the pot,
//               weighted by the least they held (0.5% to whoever calls the payout)
//   burn        the burn pot buys the coin back and burns it at most once an hour, at most 0.06% of the curve's
//               pair-token side each time (0.5% to whoever calls it), as LatchPadV4Ext's burnQuote allows
//   rules       max per transfer and wallet cap (rising over a ramp) hold for the coin's whole life; sell cooldown,
//               daily sell cap and one buy per window are library rules, which can switch off when the coin reaches a
//               stage (LatchTokenV4: claims have no stage window, rule modules do)
// Left out: the Uniswap pool beside the curve (the Snowball pot is counted, not added as liquidity), gas, and the
// holder drop. The traders are a model; their behaviour is described where they are made.

export const HOUR = 3600, MIN = 60, DAY = 86400;
const SUPPLY = 1e9;            // coins
const LATCH_BPS = 10, STAGE_HOLD = 10 * MIN, WINDOW = 30 * MIN, BPS = 1e4;
const ROLL_MAX_BPS = 6, ROLL_INTERVAL = HOUR, TIP_BPS = 50; // a buy-and-burn spends at most 0.06% of the curve's pair-token side, once an hour; callers get 0.5%

export const RULE_KEYS = ["sniper", "cap", "max", "cool", "daily", "bundle", "loyalty"];
export const RULE_NAMES = { sniper: "Sniper fee", cap: "Wallet cap", max: "Max per transfer", cool: "Sell cooldown", daily: "Daily sell cap", bundle: "One buy per window", loyalty: "Loyalty fee" };

export const DEFAULTS = {
  crowd: { traders: 600, snipers: 10, sniperWallets: 3, flippers: 45, holdHours: 24, hype: 50, hours: 24, depth: 30, seed: 7 },
  rules: {
    sniper: { on: true, pct: 25, mins: 10 },
    cap: { on: true, start: 1, end: 3, rampH: 6 },     // token limits: on for the coin's whole life (the cap can rise
    max: { on: true, pct: 0.5 },                       // over its ramp); only library rules switch off at a stage
    cool: { on: true, mins: 5, until: 3 },
    daily: { on: false, pct: 25, until: 0 },
    bundle: { on: true, secs: 60, until: 2 },
    loyalty: { on: true, pct: 3, hours: 1 },
  },
  fee: { pct: 1, creator: 50, rewards: 30, burn: 20 },
  stages: [{ mark: 150, fee: 0.75 }, { mark: 600, fee: 0.5 }, { mark: 2000, fee: 0.3 }],
};

// ── random numbers: one stream per purpose and per trader, so both runs draw the same numbers ───────────────────
function mulberry(a) { return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const hash = (...xs) => xs.reduce((h, x) => Math.imul(h ^ (x | 0), 2654435761) >>> 0, 2166136261);
const rngOf = (...xs) => mulberry(hash(...xs));
const expo = (r, mean) => -Math.log(1 - r()) * mean;
const logn = (r, median, s) => median * Math.exp(s * Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r()));

/** The crowd: who arrives when, with what budget and what plan. The same crowd trades both runs. */
export function makeCrowd(c) {
  const R = rngOf(c.seed, 1), out = [], T = c.hours * HOUR;
  // snipers: bots that buy in the first seconds, each through several wallets, and sell into the first run-up.
  // Together they bring about a third of what the rest of the crowd brings, so the crowd can carry their exit.
  for (let s = 0; s < c.snipers; s++) {
    const r = rngOf(c.seed, 2, s), budget = logn(r, 0.35 * c.hype / Math.max(1, c.snipers), 0.5), tol = 0.04 + r() * 0.26, take = 1.6 + r() * 2.4, exitMean = 20 * MIN + r() * 40 * MIN;
    for (let w = 0; w < c.sniperWallets; w++) out.push({ id: out.length, kind: "sniper", group: s, keep: r(), at: 1 + r() * 12, budget: budget / c.sniperWallets, tol, take, stop: 0.55, hold: expo(r, exitMean), feeTol: 0.02 + r() * 0.04, patience: 3 * HOUR });
  }
  // everyone else arrives over the run: a crowd at launch that fades, then a steady trickle. Each candidate arrives
  // at the busiest rate and is kept or dropped by the market's momentum when it gets there (a draw made now).
  const n = c.traders, early = 0.4;
  for (let i = 0; i < n; i++) {
    const r = rngOf(c.seed, 3, i);
    const at = r() < early ? 20 + expo(r, 45 * MIN) : 20 + r() * T;
    if (at > T) continue;
    const flip = r() * 100 < c.flippers;
    const base = { id: out.length, at, keep: r(), feeTol: 0.01 + r() * 0.05 };
    if (flip) out.push({ ...base, kind: "flipper", budget: logn(r, c.hype / n * 1.6, 0.9), take: 1.15 + r() * 0.9, stop: 0.7 + r() * 0.15, hold: expo(r, 40 * MIN), patience: 2 * HOUR });
    else out.push({ ...base, kind: "holder", budget: logn(r, c.hype / n * 1.1, 1.0), take: 2.5 + r() * 6, stop: 0.25 + r() * 0.2, hold: expo(r, c.holdHours * HOUR), patience: 12 * HOUR });
  }
  return out.sort((a, b) => a.at - b.at);
}

// ── one run ────────────────────────────────────────────────────────────────────────────────────────────────────
export function run(cfg, crowd, withRules, opts = {}) {
  const trace = opts.trace ? [] : null;
  const c = cfg.crowd, T = c.hours * HOUR, R = withRules ? cfg.rules : null;
  const stages = [{ mark: 0, fee: cfg.fee.pct }, ...(withRules ? cfg.stages : [])];
  const V = c.depth;
  const S = { sniperBal: 0, sniperPeak: 0, sniperPeakT: 0, tips: 0, lastBurn: -1e9, Q: 0, T: SUPPLY, burned: 0, stage: 0, crossedAt: 0, latch: 0, creator: 0, rewardPot: 0, rewardsPaid: 0, burnPot: 0, snowball: 0, volume: 0, trades: 0, burnedHype: 0 };
  const W = new Map(); // wallet id -> state
  // the event queue: a binary heap on (time, order pushed)
  const H = []; let seq = 0;
  const less = (x, y) => x.t < y.t || (x.t === y.t && x.n < y.n);
  let now = 0, events = 0;
  const MAX_EVENTS = 2e6; // a guard: no setting may keep a run going forever
  const push = (t, k, a) => {
    if (k !== "arrive" && k !== "tick" && k !== "reward" && k !== "sample") t = Math.max(t, now + 1e-3); // a retry is always later
    if (t > T) return;
    const e = { t, k, a, n: seq++ }; let i = H.push(e) - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (!less(H[i], H[p])) break; [H[i], H[p]] = [H[p], H[i]]; i = p; }
  };
  const pop = () => {
    const top = H[0], last = H.pop();
    if (H.length) { H[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < H.length && less(H[l], H[m])) m = l; if (r < H.length && less(H[r], H[m])) m = r; if (m === i) break; [H[i], H[m]] = [H[m], H[i]]; i = m; } }
    return top;
  };
  const refused = Object.fromEntries(RULE_KEYS.map((k) => [k, 0]));
  const stageAt = [0], log = [];
  const price = () => (V + S.Q) / S.T;
  const live = () => SUPPLY - S.burned;
  const mcap = () => price() * live();
  const on = (k, t) => R && R[k]?.on && !(R[k].until && S.stage + 1 >= R[k].until);
  const feeNow = (t) => {
    const base = stages[S.stage].fee / 100;
    if (!on("sniper", t)) return base;
    const s0 = R.sniper.pct / 100, secs = R.sniper.mins * MIN;
    return t >= secs || s0 <= base ? base : s0 - ((s0 - base) * t) / secs;
  };
  const capAt = (t) => { const r = R.cap, el = Math.min(t, r.rampH * HOUR); return (SUPPLY * (r.start + (r.rampH ? ((r.end - r.start) * el) / (r.rampH * HOUR) : r.end - r.start))) / 100; };
  const maxTx = () => (SUPPLY * R.max.pct) / 100;
  const wal = (a) => { let w = W.get(a.id); if (!w) W.set(a.id, (w = { a, bal: 0, spent: 0, got: 0, rewards: 0, fees: 0, lastBuyAt: 0, lastBuyT: -1e9, lastBuyReal: -1e9, dayStart: 0, daySold: 0, dayBase: 0, cost: 0, firstBuy: null, exitT: null, heldSecs: 0, heldFrom: null })); return w; };

  function split(volume, fee) {
    const s = stages[S.stage], base = Math.min(fee, (volume * s.fee) / 100);
    if (fee > base) S.burnPot += fee - base;
    const cut = Math.min(base, (volume * LATCH_BPS) / BPS), rest = base - cut;
    S.latch += cut;
    const shares = cfg.fee;
    S.creator += (rest * shares.creator) / 100; S.rewardPot += (rest * shares.rewards) / 100; S.burnPot += (rest * shares.burn) / 100;
    S.snowball += rest * (1 - (shares.creator + shares.rewards + shares.burn) / 100);
  }
  function advance(t) {
    if (S.stage + 1 >= stages.length) return;
    const m = mcap();
    if (m < stages[S.stage + 1].mark) { S.crossedAt = 0; return; }
    if (!S.crossedAt) S.crossedAt = t;
    else if (t >= S.crossedAt + STAGE_HOLD) { S.stage++; S.crossedAt = 0; stageAt.push(t); log.push({ t, k: "stage", s: S.stage, m }); }
  }
  // the next moment the stage could move (a crossing ripens with no trade) is handled by the minute tick
  function buy(t, a, hype) {
    const w = wal(a), f = feeNow(t);
    // a trader who won't pay this fee waits until it has fallen to what they will pay (the sniper fee only falls)
    if (f > a.tol && a.kind === "sniper") {
      const s0 = R.sniper.pct / 100, base = stages[S.stage].fee / 100, secs = R.sniper.mins * MIN;
      const when = Math.max(t + 1, ((s0 - a.tol) / Math.max(1e-9, s0 - base)) * secs);
      refused.sniper++;
      if (when - a.at < a.patience) push(when, "buy", a);
      return;
    }
    if (f > 0.12 && a.kind !== "sniper") { push(t + 5 * MIN + a.keep * 10 * MIN, "buy", a); return; }
    if (on("bundle", t) && t - w.lastBuyReal < R.bundle.secs - 1e-6) { refused.bundle++; push(w.lastBuyReal + R.bundle.secs, "buy", a); return; }
    let cost = hype / (1 + f), v = V + S.Q, out = S.T - (v * S.T) / (v + cost);
    let limited = false;
    if (on("max", t) && out > maxTx()) { out = maxTx(); limited = "max"; }
    if (on("cap", t) && w.bal + out > capAt(t)) { out = Math.max(0, capAt(t) - w.bal); limited = "cap"; }
    if (out <= 0) { refused[limited || "cap"]++; return; }
    if (limited) { refused[limited]++; cost = (v * S.T) / (S.T - out) - v; }
    const fee = cost * f, total = cost + fee;
    if (trace) trace.push({ t, id: a.id, kind: a.kind, side: "b", coins: out, balBefore: w.bal, rate: f, stage: S.stage, prevBuy: w.lastBuyReal });
    S.Q += cost; S.T -= out; S.volume += cost; S.trades++;
    w.lastBuyAt = (w.lastBuyAt * w.bal + t * out) / (w.bal + out);
    if (w.bal <= 0) w.heldFrom = t;
    if (a.kind === "sniper") { S.sniperBal += out; const sh = S.sniperBal / (SUPPLY - S.burned); if (sh > S.sniperPeak) { S.sniperPeak = sh; S.sniperPeakT = t; } }
    w.bal += out; w.spent += total; w.fees += fee; w.cost += total; w.lastBuyReal = t;
    if (w.firstBuy == null) w.firstBuy = { t, p: total / out };
    split(cost, fee);
    advance(t);
    const left = hype - total;
    // a buy cut short by a rule tries again for the rest: the next window, or when the cap has risen
    if (limited && left > a.budget * 0.1) {
      if (limited === "max") push(t + (on("bundle", t) ? R.bundle.secs : 2 + a.keep * 20), "buy", a);
      else if (limited === "cap" && R.cap.end > R.cap.start && t < R.cap.rampH * HOUR) push(t + 20 * MIN, "buy", a);
    }
    if (!w.plan) { w.plan = true; push(t + Math.max(60, a.hold), "sell", a); push(t + 60, "watch", a); }
  }
  function sell(t, a, why) {
    const w = W.get(a.id); if (!w || w.bal <= 1e-9) return;
    w.selling = true; // once a wallet starts to sell, the rest of its buy (a retry a rule caused) is dropped
    if (on("cool", t) && t - w.lastBuyReal < R.cool.mins * MIN - 1e-6) { refused.cool++; push(w.lastBuyReal + R.cool.mins * MIN + 1, "sell", a); return; }
    // the loyalty fee: a seller who minds it waits out the window, if their patience allows
    const loy = on("loyalty", t) && t < w.lastBuyAt + R.loyalty.hours * HOUR ? R.loyalty.pct / 100 : 0;
    if (loy > 0 && loy > a.feeTol && why !== "stop" && w.lastBuyAt + R.loyalty.hours * HOUR - t < a.patience) { refused.loyalty++; push(w.lastBuyAt + R.loyalty.hours * HOUR + 1, "sell", a); return; }
    let amt = w.bal;
    if (on("daily", t)) {
      if (t - w.dayStart >= DAY) { w.dayStart = t; w.daySold = 0; w.dayBase = w.bal; }
      if (!w.dayBase) w.dayBase = w.bal;
      const allow = Math.max((w.dayBase * R.daily.pct) / 100, SUPPLY * 0.001) - w.daySold;
      if (allow <= 0) { refused.daily++; push(w.dayStart + DAY + 1, "sell", a); return; }
      if (amt > allow) { amt = allow; refused.daily++; push(w.dayStart + DAY + 1, "sell", a); }
    }
    if (on("max", t) && amt > maxTx()) { amt = maxTx(); refused.max++; push(t + 2 + a.keep * 30, "sell", a); }
    const v = V + S.Q;
    let gross = v - (v * S.T) / (S.T + amt); if (gross > S.Q) gross = S.Q;
    const f = feeNow(t), fee = gross * f, lfee = Math.min(gross - fee, gross * loy), net = gross - fee - lfee;
    if (trace) trace.push({ t, id: a.id, kind: a.kind, side: "s", coins: amt, balBefore: w.bal, rate: f, loy, stage: S.stage, lastBuy: w.lastBuyReal, lastBuyAt: w.lastBuyAt, dayStart: w.dayStart, daySoldBefore: w.daySold, dayBase: w.dayBase });
    S.Q -= gross; S.T += amt; S.volume += gross; S.trades++;
    S.rewardPot += lfee;
    if (a.kind === "sniper") S.sniperBal -= amt;
    w.bal -= amt; w.got += net; w.fees += fee + lfee; w.daySold += amt;
    if (w.bal <= 1e-6) { w.bal = 0; w.exitT = t; w.heldSecs += t - w.heldFrom; w.heldFrom = null; }
    split(gross, fee);
    advance(t);
  }
  function watch(t, a) {
    const w = W.get(a.id); if (!w || w.bal <= 0) return;
    const avg = w.cost / (w.bal + 1e-9), p = price();
    // sell into a gain or out of a loss; snipers watch every few seconds, people every few minutes
    if (p * (1 - feeNow(t)) >= avg * a.take) return sell(t, a, "take");
    if (p <= avg * a.stop) return sell(t, a, "stop");
    push(t + (a.kind === "sniper" ? 5 : a.kind === "flipper" ? 60 + a.keep * 240 : 600 + a.keep * 1200), "watch", a);
  }
  function payRewards(t) {
    const circ = live() - S.T, bar = circ * 0.01;
    const elig = [];
    for (const w of W.values()) { const lo = Math.min(w.bal, w.winStart ?? 0); if (lo >= bar && lo > 0) elig.push([w, lo]); w.winStart = w.bal; }
    const tot = elig.reduce((s, [, lo]) => s + lo, 0);
    if (S.rewardPot > 0 && tot > 0) {
      const tip = (S.rewardPot * TIP_BPS) / BPS, share = S.rewardPot - tip;
      for (const [w, lo] of elig) w.rewards += (share * lo) / tot;
      S.rewardsPaid += share; S.tips += tip; S.rewardPot = 0;
    }
  }
  function burn(t) {
    if (S.burnPot <= 0 || t < S.lastBurn + ROLL_INTERVAL) return;
    const amount = Math.min(S.burnPot, ((V + S.Q) * ROLL_MAX_BPS) / BPS), tip = (amount * TIP_BPS) / BPS, rest = amount - tip;
    const v = V + S.Q, out = S.T - (v * S.T) / (v + rest);
    S.burnPot -= amount; S.tips += tip; S.lastBurn = t;
    S.Q += rest; S.T -= out; S.burned += out; S.burnedHype += rest;
    advance(t);
  }

  for (const a of crowd) push(a.at, "arrive", a);
  for (let t = MIN; t <= T; t += MIN) push(t, "tick", null);
  for (let t = WINDOW; t <= T; t += WINDOW) push(t, "reward", null);

  // samples for the charts: every 1/240 of the run, and at every stage change
  const every = Math.max(30, T / 240), samples = [];
  const groupBal = () => { const g = { sniper: 0, flipper: 0, holder: 0 }; for (const w of W.values()) g[w.a.kind] += w.bal; return g; };
  const sample = (t) => {
    const g = groupBal(), bals = [...W.values()].map((w) => w.bal).filter((b) => b > 1e-6).sort((x, y) => y - x), circ = live() - S.T;
    samples.push({ t, mcap: mcap(), price: price(), stage: S.stage, fee: feeNow(t), holders: bals.length, top10: circ > 0 ? bals.slice(0, 10).reduce((s, b) => s + b, 0) / circ : 0, curve: S.T / live(), ...Object.fromEntries(Object.entries(g).map(([k, v]) => [k, v / live()])) });
  };
  for (let t = 0; t <= T; t += every) push(t, "sample", null);
  for (let t = 10; t < Math.min(every * 2, 10 * MIN, T); t += 10) push(t, "sample", null); // the launch, in detail

  while (H.length) {
    const e = pop(), t = e.t, a = e.a;
    now = t;
    if (++events > MAX_EVENTS) { log.push({ t, k: "cut" }); break; }
    if (e.k === "arrive") {
      // people (not snipers) come or stay away by how the coin has done over the last half hour
      if (a.kind !== "sniper") {
        const back = samples.length > 1 ? samples[Math.max(0, samples.length - 1 - Math.round((30 * MIN) / every))].mcap : V;
        const mom = Math.log(mcap() / Math.max(1e-9, back));
        const p = Math.min(1, Math.max(0.15, 0.6 + 0.8 * mom));
        if (a.keep > p) continue;
      }
      buy(t, a, a.budget);
    } else if (e.k === "buy") { const w = W.get(a.id); if (w?.selling) continue; const left = a.budget - (w?.spent || 0); if (left > a.budget * 0.1) buy(t, a, left); }
    else if (e.k === "sell") sell(t, a, "time");
    else if (e.k === "watch") watch(t, a);
    else if (e.k === "tick") { burn(t); advance(t); }
    else if (e.k === "reward") payRewards(t);
    else if (e.k === "sample") sample(t);
  }
  if (!samples.length || samples[samples.length - 1].t < T) sample(T);

  // results per group: what they paid, what they took out, and what the coins they still hold would fetch if the
  // group sold them into the curve now (the price on the screen overstates that: selling moves it)
  const p = price(), groups = {};
  for (const k of ["sniper", "flipper", "holder"]) groups[k] = { wallets: 0, bought: 0, spent: 0, got: 0, rewards: 0, fees: 0, held: 0, paper: 0, value: 0, pnl: 0, holdSecs: 0, exited: 0 };
  for (const w of W.values()) {
    const g = groups[w.a.kind];
    g.wallets++; g.spent += w.spent; g.got += w.got; g.rewards += w.rewards; g.fees += w.fees; g.held += w.bal;
    g.paper += w.bal * p;
    g.holdSecs += w.heldSecs + (w.heldFrom != null ? T - w.heldFrom : 0);
    if (w.exitT != null && w.bal === 0) g.exited++;
  }
  const baseFee = stages[S.stage].fee / 100;
  for (const g of Object.values(groups)) {
    const v = V + S.Q;
    g.value = g.held > 0 ? Math.min(S.Q, v - (v * S.T) / (S.T + g.held)) * (1 - baseFee) : 0;
    g.pnl = g.got + g.rewards + g.value - g.spent; g.avgHold = g.wallets ? g.holdSecs / g.wallets : 0;
  }
  // snipers' share of the supply 10 minutes in: the number the sniper rules are for
  const at10 = samples.find((s) => s.t >= 10 * MIN) || samples[samples.length - 1];
  const peak = samples.reduce((m, s) => Math.max(m, s.mcap), 0);
  let walletSum = 0, spent = 0, got = 0, rewardsGot = 0;
  for (const w of W.values()) { walletSum += w.bal; spent += w.spent; got += w.got; rewardsGot += w.rewards; }
  const books = { supply: SUPPLY, walletSum, curve: S.T, burned: S.burned, Q: S.Q, spent, got, rewardsGot, latch: S.latch, creator: S.creator, snowball: S.snowball, rewardPot: S.rewardPot, burnPot: S.burnPot, tips: S.tips };
  return { withRules, events, trace, books, samples, groups, refused, stageAt, log, end: { mcap: mcap(), price: p, peak, stage: S.stage, holders: samples[samples.length - 1].holders, top10: samples[samples.length - 1].top10, sniperAt10: at10.sniper, sniperPeak: S.sniperPeak, sniperPeakT: S.sniperPeakT, volume: S.volume, trades: S.trades },
    fees: { latch: S.latch, creator: S.creator, rewards: S.rewardsPaid + S.rewardPot, burnHype: S.burnedHype + S.burnPot, burnedCoins: S.burned, snowball: S.snowball }, T, V, stages };
}

/** Both runs from one setting. */
export function simulate(cfg, opts) {
  const crowd = makeCrowd(cfg.crowd);
  return { rules: run(cfg, crowd, true, opts), plain: run(cfg, crowd, false, opts), crowd: crowd.length };
}
