// LatchScan alerts, the matching half: a worker thread that reads new trades from market.db (read-only) and writes alerts
// to alerts.db for the people whose lists they match. Runs apart from the API so a slow query never holds up a page.
import { workerData, parentPort } from "node:worker_threads";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { open, NATIVE, WHYPE, USDC } from "./store.mjs";
import { send } from "./push.mjs";

export const NEW_BUYERS = 20, NEW_USD = 1000, NEW_AGE = 86400, MERGE = 600, MOVE_WIN = 600, MOVE_GAP = 3600, BOT_TRADES = 150, BOT_ARB = 5, KEEP = 7 * 86400;
const Q = new Set([NATIVE, WHYPE, USDC]);
const hex = (b) => "0x" + Buffer.from(b).toString("hex");

const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`, money = (x) => "$" + Math.round(x).toLocaleString("en-US");
export const pushText = ({ a, label }) => a.kind === "move" ? `${a.symbol} is ${a.move > 0 ? "up" : "down"} ${Math.abs(a.move).toFixed(0)}% in 10 minutes`
  : a.kind === "new" ? `New coin ${a.symbol}: ${NEW_BUYERS} buyers, ${money(a.usd)} traded` : `${label || short(a.wallet)} ${a.buy ? "bought" : "sold"} ${money(a.usd)} of ${a.symbol}`;

export function initEngine({ marketFile, dir, push = send, log = console.log }) {
  const mk = new DatabaseSync(marketFile, { readOnly: true }), db = open(dir);
  mk.exec("PRAGMA busy_timeout=5000");
  const get = (k) => db.prepare("SELECT v FROM meta WHERE k=?").get(k)?.v, set = (k, v) => db.prepare("INSERT INTO meta VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, String(v));
  const pools = new Map();
  // created can arrive after the first trade, so an unknown one is asked for again
  const pool = (pid) => { let p = pools.get(pid); if (!p || !p.created) { p = mk.prepare("SELECT pid, id, base, quote, created FROM pools WHERE pid=? AND chain='elysium'").get(pid) || null; if (pools.size > 20_000) pools.clear(); pools.set(pid, p); } return p; };
  const symbol = (a) => mk.prepare("SELECT symbol FROM tokens WHERE chain='elysium' AND addr=?").get(a)?.symbol || "?";
  const priceAt = (pid, ts) => mk.prepare("SELECT c FROM candles WHERE pid=? AND tf=60 AND t<=? ORDER BY t DESC LIMIT 1").get(pid, ts - 60)?.c;

  let bots = new Set();
  function findBots(now) {
    const b = mk.prepare("SELECT MIN(block) b FROM (SELECT block FROM swaps WHERE pid=(SELECT pid FROM pools WHERE chain='elysium' ORDER BY vol24 DESC LIMIT 1) AND ts>=? ORDER BY block LIMIT 1)").get(now - 86400)?.b ?? 0;
    bots = new Set([...mk.prepare("SELECT trader FROM swaps WHERE block>=? AND trader IS NOT NULL GROUP BY trader HAVING COUNT(*)>?").all(b, BOT_TRADES),
      ...mk.prepare("SELECT trader FROM (SELECT trader, tx FROM swaps WHERE block>=? AND trader IS NOT NULL GROUP BY tx, trader, pid HAVING MIN(buy)=0 AND MAX(buy)=1) GROUP BY trader HAVING COUNT(*)>?").all(b, BOT_ARB)].map((r) => hex(r.trader)));
    return bots;
  }
  /** Has this new coin reached the mark? Walks its trades in order, so the time and price are those of the trade that did it. */
  function traction(p) {
    if (!p?.created || Q.has(p.base) || !Q.has(p.quote) || db.prepare("SELECT 1 FROM newcoins WHERE pid=?").get(p.pid)) return null;
    const who = new Set(); let usd = 0;
    for (const s of mk.prepare("SELECT ts, trader, buy, usd, price FROM swaps WHERE pid=? AND ts<=? ORDER BY block, logi").iterate(p.pid, p.created + NEW_AGE)) {
      const w = s.trader && hex(s.trader);
      if (!w || bots.has(w)) continue;
      usd += s.usd; if (s.buy) who.add(w);
      if (who.size >= NEW_BUYERS && usd >= NEW_USD) return { ts: s.ts, price: s.price, buyers: who.size, usd };
    }
    return null;
  }
  const mark = (p, t) => db.prepare("INSERT OR IGNORE INTO newcoins(pid,pool,coin,symbol,ts,price) VALUES(?,?,?,?,?,?)").run(p.pid, p.id, p.base, symbol(p.base), t.ts, t.price);
  /** The record starts with the coins of the past week, so it isn't empty on the first day. */
  function seed(now) {
    if (get("seeded")) return;
    const first = mk.prepare("SELECT ts FROM swaps ORDER BY block LIMIT 1").get()?.ts ?? now;
    for (const p of mk.prepare("SELECT pid, id, base, quote, created FROM pools WHERE chain='elysium' AND created>=?").all(first)) { const t = traction(p); if (t) mark(p, t); }
    set("seeded", now);
  }
  function score(now) { // each marked coin's price a day later, once
    for (const r of db.prepare("SELECT pid, ts FROM newcoins WHERE p24 IS NULL AND ts<=?").all(now - 86400)) {
      const c = priceAt(r.pid, r.ts + 86400);
      if (c) db.prepare("UPDATE newcoins SET p24=? WHERE pid=?").run(c, r.pid);
    }
  }

  const rev = () => { const v = Number(get("rev") || 0) + 1; set("rev", v); return v; };
  const queue = [];
  /** One alert per user, kind, subject and coin in 10 minutes; later trades add to it, and only the first is pushed. */
  function alert(u, now, a) {
    const old = db.prepare("SELECT id, usd, n FROM alerts WHERE addr=? AND k=? AND ts>? ORDER BY id DESC LIMIT 1").get(u.addr, a.k, a.ts - MERGE);
    if (old) { db.prepare("UPDATE alerts SET usd=?, n=?, price=?, last=?, rev=? WHERE id=?").run(old.usd + (a.usd || 0), old.n + 1, a.price ?? null, a.ts, rev(), old.id); return; }
    db.prepare("INSERT INTO alerts(addr,k,kind,ts,last,wallet,coin,symbol,pool,buy,usd,n,price,move,rev) VALUES(?,?,?,?,?,?,?,?,?,?,?,1,?,?,?)")
      .run(u.addr, a.k, a.kind, a.ts, a.ts, a.wallet ?? null, a.coin, a.symbol, a.pool, a.buy ?? null, a.usd ?? null, a.price ?? null, a.move ?? null, rev());
    // a restart catches up on what it missed, but doesn't push old news
    if (u.push && now - a.ts < 300) queue.push({ addr: u.addr, a, label: u.names[a.wallet] });
  }
  const lastMove = new Map();
  function users() {
    const w = new Map(), c = new Map(), fresh = [];
    for (const r of db.prepare("SELECT addr, settings, active FROM users WHERE active=1").all()) {
      const s = JSON.parse(r.settings), u = { addr: r.addr, ...s, names: Object.fromEntries(s.wallets.map((x) => [x.a, x.name])) };
      for (const x of s.wallets) (w.get(x.a) || w.set(x.a, []).get(x.a)).push(u);
      for (const x of s.coins) (c.get(x.a) || c.set(x.a, []).get(x.a)).push([u, x]);
      if (s.fresh) fresh.push(u);
    }
    return { w, c, fresh };
  }
  function handle(rows, now) {
    const U = users(), acts = new Map(), touched = new Map(), newPids = new Set();
    for (const s of rows) {
      const p = pool(s.pid);
      if (!p || Q.has(p.base)) continue;
      touched.set(s.pid, { p, ts: s.ts, price: s.price });
      if (p.created && s.ts - p.created <= NEW_AGE) newPids.add(p);
      if (!s.trader) continue;
      const w = hex(s.trader), k = `${hex(s.tx)}:${w}:${p.base}`, a = acts.get(k) || { w, p, ts: s.ts, price: s.price, buy: 0, sell: 0 };
      a[s.buy ? "buy" : "sell"] += s.usd; a.price = s.price; acts.set(k, a);
    }
    for (const a of acts.values()) {
      if (a.buy && a.sell) continue; // both sides in one transaction is routing or arbitrage
      const usd = a.buy || a.sell, buy = a.buy ? 1 : 0, coin = a.p.base;
      const base = () => ({ ts: a.ts, wallet: a.w, coin, symbol: symbol(coin), pool: a.p.id, buy, usd, price: a.price });
      const told = new Set();
      for (const u of U.w.get(a.w) || []) if (usd >= u.walletMin) { told.add(u.addr); alert(u, now, { ...base(), kind: "wallet", k: `w:${a.w}:${coin}:${buy}` }); }
      if (!bots.has(a.w)) for (const [u, x] of U.c.get(coin) || []) if (usd >= x.min && !told.has(u.addr)) alert(u, now, { ...base(), kind: "trade", k: `t:${a.w}:${coin}:${buy}` });
    }
    for (const { p, ts, price } of touched.values()) {
      const watch = U.c.get(p.base);
      if (!watch) continue;
      const top = mk.prepare("SELECT pid FROM pools WHERE chain='elysium' AND base=? ORDER BY vol24 DESC LIMIT 1").get(p.base)?.pid;
      if (top !== p.pid) continue; // the coin's busiest pool speaks for its price
      const was = priceAt(p.pid, ts - MOVE_WIN);
      if (!was) continue;
      const move = (price / was - 1) * 100;
      for (const [u, x] of watch) {
        const k = `m:${u.addr}:${p.base}`;
        if (!x.move || Math.abs(move) < x.move || ts - (lastMove.get(k) || 0) < MOVE_GAP) continue;
        lastMove.set(k, ts);
        alert(u, now, { kind: "move", k: `m:${p.base}`, ts, coin: p.base, symbol: symbol(p.base), pool: p.id, price, move });
      }
    }
    for (const p of newPids) {
      const t = traction(p);
      if (!t) continue;
      mark(p, t);
      for (const u of U.fresh) alert(u, now, { kind: "new", k: `n:${p.base}`, ts: t.ts, coin: p.base, symbol: symbol(p.base), pool: p.id, usd: t.usd, price: t.price });
    }
  }
  async function flush() {
    const f = `${dir}/alerts-push.json`;
    if (!queue.length) return;
    const jobs = queue.splice(0, 200);
    if (!fs.existsSync(f)) return;
    const keys = JSON.parse(fs.readFileSync(f, "utf8"));
    await Promise.all(jobs.flatMap((j) => db.prepare("SELECT endpoint, sub FROM subs WHERE addr=?").all(j.addr).map(async (r) => {
      const st = await push(keys, JSON.parse(r.sub), { title: pushText(j), url: `/alerts.html?go=${j.a.pool}`, tag: j.a.k }).catch(() => 0);
      if (st === 404 || st === 410) db.prepare("DELETE FROM subs WHERE endpoint=?").run(r.endpoint);
    })));
  }
  /** One pass over the trades since the last one. */
  async function tick(now = Math.floor(Date.now() / 1000)) {
    let from = get("block");
    if (from === undefined) { from = mk.prepare("SELECT MAX(block) b FROM swaps").get().b ?? 0; set("block", from); }
    const rows = mk.prepare("SELECT pid, ts, block, tx, trader, buy, usd, price FROM swaps WHERE block>? ORDER BY block, logi LIMIT 5000").all(Number(from));
    if (rows.length) {
      // a full page may end mid-block: leave that block for the next pass
      const last = rows.at(-1).block, use = rows.length === 5000 && rows[0].block !== last ? rows.filter((r) => r.block < last) : rows;
      db.exec("BEGIN IMMEDIATE");
      try { handle(use, now); set("block", use.at(-1).block); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); queue.length = 0; throw e; }
    }
    set("seen", now);
    await flush();
    return rows.length;
  }
  function hourly(now = Math.floor(Date.now() / 1000)) { findBots(now); seed(now); score(now); db.prepare("DELETE FROM alerts WHERE ts<?").run(now - KEEP); db.prepare("DELETE FROM sessions WHERE expires<?").run(now); }
  return { tick, hourly, findBots, traction, db };
}

if (parentPort) {
  const e = initEngine(workerData);
  const safe = async (n, f) => { try { await f(); } catch (x) { console.error(`alerts ${n}:`, x.message); } };
  await safe("hourly", () => e.hourly());
  setInterval(() => safe("hourly", () => e.hourly()), 3_600_000);
  for (;;) { await safe("tick", () => e.tick()); await new Promise((r) => setTimeout(r, 3000)); }
}
