// alerts.db: who signed in, what they follow, their alerts. Kept apart from LatchScan's own databases.
import { DatabaseSync } from "node:sqlite";
export const NATIVE = "0x" + "0".repeat(40), WHYPE = "0xba876237b0f021a6c6d852d6c26e107997cc5e81", USDC = "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65";
export function open(dir) {
  const db = new DatabaseSync(`${dir}/alerts.db`);
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON;
CREATE TABLE IF NOT EXISTS users(addr TEXT PRIMARY KEY, joined INTEGER, why TEXT, active INTEGER, checked INTEGER, settings TEXT);
CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, addr TEXT, expires INTEGER);
CREATE TABLE IF NOT EXISTS days(addr TEXT, day INTEGER, PRIMARY KEY(addr, day)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS subs(endpoint TEXT PRIMARY KEY, addr TEXT, sub TEXT, ts INTEGER);
CREATE TABLE IF NOT EXISTS alerts(id INTEGER PRIMARY KEY, addr TEXT, k TEXT, kind TEXT, ts INTEGER, last INTEGER, wallet TEXT, coin TEXT, symbol TEXT, pool TEXT, buy INTEGER, usd REAL, n INTEGER, price REAL, move REAL, rev INTEGER);
CREATE INDEX IF NOT EXISTS alerts_user ON alerts(addr, rev);
CREATE INDEX IF NOT EXISTS alerts_key ON alerts(addr, k, ts);
CREATE TABLE IF NOT EXISTS newcoins(pid INTEGER PRIMARY KEY, pool TEXT, coin TEXT, symbol TEXT, ts INTEGER, price REAL, p24 REAL);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);`);
  return db;
}
