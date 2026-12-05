// Holder-drop Merkle tree, the same as LatchScan builds and LatchDrop checks: leaf = keccak256(keccak256(abi.encode(
// wallet, amount))) (OpenZeppelin's double-hashed leaf), pairs hashed in sorted order, an odd node carried up as is.
// The list's order is part of the tree, so it is kept exactly as published.
import { keccak256, encodeAbiParameters, concat } from "viem";

export const leafOf = (wallet, amount) => keccak256(keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [wallet, BigInt(amount)])));
const pair = (a, b) => (BigInt(a) < BigInt(b) ? keccak256(concat([a, b])) : keccak256(concat([b, a])));

/** entries: [[wallet, amount], ...] → { root, proof(i) } */
export function tree(entries) {
  const layers = [entries.map(([w, a]) => leafOf(w, a))];
  if (!layers[0].length) return { root: null, proof: () => [] };
  while (layers.at(-1).length > 1) {
    const l = layers.at(-1), next = [];
    for (let i = 0; i < l.length; i += 2) next.push(i + 1 < l.length ? pair(l[i], l[i + 1]) : l[i]);
    layers.push(next);
  }
  const proof = (i) => { const p = []; for (const l of layers.slice(0, -1)) { const s = i ^ 1; if (s < l.length) p.push(l[s]); i >>= 1; } return p; };
  return { root: layers.at(-1)[0], proof };
}
