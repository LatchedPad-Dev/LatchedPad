#!/usr/bin/env bash
# Tests ops/deploy-key-lock.sh on throwaway keys in /dev/shm (no real key, no service restarts).
#   NODE_DIR=<a folder with viem installed, e.g. evm/> bash ops/test-deploy-key-lock.sh
set -euo pipefail
cd "$(dirname "$0")"
T=$(mktemp -d /dev/shm/dkl-test.XXXXXX); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/keys"
NODE_DIR=${NODE_DIR:-$(cd ../evm && pwd)}
gen() { (cd "$NODE_DIR" && node -e 'import("viem/accounts").then(m=>{const k=m.generatePrivateKey();require("fs").writeFileSync(process.argv[1],k+"\n");console.log(m.privateKeyToAccount(k).address)})' "$1"); }
DEP=$(gen "$T/keys/deployer-mainnet.key"); gen "$T/other.key" >/dev/null
cp "$T/keys/deployer-mainnet.key" "$T/orig.key"
export BASE=$T NODE_DIR DEPLOYER=$DEP UNLOCKED=$T/shm/deployer.key RESTART=true RESTART_WAIT=0
L="bash ./deploy-key-lock.sh"
live() { systemctl show -p ActiveEnterTimestamp latch-runner 2>/dev/null || true; }
BEFORE=$(live)
K=$(openssl rand -hex 32); W=$(openssl rand -hex 32)
pass=0; ok() { pass=$((pass+1)); echo "PASS $*"; }
fails() { if "$@" >/dev/null 2>&1; then echo "FAIL (should have failed): ${*:2}"; exit 1; fi; }
fails sh -c "echo nothex | $L encrypt";                                        ok "encrypt refuses a malformed unlock key"
printf '%s\r\n' "$K" | $L encrypt >/dev/null;                                  ok "encrypt (CRLF on stdin, as PowerShell sends it)"
[ -f "$T/keys/deployer-mainnet.key" ] && [ -f "$T/keys/deployer-mainnet.key.enc" ] || exit 1; ok "the plain file stays after encrypt"
fails sh -c "echo $K | $L encrypt";                                            ok "encrypt refuses to overwrite an existing .enc"
grep -q "$K" "$T/keys/deployer-mainnet.key.enc" && exit 1;                     ok "the unlock key is not in the encrypted file"
fails sh -c "echo $K | $L shred-plain";                                        ok "shred-plain refuses before an unlock proved the key"
fails sh -c "echo $W | $L unlock"; [ ! -e "$UNLOCKED" ] || exit 1;             ok "a wrong unlock key unlocks nothing"
echo "$K" | $L unlock >/dev/null; [ -f "$UNLOCKED" ] || exit 1
[ "$(stat -c %a "$(dirname "$UNLOCKED")")" = 700 ] && [ "$(stat -c %a "$UNLOCKED")" = 600 ] || exit 1; ok "unlock writes the key, mode 600 in a 700 folder"
cmp -s "$UNLOCKED" "$T/keys/deployer-mainnet.key" || exit 1;                   ok "the unlocked key equals the original"
$L shred-plain >/dev/null; [ ! -e "$T/keys/deployer-mainnet.key" ] || exit 1;  ok "shred-plain deletes the plain file once unlocked"
$L lock >/dev/null; [ ! -e "$UNLOCKED" ] || exit 1;                            ok "lock removes the unlocked copy"
echo "$K" | $L unlock >/dev/null; cmp -s "$UNLOCKED" "$T/orig.key" || exit 1;  ok "unlock again after the plain file is gone"
out=$(printf '%s\n' "$K" | openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass stdin -in "$T/keys/deployer-mainnet.key.enc"); [ "$out" = "$(cat "$UNLOCKED")" ] || exit 1
ok "same format as ops/with-deploy-key.sh: the unlock key works as its passphrase"
# a .enc that decrypts to some other key is refused
$L lock >/dev/null; mv "$T/keys/deployer-mainnet.key.enc" "$T/real.enc"
printf '%s\n' "$K" | openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -pass stdin -in "$T/other.key" -out "$T/keys/deployer-mainnet.key.enc"
fails sh -c "echo $K | $L unlock"; [ ! -e "$UNLOCKED" ] || exit 1;            ok "a file that decrypts to another key is refused"
# setup: encrypt and unlock in one go, then again when already encrypted
$L lock >/dev/null; rm -rf "$T/keys"; mkdir -p "$T/keys"; cp "$T/orig.key" "$T/keys/deployer-mainnet.key"
echo "$W" | $L setup >/dev/null; cmp -s "$UNLOCKED" "$T/orig.key" || exit 1;   ok "setup encrypts and unlocks with one unlock key"
$L lock >/dev/null; fails sh -c "echo $K | $L unlock";                         ok "another unlock key does not open it"
$L lock >/dev/null; echo "$W" | $L setup >/dev/null; cmp -s "$UNLOCKED" "$T/orig.key" || exit 1; ok "setup again keeps the existing .enc and unlocks"
[ "$(live)" = "$BEFORE" ] || { echo "FAIL: the test restarted a real latch-runner"; exit 1; }; ok "no real service was restarted"
echo "all $pass checks passed"
