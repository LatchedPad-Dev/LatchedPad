// A creator's profile key: an ML-DSA-65 (FIPS 204) key made from 12 words, in this browser. The launch records the
// keccak-256 of its public key (PQCommit), and LatchScan then accepts profile edits signed with it instead of the
// creator's wallet key. Once a profile is signed this way, a wallet signature alone can't change it.
// The words only sign profile edits: they hold no funds and are not a wallet or a vault's 24 words.
// Key: seed = SHA-256("latchedpad/profile-key/v1\n" + the 12 words joined by single spaces), then ML-DSA-65 keygen(seed).
// Signed message: "latchedpad/profile/v1\n" + LatchScan's profile message (scan/pqscan.mjs checks the same bytes).
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { english, generateMnemonic } from "viem/accounts";
import { keccak256, bytesToHex } from "viem";

export const KEY_DOMAIN = "latchedpad/profile-key/v1";
export const PROFILE_DOMAIN = "latchedpad/profile/v1";
const enc = new TextEncoder();
const b64 = (b) => btoa(String.fromCharCode(...b));
const sha256 = async (bytes) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));

export const newWords = () => generateMnemonic(english, 128); // 12 words, 128 bits
export const normWords = (text) => String(text || "").toLowerCase().trim().split(/\s+/).filter(Boolean).join(" ");

/** null when the text is 12 list words with a matching checksum, else why not. */
export async function checkWords(text) {
  const w = normWords(text).split(" ");
  if (w.length === 24) return "These are 24 words. Your profile key has 12; never type a vault's 24 words into a website.";
  if (w.length !== 12) return "Your profile key is 12 words.";
  const idx = w.map((x) => english.indexOf(x));
  const bad = w.filter((_, i) => idx[i] < 0);
  if (bad.length) return `Not on the word list: ${bad.slice(0, 3).join(", ")}.`;
  const bits = idx.map((i) => i.toString(2).padStart(11, "0")).join(""); // 132 bits: 128 of entropy, 4 of checksum
  const ent = Uint8Array.from(bits.slice(0, 128).match(/.{8}/g), (b) => parseInt(b, 2));
  const cs = (await sha256(ent))[0].toString(2).padStart(8, "0").slice(0, 4);
  return cs === bits.slice(128) ? null : "The words don't check out: one may be mistyped or out of order.";
}

/** The ML-DSA-65 key for the words: { publicKey, secretKey, publicB64, commit }. */
export async function keyFromWords(text) {
  const seed = await sha256(enc.encode(`${KEY_DOMAIN}\n${normWords(text)}`));
  const k = ml_dsa65.keygen(seed);
  return { ...k, publicB64: b64(k.publicKey), commit: keccak256(bytesToHex(k.publicKey)) };
}

/** The pq part of a LatchScan profile edit: { publicKey, signature } in base64. */
export function signProfile(key, message) {
  return { publicKey: key.publicB64, signature: b64(ml_dsa65.sign(enc.encode(`${PROFILE_DOMAIN}\n${message}`), key.secretKey)) };
}
