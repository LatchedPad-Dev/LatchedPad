// Web Push without a library: RFC 8291 (aes128gcm message encryption) and RFC 8292 (VAPID), on node:crypto.
import crypto from "node:crypto";
const b64 = (b) => Buffer.from(b).toString("base64url"), un = (s) => Buffer.from(String(s), "base64url");
const hkdf = (salt, ikm, info, n) => Buffer.from(crypto.hkdfSync("sha256", ikm, salt, info, n));

/** The push services browsers use. A subscription naming any other host is refused, so this server can't be pointed elsewhere. */
export const HOSTS = /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)$/;
export function cleanSub(s) {
  try {
    const u = new URL(s.endpoint), p = un(s.keys.p256dh), a = un(s.keys.auth);
    if (u.protocol !== "https:" || u.port || u.username || !HOSTS.test(u.hostname) || u.href.length > 1000 || p.length !== 65 || p[0] !== 4 || a.length !== 16) return null;
    return { endpoint: u.href, keys: { p256dh: b64(p), auth: b64(a) } };
  } catch { return null; }
}
/** test: { salt, priv } fixes the random parts, for the RFC's own example. */
export function encrypt(sub, text, test) {
  const ua = un(sub.keys.p256dh), auth = un(sub.keys.auth), salt = test?.salt || crypto.randomBytes(16), e = crypto.createECDH("prime256v1");
  if (test) e.setPrivateKey(test.priv); else e.generateKeys();
  const as = e.getPublicKey();
  const ikm = hkdf(auth, e.computeSecret(ua), Buffer.concat([Buffer.from("WebPush: info\0"), ua, as]), 32);
  const c = crypto.createCipheriv("aes-128-gcm", hkdf(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0"), 16), hkdf(salt, ikm, Buffer.from("Content-Encoding: nonce\0"), 12));
  const body = Buffer.concat([c.update(Buffer.concat([Buffer.from(text), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([as.length]), as, body]);
}
export const newKeys = () => { const e = crypto.createECDH("prime256v1"); e.generateKeys(); return { publicKey: b64(e.getPublicKey()), privateKey: b64(e.getPrivateKey()) }; };
export function vapid(keys, endpoint, subject = "https://latchedpad.com", now = Date.now()) {
  const p = un(keys.publicKey), jwk = { kty: "EC", crv: "P-256", x: b64(p.subarray(1, 33)), y: b64(p.subarray(33)), d: keys.privateKey };
  const m = `${b64(JSON.stringify({ typ: "JWT", alg: "ES256" }))}.${b64(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject }))}`;
  const s = crypto.sign("sha256", Buffer.from(m), { key: crypto.createPrivateKey({ key: jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" });
  return `vapid t=${m}.${b64(s)}, k=${keys.publicKey}`;
}
/** Returns the push service's status; 404 and 410 mean the subscription is gone. */
export async function send(keys, sub, payload, f = fetch) {
  const r = await f(sub.endpoint, { method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000), body: encrypt(sub, JSON.stringify(payload)),
    headers: { ttl: "3600", urgency: "high", "content-encoding": "aes128gcm", "content-type": "application/octet-stream", authorization: vapid(keys, sub.endpoint) } });
  return r.status;
}
