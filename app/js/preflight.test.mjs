// node app/js/preflight.test.mjs : each case is a setup and the checks it must (and must not) fire.
import { checks, simSummary, report, configHash, canon } from "./preflight.js";

const base = () => ({
  v: 1, pad: "v4", pair: "hype", at: 1_800_000_000, name: "Test", symbol: "TST", supply: "1000000000", virtual: "30",
  claims: { flags: 0, maxTxPct: "0", capStartPct: "0", capEndPct: "0", rampSecs: 0, openTs: 0, unlockTs: 0, hoursStart: 0, hoursEnd: 0, weekdayMask: 0, lot: "0" },
  sniperBps: 0, sniperSecs: 0, rules: [],
  stages: [{ mcap: "0", feeBps: 100, creatorBps: 3000, rewardsBps: 4000, burnBps: 1000 }],
  payees: [{ to: "creator", bps: 10000 }], extra: { refBps: 0, loyaltyBps: 0, loyaltySecs: 0 }, dropBps: 0, pqCommit: false,
});
const ids = (cfg) => checks(cfg).map((c) => `${c.status}:${c.id}`);
let pass = 0, fail = 0;
function t(name, edit, must = [], mustNot = []) {
  const cfg = base(); edit(cfg);
  const got = ids(cfg);
  const miss = must.filter((m) => !got.includes(m)), extra = mustNot.filter((m) => got.some((g) => g.endsWith(":" + m) || g === m));
  if (miss.length || extra.length) { fail++; console.log(`FAIL ${name}\n  got ${got.join(", ")}\n  missing ${miss.join(", ")}\n  unexpected ${extra.join(", ")}`); }
  else { pass++; console.log(`ok   ${name}`); }
}

