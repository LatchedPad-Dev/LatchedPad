// How the trial is going, in numbers only: node alerts/trial.mjs [data dir]
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(`${process.argv[2] || new URL("../data", import.meta.url).pathname}/alerts.db`, { readOnly: true });
const today = Math.floor(Date.now() / 864e5), u = db.prepare("SELECT addr, joined, why, settings FROM users ORDER BY joined").all();
const days = (a) => db.prepare("SELECT day FROM days WHERE addr=?").all(a).map((r) => r.day);
const done = u.filter((x) => today - Math.floor(x.joined / 86400) > 8), back = done.filter((x) => days(x.addr).some((d) => { const n = d - Math.floor(x.joined / 86400); return n >= 6 && n <= 8; }));
console.log(`joined ${u.length} (${u.filter((x) => x.why === "trader").length} traders, ${u.filter((x) => x.why === "latch").length} LATCH holders)`);
console.log(`follow something: ${u.filter((x) => { const s = JSON.parse(x.settings); return s.wallets.length + s.coins.length > 0; }).length} · push on: ${db.prepare("SELECT COUNT(DISTINCT addr) n FROM subs").get().n} · alerts kept: ${db.prepare("SELECT COUNT(*) n FROM alerts").get().n}`);
console.log(`past day 8: ${done.length} · of those, used it on day 6, 7 or 8: ${back.length} · target 8 of 20`);
