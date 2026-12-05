#!/usr/bin/env bash
# Runs one command with the deploy key available at keys/deployer-mainnet.key (where the deploy scripts read it), then
# removes that link again. The key is stored encrypted (keys/deployer-mainnet.key.enc; see ops/deploy-key-lock.sh).
#   bash ops/with-deploy-key.sh node scripts/deploy-v5.mjs
# If the key is unlocked (/dev/shm/latch/deployer.key) it is linked from there. Otherwise it is decrypted into
# memory-backed /dev/shm for this run only; the passphrase is the unlock key.
# While the plain key file still exists (before deploy-key-lock.sh shred-plain), the command runs with it as it is.
set -euo pipefail
cd /srv/latch
ENC=keys/deployer-mainnet.key.enc PLAIN=keys/deployer-mainnet.key UNLOCKED=${UNLOCKED:-/dev/shm/latch/deployer.key}
if [ "${1:-}" = "--encrypt" ]; then echo "use: <unlock key> | bash ops/deploy-key-lock.sh encrypt"; exit 1; fi
if [ -f "$PLAIN" ] && [ ! -L "$PLAIN" ]; then "$@"; exit; fi
if [ -f "$UNLOCKED" ]; then
  trap 'rm -f "$PLAIN"' EXIT
  ln -sf "$UNLOCKED" "$PLAIN"
  "$@"; exit
fi
[ -f "$ENC" ] || { echo "no $ENC: see ops/deploy-key-lock.sh"; exit 1; }
TMP=$(mktemp /dev/shm/latch-key.XXXXXX); chmod 600 "$TMP"
trap 'shred -u "$TMP" 2>/dev/null; rm -f "$PLAIN"' EXIT
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -in "$ENC" -out "$TMP"
ln -sf "$TMP" "$PLAIN"
"$@"
