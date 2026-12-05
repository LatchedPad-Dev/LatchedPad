#!/usr/bin/env bash
# After the mainnet vault deploy: brings the deployment record from ops-host, writes the factory and implementation
# into the signer and the site (with their code hashes), rebuilds the signer on ops-host (this PC has no Node), and
# copies the changed files back here. Edits files only; it sends nothing to any chain. Run from the repo folder in
# Git Bash:   bash ops/apply-pq.sh
set -euo pipefail
cd "$(dirname "$0")/.."
REC=/srv/latch-pq/deployments/99901-pq.json
mkdir -p pq/deployments
scp -q ops-host:$REC pq/deployments/99901-pq.json
tar -czf - pq/signer pq/scripts pq/js pq/package.json pq/dist pq/deployments/99901-pq.json app/js/config.js \
  | ssh ops-host "rm -rf /tmp/latch-apply && mkdir /tmp/latch-apply && tar --no-same-owner -xzf - -C /tmp/latch-apply && ln -s /srv/latch-pq/node_modules /tmp/latch-apply/pq/node_modules && cd /tmp/latch-apply/pq && node scripts/apply-pq.mjs deployments/99901-pq.json"
ssh ops-host "cd /tmp/latch-apply && tar -czf - pq/signer/signer.js pq/dist app/js/config.js" | tar -xzf -
echo "applied here: pq/signer/signer.js, pq/dist/latch-vault-signer.html, pq/dist/manifest.json, app/js/config.js"
echo "signer sha256 in the manifest:"; grep -A3 '"signer"' pq/dist/manifest.json | grep sha256