t("clean default", () => {}, ["pass:clean"], ["daily-lots", "cap-rewards"]);
t("daily cap with lots reverts", (c) => { c.claims.flags = 64; c.claims.lot = "1000"; c.rules = [{ id: 2, p: { bps: 1000 }, fromStage: 0, untilStage: 0 }]; }, ["fail:daily-lots"], ["clean"]);
t("empty allowlist reverts", (c) => { c.rules = [{ id: 6, p: { n: 0 }, fromStage: 0, untilStage: 0 }]; }, ["fail:allow-empty"]);
t("allowlist with addresses ok", (c) => { c.rules = [{ id: 6, p: { n: 3 }, fromStage: 0, untilStage: 0 }]; }, [], ["allow-empty", "allow-long"]);
t("empty blocklist reverts", (c) => { c.rules = [{ id: 5, p: { n: 0 }, fromStage: 0, untilStage: 0 }]; }, ["fail:block-empty"]);
t("holder gate zero reverts", (c) => { c.rules = [{ id: 4, p: { token: "0x", min: "0" }, fromStage: 0, untilStage: 0 }]; }, ["fail:gate-zero"]);
t("dust above 0.1% reverts", (c) => { c.rules = [{ id: 9, p: { min: "2000000" }, fromStage: 0, untilStage: 0 }]; }, ["fail:dust-range"]);
t("dust at 0.1% ok", (c) => { c.rules = [{ id: 9, p: { min: "1000000" }, fromStage: 0, untilStage: 0 }]; }, [], ["dust-range"]);
t("cooldown too short reverts", (c) => { c.rules = [{ id: 1, p: { secs: 10 }, fromStage: 0, untilStage: 0 }]; }, ["fail:cool-range"]);
t("red light closed too long reverts", (c) => { c.rules = [{ id: 10, p: { open: 1800, closed: 7200 }, fromStage: 0, untilStage: 0 }]; }, ["fail:red-range"]);
t("seven rules revert", (c) => { c.rules = [7, 8, 11, 3, 1, 0, 10].map((id) => ({ id, p: { secs: 60, win: 600, pause: 3600, minPpm: 0, open: 1800, closed: 600 }, fromStage: 0, untilStage: 0 })); }, ["fail:rules-six"]);
t("sniper not above fee reverts", (c) => { c.sniperBps = 100; c.sniperSecs = 600; }, ["fail:sniper-low"]);
t("sniper fee ends before opening", (c) => { c.sniperBps = 2500; c.sniperSecs = 600; c.claims.flags = 4; c.claims.openTs = c.at + 3600; }, ["warn:sniper-before-open"]);
t("sniper fee partly before opening", (c) => { c.sniperBps = 2500; c.sniperSecs = 3600; c.claims.flags = 4; c.claims.openTs = c.at + 600; }, ["info:sniper-short"], ["sniper-before-open"]);
t("cap below reward line", (c) => { c.claims.flags = 2; c.claims.capStartPct = "0.5"; c.claims.capEndPct = "0.5"; }, ["warn:cap-rewards"]);
t("cap below line, no holder rewards", (c) => { c.claims.flags = 2; c.claims.capStartPct = "0.5"; c.claims.capEndPct = "0.5"; c.stages[0].rewardsBps = 0; }, [], ["cap-rewards"]);
t("cap at 2% fine", (c) => { c.claims.flags = 2; c.claims.capStartPct = "1"; c.claims.capEndPct = "2"; c.claims.rampSecs = 3600; }, [], ["cap-rewards"]);
t("stage 2 below the opening cap", (c) => { c.stages.push({ mcap: "20", feeBps: 75, creatorBps: 0, rewardsBps: 0, burnBps: 10000 }); }, ["warn:stage-2-now"]);
t("stage 3 close to stage 2", (c) => { c.stages.push({ mcap: "100", feeBps: 75, creatorBps: 0, rewardsBps: 0, burnBps: 10000 }, { mcap: "110", feeBps: 50, creatorBps: 0, rewardsBps: 0, burnBps: 10000 }); }, ["warn:stage-3-close"], ["stage-2-now", "stage-2-close"]);
t("drop raises the opening cap", (c) => { c.dropBps = 1000; c.stages.push({ mcap: "33", feeBps: 75, creatorBps: 0, rewardsBps: 0, burnBps: 10000 }); }, ["warn:stage-2-now"]);
t("all fees to snowball", (c) => { c.stages[0] = { mcap: "0", feeBps: 100, creatorBps: 0, rewardsBps: 0, burnBps: 0 }; }, ["info:stage-1-snowball"]);
t("duplicate payee", (c) => { c.payees = [{ to: "0xabc", bps: 5000 }, { to: "0xABC", bps: 5000 }]; }, ["warn:payee-dup"]);
t("referrals without creator share", (c) => { c.extra.refBps = 2000; c.stages[0].creatorBps = 0; }, ["warn:ref-empty"]);
t("two buy pauses", (c) => { c.rules = [{ id: 0, p: { win: 600, pause: 3600, minPpm: 500 }, fromStage: 0, untilStage: 0 }, { id: 10, p: { open: 1800, closed: 600 }, fromStage: 0, untilStage: 0 }]; }, ["info:two-pauses"]);
t("wallets-only on v4 refuses vaults", (c) => { c.rules = [{ id: 7, p: {}, fromStage: 0, untilStage: 0 }]; }, ["info:vault-hold"]);
t("wallets-only on v5 doesn't", (c) => { c.pad = "v5"; c.pqCommit = true; c.rules = [{ id: 7, p: {}, fromStage: 0, untilStage: 0 }]; }, [], ["vault-hold"]);
t("v5 without pq key", (c) => { c.pad = "v5"; }, ["info:pq-commit"]);
t("migration on v5", (c) => { c.pad = "v5"; c.pqCommit = true; c.migrateBps = 6000; c.migrateFrom = "0xabc"; }, ["info:mig-curve", "info:mig-rewards"], ["mig-pad", "mig-from", "mig-share"]);
t("migration on v4 reverts", (c) => { c.migrateBps = 5000; c.migrateFrom = "0xabc"; }, ["fail:mig-pad"]);
t("migration with no old coin", (c) => { c.pad = "v5"; c.migrateBps = 5000; }, ["fail:mig-from"]);
t("migration and drop over 90%", (c) => { c.pad = "v5"; c.migrateBps = 8600; c.dropBps = 500; c.migrateFrom = "0xabc"; }, ["fail:mig-share"]);
t("migration raises the opening cap", (c) => { c.pad = "v5"; c.migrateBps = 6000; c.migrateFrom = "0xabc"; c.stages.push({ mcap: "70", feeBps: 75, creatorBps: 0, rewardsBps: 0, burnBps: 10000 }); }, ["warn:stage-2-now"]);
t("hours pause burns", (c) => { c.claims.flags = 8; c.claims.hoursStart = 13; c.claims.hoursEnd = 21; }, ["info:hours-pots"]);

// the report: deterministic, hash bound to the config, sim runs for HYPE pairs only
const cfg = base(); cfg.sniperBps = 2500; cfg.sniperSecs = 600; cfg.claims.flags = 2; cfg.claims.capStartPct = "1"; cfg.claims.capEndPct = "3"; cfg.claims.rampSecs = 21600;
const t0 = Date.now(), a = await report(cfg), ms = Date.now() - t0, b = await report(structuredClone(cfg));
const ok = (name, cond) => { cond ? pass++ : fail++; console.log(`${cond ? "ok  " : "FAIL"} ${name}`); };
ok("report is deterministic", canon(a) === canon(b));
ok("config hash changes with the config", a.configHash !== (await configHash({ ...cfg, symbol: "TSU" })));
ok("sim runs on a HYPE pair", !!a.sim && a.sim.withRules.holders > 0);
ok("sim skipped on a LATCH pair", simSummary({ ...cfg, pair: "latch" }) === null);
ok("sim skipped for a migration", simSummary({ ...cfg, pad: "v5", migrateBps: 5000, migrateFrom: "0xabc" }) === null);
ok(`report under 5 s (${ms} ms)`, ms < 5000);
console.log(`\nsim: snipers at 10 min ${a.sim.withRules.sniperAt10}% with rules, ${a.sim.noRules.sniperAt10}% without`);
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
