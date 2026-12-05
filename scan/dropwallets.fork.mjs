// Which holders a drop pays, checked on the private fork after both rehearsals:
//   PQ=/srv/latch-pq/deployments/31337-pq.json V5=/tmp/v5/deployments/31337-v5.json RPC=http://127.0.0.1:18559 node --test scan/dropwallets.fork.mjs
// A plain account always counts. A vault from the factory counts for a v5 drop and not for a v4 drop. A contract with
// the same clone code that the factory did not make, and any other contract, never count.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createPublicClient, createTestClient, http, defineChain } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { dropWallets } from "./dropwallets.mjs";

const RPC = process.env.RPC || "http://127.0.0.1:18559";
const chain = defineChain({ id: 31337, name: "fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 120_000 }) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const pq = JSON.parse(fs.readFileSync(process.env.PQ, "utf8")), v5 = JSON.parse(fs.readFileSync(process.env.V5, "utf8"));
const factory = pq.factory, vault = v5.treasury;

test("v5 drops count factory vaults as wallets; v4 drops never do", async () => {
  assert.equal(await pub.getChainId(), 31337);
  const eoa = privateKeyToAccount(generatePrivateKey()).address;
  const real = await pub.getCode({ address: vault });
  const fake = "0x" + "f1".repeat(20); // the same clone code at an address the factory never made
  await tc.setCode({ address: fake, bytecode: real });
  const other = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81"; // WHYPE, a plain contract
  const cands = [[eoa.toLowerCase(), 1n], [vault.toLowerCase(), 2n], [fake, 3n], [other.toLowerCase(), 4n]];
  const blockNumber = await pub.getBlockNumber();
  const codes = await Promise.all(cands.map(([w]) => pub.getCode({ address: w, blockNumber }).then((c) => c || "0x")));
  assert.equal(codes[1].length, 92, "the rehearsed treasury is a vault clone");
  const v4 = await dropWallets(cands, codes, { v5: false });
  assert.deepEqual(v4.wallets.map(([w]) => w), [eoa.toLowerCase()]);
  const d5 = await dropWallets(cands, codes, { v5: true, factory, client: pub, blockNumber });
  assert.deepEqual(d5.wallets.map(([w]) => w), [eoa.toLowerCase(), vault.toLowerCase()]);
  assert.deepEqual([...d5.vaults], [vault.toLowerCase()]);
  await assert.rejects(dropWallets(cands, codes, { v5: true }), /vault factory/);
});

test("a failed vault check fails the whole list; v5 lists take any 0xef01 designator, v4 lists only 0xef0100", async () => {
  const blockNumber = await pub.getBlockNumber(), code = await pub.getCode({ address: vault, blockNumber });
  const broken = { readContract: () => Promise.reject(new Error("rpc down")) };
  await assert.rejects(dropWallets([[vault.toLowerCase(), 1n]], [code], { v5: true, factory, client: broken, blockNumber }), /could not check whether .* is a vault: rpc down/);
  const d1 = "0x" + "d1".repeat(20), d2 = "0x" + "d2".repeat(20);
  const codes = ["0xef0100" + "11".repeat(20), "0xef0101" + "11".repeat(20)];
  assert.deepEqual((await dropWallets([[d1, 1n], [d2, 1n]], codes, { v5: false })).wallets.map(([w]) => w), [d1]);
  assert.deepEqual((await dropWallets([[d1, 1n], [d2, 1n]], codes, { v5: true, factory, client: pub, blockNumber })).wallets.map(([w]) => w), [d1, d2]);
});
