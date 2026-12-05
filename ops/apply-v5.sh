#!/usr/bin/env bash
# After the mainnet v5 deploy (ops/DEPLOY-PQ.md step 5): reads the deployment record on ops-host, checks it against the
# chain (code at every address; the pad names the same ext, zap, drop and token implementation), and writes V5PAD into
# app/js/config.js here. The site then sends new launches to v5. Edits one file; sends nothing to any chain.
# Run from the repo folder in Git Bash:   bash ops/apply-v5.sh
# Rehearsal on the fork, into a copy:
#   REC=/srv/latch-v5/deployments/31337-v5.json RPC=http://127.0.0.1:18559 CHAIN=31337 OUT=/tmp/config.js bash ops/apply-v5.sh
set -euo pipefail
cd "$(dirname "$0")/.."
REC=${REC:-/srv/latch-v5/deployments/99901-v5.json}
RPC=${RPC:-https://rpc.elysium.kinetiq.xyz}
CHAIN=${CHAIN:-99901}
OUT=${OUT:-app/js/config.js}
[ "$OUT" = app/js/config.js ] && [ "$CHAIN" != 99901 ] && { echo "apply-v5: only chain 99901 goes into app/js/config.js; set OUT for a rehearsal" >&2; exit 1; }
grep -q '^export const V5PAD = ' "$OUT" || { echo "apply-v5: no V5PAD line in $OUT" >&2; exit 1; }

line=$(ssh ops-host "cd /srv/latch-v5 && REC='$REC' RPC='$RPC' CHAIN='$CHAIN' node --input-type=module -" <<'JS'
import fs from "node:fs";
import { createPublicClient, http, parseAbi, getAddress } from "viem";
const die = (m) => { console.error("apply-v5: " + m); process.exit(1); };
const r = JSON.parse(fs.readFileSync(process.env.REC, "utf8"));
if (String(r.chainId) !== process.env.CHAIN) die(`the record is for chain ${r.chainId}, not ${process.env.CHAIN}`);
const pub = createPublicClient({ transport: http(process.env.RPC) });
if ((await pub.getChainId()) !== Number(process.env.CHAIN)) die("the RPC is on another chain");
const A = { pad: r.pad, ext: r.ext, impl: r.tokenImplementation, zap: r.zap, drop: r.drop, buyback: r.buybackV2 };
for (const [k, a] of Object.entries(A)) {
  if (!a) die(`the record has no ${k}`);
  const code = await pub.getCode({ address: a });
  if (!code || code === "0x") die(`no code at ${k} ${a}`);
}
const abi = parseAbi(["function ext() view returns (address)", "function zap() view returns (address)", "function drop() view returns (address)", "function tokenImplementation() view returns (address)"]);
for (const [fn, want] of [["ext", A.ext], ["zap", A.zap], ["drop", A.drop], ["tokenImplementation", A.impl]]) {
  const got = await pub.readContract({ address: A.pad, abi, functionName: fn });
  if (getAddress(got) !== getAddress(want)) die(`pad.${fn}() is ${got}; the record says ${want}`);
}
const block = r.padBlock ?? r.deployedAtBlock;
if (!block) die("the record has no block");
const q = (a) => `"${getAddress(a)}"`;
console.log(`export const V5PAD = { pad: ${q(A.pad)}, ext: ${q(A.ext)}, impl: ${q(A.impl)}, zap: ${q(A.zap)}, drop: ${q(A.drop)}, buyback: ${q(A.buyback)}, block: ${block}n }; // from deployments/${r.chainId}-v5.json; pad, ext, zap, drop and implementation checked on chain`);
JS
)
case "$line" in "export const V5PAD = {"*) ;; *) echo "apply-v5: no V5PAD line came back" >&2; exit 1 ;; esac

LINE="$line" awk '/^export const V5PAD = /{ print ENVIRON["LINE"]; next } { print }' "$OUT" > "$OUT.tmp" && mv "$OUT.tmp" "$OUT"
echo "written to $OUT:"
grep '^export const V5PAD = ' "$OUT"
