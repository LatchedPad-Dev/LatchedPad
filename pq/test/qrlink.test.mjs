// The QR handoff (js/qrlink.mjs): messages survive pack/frames/collect, every frame is a QR code jsQR reads back, and a
// real cold signature fits in a few frames.
import test from "node:test";
import assert from "node:assert/strict";
import { encode } from "uqr";
import jsQR from "jsqr";
import * as Q from "../js/qrlink.mjs";
import * as S from "../js/signer-v2.mjs";

const master = S.masterFrom(Array(24).fill("abandon").slice(0, 23).concat("art").join(" "));
const K = S.coldKey(master, 31337, 0);
const vault = "0x1111111111111111111111111111111111111111";
const j = { ...S.newJournal("cold", vault, S.keyId(K)) };
const data = S.payload.sendHype("0x2222222222222222222222222222222222222222", 10n ** 17n);
const now = 1_800_000_000;
const out = S.sign(j, K, { chainId: 31337, kind: S.KIND.SEND_HYPE, data, nowSec: now, deadline: now + 3600, minedNext: 0, vault });
const sigMsg = { t: "sig", v: 1, chain: 31337, vault, kind: S.KIND.SEND_HYPE, data, index: out.index, deadline: out.deadline, sig: out.sig };

// draw a QR matrix as RGBA pixels (4 px a module, white border) and read it with jsQR
function readBack(text) {
  const { data: m, size } = encode(text, { ecc: "L", border: 0 });
  const px = 4, b = 4, w = (size + 2 * b) * px;
  const rgba = new Uint8ClampedArray(w * w * 4).fill(255);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (m[y][x])
    for (let dy = 0; dy < px; dy++) for (let dx = 0; dx < px; dx++) { const i = (((y + b) * px + dy) * w + (x + b) * px + dx) * 4; rgba[i] = rgba[i + 1] = rgba[i + 2] = 0; }
  const r = jsQR(rgba, w, w);
  return { text: r && r.data, size };
}

test("pack and unpack keep every field, long hex goes as base64url", () => {
  const p = Q.pack(sigMsg);
  assert.ok(p.length < out.sig.length, "packed text is shorter than the signature's hex");
  assert.deepEqual(Q.unpack(p), sigMsg);
  const odd = { t: "req", v: 1, chain: 1, vault, kind: 3, data: "0x" + "ab".repeat(33) + "cd", mined: 4, hours: 1 };
  assert.deepEqual(Q.unpack(Q.pack(odd)), odd);
});

test("frames arrive in any order, repeats are fine, a new message starts over", () => {
  const fr = Q.frames(sigMsg);
  console.log(`signature ${(out.sig.length - 2) / 2} bytes -> ${fr.length} frames of up to ${Math.max(...fr.map((f) => f.length))} characters`);
  assert.ok(fr.length >= 2 && fr.length <= 12);
  const c = Q.collector();
  const order = [...fr.keys()].reverse();
  let r;
  for (const i of [...order, 0, 0]) r = c.add(fr[i]) || r;
  assert.deepEqual(r.msg, sigMsg);
  const other = Q.frames({ t: "req", v: 1, chain: 1, vault, kind: 0, data, mined: 0, hours: 1 });
  const c2 = Q.collector();
  c2.add(fr[0]);
  const r2 = c2.add(other[0]);
  assert.equal(r2.n, other.length);
  assert.equal(c2.add("hello"), null);
  assert.deepEqual(Q.readText(Q.asText(fr)), sigMsg);
  assert.throws(() => Q.readText(fr.slice(1).join("\n")), /parts/);
  assert.throws(() => Q.unpack('{"t":"sig","v":2}'), /newer/);
});

test("every frame is a QR code jsQR reads back exactly", () => {
  const fr = Q.frames(sigMsg);
  const c = Q.collector();
  let r, top = 0;
  for (const f of fr) { const { text, size } = readBack(f); top = Math.max(top, size); assert.equal(text, f); r = c.add(text); }
  console.log(`largest code: ${top} modules (version ${(top - 17) / 4})`);
  assert.ok(top <= 105, "codes stay at version 22 or below, readable by a phone camera off a screen");
  assert.deepEqual(r.msg, sigMsg);
});

test("describe says what each action does", () => {
  assert.match(Q.describe(S.KIND.SEND_HYPE, data), /^Send 0\.1 HYPE to 0x2222/);
  assert.match(Q.describe(S.KIND.SEND_ERC20, S.payload.sendErc20(vault, vault, 1500000n), { symbol: "USDC", decimals: 6 }), /Send 1\.5 USDC/);
  assert.match(Q.describe(S.KIND.EXIT, S.payload.exit(vault, [vault], [3n])), /Exit: send all free HYPE, all of 1 token .* and lock 3 to/);
  assert.match(Q.describe(S.KIND.SET_HOT, S.payload.setHot(S.pubKey(K), 10n ** 18n, 2000)), /spend 1 HYPE a day and sell up to 20%/);
  assert.match(Q.describe(S.KIND.ROTATE, null, { rotateTo: 2 }), /vault number 2/);
  assert.match(Q.describe(S.KIND.VETO, "0x"), /cancel every queued request/);
});
