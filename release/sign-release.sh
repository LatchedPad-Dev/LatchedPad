#!/usr/bin/env bash
# Sign what latchedpad.com serves right now. Run from your PC after each `bash deploy.sh`.
# The hashes are taken on web-host (the web host); the signing seeds stay on ops-host; the signed manifest goes back to
# web-host at https://latchedpad.com/release/manifest.json. Anyone can then check the live site against the public keys
# in release/pubkeys.json:  node release/release.mjs verify manifest.json https://latchedpad.com
# One-time setup (The operator, on ops-host):  cd /srv/latch-release && node release.mjs keygen /srv/latch-release-keys
#   then put the printed JSON in release/pubkeys.json in the repo.
set -euo pipefail
ssh web-host "cd /srv/latch-release && node release.mjs hash /var/www/hooked" \
  | ssh ops-host "cd /srv/latch-release && node release.mjs sign /srv/latch-release-keys" \
  | ssh web-host "mkdir -p /var/www/hooked/release && cat > /var/www/hooked/release/manifest.json && chmod -R a+rX /var/www/hooked/release"
curl -s https://latchedpad.com/release/manifest.json -o /tmp/latch-manifest.json
node release/release.mjs verify /tmp/latch-manifest.json https://latchedpad.com 2>/dev/null \
  || ssh web-host "cd /srv/latch-release && curl -s https://latchedpad.com/release/manifest.json > /tmp/m.json && node release.mjs verify /tmp/m.json https://latchedpad.com"
