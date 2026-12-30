// The robberies on rob.html, run against the contracts live on Elysium through eth_simulateV1 (nothing is sent).
//   node --test test/rob.live.mjs
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { formatEther } from "viem";
import { Robbery, makeKey, HELD, LIMIT } from "../../app/js/rob.js";

const RPC = process.env.RPC || "https://rpc.elysium.kinetiq.xyz";
const ADDR = { factory: "0x37167ebc315D13e760cc2B51B22dde76a7781ac5", implementation: "0xcdc70BE7961255AD357700547aE3FF854c3De089", pad: "0x4854E3372aD21ABc0F8D7EEB7B674f42F8B4BaaF", whype: "0xbA876237B0F021A6c6D852d6c26E107997cC5E81" };
const rpc = async (method, params) => { // asks again when the RPC is busy, as the page does
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  for (let i = 0; ; i++) {
    const j = await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body })).json();
    if (!j.error) return j.result;
    if (i >= 4 || !/rate limit/i.test(j.error.message)) throw new Error(`${method}: ${j.error.message}`);
    await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
  }
};
let keys;
const fresh = async () => { const g = new Robbery(rpc, ADDR, 99901, keys); const r = await g.setup(); assert.equal(r.vault, HELD); assert.equal(r.stolen, 0n); return g; };
const refused = (r, name) => { assert.equal(r.main.ok, false); assert.equal(r.main.error, name); };
before(() => { const t = Date.now(); keys = { cold: makeKey(crypto.getRandomValues(new Uint8Array(32)), "cold"), hot: makeKey(crypto.getRandomValues(new Uint8Array(32)), "hot") }; console.log("two keys", Date.now() - t, "ms"); });

test("the trading key: refused, except one day's limit into the thief's own coin", async () => {
  const g = await fresh();
  let r = await g.send(); refused(r, "BadKind"); assert.equal(r.vault, HELD);
  refused(await g.raise(), "BadKind");
  refused(await g.forge(), "BadSignature");
  r = await g.pump({ amount: LIMIT * 5n }); refused(r, "OverLimit"); assert.equal(r.vault, HELD);
  r = await g.pump(); assert.ok(r.main.ok, r.main.error); console.log("pump 1: vault", formatEther(r.vault), "stolen", formatEther(r.stolen), "gas", r.main.gas, r.steps.map((s) => s.error));
  assert.ok(r.vault >= HELD - LIMIT); assert.ok(r.stolen <= LIMIT);
  refused(await g.replay(), "LeafSpent");
  refused(await g.tamper(), "BadSignature");
  r = await g.pump(); refused(r, "OverLimit");
  r = await g.pump({ day: 1 }); assert.ok(r.main.ok, r.main.error); console.log("pump next day: vault", formatEther(r.vault), "stolen", formatEther(r.stolen));
  assert.ok(r.vault >= HELD - LIMIT * 2n);
});
test("the owner wallet's key as well: 72 hours, and a watcher's freeze stops it", async () => {
  const g = await fresh();
  refused(await g.rekey(), "BadKind");
  let r = await g.ask(); assert.ok(r.main.ok, r.main.error); assert.equal(r.vault, HELD);
  refused(await g.now(), "NotReady");
  r = await g.wait(true); refused(r, "IsFrozen"); assert.equal(r.vault, HELD);
});
test("the owner wallet's key as well, and nobody watching: everything goes after 72 hours", async () => {
  const g = await fresh();
  await g.ask();
  const r = await g.wait(false); assert.ok(r.main.ok, r.main.error); assert.equal(r.vault, 0n); assert.equal(r.stolen, HELD);
});
test("the 24 words: everything goes at once", async () => {
  const g = await fresh();
  const r = await g.exit(); assert.ok(r.main.ok, r.main.error); assert.equal(r.vault, 0n); assert.equal(r.stolen, HELD);
  console.log("requests in this game", g.calls, "size", JSON.stringify(r.request).length);
});
