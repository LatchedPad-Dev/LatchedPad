// Launch preflight: checks a coin's setup for the conflicts listed below before the creator signs, and runs the
// simulation engine's crowd model on it. Pure functions with no DOM or chain reads, so the launch page, the signing
// tool (tools/preflight.mjs) and the verify page (preflight.html) all produce the same result from the same config.
//
// Every check states what the contracts do (LatchTokenV4/V5, LatchPadV4/V5, LatchRules). A "fail" means the launch
// transaction would revert, or the coin could never trade. A "warn" means it launches but a setting works against
// another. An "info" is worth knowing. A clean report means none of these listed checks fired. It is not an audit.
import { simulate, DEFAULTS } from "./sim/engine.js";

export const ENGINE = "latchedpad-preflight/1";
export const DOMAIN = "latchedpad/preflight/v1";

// canonical JSON: sorted keys, no spaces; the same rule release manifests are signed with
export const canon = (v) => Array.isArray(v) ? `[${v.map(canon).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}` : JSON.stringify(v);

export async function sha256hex(text) {
  const d = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export const configHash = (cfg) => sha256hex(canon(cfg));

const FL = { MAX_TX: 1, WALLET_CAP: 2, OPEN_AT: 4, HOURS: 8, WEEKDAYS: 16, LOCKUP: 32, LOTS: 64 };
const NAMES = ["FOMO-only buys", "Sell cooldown", "Daily sell cap", "Anti-bundle", "Holder-gated buys", "Blocklist", "Allowlist", "Wallets only", "Venue lock", "No dust", "Red light, green light", "Latch-only trading"];
const n = (x) => Number(x || 0);
const pct = (x) => `${+n(x).toFixed(4)}%`;
const mins = (s) => (s >= 3600 ? `${+(s / 3600).toFixed(2)} h` : `${+(s / 60).toFixed(1)} min`);

/**
 * The config, as the launch page builds it (amounts in whole coins as decimal strings, times in unix seconds):
 * { v, pad: "v4"|"v5", pair: "hype"|"latch"|"coin", at, supply, virtual, claims: { flags, maxTxPct, capStartPct,
 *   capEndPct, rampSecs, openTs, unlockTs, hoursStart, hoursEnd, weekdayMask, lot }, sniperBps, sniperSecs,
 *   rules: [{ id, p, fromStage, untilStage }], stages: [{ mcap, feeBps, creatorBps, rewardsBps, burnBps }],
 *   payees: [{ to, bps }], extra: { refBps, loyaltyBps, loyaltySecs }, dropBps, pqCommit, migrateBps?, migrateFrom? }
 * (migrateBps and migrateFrom are left out when there is no migration, so earlier reports hash the same.)
 */
export function checks(cfg) {
  const out = [];
  const add = (id, status, title, detail) => out.push({ id, status, title, detail });
  const c = cfg.claims || {}, f = n(c.flags), at = n(cfg.at), supply = n(cfg.supply);
  const st = cfg.stages || [], s0 = st[0] || {}, rules = cfg.rules || [], ids = new Set(rules.map((r) => r.id));
  const R = (id) => rules.find((r) => r.id === id);

  // ── settings that make the launch transaction revert ──
  if (ids.has(2) && f & FL.LOTS) add("daily-lots", "fail", "Daily sell cap with whole lots", "RuleDailySellCap refuses coins with whole lots (a holder could be left unable to sell one). The launch would revert. Drop one of the two.");
  if (ids.has(5) && !n(R(5).p?.n)) add("block-empty", "fail", "Blocklist with no addresses", "The blocklist needs 1 to 50 addresses, or the launch reverts. Add addresses or switch it off.");
  if (ids.has(5) && n(R(5).p?.n) > 50) add("block-long", "fail", "Blocklist over 50 addresses", "The blocklist takes at most 50 addresses. The launch would revert.");
  if (ids.has(6) && !n(R(6).p?.n)) add("allow-empty", "fail", "Allowlist with no addresses", "The allowlist needs 1 to 200 addresses, or the launch reverts. With an allowlist, only listed wallets can buy.");
  if (ids.has(6) && n(R(6).p?.n) > 200) add("allow-long", "fail", "Allowlist over 200 addresses", "The allowlist takes at most 200 addresses. The launch would revert.");
  if (ids.has(4) && !(n(R(4).p?.min) > 0)) add("gate-zero", "fail", "Holder gate of zero", "Holder-gated buys need a minimum above zero, or the launch reverts.");
  if (ids.has(9)) { const m = n(R(9).p?.min); if (!(m > 0) || m * 1000 > supply) add("dust-range", "fail", "No-dust minimum out of range", "The minimum must be above zero and at most 0.1% of the supply, or the launch reverts."); }
  if (ids.has(0)) { const p = R(0).p || {}; if (p.win < 60 || p.win > 86400 || p.pause < 60 || p.pause > 604800 || n(p.minPpm) > 100000) add("fomo-range", "fail", "FOMO-only settings out of range", "The countdown must be 1 minute to 1 day, the pause 1 minute to 7 days, and the smallest qualifying buy at most 10% of supply."); }
  if (ids.has(1)) { const s = n(R(1).p?.secs); if (s < 30 || s > 86400) add("cool-range", "fail", "Sell cooldown out of range", "The cooldown must be 30 seconds to 1 day."); }
  if (ids.has(3)) { const s = n(R(3).p?.secs); if (s < 1 || s > 3600) add("bundle-range", "fail", "Anti-bundle window out of range", "The window must be 1 second to 1 hour."); }
  if (ids.has(10)) { const p = R(10).p || {}; if (p.open < 300 || p.open > 86400 || p.closed < 60 || p.closed > 3600) add("red-range", "fail", "Red light settings out of range", "Open must be 5 minutes to 1 day, closed 1 minute to 1 hour."); }
  if (rules.length > 6) add("rules-six", "fail", "More than six library rules", "A coin takes at most six rules from the library.");
  if (n(cfg.sniperBps) && n(cfg.sniperBps) <= n(s0.feeBps)) add("sniper-low", "fail", "Sniper fee not above the trading fee", "The sniper fee must start above stage 1's fee, or the launch reverts.");

  // ── settings that work against each other ──
  if (f & FL.OPEN_AT && n(cfg.sniperBps) && n(cfg.sniperSecs)) {
    const wait = n(c.openTs) - at, left = n(cfg.sniperSecs) - wait;
    if (wait >= n(cfg.sniperSecs)) add("sniper-before-open", "warn", "The sniper fee ends before the coin opens", `The sniper fee falls from launch, over ${mins(n(cfg.sniperSecs))}. The coin opens ${mins(wait)} after launch, so nobody ever pays it. Shorten the wait or switch the sniper fee off.`);
    else if (wait > 0) add("sniper-short", "info", "Part of the sniper fee runs before opening", `The sniper fee falls from launch. With the opening ${mins(wait)} later, ${mins(left)} of it is left when trading opens, from a lower starting point.`);
  }
  if (f & FL.WALLET_CAP && n(c.capEndPct) < 1 && n(st.reduce((m, s) => Math.max(m, n(s.rewardsBps)), n(s0.rewardsBps)))) {
    const share = Math.min(100, n(c.capEndPct) * 100);
    add("cap-rewards", "warn", "Wallet cap below the holder-reward line", `Holder rewards go to wallets holding at least 1% of the circulating supply for a whole half hour. With a cap of ${pct(c.capEndPct)}, a wallet qualifies only while at most ${+share.toFixed(1)}% of the supply is outside the curve. Later on, holder rewards would reach nobody.`);
  }
  if (f & FL.MAX_TX && n(c.maxTxPct) < 0.01) add("max-tiny", "warn", "Very small max per transfer", `Every buy and sell is limited to ${pct(c.maxTxPct)} of the supply. Large holders will need many transactions to exit.`);
  if (f & (FL.HOURS | FL.WEEKDAYS)) add("hours-pots", "info", "Trading hours also pause buybacks and burns", "Outside the trading window, every transfer of the coin waits, including burns and Hub buybacks. They run once the window opens. This coin also can't be used as the pair token for other Latch coins.");
  if (f & FL.LOCKUP) add("lockup-hub", "info", "Lock-up", "Until unlock, holders can buy but cannot sell, send or withdraw a Hub lock. This coin can't be a pair token for other Latch coins.");
  if (ids.has(0) && ids.has(10)) add("two-pauses", "info", "Two buy pauses", "FOMO-only buys and Red light, green light both stop buys at times. Their closed periods add up, and buyers will see more refusals.");
  if (ids.has(8) && ids.has(11)) add("venue-latch", "info", "Venue lock and Latch-only together", "Latch-only already refuses the Uniswap pool and other DEXs. With both, the coin moves only on its curve and through Latch's contracts, with no wallet-to-wallet transfers.");
  if (ids.has(11)) add("latch-only-dex", "info", "Latch-only: the Uniswap pool exists but refuses trades", "DEX sites may list the pool, and swaps there fail. Buyers should trade on latchedpad.com.");
  if ((ids.has(7) || ids.has(8) || ids.has(6)) && cfg.pad !== "v5") add("vault-hold", "info", "Coins can't be held in a contract", "On this pad, a Latch vault is treated as a contract, so these rules refuse it. Vaults count as wallets from v5.");
  if (ids.has(1) && f & FL.LOCKUP) add("cool-lock", "info", "Sell cooldown under a lock-up", "Nobody can sell until unlock anyway, so the cooldown only matters after it.");

  // ── stages ──
  const startCap = n(cfg.virtual) / Math.max(1e-9, 1 - (n(cfg.dropBps) + n(cfg.migrateBps)) / 10000);
  st.slice(1).forEach((s, i) => {
    const mark = n(s.mcap), prev = i ? n(st[i].mcap) : startCap;
    if (mark <= startCap) add(`stage-${i + 2}-now`, "warn", `Stage ${i + 2} starts at launch`, `The coin opens at a market cap of about ${+startCap.toFixed(4)} in its pair token, already above stage ${i + 2}'s mark of ${+mark.toFixed(4)}. It moves to stage ${i + 2} after the 10-minute hold.`);
    else if (mark < prev * 1.25) add(`stage-${i + 2}-close`, "warn", `Stage ${i + 2} is close to the stage before`, `Stage ${i + 2} begins at ${+mark.toFixed(4)}, less than 25% above ${+prev.toFixed(4)}. Stages move one per 10-minute hold, so a quick run can skip through them.`);
  });
  st.forEach((s, i) => { if (n(s.creatorBps) + n(s.rewardsBps) + n(s.burnBps) === 0) add(`stage-${i + 1}-snowball`, "info", `Stage ${i + 1}: all fees to the locked pool`, "You, holders and burns get 0%. Every fee after Latch's 0.1% deepens the coin's locked pool."); });

  // ── payees, referrals, loyalty, drop ──
  const tos = (cfg.payees || []).map((p) => String(p.to).toLowerCase());
  if (new Set(tos).size < tos.length) add("payee-dup", "warn", "The same wallet appears twice", "Two fee seats name one wallet. Merge them into one seat.");
  if (n(cfg.extra?.refBps) && st.every((s) => !n(s.creatorBps))) add("ref-empty", "warn", "Referrals with no creator share", "Referrers earn a share of your part of the fee. With your share at 0% in every stage, referrals pay nothing.");
  if (n(cfg.extra?.loyaltyBps) && f & FL.LOCKUP && n(c.unlockTs) - at >= n(cfg.extra?.loyaltySecs)) add("loy-lock", "info", "Loyalty fee shorter than the lock-up", "Nobody can sell before unlock, which comes after the loyalty window, so the loyalty fee never applies to sells made before unlock.");
  if (n(cfg.dropBps) && f & FL.OPEN_AT && n(c.openTs) - at > 7 * 86400) add("drop-open", "info", "Drop claimable before trading", "Drop claims work from launch, before the coin opens. Holders can claim, but cannot sell until it opens.");
  // ── migration (v5) ──
  const mb = n(cfg.migrateBps);
  if (mb) {
    if (cfg.pad !== "v5") add("mig-pad", "fail", "Migration needs the v5 pad", "Only the v5 pad can set aside supply for an old coin's holders.");
    if (!cfg.migrateFrom) add("mig-from", "fail", "No old coin named", "A migration needs the address of the coin it moves from.");
    if (mb + n(cfg.dropBps) > 9000) add("mig-share", "fail", "Too much set aside", `The migration (${mb / 100}%) and the holder drop (${n(cfg.dropBps) / 100}%) together can't pass 90% of the supply.`);
    add("mig-curve", "info", "The curve starts empty", "Swapped coins are released to holders over 30 days, and they can only sell into HYPE that buyers have paid into the curve. The old coin's pool and its HYPE stay where they are.");
    if (st.length > 1) add("mig-stages", "info", "Stages count the set-aside", `Market cap is measured on the whole supply, set-aside included, so with ${mb / 100}% set aside the coin reaches each stage's mark with about ${Math.round(100 - (mb + n(cfg.dropBps)) / 100)}% of the HYPE it would need otherwise. Set the marks with that in mind.`);
    if (st.some((s) => n(s.rewardsBps))) add("mig-rewards", "info", "The set-aside counts toward holder rewards' 1% line", "Until coins are swapped for or burned after 90 days, the set-aside counts as circulating, so the 1% line for holder rewards is 1% of nearly the whole supply.");
  }
  if (cfg.pad === "v5" && !cfg.pqCommit) add("pq-commit", "info", "No post-quantum key recorded", "You can record the hash of an ML-DSA-65 public key at launch, to bind signed profile edits to this launch later.");

  if (!out.some((x) => x.status !== "info")) add("clean", "pass", "No conflicts found", "None of the listed checks fired. This is a check against listed conflicts. It is not an audit.");
  const order = { fail: 0, warn: 1, info: 2, pass: 3 };
  return out.sort((a, b) => order[a.status] - order[b.status]);
}

/** The simulation engine's crowd, run on this config (HYPE pairs only: the crowd model trades in HYPE). */
export function simSummary(cfg) {
  if (cfg.pair !== "hype" || n(cfg.migrateBps)) return null; // the crowd model has no migrated holders in it
  const c = cfg.claims || {}, f = n(c.flags), st = cfg.stages || [], s0 = st[0] || {}, rules = cfg.rules || [];
  const R = (id) => rules.find((r) => r.id === id);
  const until = (r) => (r && n(r.untilStage) ? n(r.untilStage) + 1 : 0);
  const sim = {
    crowd: { ...DEFAULTS.crowd, depth: n(cfg.virtual) || DEFAULTS.crowd.depth },
    rules: {
      sniper: { on: !!n(cfg.sniperBps), pct: n(cfg.sniperBps) / 100, mins: n(cfg.sniperSecs) / 60 || 1 },
      cap: { on: !!(f & FL.WALLET_CAP), start: n(c.capStartPct), end: n(c.capEndPct), rampH: n(c.rampSecs) / 3600 },
      max: { on: !!(f & FL.MAX_TX), pct: n(c.maxTxPct) },
      cool: { on: !!R(1), mins: n(R(1)?.p?.secs) / 60, until: until(R(1)) },
      daily: { on: !!R(2), pct: n(R(2)?.p?.bps) / 100, until: until(R(2)) },
      bundle: { on: !!R(3), secs: n(R(3)?.p?.secs), until: until(R(3)) },
      loyalty: { on: !!n(cfg.extra?.loyaltyBps), pct: n(cfg.extra?.loyaltyBps) / 100, hours: n(cfg.extra?.loyaltySecs) / 3600 },
    },
    fee: { pct: n(s0.feeBps) / 100, creator: n(s0.creatorBps) / 100, rewards: n(s0.rewardsBps) / 100, burn: n(s0.burnBps) / 100 },
    stages: st.slice(1).map((s) => ({ mark: n(s.mcap), fee: n(s.feeBps) / 100 })),
  };
  const res = simulate(sim);
  const pick = (r) => ({ sniperAt10: +(r.end.sniperAt10 * 100).toFixed(2), holders: r.end.holders, top10: +(r.end.top10 * 100).toFixed(2), stage: r.end.stage + 1, sniperPnl: +r.groups.sniper.pnl.toFixed(4), holderPnl: +r.groups.holder.pnl.toFixed(4), volume: +r.end.volume.toFixed(4) });
  return { model: "simulation engine crowd, 24 h, seed 7", withRules: pick(res.rules), noRules: pick(res.plain), note: "A model of a crowd. It shows what the rules change against the same crowd with no rules. It is not a forecast." };
}

/** The whole report: what gets signed, and what the verify page re-computes. */
export async function report(cfg) {
  return { kind: "latchedpad-preflight", engine: ENGINE, config: cfg, configHash: await configHash(cfg), checks: checks(cfg), sim: simSummary(cfg) };
}
