// Re-checks a Latch holder-drop list on your own machine: its sum, order and Merkle root, and every share rebuilt
// from LATCH balances and Latch locks at the snapshot block, read from an Elysium RPC of your choice.
//   node tools/recompute-drop.mjs <root> [--api https://latchedpad.com/api] [--rpc https://rpc.elysium.kinetiq.xyz]
// Needs viem (npm i viem). Exits 0 when the list checks out, 1 when it doesn't.
import { createPublicClient, http } from "viem";
import { checkShape, checkChain } from "../app/js/dropcheck.js";

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const root = process.argv[2];
const api = arg("--api", "https://latchedpad.com/api"), rpc = arg("--rpc", "https://rpc.elysium.kinetiq.xyz");
const LOCKS = arg("--locks", "0x55322952f89652732DcE7E11cb6146e36Fcb376c");
if (!/^0x[0-9a-fA-F]{64}$/.test(root || "")) { console.error("usage: node tools/recompute-drop.mjs <root> [--api URL] [--rpc URL]"); process.exit(2); }
const client = createPublicClient({ chain: { id: 99901, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [rpc] } }, contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } } }, transport: http(rpc, { retryCount: 4 }) });
try {
  const j = await (await fetch(`${api}/drop/${root}`)).json();
  console.log(`list: ${j.count} wallets, ${j.amount} units of the coin, LATCH holders at block ${j.snapshotBlock}`);
  const list = checkShape(j, { root, amount: j.amount, holdersOf: j.holdersOf, snapshotBlock: j.snapshotBlock });
  console.log("shape: sum, order and root check out");
  const r = await checkChain(list, { amount: j.amount, holdersOf: j.holdersOf, snapshotBlock: j.snapshotBlock, client, locks: LOCKS });
  console.log(`chain: all ${r.wallets} shares match LATCH held at the snapshot (${rpc})`);
  console.log("PASS");
} catch (e) { console.log("FAIL:", e.message); process.exit(1); }
