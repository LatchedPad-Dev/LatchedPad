// LatchScan alerts, the web half (mounted by server.mjs at /api/alerts):
//   GET  /alerts/info      public: open or not, seats left, the push key, and how past new coins did
//   GET  /alerts/nonce     a one-time nonce for the sign-in message
//   POST /alerts/in        { address, nonce, expires, signature } → a session token (30 days)
//   signed in (authorization: Bearer <token>):
//   GET  /alerts/me        lists and settings       POST /alerts/save    replace them
//   GET  /alerts/ideas     coins you traded this week, and the biggest wallets in them
//   GET  /alerts/feed?rev= alerts new or changed since rev
//   POST /alerts/push      { subscription } turns push on for this browser, { endpoint, off: true } turns it off
//   POST /alerts/leave     deletes everything kept about the address
// Who may join is set in data/alerts.json: { mode: "off"|"trial"|"holders", seats, coins: [{ a, min }] }. No file means off.
// Holding enough of any listed coin lets a wallet in, in both modes; trial adds a number of free seats.
import crypto from "node:crypto";
import fs from "node:fs";
import { Worker } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { getAddress, parseAbi } from "viem";
import { open, NATIVE, WHYPE, USDC } from "./store.mjs";
import { cleanSub } from "./push.mjs";

export const MAX_LIST = 20, TRIAL_DAYS = 3, SESSION = 30 * 86400, NONCE_TTL = 300, RECHECK = 3600;
export const DEFAULTS = { wallets: [], coins: [], fresh: false, push: false, walletMin: 50 };
const isAddr = (a) => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a), lc = (a) => a.toLowerCase(), now = () => Math.floor(Date.now() / 1000);
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
export const signInMessage = ({ address, nonce, expires }) => `Sign in to LatchScan alerts\nSite: latchedpad.com\nAddress: ${getAddress(address)}\nNonce: ${nonce}\nExpires: ${expires}\n\nThis signature only shows the address is yours. It sends nothing and costs nothing.`;
const num = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
export function cleanSettings(s) {
  const seen = (f) => { const m = new Map(); for (const x of f) if (x && isAddr(x.a) && !m.has(lc(x.a))) m.set(lc(x.a), x); return [...m.entries()].slice(0, MAX_LIST); };
  const list = (v) => (Array.isArray(v) ? v.slice(0, 100) : []);
  return { wallets: seen(list(s?.wallets)).map(([a, x]) => ({ a, name: String(x.name ?? "").replace(/[\u0000-\u001f\u007f<>\u202a-\u202e\u2066-\u2069]/g, "").trim().slice(0, 24) })),
    coins: seen(list(s?.coins)).filter(([a]) => ![NATIVE, WHYPE, USDC].includes(a)).map(([a, x]) => ({ a, min: num(x.min, 10, 1e6, 250), move: num(x.move, 0, 1000, 20) })),
    fresh: s?.fresh === true, push: s?.push === true, walletMin: num(s?.walletMin, 0, 1e6, 50) };
}

