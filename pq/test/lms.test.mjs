// LatchLMS against RFC 8554 Test Case 2 (top-level H10/W4 tree), named negatives, differential fuzzing
// against the JS reference (pq/js/lms.mjs), and gas.
// Run: node --test test/lms.test.mjs     (FUZZ=100000 for the full differential run)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, http, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";
import * as L from "../js/lms.mjs";

const PORT = Number(process.env.PORT || 18571), RPC = `http://127.0.0.1:${PORT}`;
const FUZZ = Number(process.env.FUZZ || 2000);
const sha256 = (b) => new Uint8Array(createHash("sha256").update(b).digest());
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const H = A("LMSHarness");
const chain = { ...hardhat, id: 31337 };
const pub = createPublicClient({ chain, transport: http(RPC) });
const me = privateKeyToAccount(generatePrivateKey());
let node, h;

// RFC 8554 Appendix F, Test Case 2 (parsed from the RFC text by kat.mjs's rules)
const RFC = (() => {
  const txt = fs.readFileSync(new URL("../rfc8554.txt", import.meta.url), "utf8").split("\n");
  const grab = (a, b) => txt.slice(a - 1, b - 1).filter((l) => !/^(McGrew|RFC 8554)/.test(l.trim()))
    .map((l) => l.replace(/\|.*$/, "").replace(/#.*$/, "").trim().split(/\s+/).filter((t) => /^[0-9a-f]{8,}$/.test(t)).join("")).join("");
  const line = (re, from) => txt.findIndex((l, i) => i >= from && re.test(l)) + 1;
  const tc2 = line(/Test Case 2 Private Key/, 0), sl = line(/^\s+SEED\s/, tc2), il = line(/^\s+I\s/, tc2);
  const pk = line(/Test Case 2 Public Key/, tc2), kl = line(/^   K /, pk);
  const s0 = line(/Test Case 2 Signature/, pk), se = line(/LMS public key/, s0);
  return { SEED: L.unhex(grab(sl, sl + 2)), I: L.unhex(grab(il, il + 1)), K: L.unhex(grab(kl, kl + 2)), sig: L.unhex(grab(s0 + 7, se)), pub1: L.unhex(grab(se, se + 6)) };
})();

// LatchLMS signs a 32-byte message. The RFC's top-level message is 56 bytes (pub[1]), so the KAT
// runs through a harness entry that takes raw bytes; the 32-byte path is covered by the fuzz below.
const v = (I, root, m, sig) => pub.readContract({ address: h, abi: H.abi, functionName: "verify", args: [toHex(I), toHex(root), toHex(m), toHex(sig)] });
const vRaw = (I, root, m, sig) => pub.readContract({ address: h, abi: H.abi, functionName: "verifyBytes", args: [toHex(I), toHex(root), toHex(m), toHex(sig)] });
const gas = (I, root, m, sig) => pub.readContract({ address: h, abi: H.abi, functionName: "verifyGas", args: [toHex(I), toHex(root), toHex(m), toHex(sig)] });

before(async () => {
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", detached: true });
  for (let i = 0; i < 120; i++) { try { await pub.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  const tc = (await import("viem")).createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
  await tc.setBalance({ address: me.address, value: 10n ** 21n });
  const wc = createWalletClient({ account: me, chain, transport: http(RPC) });
  const r = await pub.waitForTransactionReceipt({ hash: await wc.deployContract({ abi: H.abi, bytecode: H.bytecode }) });
  h = r.contractAddress;
});
after(() => { try { process.kill(-node.pid); } catch {} });

const flip = (b, bit) => { const c = new Uint8Array(b); c[bit >> 3] ^= 1 << (bit & 7); return c; };
const put32 = (b, off, x) => { const c = new Uint8Array(b); c.set([x >>> 24, (x >>> 16) & 255, (x >>> 8) & 255, x & 255], off); return c; };

test("RFC 8554 Test Case 2: top-level H10/W4 signature verifies on chain, byte for byte", async () => {
  assert.equal(RFC.sig.length, 2508);
  assert.equal(await vRaw(RFC.I, RFC.K, RFC.pub1, RFC.sig), true);
  assert.equal(L.verify(sha256, RFC.I, RFC.K, RFC.pub1, RFC.sig), true);
  assert.equal(await pub.readContract({ address: h, abi: H.abi, functionName: "leafOf", args: [toHex(RFC.sig)] }), 3);
});

test("named negatives on the RFC vector", async () => {
  const cases = {
    "short by one byte": [RFC.I, RFC.K, RFC.pub1, RFC.sig.subarray(0, 2507)],
    "long by one byte": [RFC.I, RFC.K, RFC.pub1, new Uint8Array([...RFC.sig, 0])],
    "LM-OTS typecode 4": [RFC.I, RFC.K, RFC.pub1, put32(RFC.sig, 4, 4)],
    "LMS typecode 5": [RFC.I, RFC.K, RFC.pub1, put32(RFC.sig, 2184, 5)],
    "q = 1024": [RFC.I, RFC.K, RFC.pub1, put32(RFC.sig, 0, 1024)],
    "q = 4 (other leaf)": [RFC.I, RFC.K, RFC.pub1, put32(RFC.sig, 0, 4)],
    "foreign I": [flip(RFC.I, 0), RFC.K, RFC.pub1, RFC.sig],
    "foreign root": [RFC.I, flip(RFC.K, 255), RFC.pub1, RFC.sig],
    "bit flipped in C": [RFC.I, RFC.K, RFC.pub1, flip(RFC.sig, 8 * 8 + 3)],
    "bit flipped in y[0]": [RFC.I, RFC.K, RFC.pub1, flip(RFC.sig, 40 * 8)],
    "bit flipped in y[66]": [RFC.I, RFC.K, RFC.pub1, flip(RFC.sig, (40 + 66 * 32) * 8 + 255)],
    "bit flipped in path[0]": [RFC.I, RFC.K, RFC.pub1, flip(RFC.sig, 2188 * 8)],
    "bit flipped in path[9]": [RFC.I, RFC.K, RFC.pub1, flip(RFC.sig, 2507 * 8 + 7)],
    "bit flipped in message": [RFC.I, RFC.K, flip(RFC.pub1, 100), RFC.sig],
  };
  for (const [name, args] of Object.entries(cases)) {
    assert.equal(await vRaw(...args), false, `chain accepted: ${name}`);
    assert.equal(L.verify(sha256, ...args), false, `reference accepted: ${name}`);
  }
});

test(`differential: ${FUZZ} signed 32-byte messages and one mutation each, chain == reference`, async () => {
  const I = randomBytes(16), SEED = randomBytes(32);
  const key = L.keygen(sha256, I, SEED);
  const gasUsed = [];
  for (let n = 0; n < FUZZ; n++) {
    const q = n % 1024, m = randomBytes(32);
    const sig = L.sign(sha256, key, SEED, q, m, randomBytes(32));
    assert.equal(await v(I, key.root, m, sig), true, `valid rejected at n=${n}`);
    if (n < 400) gasUsed.push(Number((await gas(I, key.root, m, sig))[1]));
    // one mutation: a random bit of the signature, the message, I or the root
    const pick = n % 4;
    const mut = pick === 0 ? [I, key.root, m, flip(sig, (n * 7919) % (2508 * 8))]
      : pick === 1 ? [I, key.root, flip(m, n % 256), sig]
      : pick === 2 ? [flip(I, n % 128), key.root, m, sig]
      : [I, flip(key.root, n % 256), m, sig];
    const a = await v(...mut), b = L.verify(sha256, ...mut);
    assert.equal(a, b, `chain and reference disagree at n=${n}`);
    assert.equal(a, false, `mutation accepted at n=${n}`);
  }
  gasUsed.sort((x, y) => x - y);
  const mean = Math.round(gasUsed.reduce((s, x) => s + x, 0) / gasUsed.length);
  console.log(`verify gas over ${gasUsed.length} signatures: min ${gasUsed[0]}  mean ${mean}  max ${gasUsed.at(-1)}`);
  assert.ok(gasUsed.at(-1) < 400_000);
});
