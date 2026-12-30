#!/usr/bin/env bash
# Build Latch (app/) on web-host and publish it at https://latchedpad.com
# Bundles each page with esbuild (no CDN scripts at runtime, so it fits a
# script-src 'self' policy). A failed build stops before anything live is touched;
# the previous two versions are kept as /var/www/hooked.prev-*.
#   bash deploy.sh          build + publish
#   bash deploy.sh --local  build only, then copy app/dist back for local preview
set -euo pipefail
cd "$(dirname "$0")"
HOST=web-host
# web-host refuses SSH from some networks; hop through ops-host when a direct connection fails
SSH="ssh"
ssh -o ConnectTimeout=8 -o BatchMode=yes "$HOST" true 2>/dev/null || SSH="ssh -J ops-host"
BUILD=/srv/latch-app-build
LIVE=${LIVE:-/var/www/hooked} # LIVE=/tmp/… only to test this script without touching the site
# the signer v2 and hot signer ship once ops/apply-signer-v2.sh has built them for mainnet (SIGNER2 set in config.js)
V2FILES=""
if ! grep -q "^export const SIGNER2 = null" app/js/config.js; then
  for f in pq/dist/latch-vault-signer-v2.html pq/dist/latch-hot-signer.html; do [ -f $f ] || { echo "SIGNER2 is set but $f is missing: run ops/apply-signer-v2.sh"; exit 1; }; done
  V2FILES="pq/dist/latch-vault-signer-v2.html pq/dist/latch-hot-signer.html"
fi

tar --exclude=app/dist -czf - app build hackathon timeline release/pubkeys.json pq/dist/latch-vault-signer.html pq/dist/manifest.json pq/js/signer-v2.mjs pq/js/signer-core.mjs pq/js/lms.mjs pq/js/qrlink.mjs $V2FILES | $SSH "$HOST" "mkdir -p $BUILD && rm -rf $BUILD/app && tar --no-same-owner -xzf - -C $BUILD && cp $BUILD/build/package.json $BUILD/build/package-lock.json $BUILD/"
$SSH "$HOST" bash -s <<EOF
set -euo pipefail
cd $BUILD
# exact versions from the committed lockfile; reinstalls only when the lockfile changes
H=\$(sha256sum package-lock.json | cut -c1-64)
if [ "\$(cat node_modules/.lockhash 2>/dev/null)" != "\$H" ]; then npm ci --silent --no-audit --no-fund && echo "\$H" > node_modules/.lockhash; fi
cd app
mkdir -p dist && NODE_PATH=../node_modules npx @tailwindcss/cli -i css/latch.tw.css -o dist/latch.css --minify
node ../build/fonts.mjs
npx esbuild js/pages/home-a.js js/pages/launch.js js/pages/coin.js js/pages/connect.js js/pages/scan.js js/pages/simulation.js js/pages/hackathon.js js/pages/preflight.js js/pages/raise.js js/pages/wallet.js js/pages/timeline.js js/pages/privacy.js js/pages/rob.js js/pages/rob-worker.js js/pages/alerts.js \
  --bundle --splitting --format=esm --platform=browser --target=es2022 --minify --legal-comments=none \
  --outdir=dist --log-level=warning
EOF
if [ "${1:-}" = "--local" ]; then
  mkdir -p app/dist
  $SSH "$HOST" "tar -czf - -C $BUILD/app dist" | tar -xzf - -C app
  echo "built locally: app/dist"; exit 0
fi
$SSH "$HOST" bash -s <<EOF
set -euo pipefail
cd $BUILD/app
STAGE=\$(mktemp -d /var/www/.hooked-stage-XXXX)
cp a.html index.html
cp -r index.html a.html b.html c.html launch.html coin.html connect.html scan.html simulation.html hackathon.html preflight.html raise.html wallet.html timeline.html privacy.html rob.html alerts.html alerts-sw.js alerts-app.json preflight css dist meta img "\$STAGE"/
mkdir -p "\$STAGE/js" && cp js/intro-gate.js "\$STAGE/js/"
# the offline vault signer, served as one file; its hash must match the release manifest and app/js/config.js
WANT=\$(node -e 'console.log(require("../pq/dist/manifest.json").signer.sha256)')
GOT=\$(sha256sum ../pq/dist/latch-vault-signer.html | cut -c1-64)
[ "\$WANT" = "\$GOT" ] || { echo "signer hash \$GOT does not match the manifest \$WANT"; rm -rf "\$STAGE"; exit 1; }
grep -q "\$GOT" js/config.js || { echo "app/js/config.js names another signer hash"; rm -rf "\$STAGE"; exit 1; }
cp ../pq/dist/latch-vault-signer.html "\$STAGE/"
# the signer v2 and hot signer (ops/apply-signer-v2.sh): each hash must match the manifest, and the signer v2's config.js
if [ -n "$V2FILES" ]; then
  for f in latch-vault-signer-v2.html:signerV2 latch-hot-signer.html:hotSigner; do
    FN=\${f%%:*} K=\${f##*:}
    WANT=\$(node -e 'console.log(require("../pq/dist/manifest.json")[process.argv[1]].sha256)' \$K)
    GOT=\$(sha256sum ../pq/dist/\$FN | cut -c1-64)
    [ "\$WANT" = "\$GOT" ] || { echo "\$FN hash \$GOT does not match the manifest \$WANT"; rm -rf "\$STAGE"; exit 1; }
    cp ../pq/dist/\$FN "\$STAGE/"
  done
  grep -q "\$(sha256sum ../pq/dist/latch-vault-signer-v2.html | cut -c1-64)" js/config.js || { echo "app/js/config.js names another signer v2 hash"; rm -rf "\$STAGE"; exit 1; }
fi
chmod -R a+rX "\$STAGE"
if [ -d $LIVE ]; then mv $LIVE $LIVE.prev-\$(date +%s); fi
mv "\$STAGE" $LIVE
ls -1dt $LIVE.prev-* 2>/dev/null | tail -n +3 | xargs -r rm -rf
echo "published: \$(du -sh $LIVE | cut -f1)"
EOF
echo "next: sign this release with  bash release/sign-release.sh  (the old manifest went with the old files)"
