// Which LATCH holders a holder drop pays. Plain accounts and EIP-7702 wallets (code 0xef0100…) always count, and for
// a v5 drop any 0xef01 delegation designator (v5 coins accept them all); other
// contracts can't be trusted to pass coins on, so they are left out. For a v5 launch a post-quantum vault made by the
// vault factory also counts: v5 coins treat vault clones as wallets, so the vault can receive and move its share.
// v4 lists never include vaults (a v4 coin treats a vault as a venue).
import { parseAbi } from "viem";

const VAULT_ABI = parseAbi(["function isVault(address) view returns (bool)"]);
const CLONE = /^0x363d3d373d3d3d363d73[0-9a-f]{40}5af43d82803e903d91602b57fd5bf3$/i;
export const isPlain = (code, v5 = false) => !code || code === "0x" || code.toLowerCase().startsWith(v5 ? "0xef01" : "0xef0100");

/** cands: [[address, balance], …]; codes: bytecode per candidate at the snapshot block. Returns { wallets, vaults }.
 *  A failed isVault read throws: the whole list fails rather than leave a holder out and give their share to others. */
export async function dropWallets(cands, codes, { v5 = false, factory = null, client = null, blockNumber, pool = null } = {}) {
  const vaults = new Set();
  if (v5) {
    if (!factory || !client) throw new Error("v5 drops need the vault factory");
    const maybe = cands.filter((_, i) => CLONE.test(codes[i] || ""));
    const read = ([w]) => client.readContract({ address: factory, abi: VAULT_ABI, functionName: "isVault", args: [w], blockNumber })
      .catch((e) => { throw new Error(`could not check whether ${w} is a vault: ${e.shortMessage || e.message}`); });
    const is = pool ? await pool(maybe, 10, read) : await Promise.all(maybe.map(read));
    maybe.forEach(([w], i) => { if (is[i] === true) vaults.add(w.toLowerCase()); });
  }
  return { wallets: cands.filter(([w], i) => isPlain(codes[i], v5) || vaults.has(w.toLowerCase())), vaults };
}
