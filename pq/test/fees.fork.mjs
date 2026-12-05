// Plan III.2 test 6 on a copy of Elysium mainnet: the live LatchPadV4 pays creator fees into a deployed
// LatchPQVault for each quote type (WHYPE through the native path, LATCH, and Latch coins of the v1, pair and v3
// pads), and an EXIT moves them out under one LMS leaf. The vault's fees are set in the pad's creatorOwed
// (storage slot 6) and the pad is funded from contracts that hold each token.
// Run: node test/fees.fork.mjs
import fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseAbi, keccak256, encodeAbiParameters, toHex, parseEther, stringToHex, pad as padHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import * as L from "../js/lms.mjs";

// With RPC and FACTORY set it runs against that chain and factory instead (the rehearsal smoke test, scripts/rehearse-pq.sh).
const PORT = 18574, RPC = process.env.RPC || `http://127.0.0.1:${PORT}`, OWN = !process.env.RPC;
const chain = { id: 31337, name: "elysium-fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 120_000 }) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC, { timeout: 120_000 }) });
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Vault = A("LatchPQVault"), Factory = A("LatchPQVaultFactory"), Canary = A("LatchCanary");
const sha = (b) => new Uint8Array(createHash("sha256").update(b).digest());
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)", "function deposit() payable"]);
const PAD = "0x5b6eEDE9709c75aaD9472df0Be4c0D7252DC0513";
const LIVE = { locks: "0x55322952f89652732DcE7E11cb6146e36Fcb376c", lend: "0x41bf3438D408398bcAE9789F87fCC9df6e21B086", hub: "0x96ae84bF9f559260C11B6d00Fd1B85DC1c63C76b", alliances: "0x22C40949c24175D955f2c3d99f5dd164BC144464", whype: "0xbA876237B0F021A6c6D852d6c26E107997cC5E81" };
const QUOTES = [
  { name: "WHYPE (paid as native HYPE)", token: LIVE.whype, from: null },
  { name: "LATCH", token: "0x6940e31950470d61731a79bd0C9aA556b4Aa8EF4", from: "0x7DB4dd799Ee75764Ab19Cf6f7F3b360ad39740A0" },
  { name: "TEST (v1 coin)", token: "0x77429a6c5aD74D8E768F0012F7f96314d06C1036", from: "0x0724945DF9A2CD87Af14C1234d86be0061fa0ABe" },
  { name: "TEST2 (pair-pad coin)", token: "0x97BC3602E7cC5962f5C1887fcAF87630F2B264F7", from: "0xAE7dba60278f0163617E50B16b75f9C656bB76De" },
  { name: "$LATCHED (v3 coin)", token: "0x28999833e0fD10A6961a1143FF0eD8E84c788f52", from: LIVE.locks, div: 4n },
];
const me = privateKeyToAccount(generatePrivateKey()), to = privateKeyToAccount(generatePrivateKey()).address;
const w = createWalletClient({ account: me, chain, transport: http(RPC, { timeout: 120_000 }) });
const FEES = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
const wait = (hash) => pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
async function deploy(art, args) { return (await wait(await w.deployContract({ abi: art.abi, bytecode: art.bytecode, args, ...FEES, gas: 8_000_000n }))).contractAddress; }
async function as(addr, req) {
  await tc.impersonateAccount({ address: addr });
  await tc.setBalance({ address: addr, value: parseEther("10") });
  const ww = createWalletClient({ account: addr, chain, transport: http(RPC, { timeout: 120_000 }) });
  const r = await wait(await ww.writeContract({ ...req, ...FEES, gas: 3_000_000n }));
  await tc.stopImpersonatingAccount({ address: addr });
  return r;
}
const owedSlot = (who, quote) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [quote, keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [who, 6n]))]));

