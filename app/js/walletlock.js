// The wallet's lock (PLAN-PRIVACY P1): a passphrase you choose encrypts what the wallet keeps in this browser (hot keys,
// gas accounts, your list of vaults) with AES-256-GCM, under a key derived by PBKDF2-SHA-256 (600,000 rounds) in the
// browser's own WebCrypto. The key is never stored: it lives in this page's memory while unlocked, and the page locks
// itself (by reloading) after a set idle time. A forgotten passphrase can't be recovered; the vault still answers to its
// 24 words.
const META = "latch.wallet.lock";
const CHECK = "latch-wallet-lock-v1";
const ITER = 600_000;
const te = new TextEncoder(), td = new TextDecoder();
const b64 = (u) => btoa(String.fromCharCode(...new Uint8Array(u)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
let key = null, idle = null;

const meta = () => { try { return JSON.parse(localStorage.getItem(META) || "null"); } catch { return null; } };
/** Whether this browser's wallet has a lock set. */
export const lockOn = () => !!meta();
/** Whether it is set and open now. */
export const unlocked = () => !!key;
/** Minutes of no input before the page locks itself. */
export const idleMinutes = () => meta()?.idle || 15;

async function derive(pass, salt, iter) {
  const base = await crypto.subtle.importKey("raw", te.encode(String(pass).normalize("NFKC")), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: iter, hash: "SHA-256" }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
async function sealWith(k, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, k, te.encode(JSON.stringify(obj)));
  return { iv: b64(iv), ct: b64(ct) };
}
export async function openWith(k, box) {
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(box.iv) }, k, unb64(box.ct));
  return JSON.parse(td.decode(pt));
}
export class Locked extends Error { constructor() { super("The wallet is locked. Unlock it with your passphrase first."); this.locked = true; } }

/** The open key (opaque), for re-sealing records after a passphrase change. */
export const currentKey = () => key;
/** Encrypts obj with the open lock's key. */
export async function seal(obj) { if (!key) throw new Locked(); return sealWith(key, obj); }
/** Decrypts a sealed box. */
export async function open(box) { if (!key) throw new Locked(); return openWith(key, box); }

/** Opens the lock with the passphrase; throws on a wrong one. */
export async function unlock(pass) {
  const m = meta();
  if (!m) throw new Error("This browser's wallet has no lock.");
  const k = await derive(pass, unb64(m.salt), m.iter);
  let ok = false;
  try { ok = (await openWith(k, m.check)) === CHECK; } catch {}
  if (!ok) throw new Error("That passphrase doesn't open this wallet.");
  key = k;
  watchIdle();
}
/** Sets a new lock, or a new passphrase when unlocked. The caller reads everything it stores first (with the old key)
 *  and writes it all back afterwards, sealed with the new one. */
export async function setLock(pass, idleMin = 15) {
  if (String(pass).length < 10) throw new Error("Use a passphrase of at least 10 characters.");
  if (lockOn() && !key) throw new Locked();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const k = await derive(pass, salt, ITER);
  const m = { v: 1, salt: b64(salt), iter: ITER, idle: Math.max(1, Math.min(240, Math.round(idleMin))), check: await sealWith(k, CHECK) };
  key = k;
  localStorage.setItem(META, JSON.stringify(m));
  watchIdle();
}
/** Takes the lock off (the caller writes everything back in the clear first). */
export function clearLock() { localStorage.removeItem(META); key = null; if (idle) clearTimeout(idle); }
/** Locks now: forgets the key and every decrypted value by reloading the page. */
export function lockNow() { key = null; location.reload(); }

let watching = false;
const resetIdle = () => { if (idle) clearTimeout(idle); if (key) idle = setTimeout(lockNow, idleMinutes() * 60_000); };
function watchIdle() {
  if (!watching) { watching = true; for (const ev of ["pointerdown", "keydown", "wheel", "touchstart"]) addEventListener(ev, resetIdle, { passive: true }); }
  resetIdle();
}
// another tab set, changed or removed the lock: this one locks too, so it never writes with an old key
addEventListener("storage", (e) => { if (e.key === META) { key = null; location.reload(); } });
