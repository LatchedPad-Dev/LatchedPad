#!/usr/bin/env bash
# Morning go-live for the v3 launcher: deploy (needs ~0.016 HYPE on the deploy key), restart the runner so it serves
# the new pad, and verify all 15 contracts (12 rules, token, pad, zap) on the explorer. Prints the pad address for app/js/config.js (V3PAD).
#   ssh ops-host bash /srv/latch/scripts/go-live-v3.sh
set -euo pipefail
cd /srv/latch
# the runner signs with this same key: stop it so none of its transactions slip in between the deploy's (each contract's
# address is fixed in advance by the key's nonce). If the deploy stops, the runner stays stopped until you start it.
systemctl stop latch-runner
TREASURY=0xA37a48C9e395760ffA1d142576d927A4949Acf1f node scripts/deploy-v3.mjs --send
systemctl start latch-runner
sleep 5
systemctl is-active latch-runner
node scripts/verify.mjs v3 || echo "verification didn't finish; rerun: node scripts/verify.mjs v3"
node -e 'const d=require("./deployments/99901-v3.json");console.log(`V3PAD = { pad: "${d.pad}", impl: "${d.tokenImplementation}", zap: "${d.zap}", block: ${d.deployedAtBlock}n }`)'
