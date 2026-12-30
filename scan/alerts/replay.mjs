// Replays real trades from market.db (read-only) through the engine for a made-up user, and checks its alerts against plain SQL.
// node alerts/replay.mjs /srv/latchscan/data/market.db [hours]
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { DatabaseSync } from "node:sqlite";
import { initEngine } from "./engine.mjs"; import { open } from "./store.mjs"; import { DEFAULTS } from "./api.mjs";
const [,, mf, hrs = "12"] = process.argv, dir = fs.mkdtempSync(path.join(os.tmpdir(), "alerts-replay-")), mk = new DatabaseSync(mf, { readOnly: true }), db = open(dir), now = Math.floor(Date.now() / 1000), since = now - hrs * 3600;
const top = mk.prepare("SELECT pid FROM pools WHERE chain='elysium' ORDER BY vol24 DESC LIMIT 1").get().pid;
const b0 = mk.prepare("SELECT block FROM swaps WHERE pid=? AND ts>=? ORDER BY block LIMIT 1").get(top, since).block, b1 = mk.prepare("SELECT MAX(block) b FROM swaps").get().b;
const Q = "('0x0000000000000000000000000000000000000000','0xba876237b0f021a6c6d852d6c26e107997cc5e81','0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65')";
const wal = mk.prepare(`SELECT s.trader w, COUNT(*) n FROM swaps s JOIN pools p ON p.pid=s.pid WHERE s.block>? AND s.block<=? AND s.trader IS NOT NULL AND p.base NOT IN ${Q} GROUP BY s.trader HAVING n BETWEEN 5 AND 60 ORDER BY SUM(s.usd) DESC LIMIT 20`).all(b0, b1).map((r) => r.w);
const coins = mk.prepare(`SELECT DISTINCT base FROM (SELECT base FROM pools WHERE chain='elysium' AND base NOT IN ${Q} ORDER BY vol24 DESC LIMIT 15)`).all().map((r) => r.base).slice(0, 10);
const hex = (b) => "0x" + Buffer.from(b).toString("hex");
db.prepare("INSERT INTO users VALUES('0xme',?,'t',1,?,?)").run(now, now, JSON.stringify({ ...DEFAULTS, wallets: wal.map((w) => ({ a: hex(w), name: "" })), coins: coins.map((a) => ({ a, min: 500, move: 20 })), fresh: true }));
const e = initEngine({ marketFile: mf, dir }); const t0 = performance.now(); e.hourly(now); const tHour = performance.now() - t0;
db.prepare("INSERT INTO meta VALUES('block',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(String(b0));
let worst = 0, n = 0, passes = 0; for (;;) { const t = performance.now(), k = await e.tick(now); worst = Math.max(worst, performance.now() - t); n += k; passes++; if (k < 5000) break; }
const end = Number(db.prepare("SELECT v FROM meta WHERE k='block'").get().v);
const got = db.prepare("SELECT wallet, coin, buy, SUM(usd) usd, SUM(n) n FROM alerts WHERE kind='wallet' GROUP BY wallet, coin, buy").all();
// the same totals straight from SQL: one row per transaction, coin and wallet, one-sided, over the $50 minimum
const want = mk.prepare(`SELECT w, base, buy, SUM(usd) usd, COUNT(*) n FROM (SELECT s.trader w, p.base, MAX(s.buy) buy, SUM(s.usd) usd FROM swaps s JOIN pools p ON p.pid=s.pid WHERE s.block>? AND s.block<=? AND p.base NOT IN ${Q} AND s.trader IN (${wal.map(() => "?").join()}) GROUP BY s.tx, s.trader, p.base HAVING SUM(CASE WHEN s.buy THEN s.usd ELSE 0 END)=0 OR SUM(CASE WHEN s.buy THEN 0 ELSE s.usd END)=0) WHERE usd>=50 GROUP BY w, base, buy`).all(b0, end, ...wal);
const key = (r, w, c) => `${w}:${c}:${r.buy}`, G = new Map(got.map((r) => [key(r, r.wallet, r.coin), r])), miss = want.filter((r) => { const g = G.get(key(r, hex(r.w), r.base)); return !g || Math.abs(g.usd - r.usd) > 0.01 || g.n !== r.n; });
console.log(`${n} trades in ${passes} passes, slowest ${worst.toFixed(0)} ms; hourly job ${tHour.toFixed(0)} ms`);
console.log(`followed wallets: ${got.length} groups from the engine, ${want.length} from SQL, ${miss.length} differ`);
for (const r of db.prepare("SELECT kind, COUNT(*) n FROM alerts GROUP BY kind").all()) console.log(`  ${r.kind}: ${r.n} alerts in ${hrs} h`);
const nc = db.prepare("SELECT p24/price-1 m FROM newcoins WHERE p24 IS NOT NULL").all().map((x) => x.m).sort((a, b) => a - b);
console.log(`new-coin record: ${nc.length} coins, ${nc.filter((x) => x > 0).length} up, median ${(100 * nc[Math.floor(nc.length / 2)]).toFixed(0)}%`);
db.close(); e.db.close(); fs.rmSync(dir, { recursive: true, force: true }); process.exit(miss.length || got.length !== want.length ? 1 : 0);
