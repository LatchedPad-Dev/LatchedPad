// Gate test: a tampered holder-drop list never gets past checkDrop, so the launch page never opens the wallet.
//   node tools/test-drop-verify.mjs <root> [--api URL]   (uses a real list, then tampers with copies of it)
import { createPublicClient, http } from "viem";
import { checkDrop } from "../app/js/dropcheck.js";
import { tree } from "../app/js/merkle.js";
const root = process.argv[2], api = process.argv.includes("--api") ? process.argv[process.argv.indexOf("--api") + 1] : "https://latchedpad.com/api";
const rpc = "https://rpc.elysium.kinetiq.xyz";
const client = createPublicClient({ chain: { id: 99901, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [rpc] } }, contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } } }, transport: http(rpc, { retryCount: 4 }) });
const LOCKS = "0x55322952f89652732DcE7E11cb6146e36Fcb376c";
const real = await (await fetch(`${api}/drop/${root}`)).json();
const copy = () => JSON.parse(JSON.stringify(real));
const reroot = (j) => { j.root = tree(j.list.map(([w, a]) => [w, BigInt(a)])).root; return j; }; // an attacker who controls the server can re-root
const cases = {
  "honest list": [copy(), true],
  "one amount raised": [(() => { const j = copy(); j.list[1][1] = (BigInt(j.list[1][1]) + 10n ** 18n).toString(); return j; })(), false],
  "two wallets swapped (order)": [(() => { const j = copy(); [j.list[0], j.list[1]] = [j.list[1], j.list[0]]; return j; })(), false],
  "extra wallet added": [(() => { const j = copy(); j.list.push(["0x000000000000000000000000000000000000bEEF", "1"]); j.count++; return j; })(), false],
  "root swapped": [(() => { const j = copy(); j.root = "0x" + "ab".repeat(32); return j; })(), false],
  "share moved between wallets, re-rooted": [(() => { const j = copy(); const d = BigInt(j.list[1][1]) / 10n; j.list[1][1] = (BigInt(j.list[1][1]) - d).toString(); j.list[0][1] = (BigInt(j.list[0][1]) + d).toString(); return reroot(j); })(), false],
  "wallet replaced by attacker, re-rooted": [(() => { const j = copy(); j.list[0][0] = "0x00000000000000000000000000000000DeaDBeef"; return reroot(j); })(), false],
  // the launcher kind: a v5 list counts Latch vaults as wallets, a v4 list never does; a list with no pad is a v4 list
  "honest list, checked for its own launcher": [copy(), true, real.pad || "v4"],
  "list marked v5, used for a v4 launch": [(() => { const j = copy(); j.pad = "v5"; return j; })(), false, "v4"],
  "list with no pad (v4), used for a v5 launch": [(() => { const j = copy(); delete j.pad; return j; })(), false, "v5"],
};
let pass = 0, n = 0;
for (const [name, [j, ok, pad]] of Object.entries(cases)) {
  n++;
  const fetchFn = async () => ({ ok: true, json: async () => j });
  let got, why = "";
  try { await checkDrop({ api, root: j.root, amount: real.amount, holdersOf: real.holdersOf, snapshotBlock: real.snapshotBlock, client, locks: LOCKS, pad, fetchFn }); got = true; }
  catch (e) { got = false; why = e.message; }
  const good = got === ok; if (good) pass++;
  console.log(`${good ? "ok  " : "FAIL"} ${name}: ${got ? "accepted, wallet would open" : `refused (${why})`}`);
}
console.log(`${pass}/${n} as expected`); process.exit(pass === n ? 0 : 1);
