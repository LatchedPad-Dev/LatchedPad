// Core of the offline LMS signer (plan §3.2.6, OFF-2, OFF-3). No network, no wallet: every byte comes from the
// 24-word phrase. Used by the signer page and by the tests.
import { sha256 } from "@noble/hashes/sha256";
import { hkdf } from "@noble/hashes/hkdf";
import { keccak_256 } from "@noble/hashes/sha3";
import { entropyToMnemonic, mnemonicToEntropy, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english";
import * as L from "./lms.mjs";

const te = new TextEncoder();
const SALT = te.encode("LATCH-LMS-v1");
const u64 = (x) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(x)); return b; };
const u32 = (x) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, x); return b; };
const cat = (...a) => { const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
export const hex = (b) => "0x" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export const unhex = (s) => Uint8Array.from((s.replace(/^0x/, "").match(/../g) || []).map((x) => parseInt(x, 16)));
const sha = (b) => sha256(b);

// ── phrase ───────────────────────────────────────────────────────────────────
// 32 bytes of entropy shown as 24 words: an encoding only, no passphrase stretching
export function newPhrase(random = crypto.getRandomValues(new Uint8Array(32))) { return entropyToMnemonic(random, wordlist); }
export function masterFrom(phrase) {
  const p = phrase.trim().toLowerCase().split(/\s+/).join(" ");
  if (p.split(" ").length !== 24 || !validateMnemonic(p, wordlist)) throw new Error("Those are not 24 valid words with a matching checksum.");
  return mnemonicToEntropy(p, wordlist);
}

// ── derivation per vault index j on chain c ──────────────────────────────────
const info = (label, c, j) => cat(te.encode(label), u64(c), u32(j));
export function derive(master, chainId, j) {
  const SEED = hkdf(sha256, master, SALT, info("seed", chainId, j), 32);
  const I = hkdf(sha256, master, SALT, info("I", chainId, j), 16);
  // freeze chain: f0 from the seed, f[k+1] = keccak(f[k]); the head is f[FREEZE_LEN]. Each freeze reveals the next
  // value down, so the chain allows FREEZE_LEN freezes.
  const f0 = hkdf(sha256, master, SALT, info("freeze", chainId, j), 32);
  return { SEED, I, f0 };
}
export const FREEZE_LEN = 64;
export function freezeChain(f0) {
  const c = [f0];
  for (let k = 0; k < FREEZE_LEN; k++) c.push(keccak_256(c[k]));
  return c; // c[FREEZE_LEN] is the head; freeze #n reveals c[FREEZE_LEN - n]
}
export function keygen(master, chainId, j) {
  const d = derive(master, chainId, j);
  const key = L.keygen(sha, d.I, d.SEED);
  const chain = freezeChain(d.f0);
  return { ...d, key, root: key.root, freezeHead: chain[FREEZE_LEN], chain };
}

// ── policy and address ───────────────────────────────────────────────────────
export const DAY = 86400;
export function policy(k, { owner = null, delay = 72 * 3600, startLocked = false, lockOnCanary = true, freeze = true } = {}) {
  if (startLocked) { owner = null; }
  else if (!owner || /^0x0{40}$/i.test(owner)) throw new Error("A GUARDED vault needs an owner address.");
  else if (delay < 48 * 3600 || delay > 30 * DAY) throw new Error("The delay must be between 48 hours and 30 days.");
  return {
    lmsI: hex(k.I), lmsRoot: hex(k.root), owner: owner || "0x0000000000000000000000000000000000000000",
    delay, freezeHead: freeze ? hex(k.freezeHead) : hex(new Uint8Array(32)), startLocked, lockOnCanary,
  };
}

// abi.encode helpers for the fixed-width and simple dynamic types used here
const word = (b) => { const o = new Uint8Array(32); o.set(b, 32 - b.length); return o; };
const wordL = (b) => { const o = new Uint8Array(32); o.set(b); return o; };
const wAddr = (a) => word(unhex(a));
const wUint = (x) => { let v = BigInt(x); const o = new Uint8Array(32); for (let i = 31; i >= 0; i--) { o[i] = Number(v & 255n); v >>= 8n; } return o; };
const wBool = (b) => wUint(b ? 1 : 0);
const policyWords = (P) => cat(wordL(unhex(P.lmsI)), unhex(P.lmsRoot), wAddr(P.owner), wUint(P.delay), unhex(P.freezeHead), wBool(P.startLocked), wBool(P.lockOnCanary));
// keccak256(abi.encode("LATCH-PQVAULT-v1", chainid, P)) — the string is dynamic, so it goes at the end
export function salt(P, chainId) {
  const s = te.encode("LATCH-PQVAULT-v1");
  const head = cat(wUint(32 * 9), wUint(chainId), policyWords(P)); // offset to the string = 9 words of head
  const tail = cat(wUint(s.length), wordL(s));
  return keccak_256(cat(head, tail));
}
export function vaultAddress(P, chainId, factory, implementation) {
  const init = unhex("3d602d80600a3d3981f3363d3d373d3d3d363d73" + implementation.slice(2).toLowerCase() + "5af43d82803e903d91602b57fd5bf3");
  const h = keccak_256(cat(new Uint8Array([0xff]), unhex(factory), salt(P, chainId), keccak_256(init)));
  return toChecksum(hex(h.slice(12)));
}
export function toChecksum(a) {
  const s = a.slice(2).toLowerCase(), h = keccak_256(te.encode(s));
  return "0x" + [...s].map((ch, i) => (parseInt(ch, 16) >= 8 || ch < "a") ? ((h[i >> 1] >> (i & 1 ? 0 : 4)) & 15) >= 8 ? ch.toUpperCase() : ch : ch).join("");
}

// ── actions ──────────────────────────────────────────────────────────────────
export const KIND = { SEND_HYPE: 0, SEND_ERC20: 1, SEND_NFT: 2, EXIT: 3, LOCK_WITHDRAW: 4, LOCK: 5, VETO: 0xff };
const encDyn = (words, dyn) => cat(...words, ...dyn); // callers build heads with offsets
const addrArray = (xs) => cat(wUint(xs.length), ...xs.map(wAddr));
const uintArray = (xs) => cat(wUint(xs.length), ...xs.map(wUint));
export const payload = {
  sendHype: (to, amount) => cat(wAddr(to), wUint(amount)),
  sendErc20: (token, to, amount) => cat(wAddr(token), wAddr(to), wUint(amount)),
  sendNft: (nft, id, to) => cat(wAddr(nft), wUint(id), wAddr(to)),
  exit: (to, tokens, lockIds) => { const a = addrArray(tokens); return encDyn([wAddr(to), wUint(96), wUint(96 + a.length)], [a, uintArray(lockIds)]); },
  lockWithdraw: (id, to) => cat(wUint(id), wAddr(to)),
};
// keccak256(abi.encode(Action{kind, payload}))
export function actionHash(kind, data) {
  const padded = cat(data, new Uint8Array((32 - (data.length % 32)) % 32));
  return keccak_256(cat(wUint(32), wUint(kind), wUint(64), wUint(data.length), padded));
}
// m = sha256(abi.encode(bytes32 DOMAIN, chainid, vault, uint32 q, uint64 deadline, uint8 kind, bytes32 payloadHash))
export function message(chainId, vault, q, deadline, kind, payloadHash) {
  return sha256(cat(wordL(te.encode("LATCH-PQVAULT-v1")), wUint(chainId), wAddr(vault), wUint(q), wUint(deadline), wUint(kind), payloadHash));
}

// ── the leaf journal and rules (a)-(e) ───────────────────────────────────────
export const LEAVES = 1024, WARN_AT = 64, REFUSE_BELOW = 9, RESTORE_JUMP = 8, MAX_DEADLINE = DAY;
// The journal belongs to the LMS key, keccak256(I || root), because the factory counts leaves per key: every vault
// built on the same phrase, chain and index (any policy) shares one key and one counter.
// journal: { key, vault, vaults: [..], next, inflight: {q, deadline, kind, hash, sig, vault} | null, used: [{q, at, kind, hash, vault}] }
export const keyId = (P) => hex(keccak_256(cat(unhex(P.lmsI), unhex(P.lmsRoot))));
export function newJournal(vault, key = null) { return { key, vault, vaults: vault ? [vault] : [], next: 0, inflight: null, used: [] }; }
// EXIT and VETO may use the last leaves, so a key near its end can still move everything out or stop a thief
const LAST_LEAF_KINDS = new Set([3, 0xff]);
export function canSign(j, nowSec, minedNext, kind = null) {
  if (minedNext != null && minedNext > j.next) {
    return { ok: false, why: `The chain has used ${minedNext} leaves of this key and this device has recorded ${j.next}. Run Restore before signing.` };
  }
  // (b) one in flight, finished only once the chain's counter has passed it: it ran, or it was retired with burnLeaf.
  // A deadline passing is not enough: the signature stays valid for its leaf, and a second signature on the same leaf
  // would let anyone forge a third (review B F1). So an expired or reverted one is burned on chain first, and burnLeaf
// accepts it only after its deadline (audits/17 F1), so a live one is re-sent or waited out.
  if (j.inflight) {
    if (minedNext != null && minedNext > j.inflight.q) j.inflight = null;
    else if (nowSec > j.inflight.deadline) return { ok: false, burn: true, why: `Leaf ${j.inflight.q} expired without running. Send its burn data (any account can), read the chain again, then sign.` };
    else return { ok: false, burn: false, why: `Leaf ${j.inflight.q} is still in flight until ${new Date(j.inflight.deadline * 1000).toISOString()}. Re-send the same bytes and wait until it is mined. If it does not run by then, burn it after that time, then read the chain again.` };
  }
  const left = LEAVES - j.next;
  if (left <= 0) return { ok: false, why: "Every leaf of this key is used. It cannot sign again." };
  if (left < REFUSE_BELOW && !LAST_LEAF_KINDS.has(kind)) return { ok: false, why: `Only ${left} leaves left: they are kept for EXIT and veto. Move everything out with one EXIT to a vault on a new index.` };
  return { ok: true, warn: left <= WARN_AT ? `${left} leaves left on this key. Move everything to a vault on a new index soon, with one EXIT.` : null };
}
// (a) record before release; (c) deadline at most 24 hours ahead
export function sign(j, k, { chainId, kind, data, nowSec, deadline = nowSec + 3600, minedNext = null, vault = j.vault, random = crypto.getRandomValues(new Uint8Array(32)) }) {
  if (deadline > nowSec + MAX_DEADLINE) throw new Error("Deadlines are at most 24 hours ahead.");
  if (!vault) throw new Error("No vault address to sign for.");
  const c = canSign(j, nowSec, minedNext, kind);
  if (!c.ok) throw new Error(c.why);
  const q = j.next;
  const ph = kind === KIND.VETO ? new Uint8Array(32) : actionHash(kind, data);
  const m = message(chainId, vault, q, deadline, kind, ph);
  j.next = q + 1;
  j.used.push({ q, at: nowSec, kind, hash: hex(ph), vault });
  const sig = L.sign(sha, k.key, k.SEED, q, m, random);
  j.inflight = { q, deadline, kind, hash: hex(ph), sig: hex(sig), vault };
  return { q, deadline, sig: hex(sig), warn: c.warn };
}
/** Arguments for vault.burnLeaf(kind, payloadHash, deadline, q, sig) that retire the in-flight signature's leaf.
 *  The vault accepts them only once the deadline has passed; with nowSec given, earlier calls throw. */
export function burnArgs(j, nowSec = null) {
  const f = j.inflight;
  if (!f) return null;
  if (nowSec != null && nowSec <= f.deadline) throw new Error(`Leaf ${f.q} is valid until ${new Date(f.deadline * 1000).toISOString()}. It can be burned only after that time.`);
  return [f.kind, f.hash, BigInt(f.deadline), f.q, f.sig];
}
// (d) restore from the phrase: never below the chain's counter, and 8 past anything either side has seen. Near the end
// of the key the jump is cut short so that one leaf is always left for EXIT or veto. A pending signature the chain has
// not passed is kept, so its leaf is still burned before the next signature (audits/17 F3).
export function restore(vault, onchainNext, localNext = 0, key = null, inflight = null) {
  const j = newJournal(vault, key);
  j.next = Math.min(Math.max(onchainNext, localNext) + RESTORE_JUMP, Math.max(onchainNext, localNext, LEAVES - 1));
  if (inflight && onchainNext <= inflight.q) j.inflight = inflight;
  return j;
}
