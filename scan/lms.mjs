// RFC 8554 LMS_SHA256_M32_H10 / LMOTS_SHA256_N32_W4, the one parameter set LatchLMS verifies.
// Pure functions over Uint8Array. Pass a sha256(Uint8Array) -> Uint8Array (node:crypto or @noble/hashes).
export const LMS_TYPE = 6, OTS_TYPE = 3, H = 10, N = 32, W = 4, P = 67, LS = 4, LEAVES = 1 << H;
export const SIG_LEN = 4 + 4 + N + P * N + 4 + H * N; // 2508
const D_PBLC = 0x8080, D_MESG = 0x8181, D_LEAF = 0x8282, D_INTR = 0x8383;

const u32 = (x) => new Uint8Array([x >>> 24, (x >>> 16) & 255, (x >>> 8) & 255, x & 255]);
const u16 = (x) => new Uint8Array([(x >>> 8) & 255, x & 255]);
const cat = (...a) => { const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const rd32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// coef(S, i, 4): the i-th nibble of S, high nibble first
const coef = (S, i) => (S[i >> 1] >> (4 * (1 - (i & 1)))) & 15;
function digits(Q) {
  let sum = 0;
  for (let i = 0; i < N * 2; i++) sum += 15 - coef(Q, i);
  const cs = u16((sum << LS) & 0xffff);
  const QC = cat(Q, cs);
  return Array.from({ length: P }, (_, i) => coef(QC, i));
}
function chain(sha256, I, q, i, tmp, from, to) {
  for (let j = from; j < to; j++) tmp = sha256(cat(I, u32(q), u16(i), new Uint8Array([j]), tmp));
  return tmp;
}
const otsQ = (sha256, I, q, C, msg) => sha256(cat(I, u32(q), u16(D_MESG), C, msg));
const leafHash = (sha256, I, q, K) => sha256(cat(I, u32(LEAVES + q), u16(D_LEAF), K));

// RFC 8554 Appendix A: x_q[i] = H(I || u32(q) || u16(i) || u8(0xff) || SEED)
const xq = (sha256, I, SEED, q, i) => sha256(cat(I, u32(q), u16(i), new Uint8Array([0xff]), SEED));

export function otsPublic(sha256, I, SEED, q) {
  const z = [];
  for (let i = 0; i < P; i++) z.push(chain(sha256, I, q, i, xq(sha256, I, SEED, q, i), 0, 15));
  return sha256(cat(I, u32(q), u16(D_PBLC), ...z));
}

// Whole tree: T[1..2047]. About 1.1M SHA-256 calls.
export function keygen(sha256, I, SEED) {
  const T = new Array(2 * LEAVES);
  for (let q = 0; q < LEAVES; q++) T[LEAVES + q] = leafHash(sha256, I, q, otsPublic(sha256, I, SEED, q));
  for (let r = LEAVES - 1; r >= 1; r--) T[r] = sha256(cat(I, u32(r), u16(D_INTR), T[2 * r], T[2 * r + 1]));
  return { I, root: T[1], T, pub: cat(u32(LMS_TYPE), u32(OTS_TYPE), I, T[1]) };
}

// C must be 32 unpredictable bytes (RFC 8554 §7.1); tests pass the RFC's own C.
export function sign(sha256, key, SEED, q, msg, C) {
  if (!(q >= 0 && q < LEAVES)) throw new Error("leaf out of range");
  const a = digits(otsQ(sha256, key.I, q, C, msg));
  const y = a.map((ai, i) => chain(sha256, key.I, q, i, xq(sha256, key.I, SEED, q, i), 0, ai));
  const path = [];
  for (let r = LEAVES + q; r > 1; r >>= 1) path.push(key.T[r ^ 1]);
  return cat(u32(q), u32(OTS_TYPE), C, ...y, u32(LMS_TYPE), ...path);
}

export const leafOf = (sig) => rd32(sig, 0);

// Returns true only for a well-formed signature of this parameter set under (I, root).
export function verify(sha256, I, root, msg, sig) {
  if (sig.length !== SIG_LEN) return false;
  const q = rd32(sig, 0);
  if (rd32(sig, 4) !== OTS_TYPE || q >= LEAVES) return false;
  const C = sig.subarray(8, 8 + N);
  let o = 8 + N;
  const a = digits(otsQ(sha256, I, q, C, msg));
  const z = [];
  for (let i = 0; i < P; i++, o += N) z.push(chain(sha256, I, q, i, sig.subarray(o, o + N), a[i], 15));
  if (rd32(sig, o) !== LMS_TYPE) return false;
  o += 4;
  let node = LEAVES + q;
  let tmp = leafHash(sha256, I, q, sha256(cat(I, u32(q), u16(D_PBLC), ...z)));
  for (let k = 0; k < H; k++, o += N) {
    const sib = sig.subarray(o, o + N);
    tmp = node & 1 ? sha256(cat(I, u32(node >> 1), u16(D_INTR), sib, tmp)) : sha256(cat(I, u32(node >> 1), u16(D_INTR), tmp, sib));
    node >>= 1;
  }
  return eq(tmp, root);
}
export const hex = (b) => Buffer.from(b).toString("hex");
export const unhex = (s) => new Uint8Array(Buffer.from(s.replace(/^0x/, ""), "hex"));
