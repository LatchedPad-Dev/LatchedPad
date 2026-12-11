#!/usr/bin/env bash
# After the mainnet v6 deploy and ops/apply-v6.sh (RUNBOOK-V5-V6.md 3.4, items 2 and 5): writes the vault v2 factory and
# implementation from the v6 record into the signer v2's DEPLOYED line, builds the signer v2 and the hot signer on
# ops-host (this PC has no Node), copies them back into pq/dist with the manifest, and sets SIGNER2 in app/js/config.js
# to the signer v2's SHA-256. The factory and implementation must equal PQVAULT2_LIVE (apply-v6 checked those on chain).
# Edits files only; sends nothing to any chain.
# Run from the repo folder in Git Bash:   bash ops/apply-signer-v2.sh
# On the fork, into a copy of the repo:   REC=/srv/v6/evm/deployments/31337-v6.json CHAIN=31337 bash ops/apply-signer-v2.sh
set -euo pipefail
cd "$(dirname "$0")/.."
REC=${REC:-/srv/latch-v6/evm/deployments/99901-v6.json}
CHAIN=${CHAIN:-99901}
CFG=app/js/config.js
grep -q '^export const SIGNER2 = ' $CFG || { echo "apply-signer-v2: no SIGNER2 line in $CFG" >&2; exit 1; }
grep -q '^const DEPLOYED = { 99901: ' pq/signer/signer-v2.js || { echo "apply-signer-v2: no DEPLOYED line in pq/signer/signer-v2.js" >&2; exit 1; }
if [ "$CHAIN" = 99901 ]; then
  live=$(grep '^const PQVAULT2_LIVE = {' $CFG || true)
  [ -n "$live" ] || { echo "apply-signer-v2: PQVAULT2_LIVE is not set; run ops/apply-v6.sh first" >&2; exit 1; }
fi

W=/tmp/latch-apply-v2
tar -czf - pq/signer pq/scripts pq/js pq/package.json pq/dist \
  | ssh ops-host "rm -rf $W && mkdir $W && tar --no-same-owner -xzf - -C $W && ln -s /srv/latch-pq/node_modules $W/pq/node_modules && cp '$REC' $W/rec.json"
ssh ops-host "cd $W/pq && CHAIN='$CHAIN' node --input-type=module -" <<'JS'
import fs from "node:fs";
import { getAddress } from "viem";
const die = (m) => { console.error("apply-signer-v2: " + m); process.exit(1); };
const r = JSON.parse(fs.readFileSync("../rec.json", "utf8"));
if (String(r.chainId) !== process.env.CHAIN) die(`the record is for chain ${r.chainId}, not ${process.env.CHAIN}`);
const factory = getAddress(r.vaultFactoryV2 || die("the record has no vaultFactoryV2"));
const implementation = getAddress(r.vaultImplementationV2 || die("the record has no vaultImplementationV2"));
const f = "signer/signer-v2.js", src = fs.readFileSync(f, "utf8");
const line = /^const DEPLOYED = \{ 99901: [^\n]*$/m;
if (!line.test(src)) die("no DEPLOYED line");
// the fork's chain id is not one the page offers; a rehearsal writes its addresses under 99901 in this copy only
const out = src.replace(line, `const DEPLOYED = { 99901: { factory: "${factory}", implementation: "${implementation}" }, 99801: null }; // vault v2 on Elysium mainnet, from deployments/${r.chainId}-v6.json (ops/apply-signer-v2.sh)`);
fs.writeFileSync(f, out);
const m = JSON.parse(fs.readFileSync("dist/manifest.json", "utf8"));
m.vaultsV2 = { ...(m.vaultsV2 || {}), [r.chainId]: { factory, implementation, verifier: r.hssVerifier, factoryBlock: r.deployedAtBlock } };
fs.writeFileSync("dist/manifest.json", JSON.stringify(m, null, 2) + "\n");
console.log(`signer v2 DEPLOYED: factory ${factory} · implementation ${implementation}`);
JS
ssh ops-host "cd $W/pq && node scripts/build-signer-v2.mjs"
ssh ops-host "cd $W && tar -czf - pq/signer/signer-v2.js pq/dist" | tar -xzf -
ssh ops-host "rm -rf $W"

# the factory and implementation in the page must be the ones apply-v6 checked on chain
if [ "$CHAIN" = 99901 ]; then
  for k in factory implementation; do
    a=$(printf '%s' "$live" | sed -n "s/.*$k: \"\(0x[0-9a-fA-F]\{40\}\)\".*/\1/p")
    grep -q "$k: \"$a\"" pq/signer/signer-v2.js || { echo "apply-signer-v2: the signer's $k is not PQVAULT2_LIVE's $a" >&2; exit 1; }
  done
fi
sha=$(sha256sum pq/dist/latch-vault-signer-v2.html | cut -c1-64)
grep -q "\"sha256\": \"$sha\"" pq/dist/manifest.json || { echo "apply-signer-v2: the manifest has another hash for the signer v2" >&2; exit 1; }
L="export const SIGNER2 = { file: \"latch-vault-signer-v2.html\", sha256: \"$sha\" }; // pq/dist/manifest.json, built by ops/apply-signer-v2.sh"
L="$L" awk '/^export const SIGNER2 = /{ print ENVIRON["L"]; next } { print }' $CFG > $CFG.tmp && mv $CFG.tmp $CFG
echo "applied here: pq/signer/signer-v2.js, pq/dist/latch-vault-signer-v2.html, pq/dist/latch-hot-signer.html, pq/dist/manifest.json, SIGNER2 in $CFG"
echo "signer v2 sha256 $sha"
echo "hot signer sha256 $(sha256sum pq/dist/latch-hot-signer.html | cut -c1-64)"
