#!/usr/bin/env bash
# Go-live for the pool-at-launch v3 launcher: deploy the new pad + zap (reusing the live rules and token
# implementation), restart the runner so it serves both v3 launchers, and verify the two new contracts on the
# explorer. Prints the lines for app/js/config.js.
#   ssh ops-host bash /srv/latch/scripts/go-live-v3b.sh
set -euo pipefail
cd /srv/latch
# the runner signs with this same key: stop it so none of its transactions slip in between the deploy's (each
# contract's address is fixed in advance by the key's nonce). If the deploy stops, the runner stays stopped.
systemctl stop latch-runner
TREASURY=0xA37a48C9e395760ffA1d142576d927A4949Acf1f node scripts/deploy-v3b.mjs --send
systemctl start latch-runner
sleep 5
systemctl is-active latch-runner
node -e 'const d=require("./deployments/99901-v3b.json"),o=require("./deployments/99901-v3.json");console.log(`V3PAD = { pad: "${d.pad}", impl: "${d.tokenImplementation}", zap: "${d.zap}", block: ${d.deployedAtBlock}n }`);console.log(`V3PADS_EARLIER = [{ pad: "${o.pad}", impl: "${o.tokenImplementation}", zap: "${o.zap}", block: ${o.deployedAtBlock}n }]`)'
node scripts/verify.mjs v3b || echo "verification didn't finish; rerun: node scripts/verify.mjs v3b"
