// What a vault's events mean, in words: shared by LatchScan's vault page and the wallet.
import { fmtNum, short } from "./chain.js";

export const EVENT_T = {
  Received: (a) => `Received ${fmtNum(Number(a.amount) / 1e18, 6)} HYPE`,
  Requested: (a) => `Owner wallet asked for #${a.id}: ${a.kindName}${a.action ? " (" + a.action + ")" : ""}`,
  Executed: (a) => (a.pq ? `Signed with the 24 words: ${a.kindName} (key ${a.q})` : `Owner request #${a.id} ran: ${a.kindName}`),
  Vetoed: (a) => `Vetoed with the 24 words (key ${a.q}): pending requests cancelled, owner wallet locked out`,
  Frozen: () => "Freeze code used: pending requests cancelled",
  LeafBurned: (a) => `Key ${a.q} retired unused`,
  Cancelled: (a) => `Owner request #${a.id} cancelled`,
  Sealed: () => "Owner wallet gave up its role",
  Locked: () => "Owner wallet locked out",
  LeafUsed: (a) => `Signing key ${a.q} used`,
};
// vault v2 (scan/vaults2.mjs): signatures from an HSS key, a hot key, a key that can rotate, watcher freezes
const SIGNERS = ["owner wallet", "24 words", "hot key"];
export const EVENT_T2 = {
  ...EVENT_T,
  Requested: (a) => `${a.pq ? "Queued by the 24 words" : "Owner wallet asked for"} #${a.id}: ${a.kindName}${a.action ? " (" + a.action + ")" : ""}`,
  Executed: (a) => (Number(a.id) ? `Queued #${a.id} ran: ${a.kindName}` : `Signed with the ${SIGNERS[a.signer] || "key"}: ${a.kindName} (signature ${a.index})`),
  Vetoed: (a) => `Vetoed with the 24 words (signature ${a.index}): queued requests cancelled, owner wallet locked out`,
  Frozen: (a) => `Frozen by watcher ${short(a.payee)} (claim ${a.claim}): queued requests cancelled, owner wallet and hot key stopped`,
  Unfrozen: () => "Unfrozen with the 24 words",
  ClaimPaid: (a) => `Freeze claim ${a.claim} paid: ${fmtNum(Number(a.amount) / 1e18, 6)} HYPE`,
  ClaimDisputed: (a) => `Freeze claim ${a.claim} disputed`,
  BountyFunded: (a) => `Bounty escrow funded: ${fmtNum(Number(a.amount) / 1e18, 6)} HYPE`,
  FreezeHash: (a) => (a.live ? "Freeze code added" : "Freeze code removed"),
  Rotated: () => "Signing key changed",
  KeyRotated: () => "Signing key changed (factory)",
  HotSet: (a) => `Hot key set: up to ${fmtNum(Number(a.dailyHype) / 1e18, 4)} HYPE a day, ${Number(a.sellBps) / 100}% of each token a day`,
  HotCleared: () => "Hot key cleared",
  LeafBurned: (a) => `Signature ${a.index} retired unused`,
  Cancelled: (a) => `Queued #${a.id} cancelled`,
  LeafUsed: (a) => `Signature ${a.index} used`,
};
export const until = (ts) => { const s = ts - Date.now() / 1000; if (s <= 0) return "ready now"; const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60); return `in ${d ? `${d}d ` : ""}${h}h ${d ? "" : `${m}m`}`.trim(); };
