// Review B PoC 1: ways the signer releases two signatures on one leaf of one key, and the refusal that blocks EXIT/VETO.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as S from "../js/signer-core.mjs";
import * as L from "../js/lms.mjs";
import { sha256 } from "@noble/hashes/sha256";

const master = S.masterFrom(S.newPhrase(new Uint8Array(32).fill(7)));
const K = S.keygen(master, 99901, 0);
const F = "0x1111111111111111111111111111111111111111", IMPL = "0x2222222222222222222222222222222222222222";
const OWNER = "0x3333333333333333333333333333333333333333", ME = "0x4444444444444444444444444444444444444444";
const ROOT = (sig) => L.leafOf(Buffer.from(sig.slice(2), "hex"));

test("one key, two vault addresses, two journals: leaf 0 signed twice", () => {
  const PG = S.policy(K, { owner: OWNER });            // GUARDED (paper default)
  const PL = S.policy(K, { startLocked: true });        // LOCKED (signer page default)
  const vG = S.vaultAddress(PG, 99901, F, IMPL), vL = S.vaultAddress(PL, 99901, F, IMPL);
  assert.notEqual(vG, vL);
  assert.equal(PG.lmsI, PL.lmsI); assert.equal(PG.lmsRoot, PL.lmsRoot); // same factory key => shared nextLeaf
  const jG = S.newJournal(vG), jL = S.newJournal(vL);  // the page keys IndexedDB by vault address
  const t = 1_800_000_000;
  const a = S.sign(jL, K, { chainId: 99901, kind: S.KIND.EXIT, data: S.payload.exit(ME, [], []), nowSec: t });
  const b = S.sign(jG, K, { chainId: 99901, kind: S.KIND.VETO, nowSec: t });
  assert.equal(a.q, 0); assert.equal(b.q, 0);
  assert.notEqual(a.sig, b.sig);
  console.log("same key", PG.lmsRoot.slice(0, 18), "vaults", vG, vL, "both signed leaf", a.q);
});

test("expired-and-unmined leaves are skipped without bound; restore +8 then re-signs one of them", () => {
  const v = "0x5555555555555555555555555555555555555555";
  const j = S.newJournal(v);
  let t = 1_800_000_000;
  const released = [];
  for (let i = 0; i < 10; i++) {          // e.g. each send reverted or was never relayed; chain counter stays 0
    const o = S.sign(j, K, { chainId: 99901, kind: S.KIND.SEND_HYPE, data: S.payload.sendHype(ME, 1n), nowSec: t, deadline: t + 600, minedNext: 0 });
    released.push(o.q);
    t += 700;                             // deadline passed; minedNext 0 <= q, so canSign clears it
  }
  assert.deepEqual(released, [0,1,2,3,4,5,6,7,8,9]);
  const j2 = S.restore(v, 0, 0);          // new device: nextLeaf on chain is still 0
  const o = S.sign(j2, K, { chainId: 99901, kind: S.KIND.EXIT, data: S.payload.exit(ME, [], []), nowSec: t });
  assert.ok(released.includes(o.q), `restored device signed leaf ${o.q}, already released`);
  console.log("restored device signed leaf", o.q, "which the first device had released");
});

test("a lying RPC's nextLeaf, fed to Restore, leaves no leaf for EXIT or VETO", () => {
  const j = S.restore("0x6666666666666666666666666666666666666666", 1016, 0);
  for (const kind of [S.KIND.EXIT, S.KIND.VETO]) {
    assert.throws(() => S.sign(j, K, { chainId: 99901, kind, data: S.payload.exit(ME, [], []), nowSec: 1_800_000_000 }), /leaves left/);
  }
  const j2 = S.newJournal("0x7777777777777777777777777777777777777777"); j2.next = 1016; // 8 left, honest use
  assert.throws(() => S.sign(j2, K, { chainId: 99901, kind: S.KIND.EXIT, data: S.payload.exit(ME, [], []), nowSec: 1_800_000_000 }), /leaves left/);
});

test("a wrong 'mined' value clears the in-flight leaf: two live signatures for one payment", () => {
  const j = S.newJournal("0x8888888888888888888888888888888888888888");
  const t = 1_800_000_000, d = S.payload.sendHype(ME, 10n ** 18n);
  const a = S.sign(j, K, { chainId: 99901, kind: S.KIND.SEND_HYPE, data: d, nowSec: t, deadline: t + 86400 });
  const b = S.sign(j, K, { chainId: 99901, kind: S.KIND.SEND_HYPE, data: d, nowSec: t + 60, deadline: t + 86400, minedNext: a.q + 1 });
  assert.equal(b.q, a.q + 1); // both deadlines live; a relayer can land both
});

test("two tabs: each holds its own copy of the journal and both sign the next leaf", () => {
  const stored = JSON.stringify(S.newJournal("0x9999999999999999999999999999999999999999")); // what IndexedDB holds
  const tabA = JSON.parse(stored), tabB = JSON.parse(stored); // loaded at 'Build key' in each tab; never re-read
  const t = 1_800_000_000;
  const a = S.sign(tabA, K, { chainId: 99901, kind: S.KIND.EXIT, data: S.payload.exit(ME, [], []), nowSec: t });
  const b = S.sign(tabB, K, { chainId: 99901, kind: S.KIND.SEND_HYPE, data: S.payload.sendHype(ME, 1n), nowSec: t });
  assert.equal(a.q, b.q);
});
