// Shared safety for the runner and the keeper:
//   - signer(): loads the gas-only keeper key, and refuses the deploy key (it is treasury on the pads and the
//     buyback's distributor, so it stays offline)
//   - send(): signs locally, writes the transaction to the tx log BEFORE broadcasting it, then broadcasts. The
//     deploy-key watcher (ops/watch-deployer.mjs) alerts on any deploy-key transaction missing from this log.
//   - agree(): reads the same thing from every RPC in RPCS at one block and refuses when they differ
//   - priceGuard(): refuses a swap when the pool price is far from a reference
import fs from "node:fs";
import { createPublicClient, http, keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export const DEPLOYER = (process.env.DEPLOYER || "0xA37a48C9e395760ffA1d142576d927A4949Acf1f").toLowerCase();
export const TXLOG = process.env.TXLOG || new URL("../runner-txlog.jsonl", import.meta.url).pathname;

/** The keeper key from KEEPER_KEY_FILE (default keys/keeper.key). Refuses the deploy key. */
export function signer() {
  const file = process.env.KEEPER_KEY_FILE || new URL("../keys/keeper.key", import.meta.url).pathname;
  if (!fs.existsSync(file)) throw new Error(`no keeper key at ${file}: make one with scripts/keeper-key.mjs and fund it with a little HYPE for gas`);
  const account = privateKeyToAccount(fs.readFileSync(file, "utf8").trim());
  if (account.address.toLowerCase() === DEPLOYER) throw new Error("refusing to run on the deploy key: it holds treasury and distributor roles, so it stays offline. Use the keeper key.");
  return account;
}

/** The deploy key, only when TREASURY_KEY_FILE is set (for the buyback's holder share and forwarding swept HYPE).
 *  The key is stored encrypted and unlocked into memory-backed storage (ops/deploy-key-lock.sh); while it is locked
 *  the file is not there, and the treasury duties wait instead of stopping the runner. */
export function treasuryLocked() {
  const file = process.env.TREASURY_KEY_FILE;
  return Boolean(file) && !fs.existsSync(file);
}
export function treasurySigner() {
  const file = process.env.TREASURY_KEY_FILE;
  if (!file || treasuryLocked()) return null;
  const account = privateKeyToAccount(fs.readFileSync(file, "utf8").trim());
  if (account.address.toLowerCase() !== DEPLOYER) throw new Error(`TREASURY_KEY_FILE is ${account.address}, not the treasury ${DEPLOYER}`);
  return account;
}

/** Sign, log, then broadcast. Returns the hash. */
export async function send(wallet, pub, account, req, purpose) {
  const prepared = await wallet.prepareTransactionRequest({ account, chain: wallet.chain, ...req });
  const raw = await account.signTransaction(prepared);
  const hash = keccak256(raw);
  fs.appendFileSync(TXLOG, JSON.stringify({ t: new Date().toISOString(), from: account.address, to: prepared.to, nonce: prepared.nonce, hash, purpose }) + "\n");
  await pub.sendRawTransaction({ serializedTransaction: raw });
  return hash;
}

// Independent RPCs for cross-checks: RPCS="https://a,https://b". Elysium has one public RPC today, so with a single
// entry agree() reads once and says so; with two or more it refuses on any difference.
const RPCS = (process.env.RPCS || process.env.RPC || "https://rpc.elysium.kinetiq.xyz").split(",").map((s) => s.trim()).filter(Boolean);
const clients = RPCS.map((u) => createPublicClient({ transport: http(u, { retryCount: 3, retryDelay: 1000 }) }));
let warned = false;
const same = (a, b) => JSON.stringify(a, (_, v) => (typeof v === "bigint" ? v.toString() : v)) === JSON.stringify(b, (_, v) => (typeof v === "bigint" ? v.toString() : v));
/** read(client, blockNumber) on every RPC at a block all of them have; the result if they all agree, else throws. */
export async function agree(what, read) {
  if (clients.length < 2 && !warned) { warned = true; console.log(new Date().toISOString(), `cross-check: only one RPC configured (${RPCS[0]}); set RPCS to two or more to compare them`); }
  const heads = await Promise.all(clients.map((c) => c.getBlockNumber()));
  const block = heads.reduce((m, h) => (h < m ? h : m)) - 2n;
  if (clients.length > 1) {
    const hashes = await Promise.all(clients.map((c) => c.getBlock({ blockNumber: block }).then((b) => b.hash)));
    if (hashes.some((h) => h !== hashes[0])) throw new Error(`${what}: the RPCs disagree on block ${block}; not acting`);
  }
  const out = await Promise.all(clients.map((c) => read(c, block)));
  if (out.some((o) => !same(o, out[0]))) throw new Error(`${what}: the RPCs return different values at block ${block}; not acting`);
  return out[0];
}

// Uniswap v3 slot0 and Uniswap v4 (PoolManager getSlot0 via extsload) price reads, as token1 per token0 in raw units
export const MAX_MOVE_BPS = BigInt(process.env.MAX_MOVE_BPS || 500); // 5%
const SLOT0_V3 = [{ type: "function", name: "slot0", stateMutability: "view", inputs: [], outputs: [{ type: "uint160", name: "sqrtPriceX96" }, { type: "int24" }, { type: "uint16" }, { type: "uint16" }, { type: "uint16" }, { type: "uint8" }, { type: "bool" }] }];
export const v3SqrtPrice = async (client, pool, blockNumber) => (await client.readContract({ address: pool, abi: SLOT0_V3, functionName: "slot0", blockNumber }))[0];
/** Throws when sqrtPrice is more than MAX_MOVE_BPS away from the reference sqrtPrice (both sqrtPriceX96). */
export function priceGuard(what, sqrtNow, sqrtRef) {
  if (!sqrtRef || !sqrtNow) throw new Error(`${what}: no price to check against; not acting`);
  const pNow = sqrtNow * sqrtNow, pRef = sqrtRef * sqrtRef;
  const diff = pNow > pRef ? pNow - pRef : pRef - pNow;
  if (diff * 10_000n > pRef * MAX_MOVE_BPS) throw new Error(`${what}: the pool price is ${(Number((diff * 10_000n) / pRef) / 100).toFixed(2)}% from where it should be (limit ${Number(MAX_MOVE_BPS) / 100}%); not acting`);
}
