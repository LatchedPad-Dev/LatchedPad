#!/usr/bin/env bash
# After the mainnet v6 deploy (ops/RUNBOOK-V5-V6.md 3.3): reads the deployment record on ops-host, checks it against the
# chain, and writes V6PAD, PQVAULT2_LIVE and HUB2_LIVE into app/js/config.js here. The site then sends vaults-only launches and
# new LATCH pairs to v6, and the launch and coin pages check vault v2 addresses against the factory. Checks:
#   - code at the pad, ext, token implementation, zap, drop, vault v2 factory, implementation and verifier;
#   - the pad names the same ext, zap, drop and token implementation; the zap and the drop name the pad;
#   - the drop names the vault v2 factory, and the factory names the implementation;
#   - the implementation uses the recorded verifier, and the verifier's code equals the build's (../pq/build);
#   - the factory and implementation code hashes, which go into PQVAULT2_LIVE for the signer v2 to compare;
#   - Hub v2, Locks v2 and Alliances v2 (the record's hubV2): code at each, Locks and Alliances name the Hub, the Hub
#     names them and the v6 pad, and the vault v2 implementation uses all three.
# Edits one file; sends nothing to any chain.
# Run from the repo folder in Git Bash:   bash ops/apply-v6.sh
# Rehearsal on the fork, into a copy:
#   REC=/srv/v6/evm/deployments/31337-v6.json EVM=/srv/v6/evm RPC=http://127.0.0.1:18561 CHAIN=31337 OUT=/tmp/config.js bash ops/apply-v6.sh
set -euo pipefail
cd "$(dirname "$0")/.."
REC=${REC:-/srv/latch-v6/evm/deployments/99901-v6.json}
EVM=${EVM:-/srv/latch-v6/evm}
RPC=${RPC:-https://rpc.elysium.kinetiq.xyz}
CHAIN=${CHAIN:-99901}
OUT=${OUT:-app/js/config.js}
[ "$OUT" = app/js/config.js ] && [ "$CHAIN" != 99901 ] && { echo "apply-v6: only chain 99901 goes into app/js/config.js; set OUT for a rehearsal" >&2; exit 1; }
grep -q '^export const V6PAD = ' "$OUT" || { echo "apply-v6: no V6PAD line in $OUT" >&2; exit 1; }
grep -q '^const PQVAULT2_LIVE = ' "$OUT" || { echo "apply-v6: no PQVAULT2_LIVE line in $OUT" >&2; exit 1; }
grep -q '^const HUB2_LIVE = ' "$OUT" || { echo "apply-v6: no HUB2_LIVE line in $OUT" >&2; exit 1; }

lines=$(ssh ops-host "cd '$EVM' && REC='$REC' RPC='$RPC' CHAIN='$CHAIN' node --input-type=module -" <<'JS'
import fs from "node:fs";
import { createPublicClient, http, parseAbi, getAddress, keccak256 } from "viem";
const die = (m) => { console.error("apply-v6: " + m); process.exit(1); };
const r = JSON.parse(fs.readFileSync(process.env.REC, "utf8"));
if (String(r.chainId) !== process.env.CHAIN) die(`the record is for chain ${r.chainId}, not ${process.env.CHAIN}`);
const pub = createPublicClient({ transport: http(process.env.RPC) });
if ((await pub.getChainId()) !== Number(process.env.CHAIN)) die("the RPC is on another chain");
const A = { pad: r.pad, ext: r.ext, impl: r.tokenImplementation, zap: r.zap, drop: r.drop, factory: r.vaultFactoryV2, vimpl: r.vaultImplementationV2, verifier: r.hssVerifier };
const code = {};
for (const [k, a] of Object.entries(A)) {
  if (!a) die(`the record has no ${k}`);
  code[k] = await pub.getCode({ address: a });
  if (!code[k] || code[k] === "0x") die(`no code at ${k} ${a}`);
}
const same = (x, y) => getAddress(x) === getAddress(y);
const rd = (address, sig, fn) => pub.readContract({ address, abi: parseAbi([sig]), functionName: fn });
for (const [fn, want] of [["ext", A.ext], ["zap", A.zap], ["drop", A.drop], ["tokenImplementation", A.impl]]) {
  const got = await rd(A.pad, `function ${fn}() view returns (address)`, fn);
  if (!same(got, want)) die(`pad.${fn}() is ${got}; the record says ${want}`);
}
if (!same(await rd(A.zap, "function pad() view returns (address)", "pad"), A.pad)) die("the zap names another pad");
if (!same(await rd(A.drop, "function pad() view returns (address)", "pad"), A.pad)) die("the drop names another pad");
if (!same(await rd(A.drop, "function vaultFactory() view returns (address)", "vaultFactory"), A.factory)) die("the drop names another vault factory");
if (!same(await rd(A.factory, "function implementation() view returns (address)", "implementation"), A.vimpl)) die("the vault v2 factory names another implementation");
// review 24b N-6: the implementation must use this verifier, and the verifier's code must be the build's (it has no
// constructor and no immutables, so running its creation code gives exactly the code that should be on chain)
if (!same(await rd(A.vimpl, "function VERIFIER() view returns (address)", "VERIFIER"), A.verifier)) die("the vault v2 implementation uses another verifier");
const art = "../pq/build/LatchHSSVerifier.json";
if (!fs.existsSync(art)) die(`no ${art} beside the record to compare the verifier's code with`);
const { data: built } = await pub.call({ data: JSON.parse(fs.readFileSync(art, "utf8")).bytecode });
if (!built || keccak256(built) !== keccak256(code.verifier)) die("the verifier's code on chain differs from the build");
const H2 = r.hubV2 || die("the record has no hubV2");
for (const k of ["hub", "locks", "alliances"]) { const c = await pub.getCode({ address: H2[k] }); if (!c || c === "0x") die(`no code at Hub v2 ${k} ${H2[k]}`); }
for (const [a, fn, want] of [[H2.hub, "locks", H2.locks], [H2.hub, "alliances", H2.alliances], [H2.hub, "padV6", A.pad], [H2.locks, "hub", H2.hub], [H2.alliances, "hub", H2.hub],
  [A.vimpl, "HUB", H2.hub], [A.vimpl, "LOCKS", H2.locks], [A.vimpl, "ALLIANCES", H2.alliances]])
  if (!same(await rd(a, `function ${fn}() view returns (address)`, fn), want)) die(`${a}.${fn}() is not ${want}`);
// review 27 N-2: Hub v2's other settings, against the vault v2 implementation and the first Hub, and the pad's exempt list
for (const [fn, vfn] of [["whype", "WHYPE"], ["v3Factory", "V3_FACTORY"], ["padV4", "PAD_V4"], ["padV5", "PAD_V5"]]) {
  const want = await rd(A.vimpl, `function ${vfn}() view returns (address)`, vfn);
  if (!same(await rd(H2.hub, `function ${fn}() view returns (address)`, fn), want)) die(`Hub v2 ${fn}() is not the vault v2 implementation's ${vfn} ${want}`);
}
const hub1Rec = process.env.REC.replace(/-v6\.json$/, "-hub.json");
if (!fs.existsSync(hub1Rec)) die(`no ${hub1Rec} beside the record to check Hub v2's PoolManager and hook against the first Hub`);
const hub1 = JSON.parse(fs.readFileSync(hub1Rec, "utf8")).hub || die(`${hub1Rec} has no hub`);
for (const fn of ["manager", "trustedHook"])
  if (!same(await rd(H2.hub, `function ${fn}() view returns (address)`, fn), await rd(hub1, `function ${fn}() view returns (address)`, fn))) die(`Hub v2 ${fn}() differs from the first Hub's`);
const ex = (await pub.readContract({ address: A.pad, abi: parseAbi(["function exemptList() view returns (address[])"]), functionName: "exemptList" })).map(getAddress).sort();
const wantEx = [H2.hub, H2.locks, H2.alliances, A.drop].map(getAddress).sort();
if (ex.join() !== wantEx.join()) die(`the pad exempts ${ex.join(", ")}, not Hub v2, Locks v2, Alliances v2 and the drop`);
const block = r.padBlock ?? r.deployedAtBlock;
if (!block || !r.deployedAtBlock) die("the record has no block");
const q = (a) => `"${getAddress(a)}"`;
console.log(`export const V6PAD = { pad: ${q(A.pad)}, ext: ${q(A.ext)}, impl: ${q(A.impl)}, zap: ${q(A.zap)}, drop: ${q(A.drop)}, block: ${block}n }; // from deployments/${r.chainId}-v6.json; pad, ext, zap, drop and implementation checked on chain`);
console.log(`const PQVAULT2_LIVE = { factory: ${q(A.factory)}, implementation: ${q(A.vimpl)}, verifier: ${q(A.verifier)}, factoryHash: "${keccak256(code.factory)}", implHash: "${keccak256(code.vimpl)}", block: ${r.deployedAtBlock}n }; // from deployments/${r.chainId}-v6.json; checked on chain`);
console.log(`const HUB2_LIVE = { hub: ${q(H2.hub)}, locks: ${q(H2.locks)}, alliances: ${q(H2.alliances)}, block: ${r.deployedAtBlock}n }; // from deployments/${r.chainId}-v6.json; checked on chain`);
JS
)
v6=$(printf '%s\n' "$lines" | grep '^export const V6PAD = {' || true)
v2=$(printf '%s\n' "$lines" | grep '^const PQVAULT2_LIVE = {' || true)
h2=$(printf '%s\n' "$lines" | grep '^const HUB2_LIVE = {' || true)
[ -n "$v6" ] && [ -n "$v2" ] && [ -n "$h2" ] || { echo "apply-v6: the lines did not come back" >&2; exit 1; }

L6="$v6" L2="$v2" LH="$h2" awk '/^export const V6PAD = /{ print ENVIRON["L6"]; next } /^const PQVAULT2_LIVE = /{ print ENVIRON["L2"]; next } /^const HUB2_LIVE = /{ print ENVIRON["LH"]; next } { print }' "$OUT" > "$OUT.tmp" && mv "$OUT.tmp" "$OUT"
echo "written to $OUT:"
grep -E '^(export const V6PAD|const PQVAULT2_LIVE|const HUB2_LIVE) = ' "$OUT"
