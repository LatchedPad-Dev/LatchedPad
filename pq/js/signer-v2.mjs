// Core of the vault v2 signers (VAULT-V2.md): the offline cold signer (HSS keys from the 24 words) and the in-browser
// hot signer (an HSS key from a random seed that never leaves its browser). Used by both pages and by the tests.
// The v1 signer (signer-core.mjs) is unchanged.
import { sha256 } from "@noble/hashes/sha256";
import { hkdf } from "@noble/hashes/hkdf";
import { keccak256, encodeAbiParameters, encodePacked, getContractAddress, getAddress } from "viem";
import * as L from "./lms.mjs";
import { hex, unhex, masterFrom, newPhrase } from "./signer-core.mjs";
export { hex, unhex, masterFrom, newPhrase };

const te = new TextEncoder();
const SALT = te.encode("LATCH-HSS-v2");
const u32 = (x) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, x); return b; };
const u64 = (x) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(x)); return b; };
const cat = (...a) => { const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const sha = (b) => sha256(b);
const P = (types, vals) => encodeAbiParameters(types.map((t) => (typeof t === "string" ? { type: t } : t)), vals);

export const ALG_LMS = 1, ALG_HSS2 = 2, CHILD = 1024, LEAVES = 1024 * 1024;
export const DAY = 86400;

// ── HSS keys (alg 2) ─────────────────────────────────────────────────────────
// Every secret comes from one 32-byte secret and a tag: the cold key's tag is (chain, vault number), the hot key's is
// empty. Each child tree, and the top tree's randomizer C for the signature over that child, is derived from the top
// leaf's number. So a top leaf always signs the same child key with the same bytes, on any device, and no top
// signature is ever stored or made twice with different bytes (a second, different signature on one leaf would break
// the key).
function hss(secret, tag) {
  const d = (name, n, extra = new Uint8Array()) => hkdf(sha256, secret, SALT, cat(te.encode(name), tag, extra), n);
  const SEED = d("top-seed", 32), I = d("top-I", 16);
  const top = L.keygen(sha, I, SEED);
  return {
    alg: ALG_HSS2, I, root: top.root, SEED, top, cache: new Map(),
    childSecrets: (q0) => ({ SEED: d("child-seed", 32, u32(q0)), I: d("child-I", 16, u32(q0)), C: d("top-C", 32, u32(q0)) }),
  };
}
/** The cold key for vault number j on chain chainId (about 1 million hashes for the top tree). */
export const coldKey = (master, chainId, j) => hss(master, cat(te.encode("cold"), u64(chainId), u32(j)));
/** A hot key from a random 32-byte seed kept only in the hot signer's browser. */
export const hotKey = (seed) => hss(seed, te.encode("hot"));
export const newHotSeed = (random = crypto.getRandomValues(new Uint8Array(32))) => random;

function child(key, q0) {
  let c = key.cache.get(q0);
  if (!c) {
    const s = key.childSecrets(q0);
    c = { ...s, k: L.keygen(sha, s.I, s.SEED) };
    key.cache.clear(); // keep one child tree in memory
    key.cache.set(q0, c);
  }
  return c;
}
/** RFC 8554 HSS (L = 2) signature at `index` (= q_top * 1024 + q_child) on a 32-byte message. */
export function signHSS(key, index, m, random = crypto.getRandomValues(new Uint8Array(32))) {
  if (!(index >= 0 && index < LEAVES)) throw new Error("index out of range");
  const q0 = index >>> 10, q1 = index & 1023;
  const c = child(key, q0);
  const topSig = L.sign(sha, key.top, key.SEED, q0, c.k.pub, c.C);
  return cat(u32(1), topSig, c.k.pub, L.sign(sha, c.k, c.SEED, q1, m, random));
}
/** Off-chain check of an HSS signature, the same steps as LatchHSS.verify. */
export function verifyHSS(I, root, m, sig) {
  if (sig.length !== 4 + 2 * L.SIG_LEN + 56) return false;
  const top = sig.subarray(4, 4 + L.SIG_LEN), pub = sig.subarray(4 + L.SIG_LEN, 60 + L.SIG_LEN), low = sig.subarray(60 + L.SIG_LEN);
  return L.verify(sha, I, root, pub, top) && L.verify(sha, pub.subarray(8, 24), pub.subarray(24, 56), m, low);
}
export const keyId = (k) => keccak256(encodePacked(["uint8", "bytes16", "bytes32"], [k.alg, hex(k.I), hex(k.root)]));
export const pubKey = (k) => ({ alg: k.alg, I: hex(k.I), root: hex(k.root) });

// ── freeze codes (watchtowers) ───────────────────────────────────────────────
// Code n for vault (chain, j) is a secret from the phrase. Its hash binds the payee, so a copied code still pays the
// payee named here.
export const freezeSecret = (master, chainId, j, n) =>
  hex(hkdf(sha256, master, SALT, cat(te.encode("freeze"), u64(chainId), u32(j), u32(n)), 32));
export const freezeHash = (secret, payee) => keccak256(P(["bytes32", "address"], [secret, getAddress(payee)]));

// ── policy and address ───────────────────────────────────────────────────────
export const POLICY_T = { type: "tuple", components: [
  { name: "alg", type: "uint8" }, { name: "lmsI", type: "bytes16" }, { name: "lmsRoot", type: "bytes32" }, { name: "owner", type: "address" },
  { name: "delay", type: "uint32" }, { name: "startLocked", type: "bool" }, { name: "lockOnCanary", type: "bool" }, { name: "committed", type: "bool" },
  { name: "bounty", type: "uint128" }, { name: "freezeHashes", type: "bytes32[]" },
] };
const ZERO = "0x0000000000000000000000000000000000000000";
/** watchers: payee addresses, one freeze code each (code n goes to watchers[n-1]). */
export function policy(k, master, chainId, j, { owner = null, delay = 72 * 3600, startLocked = false, lockOnCanary = true, committed = false, bounty = 0n, watchers = [] } = {}) {
  if (startLocked) owner = null;
  else if (!owner || /^0x0{40}$/i.test(owner)) throw new Error("A GUARDED vault needs an owner address.");
  else if (delay < 48 * 3600 || delay > 30 * DAY) throw new Error("The delay must be between 48 hours and 30 days.");
  if (watchers.length > 64) throw new Error("At most 64 watchers.");
  return {
    alg: k.alg, lmsI: hex(k.I), lmsRoot: hex(k.root), owner: owner ? getAddress(owner) : ZERO, delay: startLocked ? 0 : delay,
    startLocked, lockOnCanary, committed, bounty: BigInt(bounty),
    freezeHashes: watchers.map((p, i) => freezeHash(freezeSecret(master, chainId, j, i + 1), p)),
  };
}
export const salt = (Pol, chainId) => keccak256(P(["string", "uint256", POLICY_T], ["LATCH-PQVAULT-v2", BigInt(chainId), Pol]));
export function vaultAddress(Pol, chainId, factory, implementation) {
  const init = "0x3d602d80600a3d3981f3363d3d373d3d3d363d73" + implementation.slice(2).toLowerCase() + "5af43d82803e903d91602b57fd5bf3";
  return getContractAddress({ opcode: "CREATE2", from: factory, salt: salt(Pol, chainId), bytecode: init });
}

// ── actions ──────────────────────────────────────────────────────────────────
export const KIND = {
  SEND_HYPE: 0, SEND_ERC20: 1, SEND_NFT: 2, EXIT: 3, LAUNCH: 11, BUY_CURVE: 19, SELL_CURVE: 20, SWAP_V3: 21, ROTATE: 22, SET_HOT: 23,
  CLEAR_HOT: 24, ADD_FREEZE: 25, REMOVE_FREEZE: 26, UNFREEZE: 27, ACK_FREEZE: 28, DISPUTE_FREEZE: 29, BOUNTY_WITHDRAW: 30, VETO: 0xff,
  // Hub v2 (the vault's HUB, LOCKS and ALLIANCES are the Hub v2 contracts)
  LOCK_WITHDRAW: 4, LOCK: 5, LOCK_BORROW: 6, HUB_SET_STEWARD: 12, ALLIANCE_PROPOSE: 15, ALLIANCE_SIGN: 16, HUB_REDEEM: 31,
};
export const HOT_KINDS = new Set([KIND.BUY_CURVE, KIND.SELL_CURVE, KIND.SWAP_V3]);
export const payload = {
  sendHype: (to, amount) => P(["address", "uint256"], [to, BigInt(amount)]),
  sendErc20: (token, to, amount) => P(["address", "address", "uint256"], [token, to, BigInt(amount)]),
  exit: (to, tokens, lockIds) => P(["address", "address[]", "uint256[]"], [to, tokens, lockIds.map(BigInt)]),
  buyCurve: (ver, token, quote, tokensOut, maxIn, deadline) => P(["uint8", "address", "address", "uint256", "uint256", "uint256"], [ver, token, quote || ZERO, BigInt(tokensOut), BigInt(maxIn), BigInt(deadline)]),
  sellCurve: (ver, token, tokensIn, minOut, deadline) => P(["uint8", "address", "uint256", "uint256", "uint256"], [ver, token, BigInt(tokensIn), BigInt(minOut), BigInt(deadline)]),
  swapV3: (tokenIn, tokenOut, fee, amountIn, minOut, deadline) => P(["address", "address", "uint24", "uint256", "uint256", "uint256"], [tokenIn || ZERO, tokenOut || ZERO, fee, BigInt(amountIn), BigInt(minOut), BigInt(deadline)]),
  rotate: (pk) => P(["uint8", "bytes16", "bytes32"], [pk.alg, pk.I, pk.root]),
  setHot: (pk, dailyHype, sellBps) => P(["uint8", "bytes16", "bytes32", "uint128", "uint16"], [pk.alg, pk.I, pk.root, BigInt(dailyHype), sellBps]),
  none: () => "0x",
  hashes: (hs) => P(["bytes32[]"], [hs]),
  claim: (id) => P(["uint256"], [BigInt(id)]),
  bountyWithdraw: (to, amount) => P(["address", "uint256"], [to, BigInt(amount)]),
  lockWithdraw: (id, to) => P(["uint256", "address"], [BigInt(id), to]),
  lock: (token, amount, seconds) => P(["address", "uint256", "uint256"], [token, BigInt(amount), BigInt(seconds)]),
  lockBorrow: (id, fromFloor) => P(["uint256", "uint256", "uint256"], [BigInt(id), BigInt(fromFloor), 0n]),
  hubSetSteward: (token, to) => P(["address", "address"], [token, to]),
  alliancePropose: (members, burnBps) => P(["address[]", "uint16"], [members, burnBps]),
  allianceSign: (id, token) => P(["uint256", "address"], [BigInt(id), token]),
  hubRedeem: (token, amount, minOut) => P(["address", "uint256", "uint256"], [token, BigInt(amount), BigInt(minOut)]),
};
const ACTION_T = { type: "tuple", components: [{ name: "kind", type: "uint8" }, { name: "payload", type: "bytes" }] };
export const actionHash = (kind, data) => keccak256(P([ACTION_T], [{ kind, payload: data }]));
const DOMAIN = hex(cat(te.encode("LATCH-PQVAULT-v2"), new Uint8Array(16)));
/** m = sha256(abi.encode(DOMAIN, chainid, vault, uint32 index, uint64 deadline, uint8 kind, bytes32 payloadHash)) */
export const message = (chainId, vault, index, deadline, kind, ph) =>
  sha256(unhex(P(["bytes32", "uint256", "address", "uint32", "uint64", "uint8", "bytes32"], [DOMAIN, BigInt(chainId), vault, index, BigInt(deadline), kind, ph])));

// ── the journal: one per key, rules (a)-(e) as in v1, over 1,048,576 indexes ──
// cold: { role: "cold", key, vault, vaults, next, inflight, used }  hot: the same with role "hot" and day/spent
export const WARN_AT = 64, REFUSE_BELOW = 9, RESTORE_JUMP = 8, MAX_DEADLINE_COLD = DAY, MAX_DEADLINE_HOT = 3600;
const LAST_KINDS = new Set([KIND.EXIT, KIND.VETO]);
export const newJournal = (role, vault, key) => ({ role, key, vault, vaults: vault ? [vault] : [], next: 0, inflight: null, used: [] });

export function canSign(j, nowSec, minedNext, kind = null) {
  if (minedNext != null && minedNext > j.next) return { ok: false, why: `The chain has used ${minedNext} signatures of this key and this device has recorded ${j.next}. Run Restore before signing.` };
  if (j.inflight) {
    if (minedNext != null && minedNext > j.inflight.index) j.inflight = null;
    else if (nowSec > j.inflight.deadline) return { ok: false, burn: true, why: `Signature ${j.inflight.index} expired without running. Send its burn data (any account can), read the chain again, then sign. If the vault's key changed since it was signed, the burn fails: use Abandon instead.` };
    else return { ok: false, burn: false, why: `Signature ${j.inflight.index} is in flight until ${new Date(j.inflight.deadline * 1000).toISOString()}. Re-send the same bytes and wait until it is mined. If it does not run by then, burn it after that time, then read the chain again.` };
  }
  if (j.role === "hot" && !HOT_KINDS.has(kind)) return { ok: false, why: "The hot key signs trades only." };
  const left = LEAVES - j.next;
  if (left <= 0) return { ok: false, why: "Every signature of this key is used. It cannot sign again." };
  if (left < REFUSE_BELOW && !LAST_KINDS.has(kind)) return { ok: false, why: `Only ${left} signatures left: they are kept for EXIT and veto.` };
  return { ok: true, warn: left <= WARN_AT ? `${left} signatures left on this key. Rotate to a new key soon.` : null };
}

/** Signs one action. The journal is changed here and must be saved before the result is shown (rule a). */
export function sign(j, k, { chainId, kind, data = "0x", nowSec, deadline = nowSec + (j.role === "hot" ? 600 : 3600), minedNext = null, vault = j.vault, random }) {
  const max = j.role === "hot" ? MAX_DEADLINE_HOT : MAX_DEADLINE_COLD;
  if (deadline > nowSec + max) throw new Error(`Deadlines are at most ${max / 3600} hours ahead.`);
  if (!vault) throw new Error("No vault address to sign for.");
  const c = canSign(j, nowSec, minedNext, kind);
  if (!c.ok) throw new Error(c.why);
  const index = j.next;
  const ph = kind === KIND.VETO ? hex(new Uint8Array(32)) : actionHash(kind, data);
  const m = message(chainId, vault, index, deadline, kind, ph);
  j.next = index + 1;
  j.used.push({ index, at: nowSec, kind, hash: ph, vault });
  if (j.used.length > 200) j.used.splice(0, j.used.length - 200);
  const sig = hex(signHSS(k, index, m, random));
  j.inflight = { index, deadline, kind, hash: ph, sig, vault };
  return { index, deadline, sig, warn: c.warn };
}
/** Arguments for vault.burnLeaf(hotKey, kind, payloadHash, deadline, sig), accepted only after the deadline. */
export function burnArgs(j, nowSec = null) {
  const f = j.inflight;
  if (!f) return null;
  if (nowSec != null && nowSec <= f.deadline) throw new Error(`Signature ${f.index} is valid until ${new Date(f.deadline * 1000).toISOString()}. It can be burned only after that time.`);
  return [j.role === "hot", f.kind, f.hash, BigInt(f.deadline), f.sig];
}
/** Review 24 L-1. A pending signature whose vault no longer signs with this key (the cold key was rotated, or the hot
 *  key cleared or replaced) can never run, and burnLeaf can't burn it either. Once its deadline is past, plus
 *  ABANDON_GRACE for clock drift, the journal may drop it. The counter stays past its index, so that index is never
 *  signed again. stillThisKey: whether the chain shows the vault still signing with this key; read it just before. */
export const ABANDON_GRACE = 600;
export function abandon(j, nowSec, stillThisKey) {
  const f = j.inflight;
  if (!f) throw new Error("No signature is pending on this device.");
  if (stillThisKey) throw new Error(`The vault still signs with this key, so signature ${f.index} can be burned. Use Burn instead.`);
  if (nowSec <= f.deadline + ABANDON_GRACE) throw new Error(`Signature ${f.index} is valid until ${new Date(f.deadline * 1000).toISOString()}. It can be abandoned from ${new Date((f.deadline + ABANDON_GRACE) * 1000).toISOString()}.`);
  j.inflight = null;
  (j.abandoned ||= []).push({ index: f.index, at: nowSec, vault: f.vault });
  if (j.abandoned.length > 50) j.abandoned.splice(0, j.abandoned.length - 50);
  return f.index;
}
/** (d) restore: past the chain's counter and this device's, by 8, keeping a pending signature the chain has not passed. */
export function restore(role, vault, onchainNext, localNext = 0, key = null, inflight = null) {
  const j = newJournal(role, vault, key);
  j.next = Math.min(Math.max(onchainNext, localNext) + RESTORE_JUMP, Math.max(onchainNext, localNext, LEAVES - 1));
  if (inflight && onchainNext <= inflight.index) j.inflight = inflight;
  return j;
}

// ── the hot key's own tally of today's limits (the vault enforces them; this only refuses early) ──
export function hotTally(j, nowSec, spentHype = 0n) {
  const day = Math.floor(nowSec / DAY);
  if (j.day !== day) { j.day = day; j.spent = "0"; }
  j.spent = (BigInt(j.spent) + BigInt(spentHype)).toString();
  return BigInt(j.spent);
}

// ── calldata ─────────────────────────────────────────────────────────────────
export const VAULT_ABI = [
  { type: "function", name: "executePQ", stateMutability: "nonpayable", inputs: [{ name: "a", ...ACTION_T }, { name: "deadline", type: "uint64" }, { name: "sig", type: "bytes" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "executeHot", stateMutability: "nonpayable", inputs: [{ name: "a", ...ACTION_T }, { name: "deadline", type: "uint64" }, { name: "sig", type: "bytes" }], outputs: [] },
  { type: "function", name: "executeQueued", stateMutability: "nonpayable", inputs: [{ name: "id", type: "uint256" }, { name: "a", ...ACTION_T }], outputs: [] },
  { type: "function", name: "vetoAll", stateMutability: "nonpayable", inputs: [{ name: "deadline", type: "uint64" }, { name: "sig", type: "bytes" }], outputs: [] },
  { type: "function", name: "burnLeaf", stateMutability: "nonpayable", inputs: [{ name: "hotKey", type: "bool" }, { name: "kind", type: "uint8" }, { name: "payloadHash", type: "bytes32" }, { name: "deadline", type: "uint64" }, { name: "sig", type: "bytes" }], outputs: [] },
  { type: "function", name: "freeze", stateMutability: "nonpayable", inputs: [{ name: "secret", type: "bytes32" }, { name: "payee", type: "address" }], outputs: [] },
];
export const FACTORY_ABI = [
  { type: "function", name: "nextLeaf", stateMutability: "view", inputs: [{ name: "key", type: "bytes32" }], outputs: [{ type: "uint32" }] },
  { type: "function", name: "valid", stateMutability: "view", inputs: [{ name: "P", ...POLICY_T }], outputs: [{ type: "bool" }] },
  { type: "function", name: "vaultAddress", stateMutability: "view", inputs: [{ name: "P", ...POLICY_T }], outputs: [{ type: "address" }] },
  { type: "function", name: "implementation", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "keyOf", stateMutability: "view", inputs: [{ name: "vault", type: "address" }], outputs: [{ type: "bytes32" }] },
];
