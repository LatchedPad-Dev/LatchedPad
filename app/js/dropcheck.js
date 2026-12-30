// Checks a holder-drop list before the launch is signed. LatchScan takes the snapshot and publishes the list at
// /drop/<root>; this re-reads it and rebuilds it from the chain, so a wrong list never reaches the wallet prompt.
// Every check runs here in the browser (or in tools/recompute-drop.mjs) against the public RPC, apart from LatchScan.
import { getAddress, isAddress, parseAbi } from "viem";
import { tree } from "./merkle.js";
import { verifyScanDoc } from "./scansig.js";

const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const LOCKS = [
  { name: "nextId", type: "function", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { name: "ownerOf", type: "function", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "address" }] },
  { name: "lockInfo", type: "function", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "tuple", components: [
    { name: "token", type: "address" }, { name: "start", type: "uint64" }, { name: "end", type: "uint64" }, { name: "expired", type: "bool" },
    { name: "amount", type: "uint128" }, { name: "weight", type: "uint128" }, { name: "rewardDebt", type: "uint256" }, { name: "owed", type: "uint256" },
    { name: "floorDebt", type: "uint256" }, { name: "lendShares", type: "uint256" }, { name: "floorPriceAtBorrow", type: "uint256" }, { name: "valueAtBorrow", type: "uint256" } ] }] },
];

class DropMismatch extends Error {}
const fail = (why) => { throw new DropMismatch(why); };

async function calls(client, contracts, blockNumber, allowFailure = false) {
  const out = [];
  for (let i = 0; i < contracts.length; i += 150) out.push(...(await client.multicall({ contracts: contracts.slice(i, i + 150), blockNumber, allowFailure })));
  return out;
}

/** Checks the list's own shape: root, sum, order. No chain reads. Returns the list as [[address, bigint], …]. */
export function checkShape(j, { root, amount, holdersOf, snapshotBlock, pad }) {
  if (!j || !Array.isArray(j.list)) fail("the list is missing");
  // v5 lists count Latch vaults as wallets, v4 lists never do; lists made before v5 carry no pad and are v4
  if (pad && (j.pad || "v4") !== pad) fail("the list was made for a different launcher");
  if (String(j.root).toLowerCase() !== root.toLowerCase()) fail("the list is for a different root");
  if (String(j.holdersOf).toLowerCase() !== holdersOf.toLowerCase()) fail("the list is for a different coin");
  if (BigInt(j.snapshotBlock) !== BigInt(snapshotBlock)) fail("the list is from a different block");
  if (BigInt(j.amount) !== BigInt(amount)) fail("the list is for a different amount");
  if (Number(j.count) !== j.list.length || !j.list.length) fail("the list's count is wrong");
  const seen = new Set();
  const list = j.list.map((e) => {
    if (!Array.isArray(e) || e.length !== 2 || !isAddress(e[0], { strict: true }) || e[0] !== getAddress(e[0]) || !/^[1-9]\d*$/.test(e[1])) fail("the list has a malformed entry");
    if (seen.has(e[0])) fail("the list names a wallet twice");
    seen.add(e[0]);
    return [e[0], BigInt(e[1])];
  });
  // LatchScan's order: largest amount first, then by address
  for (let i = 1; i < list.length; i++) {
    const [x, y] = [list[i - 1], list[i]];
    if (x[1] < y[1] || (x[1] === y[1] && !(x[0] < y[0]))) fail("the list is out of order");
  }
  // each share is rounded down, so the total falls short of the amount by less than one unit per wallet
  const sum = list.reduce((s, [, a]) => s + a, 0n), want = BigInt(amount);
  if (sum > want || want - sum >= BigInt(list.length)) fail("the amounts don't add up to the drop");
  if (tree(list).root.toLowerCase() !== root.toLowerCase()) fail("the list doesn't hash to its root");
  return list;
}

/** Rebuilds every share from the chain at the snapshot block: wallet balance plus LATCH it holds in Latch locks. */
export async function checkChain(list, { amount, holdersOf, snapshotBlock, client, locks }) {
  const block = BigInt(snapshotBlock), held = new Map(list.map(([w]) => [w.toLowerCase(), 0n]));
  const bals = await calls(client, list.map(([w]) => ({ address: holdersOf, abi: ERC20, functionName: "balanceOf", args: [w] })), block);
  list.forEach(([w], i) => held.set(w.toLowerCase(), BigInt(bals[i])));
  if (locks) {
    const next = Number(await client.readContract({ address: locks, abi: LOCKS, functionName: "nextId", blockNumber: block }));
    const ids = Array.from({ length: Math.max(0, next - 1) }, (_, i) => BigInt(i + 1));
    const info = await calls(client, ids.flatMap((id) => [{ address: locks, abi: LOCKS, functionName: "lockInfo", args: [id] }, { address: locks, abi: LOCKS, functionName: "ownerOf", args: [id] }]), block, true);
    ids.forEach((_, i) => {
      const [li, ow] = [info[2 * i], info[2 * i + 1]];
      if (li.status !== "success" || ow.status !== "success" || li.result.token.toLowerCase() !== holdersOf.toLowerCase()) return;
      const o = ow.result.toLowerCase();
      if (held.has(o)) held.set(o, held.get(o) + BigInt(li.result.amount));
    });
  }
  const total = [...held.values()].reduce((s, b) => s + b, 0n);
  if (!total) fail("no listed wallet held any LATCH at the snapshot");
  for (const [w, a] of list) {
    const b = held.get(w.toLowerCase());
    if ((BigInt(amount) * b) / total !== a) fail(`${w.slice(0, 8)}…'s share doesn't match its LATCH at the snapshot`);
  }
  return { wallets: list.length, total };
}

/** Fetches /drop/<root> and runs both checks. Throws DropMismatch with the reason on any difference. */
export async function checkDrop({ api, root, amount, holdersOf, snapshotBlock, client, locks, pad, fetchFn = fetch }) {
  const r = await fetchFn(`${api}/drop/${root}`).catch(() => null);
  if (!r?.ok) fail("the list couldn't be fetched");
  const j = await r.json().catch(() => null);
  const list = checkShape(j, { root, amount, holdersOf, snapshotBlock, pad });
  // the chain check is what protects the launch; LatchScan's signature (once its keys are published) records who made the list
  return { ...(await checkChain(list, { amount, holdersOf, snapshotBlock, client, locks })), scanSigned: verifyScanDoc(j) };
}
export { DropMismatch };