const node = OWN && spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", detached: true, env: { ...process.env, FORK_URL: "https://rpc.elysium.kinetiq.xyz" } });
const results = [];
try {
  for (let i = 0; i < 240; i++) { try { await pub.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  console.log("fork at block", await pub.getBlockNumber());
  await tc.setBalance({ address: me.address, value: parseEther("100") });
  const factory = process.env.FACTORY || await deploy(Factory, [await deploy(Canary, ["0xC5B547b0e21f7BcB77915Fef731c1EAbA11b7490"]), PAD, LIVE.locks, LIVE.lend, LIVE.hub, LIVE.alliances, LIVE.whype]);
  console.log("factory", factory, process.env.FACTORY ? "(given)" : "(deployed here)");
  const I = randomBytes(16), SEED = randomBytes(32), key = L.keygen(sha, I, SEED);
  const P = { lmsI: toHex(I), lmsRoot: toHex(key.k ?? key.root), owner: "0x0000000000000000000000000000000000000000", delay: 0, freezeHead: padHex("0x0"), startLocked: true, lockOnCanary: true };
  P.lmsRoot = toHex(key.root);
  const vault = await pub.readContract({ address: factory, abi: Factory.abi, functionName: "vaultAddress", args: [P] });
  // the seat earns before the vault exists (counterfactual payee), then anyone deploys it
  const owed = {};
  for (const q of QUOTES) {
    const amt = q.from ? (await pub.readContract({ address: q.token, abi: ERC20, functionName: "balanceOf", args: [q.from] })) / (q.div ?? 100n) : parseEther("1");
    owed[q.token] = amt;
    try {
      if (q.from) await as(q.from, { address: q.token, abi: ERC20, functionName: "transfer", args: [PAD, amt] });
      else await as(PAD, { address: q.token, abi: ERC20, functionName: "deposit", args: [], value: amt });
      await tc.setStorageAt({ address: PAD, index: owedSlot(vault, q.token), value: padHex(toHex(amt)) });
    } catch (e) { results.push([q.name, "could not fund the pad on the fork: " + e.shortMessage]); q.skip = true; }
  }
  await wait(await w.writeContract({ address: factory, abi: Factory.abi, functionName: "deploy", args: [P], ...FEES, gas: 1_000_000n }));
  for (const q of QUOTES) {
    if (q.skip) continue;
    const native = q.token === LIVE.whype;
    const before = native ? await pub.getBalance({ address: vault }) : await pub.readContract({ address: q.token, abi: ERC20, functionName: "balanceOf", args: [vault] });
    try {
      const r = await wait(await w.writeContract({ address: vault, abi: Vault.abi, functionName: "pullFees", args: [q.token], ...FEES, gas: 3_000_000n }));
      const after = native ? await pub.getBalance({ address: vault }) : await pub.readContract({ address: q.token, abi: ERC20, functionName: "balanceOf", args: [vault] });
      results.push([q.name, r.status === "success" ? `received ${after - before} of ${owed[q.token]} (gas ${r.gasUsed})` : "pullFees REVERTED"]);
      q.got = after - before;
    } catch (e) { results.push([q.name, "pullFees failed: " + (e.shortMessage || e.message).slice(0, 160)]); }
  }
  // each token and the HYPE leave by their own leaf, so a refusal shows which one
  let q = 0;
  const leave = async (label, action) => {
    const ph = keccak256(encodeAbiParameters([{ type: "tuple", components: [{ name: "kind", type: "uint8" }, { name: "payload", type: "bytes" }] }], [action]));
    const deadline = BigInt((await pub.getBlock()).timestamp) + 3600n;
    const m = await pub.readContract({ address: vault, abi: Vault.abi, functionName: "messageFor", args: [q, deadline, action.kind, ph] });
    const sig = toHex(L.sign(sha, key, SEED, q, Buffer.from(m.slice(2), "hex"), randomBytes(32)));
    try {
      const r = await wait(await w.writeContract({ address: vault, abi: Vault.abi, functionName: "executePQ", args: [action, deadline, q, sig], ...FEES, gas: 5_000_000n }));
      q++; results.push([label, r.status === "success" ? `left the vault, gas ${r.gasUsed}` : "REVERTED"]);
    } catch (e) { results.push([label, "REFUSED: " + ((e.cause && e.cause.signature) || "") + " " + (e.shortMessage || "").split(String.fromCharCode(10))[0].slice(0, 120)]); }
  };
  for (const qq of QUOTES.filter((x) => x.got)) {
    if (qq.token === LIVE.whype) await leave("exit " + qq.name, { kind: 0, payload: encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [to, qq.got]) });
    else await leave("exit " + qq.name, { kind: 1, payload: encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint256" }], [qq.token, to, qq.got]) });
  }
  // a rule coin the vault cannot send to a wallet: lock it in LatchLocks (a deposit to a Latch contract), then send
  // the lock NFT out; the new owner withdraws from LatchLocks when the lock ends
  const LOCKS_ABI = parseAbi(["function nextId() view returns (uint256)", "function ownerOf(uint256) view returns (address)", "function lockInfo(uint256) view returns ((address token,uint64 start,uint64 end,bool expired,uint128 amount,uint128 weight,uint256 rewardDebt,uint256 owed,uint256 lendShares,uint256 floorDebt,uint256 floorPriceAtBorrow,uint256 valueAtBorrow))"]);
  const latched = QUOTES.find((x) => x.name.startsWith("$LATCHED"));
  if (latched.got) {
    const id = await pub.readContract({ address: LIVE.locks, abi: LOCKS_ABI, functionName: "nextId" });
    await leave("LOCK $LATCHED for 7 days", { kind: 5, payload: encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "uint256" }], [latched.token, latched.got, 7n * 86400n]) });
    await leave("send the lock NFT out", { kind: 2, payload: encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "address" }], [LIVE.locks, id, to]) });
    try {
      const own = await pub.readContract({ address: LIVE.locks, abi: LOCKS_ABI, functionName: "ownerOf", args: [id] });
      results.push(["  lock " + id + " owner", own === to ? "the recipient" : own]);
    } catch (e) { results.push(["  lock owner", "unreadable: " + e.shortMessage]); }
  }
} finally {
  for (const [k, v] of results) console.log(k.padEnd(34), v);
  if (!results.length || results.some(([, v]) => /REVERTED|failed|could not/.test(String(v)))) process.exitCode = 1;
  if (node) try { process.kill(-node.pid); } catch {}
}
