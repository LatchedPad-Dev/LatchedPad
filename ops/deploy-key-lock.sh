#!/usr/bin/env bash
# The deploy key at rest is encrypted (keys/deployer-mainnet.key.enc). The key that unlocks it is a random 32-byte
# unlock key kept off this host (on the operator's PC and in their password manager), sent over ssh on stdin when
# needed. Unlocked, the deploy key lives only in memory-backed /dev/shm/latch (gone at reboot), where the runner reads it
# for its two treasury duties. While it is locked those duties wait and everything else keeps running.
#   <unlock key> | deploy-key-lock.sh encrypt      encrypt the plain key file (the plain file is kept until shred-plain)
#   <unlock key> | deploy-key-lock.sh unlock       decrypt into /dev/shm/latch, check the address, restart the runner
#   <unlock key> | deploy-key-lock.sh setup        encrypt (unless already done), then unlock
#   deploy-key-lock.sh lock                        remove the unlocked copy, restart the runner
#   deploy-key-lock.sh shred-plain                 delete the plain key file, once the unlocked copy matches it
#   deploy-key-lock.sh status
# The format matches ops/with-deploy-key.sh (AES-256-CBC, PBKDF2, 600,000 rounds), so deploy scripts run through it
# take the unlock key as their passphrase. The unlock key never touches this host's disk: it goes from stdin to openssl
# through a pipe.
set -euo pipefail
umask 077
BASE=${BASE:-/srv/latch}
ENC=${ENC:-$BASE/keys/deployer-mainnet.key.enc}
PLAIN=${PLAIN:-$BASE/keys/deployer-mainnet.key}
UNLOCKED=${UNLOCKED:-/dev/shm/latch/deployer.key}
DEPLOYER=${DEPLOYER:-0xA37a48C9e395760ffA1d142576d927A4949Acf1f}
NODE_DIR=${NODE_DIR:-/srv/latch}
RESTART=${RESTART-systemctl restart latch-runner}
CIPHER=(-aes-256-cbc -pbkdf2 -iter 600000)

die() { echo "$*" >&2; exit 1; }
read_unlock_key() {
  local k=""
  IFS= read -r k || true
  k=$(printf '%s' "$k" | tr -d '\r\n\t ' | tr 'A-F' 'a-f')
  [[ "$k" =~ ^[0-9a-f]{64}$ ]] || die "no unlock key on stdin (expected 64 hex characters)"
  UNLOCK_KEY=$k
}
address_of() { KF="$1" node -e 'import("viem/accounts").then(m=>console.log(m.privateKeyToAccount(require("fs").readFileSync(process.env.KF,"utf8").trim()).address.toLowerCase()))' 2>/dev/null; }
addr_check() { local a; a=$(cd "$NODE_DIR" && address_of "$1") || true; [ "$a" = "${DEPLOYER,,}" ]; }
restart() { [ -n "$RESTART" ] && eval "$RESTART" && sleep "${RESTART_WAIT:-6}" && { journalctl -u latch-runner -n 1 --no-pager -o cat 2>/dev/null || true; }; }

encrypt_checks() {
  [ -f "$PLAIN" ] && [ ! -L "$PLAIN" ] || die "no plain key file at $PLAIN"
  [ -e "$ENC" ] && die "$ENC already exists: not overwriting it"
  addr_check "$PLAIN" || die "the plain key file is not the deploy key $DEPLOYER"
}
do_encrypt() {
  printf '%s\n' "$UNLOCK_KEY" | openssl enc "${CIPHER[@]}" -salt -pass stdin -in "$PLAIN" -out "$ENC.new"
  if [ "$(printf '%s\n' "$UNLOCK_KEY" | openssl enc -d "${CIPHER[@]}" -pass stdin -in "$ENC.new")" = "$(cat "$PLAIN")" ]; then
    chmod 600 "$ENC.new" && mv "$ENC.new" "$ENC"; echo "encrypted to $ENC and checked; the plain file stays until shred-plain"
  else rm -f "$ENC.new"; die "check failed: nothing written"; fi
}
do_unlock() {
  [ -f "$ENC" ] || die "no $ENC: run encrypt first"
  mkdir -p -m 700 "$(dirname "$UNLOCKED")"
  TMP=$(mktemp "$(dirname "$UNLOCKED")/.unlock.XXXXXX")
  trap 'rm -f "$TMP"' EXIT
  printf '%s\n' "$UNLOCK_KEY" | openssl enc -d "${CIPHER[@]}" -pass stdin -in "$ENC" -out "$TMP" 2>/dev/null || die "wrong unlock key: nothing unlocked"
  addr_check "$TMP" || die "that decrypts, but not to the deploy key $DEPLOYER: nothing unlocked"
  mv "$TMP" "$UNLOCKED"; trap - EXIT
  echo "unlocked into $UNLOCKED (memory only; gone at reboot)"; restart
}

case "${1:-}" in
  encrypt) encrypt_checks; read_unlock_key; do_encrypt ;;
  unlock) [ -f "$ENC" ] || die "no $ENC: run encrypt first"; read_unlock_key; do_unlock ;;
  setup) # encrypt (unless already done), then unlock, with one unlock key read from stdin
    [ -f "$ENC" ] || encrypt_checks; read_unlock_key; [ -f "$ENC" ] || do_encrypt; do_unlock ;;
  lock)
    if [ -e "$UNLOCKED" ]; then shred -u "$UNLOCKED" 2>/dev/null || rm -f "$UNLOCKED"; fi
    echo "locked"; restart ;;
  shred-plain)
    [ -f "$PLAIN" ] && [ ! -L "$PLAIN" ] || die "no plain key file at $PLAIN (already removed?)"
    [ -f "$ENC" ] || die "no $ENC: run encrypt first"
    [ -f "$UNLOCKED" ] || die "unlock first: shred-plain only runs once the unlock key has been shown to work"
    [ "$(cat "$UNLOCKED")" = "$(cat "$PLAIN")" ] || die "the unlocked copy differs from the plain file: not deleting it"
    shred -u "$PLAIN"; echo "plain key file deleted; the deploy key now exists here only as $ENC (and unlocked in memory)" ;;
  status)
    echo "encrypted: $([ -f "$ENC" ] && echo yes || echo no)"
    echo "plain file: $([ -f "$PLAIN" ] && [ ! -L "$PLAIN" ] && echo "still there" || echo gone)"
    echo "unlocked: $([ -f "$UNLOCKED" ] && echo "yes ($UNLOCKED)" || echo no)" ;;
  *) die "usage: deploy-key-lock.sh encrypt|unlock|setup|lock|shred-plain|status (the unlock key on stdin for encrypt, unlock and setup)" ;;
esac