export function initAlerts({ dir, marketFile = `${dir}/market.db`, pub, latch, holding, worker = true }) {
  const db = open(dir);
  let mk = null;
  const market = () => (mk ||= new DatabaseSync(marketFile, { readOnly: true }));
  const cfg = () => { try { return { mode: "off", seats: 20, coins: [], ...JSON.parse(fs.readFileSync(`${dir}/alerts.json`, "utf8")) }; } catch { return { mode: "off", seats: 0, coins: [] }; } };
  if (worker) (function start() {
    const w = new Worker(new URL("./engine.mjs", import.meta.url), { workerData: { marketFile, dir } });
    w.on("error", (e) => console.error("alerts engine:", e.message));
    w.on("exit", () => setTimeout(start, 30_000).unref());
  })();

  const nonces = new Map();
  setInterval(() => { for (const [k, v] of nonces) if (v < now()) nonces.delete(k); }, 60_000).unref();

  /** Days with a trade in the last seven, for one wallet. */
  const daysTraded = (a) => market().prepare("SELECT COUNT(DISTINCT ts/86400) n FROM swaps WHERE trader=? AND ts>=?").get(Buffer.from(a.slice(2), "hex"), now() - 7 * 86400).n;
  const holds = async (c, a) => { for (const x of c.coins) if (isAddr(x.a) && (await holding(lc(x.a), a)) >= Math.max(Number(x.min) || 0, 1e-9)) return true; return false; };
  const seats = (c) => Math.max(0, c.seats - db.prepare("SELECT COUNT(*) n FROM users WHERE why!='holder'").get().n);
  async function mayJoin(c, a) {
    if (c.mode !== "off" && (await holds(c, a))) return { why: "holder" };
    if (c.mode === "holders") return { no: "this address doesn't hold enough of any of the coins that open alerts" };
    if (c.mode !== "trial") return { no: "alerts aren't open yet" };
    const d = daysTraded(a);
    let why = d >= TRIAL_DAYS ? "trader" : null;
    if (!why && (await pub.readContract({ address: latch, abi: parseAbi(["function balanceOf(address) view returns (uint256)"]), functionName: "balanceOf", args: [getAddress(a)] }).catch(() => 0n)) > 0n) why = "latch";
    if (!why) return { no: `the trial is for wallets that traded on Elysium on ${TRIAL_DAYS} of the last 7 days, or that hold LATCH. This one traded on ${d}` };
    return seats(c) ? { why } : { no: "all the trial places are taken" };
  }
  async function signIn(b) {
    if (!isAddr(b.address) || typeof b.signature !== "string" || b.signature.length > 20_000) return [400, { error: "bad request" }];
    const exp = nonces.get(b.nonce);
    if (!exp || exp < now() || Number(b.expires) !== exp) return [400, { error: "that sign-in message has expired; try again" }];
    nonces.delete(b.nonce);
    if (!(await pub.verifyMessage({ address: getAddress(b.address), message: signInMessage(b), signature: b.signature }).catch(() => false))) return [403, { error: "the signature doesn't match that address" }];
    const a = lc(b.address), c = cfg();
    if (c.mode === "off") return [403, { error: "alerts aren't open yet" }];
    const known = db.prepare("SELECT why FROM users WHERE addr=?").get(a);
    if (!known || c.mode === "holders" || known.why === "holder") {
      const j = await mayJoin(c, a);
      if (j.no) return [403, { error: j.no }];
      // seats are counted again inside the insert: two sign-ins can't take the last one
      if (!known) { const r = db.prepare("INSERT OR IGNORE INTO users SELECT ?,?,?,1,?,? WHERE ?='holder' OR (SELECT COUNT(*) FROM users WHERE why!='holder')<?").run(a, now(), j.why, now(), JSON.stringify(DEFAULTS), j.why, c.seats); if (!r.changes && !db.prepare("SELECT 1 FROM users WHERE addr=?").get(a)) return [403, { error: "all the trial places are taken" }]; }
      else db.prepare("UPDATE users SET active=1, checked=?, why=? WHERE addr=?").run(now(), j.why, a);
    }
    const token = crypto.randomBytes(32).toString("base64url");
    db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(sha(token), a, now() + SESSION); // only the token's hash is kept
    return { token, address: getAddress(a) };
  }
  async function who(req) {
    const t = String(req.headers.authorization || "").match(/^Bearer ([\w-]{43})$/)?.[1];
    const s = t && db.prepare("SELECT addr FROM sessions WHERE hash=? AND expires>?").get(sha(t), now());
    const u = s && db.prepare("SELECT * FROM users WHERE addr=?").get(s.addr);
    if (!u) return null;
    const c = cfg();
    if (c.mode === "off") return { ...u, stop: "alerts are closed for now" };
    if ((c.mode === "holders" || u.why === "holder") && now() - u.checked > RECHECK) { const ok = await holds(c, u.addr); u.active = ok ? 1 : 0; db.prepare("UPDATE users SET active=?, checked=? WHERE addr=?").run(u.active, now(), u.addr); }
    if (!u.active) return { ...u, stop: "this address no longer holds enough of a coin that opens alerts" };
    return u;
  }
  // holders who stop holding stop getting alerts even if they never open the page again
  setInterval(async () => { const c = cfg(); if (c.mode === "off") return; for (const u of db.prepare("SELECT addr FROM users WHERE ?='holders' OR why='holder'").all(c.mode)) { const ok = await holds(c, u.addr).catch(() => null); if (ok !== null) db.prepare("UPDATE users SET active=?, checked=? WHERE addr=?").run(ok ? 1 : 0, now(), u.addr); } }, 3_600_000).unref();

  function record() {
    const r = db.prepare("SELECT p24/price-1 m FROM newcoins WHERE p24 IS NOT NULL AND price>0 AND ts>=?").all(now() - 30 * 86400).map((x) => x.m).sort((a, b) => a - b);
    return r.length ? { coins: r.length, up: r.filter((x) => x > 0).length, median: r.length % 2 ? r[(r.length - 1) / 2] : (r[r.length / 2 - 1] + r[r.length / 2]) / 2, since: db.prepare("SELECT MIN(ts) t FROM newcoins WHERE p24 IS NOT NULL AND ts>=?").get(now() - 30 * 86400).t } : null;
  }
  const coinName = (a) => market().prepare("SELECT symbol, name FROM tokens WHERE chain='elysium' AND addr=?").get(a) || { symbol: "?", name: "?" };
  const me = (u) => { const s = JSON.parse(u.settings); return { address: getAddress(u.addr), joined: u.joined, settings: { ...s, coins: s.coins.map((c) => ({ ...c, symbol: coinName(c.a).symbol })) }, max: MAX_LIST }; };
  function ideas(u) {
    const buf = Buffer.from(u.addr.slice(2), "hex"), t = now() - 7 * 86400, skip = [NATIVE, WHYPE, USDC];
    const coins = market().prepare("SELECT p.base a, MAX(s.ts) t FROM swaps s JOIN pools p ON p.pid=s.pid WHERE s.trader=? AND s.ts>=? AND p.base NOT IN (?,?,?) GROUP BY p.base ORDER BY t DESC LIMIT 8").all(buf, t, ...skip).map((r) => ({ a: r.a, symbol: coinName(r.a).symbol }));
    const watch = [...new Set([...JSON.parse(u.settings).coins.map((c) => c.a), ...coins.map((c) => c.a)])].slice(0, 5), wallets = [];
    for (const a of watch) for (const r of market().prepare("SELECT s.trader w, SUM(CASE WHEN s.buy THEN s.usd ELSE 0 END) b, SUM(CASE WHEN s.buy THEN 0 ELSE s.usd END) o, COUNT(*) n FROM pools p JOIN swaps s ON s.pid=p.pid WHERE p.chain='elysium' AND p.base=? AND s.ts>=? AND s.trader IS NOT NULL AND s.trader!=? GROUP BY s.trader HAVING n<200 AND b>=100 ORDER BY b DESC LIMIT 2").all(a, t, buf))
      wallets.push({ a: "0x" + Buffer.from(r.w).toString("hex"), symbol: coinName(a).symbol, bought: r.b, sold: r.o });
    return { coins, wallets };
  }

  /** p: the path after /api. Returns undefined when it isn't an /alerts path. */
  return { async route(req, p, { body, limited, clientIp, url }) {
    if (!p.startsWith("/alerts/")) return undefined;
    const ip = clientIp(req), post = req.method === "POST";
    if (p === "/alerts/info") {
      const c = cfg(); let key = null;
      try { key = JSON.parse(fs.readFileSync(`${dir}/alerts-push.json`, "utf8")).publicKey; } catch { /* push isn't set up */ }
      const seen = Number(db.prepare("SELECT v FROM meta WHERE k='seen'").get()?.v || 0);
      return { mode: c.mode, seats: c.mode === "trial" ? c.seats : null, left: c.mode === "trial" ? seats(c) : null, coins: c.coins.filter((x) => isAddr(x.a)).map((x) => ({ a: x.a, symbol: coinName(lc(x.a)).symbol, min: Number(x.min) || 0 })), pushKey: key, record: record(), running: now() - seen < 60 };
    }
    if (p === "/alerts/nonce") {
      if (limited(ip, "anonce", 20, 60_000)) return [429, { error: "slow down" }];
      if (nonces.size > 20_000) return [503, { error: "busy; try again in a minute" }];
      const nonce = crypto.randomBytes(16).toString("hex"), expires = now() + NONCE_TTL;
      nonces.set(nonce, expires);
      return { nonce, expires };
    }
    if (p === "/alerts/in" && post) { if (limited(ip, "ain", 10, 60_000)) return [429, { error: "slow down" }]; return signIn(await body(req)); }
    const u = await who(req);
    if (!u) return [401, { error: "sign in first" }];
    if (p === "/alerts/leave" && post) {
      for (const t of ["alerts", "subs", "days", "sessions", "users"]) db.prepare(`DELETE FROM ${t} WHERE addr=?`).run(u.addr);
      return { ok: true };
    }
    if (u.stop) return [403, { error: u.stop }];
    if (limited(u.addr, "aapi", 120, 60_000)) return [429, { error: "slow down" }];
    // a day counts as used when the page is opened or looked at (it asks for /me then), not when a hidden tab polls
    if (p === "/alerts/me") { db.prepare("INSERT OR IGNORE INTO days VALUES(?,?)").run(u.addr, Math.floor(now() / 86400)); return me(u); }
    if (p === "/alerts/save" && post) {
      const s = cleanSettings(await body(req));
      db.prepare("UPDATE users SET settings=? WHERE addr=?").run(JSON.stringify(s), u.addr);
      return me({ ...u, settings: JSON.stringify(s) });
    }
    if (p === "/alerts/ideas") { if (limited(u.addr, "aideas", 10, 60_000)) return [429, { error: "slow down" }]; return ideas(u); }
    if (p === "/alerts/feed") {
      const after = Math.max(0, Number(url.searchParams.get("rev")) || 0);
      const rows = db.prepare("SELECT id, kind, ts, last, wallet, coin, symbol, pool, buy, usd, n, price, move, rev FROM alerts WHERE addr=? AND rev>? ORDER BY rev DESC LIMIT 100").all(u.addr, after);
      return { rev: rows[0]?.rev ?? after, alerts: rows };
    }
    if (p === "/alerts/push" && post) {
      const b = await body(req);
      if (b.off) { db.prepare("DELETE FROM subs WHERE endpoint=? AND addr=?").run(String(b.endpoint || ""), u.addr); return { ok: true }; }
      const s = cleanSub(b.subscription);
      if (!s) return [400, { error: "this browser's push service isn't one LatchScan sends to" }];
      if (db.prepare("SELECT COUNT(*) n FROM subs WHERE addr=? AND endpoint!=?").get(u.addr, s.endpoint).n >= 5) return [400, { error: "push is on in five browsers already; turn one off first" }];
      db.prepare("INSERT INTO subs VALUES(?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET addr=excluded.addr, sub=excluded.sub, ts=excluded.ts").run(s.endpoint, u.addr, JSON.stringify(s), now());
      return { ok: true };
    }
    return [404, { error: "not found" }];
  }, db, record, cfg };
}
