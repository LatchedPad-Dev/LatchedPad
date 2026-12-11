#!/usr/bin/env bash
# The whole of RUNBOOK-V5-V6.md as two runs from the operator's PC (Git Bash, from the repo folder). Each step checks what the
# step before left, runs the dry run, checks it, and then sends. It stops at the first thing that doesn't match.
# Running the same command again carries on from the first step not yet done, so a stop never repeats a send.
#
#   bash ops/go-live.sh status                    what is done and what is next; reads only
#   bash ops/go-live.sh part1 <Latch's vault>     steps 3 to 12: vault v1, v5, the runner, LatchScan, Hub v2, vault v2
#                                                 and v6, LatchScan for v6, the Latchers, the site, the release
#   bash ops/go-live.sh part2 <Latch's vault v2>  steps 14 and 15: vault v2, then the new LATCH's launch page
#
# Before part1: step 1 (top up the deploy key) and step 2 (offline: vault v1 with the signer v1, its policy saved as
# latch-vault-policy.json in your home folder; <Latch's vault> is the address the signer showed).
# Between part1 and part2: step 13 (offline: vault v2 with the signer v2 that part1 leaves in your home folder, its
# policy saved as latch-vault-v2-policy.json in your home folder; <Latch's vault v2> is the address it showed).
# After part2: step 16, the launch button on latch-v6-launch.html in your home folder, from the steward's wallet.
# Every run writes a log in your home folder (latch-go-live-*.log). If anything stops, send Claude that log.
set -euo pipefail
cd "$(dirname "$0")/.."
CMD=${1:-}; ARG=${2:-}
case "$CMD" in status|selftest) ;; part1|part2) [[ $ARG =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "usage: go-live.sh $CMD <vault address>"; exit 1; } ;;
  *) sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 1 ;; esac

TAR=/srv/latch-staging/v6-8ca7307.tar
TAR_SHA=5a20823b990d1dc253d1ab9656aebb9c49e3977497c4e4aa4b06571349c09f1e
EVM_TAR=/srv/latch-staging/evm-ccde248.tar
DEPLOYER=0xA37a48C9e395760ffA1d142576d927A4949Acf1f
PQREC=/srv/latch-pq/deployments/99901-pq.json
V5REC=/srv/latch-v5/deployments/99901-v5.json
V6REC=/srv/latch-v6/evm/deployments/99901-v6.json
ST=/srv/latch-staging
HOMEDIR=${HOME}
POLICY1=$HOMEDIR/latch-vault-policy.json
POLICY2=$HOMEDIR/latch-vault-v2-policy.json

if [ "$CMD" = part1 ] || [ "$CMD" = part2 ]; then
  LOG=$HOMEDIR/latch-go-live-$CMD-$(date -u +%Y%m%dT%H%M%SZ).log
  exec > >(tee -a "$LOG") 2>&1
  echo "go-live $CMD $ARG · $(date -u '+%Y-%m-%d %H:%M UTC') · log $LOG"
fi

SSHC="ssh"; ssh -o ConnectTimeout=8 -o BatchMode=yes web-host true 2>/dev/null || SSHC="ssh -J ops-host"
b4() { ssh ops-host "$@"; }
bc() { $SSHC web-host "$@"; }
step() { echo; echo "── step $1: $2"; }
skip() { echo "   done already: $1"; }
STOPPED=""
stop() { STOPPED=1; echo; echo "STOPPED at step $CUR: $1"; echo "Nothing more was sent. Send Claude the log: ${LOG:-}"; exit 1; }
CUR=preflight
trap 'rc=$?; [ $rc -ne 0 ] && [ -z "$STOPPED" ] && { [ "$CMD" = part1 ] || [ "$CMD" = part2 ]; } && echo && echo "STOPPED at step $CUR (exit $rc). Nothing more was sent. Send Claude the log: ${LOG:-}"' EXIT
OUTF=$(mktemp)
# runs a command on ops-host, shows its output as it comes, and keeps it in $OUTF for the checks after
show4() { b4 "$1" 2>&1 | tee "$OUTF"; }

lc() { printf '%s' "$1" | tr 'A-F' 'a-f'; }
exists4() { b4 "test -f '$1'"; }
# one field of a JSON record on ops-host (a.b for nested)
rec() { b4 "node -e 'let v=JSON.parse(require(\"fs\").readFileSync(process.argv[1],\"utf8\")); for (const k of process.argv[2].split(\".\")) v=v?.[k]; if (v==null) process.exit(1); console.log(String(v))' '$1' '$2'"; }
chain() { b4 "cd /srv/latch-v5 && node --input-type=module -e '$1' ${2:-}"; }
nonce() { chain 'import { createPublicClient, http } from "viem"; const p = createPublicClient({ transport: http("https://rpc.elysium.kinetiq.xyz") }); console.log(await p.getTransactionCount({ address: "'$DEPLOYER'", blockTag: "latest" }));'; }
isvault1() { chain 'import fs from "node:fs"; import { createPublicClient, http, parseAbi } from "viem"; const r = JSON.parse(fs.readFileSync("'$PQREC'", "utf8")); const p = createPublicClient({ transport: http("https://rpc.elysium.kinetiq.xyz") }); console.log(await p.readContract({ address: r.factory, abi: parseAbi(["function isVault(address) view returns (bool)"]), functionName: "isVault", args: [process.argv[1]] }));' "$1"; }
conf_has() { bc "cat $1 2>/dev/null" | grep -i "^Environment=$2=$3\$" >/dev/null; }
# a deploy that sends several transactions leaves a marker with the key's nonce while it runs. If a run stopped partway
# and the nonce has moved since, contracts may have landed: stop and let Claude sort out the log (review 27 N-3).
guard_begin() {
  local m=$ST/.sending-$1 n
  if exists4 "$m"; then
    n=$(nonce)
    if [ "$(b4 "cat $m")" = "$n" ]; then echo "   an earlier $1 send stopped before sending anything (nonce still $n): trying again"
    else stop "an earlier $1 send stopped partway (the deploy key's nonce moved from $(b4 "cat $m") to $n). Don't run it again: Claude checks what landed first."; fi
  fi
  b4 "echo $(nonce) > $m"
}
guard_end() { b4 "rm -f $ST/.sending-$1"; }

preflight() {
  CUR=preflight
  step 0 "checks before anything is sent"
  b4 true || stop "can't reach ops-host"
  bc true || stop "can't reach web-host"
  [ "$(b4 "sha256sum $TAR | cut -c1-64")" = "$TAR_SHA" ] || stop "$TAR is not the staged archive (sha256 should be ${TAR_SHA:0:12}…)"
  exists4 "$EVM_TAR" || stop "$EVM_TAR is missing"
  b4 "test -f /dev/shm/latch/deployer.key || test -f /srv/latch/keys/deployer-mainnet.key" \
    || stop "the deploy key is locked. Unlock it first:  <unlock key> | ssh ops-host \"bash /srv/latch/ops/deploy-key-lock.sh unlock\""
  echo "   ops-host and web-host answer · staged archive ${TAR_SHA:0:12}… · deploy key unlocked"
}
balance() {
  chain 'import { createPublicClient, http, formatEther, parseGwei } from "viem"; const p = createPublicClient({ transport: http("https://rpc.elysium.kinetiq.xyz") });
const [b, g] = await Promise.all([p.getBalance({ address: "'$DEPLOYER'" }), p.getGasPrice()]); const need = g * BigInt(process.argv[1]);
console.log(`   deploy key ${formatEther(b)} HYPE · gas ${Number(g) / 1e9} gwei · these steps need about ${formatEther(need)} HYPE`);
if (b < need) { console.log(`   top it up by at least ${formatEther(need - b)} HYPE (step 1), then run this again`); process.exit(1); }' "$1"
}

status() {
  local s v5pad v6pad hub2
  say() { printf '   %-46s %s\n' "$1" "$2"; }
  say "staged v6 archive" "$([ "$(b4 "sha256sum $TAR 2>/dev/null | cut -c1-64")" = "$TAR_SHA" ] && echo ok || echo MISSING)"
  say "deploy key" "$(b4 "test -f /dev/shm/latch/deployer.key && echo unlocked || echo locked")"
  say "vault v1 policy on ops-host (step 3)" "$(b4 "test -s /srv/latch-vault-policy.json" && echo uploaded || echo 'not yet')"
  say "v5 code loaded (step 4, g5a)" "$(exists4 /srv/latch-v5/.refreshed-ccde248 && echo done || echo 'not yet')"
  if exists4 $V5REC; then v5pad=$(rec $V5REC pad); say "v5 deployed (step 5)" "pad $v5pad"
    say "runner on vault v1 + BuybackV2 (step 6)" "$(b4 "grep -q BUYBACK= /etc/systemd/system/latch-runner.service.d/pq.conf 2>/dev/null" && echo done || echo 'not yet')"
    say "LatchScan v5 (step 7)" "$(conf_has /etc/systemd/system/latchscan.service.d/v5.conf V5 "$v5pad" && echo done || echo 'not yet')"
  else say "v5 deployed (step 5)" "not yet"; fi
  say "site on v5 (step 8)" "$(grep -q '^export const V5PAD = {' app/js/config.js && echo done || echo 'not yet')"
  say "v6 staged and tested (step 9, g8a)" "$([ "$(b4 "cat /srv/latch-v6/.staged 2>/dev/null" || true)" = "$TAR_SHA" ] && echo done || echo 'not yet')"
  if exists4 $V6REC; then v6pad=$(rec $V6REC pad); hub2=$(rec $V6REC hubV2.hub); say "Hub v2, vault v2, v6 deployed (step 10)" "pad $v6pad · hub v2 $hub2"
    say "LatchScan v6 + Hub v2 (step 11)" "$(conf_has /etc/systemd/system/latchscan.service.d/v6.conf V6 "$v6pad" && echo done || echo 'not yet')"
  else say "Hub v2, vault v2, v6 deployed (step 10)" "not yet"; fi
  exists4 "$ST/.sending-g5" && say "WARNING" "a v5 send stopped partway (marker $ST/.sending-g5)"
  exists4 "$ST/.sending-g8" && say "WARNING" "a v6 send stopped partway (marker $ST/.sending-g8)"
  say "Latchers running (step 11b)" "$(bc "systemctl is-active latch-latchers 2>/dev/null" || true)"
  say "site on v6 + Latcher keys (step 12)" "$(grep -q '^export const V6PAD = {' app/js/config.js && grep -q '^const LATCHER_KEYS_LIVE = {' app/js/config.js && ! grep -q '^export const SIGNER2 = null' app/js/config.js && echo done || echo 'not yet')"
  say "launch page (step 15)" "$(b4 "test -f /srv/latch-v6/evm/dist/latch-v6-launch.html" && echo built || echo 'not yet')"
}

part1() {
  local V1=$ARG v5pad v6 F S H
  preflight
  # gas still to spend: g4 and g5 at most 30M, g8 needs 1.5 times its limits (81M), g9 later 1.5M
  local need=1500000; exists4 $V5REC || need=$((need + 30000000)); exists4 $V6REC || need=$((need + 81000000))
  balance $need || stop "the deploy key needs topping up (step 1)"

  CUR=3; step 3 "Latch's vault v1 (g4)"
  if [ "$(isvault1 "$V1")" = true ]; then skip "$V1 is a vault"
  else
    [ -s "$POLICY1" ] || stop "no $POLICY1: save the signer v1's Policy box there (step 2)"
    b4 "cat > /srv/latch-vault-policy.json" < "$POLICY1"
    show4 "bash $ST/g4-vault.sh" || stop "the g4 dry run refused the policy"
    grep -i "^vault " "$OUTF" | grep -qi " $V1 " \
      || stop "g4 would deploy another address than the one the signer showed ($V1). Check the policy file and the address."
    b4 "bash $ST/g4-vault.sh --send"
    [ "$(isvault1 "$V1")" = true ] || stop "the vault is not on chain after g4"
  fi

  CUR=4; step 4 "load the reviewed v5 code (g5a)"
  if exists4 $V5REC || exists4 /srv/latch-v5/.refreshed-ccde248; then skip "v5 code loaded"
  else
    show4 "bash $ST/g5a-refresh-evm.sh $EVM_TAR" || stop "g5a failed"
    tail -1 "$OUTF" | grep -q '^REFRESHED' || stop "g5a did not end with REFRESHED"
    b4 "echo ccde248 > /srv/latch-v5/.refreshed-ccde248"
  fi

  CUR=5; step 5 "v5 and BuybackV2 (g5)"
  if exists4 $V5REC; then skip "v5 is deployed ($V5REC)"
  else
    b4 "bash $ST/g5-v5.sh $V1" || stop "the g5 dry run stopped"
    guard_begin g5
    b4 "bash $ST/g5-v5.sh $V1 --send" || stop "the g5 send stopped"
    exists4 $V5REC || stop "g5 ended without $V5REC"
    guard_end g5
  fi
  v5pad=$(rec $V5REC pad)
  [ "$(lc "$(rec $V5REC treasury 2>/dev/null || echo "$V1")")" = "$(lc "$V1")" ] || stop "v5's treasury is not $V1"

  CUR=6; step 6 "the runner: vault v1 and BuybackV2 (g6)"
  if b4 "grep -qi '^Environment=LATCH_VAULT=$V1\$' /etc/systemd/system/latch-runner.service.d/pq.conf && grep -qi '^Environment=BUYBACK=$(rec $V5REC buybackV2)\$' /etc/systemd/system/latch-runner.service.d/pq.conf" 2>/dev/null; then skip "the runner forwards to $V1"
  else b4 "bash $ST/g6-runner.sh $V1 --buyback-v2" || stop "g6 failed"; fi

  CUR=7; step 7 "LatchScan indexes v5 (g7, web-host)"
  if conf_has /etc/systemd/system/latchscan.service.d/v5.conf V5 "$v5pad"; then skip "LatchScan has V5=$v5pad"
  else bc "bash $ST/g7-scan-v5.sh $v5pad" || stop "g7 failed"; fi

  CUR=9; step 9 "stage and test Hub v2, vault v2 and v6 (g8a; about 30 minutes)"
  if exists4 $V6REC; then skip "v6 is deployed"
  elif [ "$(b4 "cat /srv/latch-v6/.staged 2>/dev/null" || true)" = "$TAR_SHA" ]; then skip "staged from ${TAR_SHA:0:12}…"
  else
    show4 "bash $ST/g8a-stage-v6.sh $TAR" || stop "g8a failed: do not deploy"
    tail -1 "$OUTF" | grep -q '^STAGED' || stop "g8a did not end with STAGED"
    b4 "echo $TAR_SHA > /srv/latch-v6/.staged"
  fi

  CUR=10; step 10 "deploy Hub v2, Locks v2, Alliances v2, vault v2 and v6 (g8)"
  if exists4 $V6REC; then skip "deployed ($V6REC)"
  else
    b4 "bash $ST/g8-v6.sh" || stop "the g8 dry run stopped"
    guard_begin g8
    b4 "bash $ST/g8-v6.sh --send" || stop "the g8 send stopped. Don't run it again: Claude checks what landed first."
    exists4 $V6REC || stop "g8 ended without $V6REC"
    guard_end g8
  fi
  v6=$(rec $V6REC pad); F=$(rec $V6REC vaultFactoryV2); S=$(rec $V6REC deployedAtBlock); H=$(rec $V6REC hubV2.hub)

  CUR=11; step 11 "LatchScan indexes v6, vault v2s and Hub v2 (g11, web-host)"
  if conf_has /etc/systemd/system/latchscan.service.d/v6.conf V6 "$v6" && conf_has /etc/systemd/system/latchscan.service.d/v6.conf HUB2 "$H"; then skip "LatchScan has V6=$v6 and HUB2=$H"
  else bc "bash $ST/g11-scan-v6.sh $v6 $F $S $H" || stop "g11 failed"; fi

  CUR=11b; step 11b "the Latchers: keys and service (g12, web-host)"
  if [ "$(bc "systemctl is-active latch-latchers 2>/dev/null" || true)" = active ] && bc "test -f /srv/latch-latcher-keys/pub.json && cmp -s $ST/scan/latcher.mjs /srv/latchscan/latcher.mjs"; then skip "latch-latchers is running the staged Latcher"
  else bc "bash $ST/g12-latchers.sh" || stop "g12 failed"; fi
  echo "   back up /srv/latch-latcher-keys on web-host like the release keys (gas.seed backs every coin's gas wallet)"

  CUR=12; step 12 "the site: v5, v6, Hub v2, the Latcher keys and the signer v2; publish and sign"
  bash ops/apply-v5.sh || stop "apply-v5 failed"
  bash ops/apply-latchers.sh || stop "apply-latchers failed"
  bash ops/apply-v6.sh || stop "apply-v6 failed"
  bash ops/apply-signer-v2.sh || stop "apply-signer-v2 failed"
  bash deploy.sh || stop "the site deploy failed (the live site is unchanged unless it said published)"
  bash release/sign-release.sh || stop "signing the release failed: the site is live but its manifest is not signed yet"
  cp pq/dist/latch-vault-signer-v2.html "$HOMEDIR/latch-vault-signer-v2.html"

  echo
  echo "PART 1 DONE. Live: v5 $v5pad · v6 $v6 · Hub v2 $H · vault v2 factory $F"
  echo "Next, step 13 (offline): copy latch-vault-signer-v2.html from your home folder to the offline computer."
  echo "   Its SHA-256 must be $(sha256sum pq/dist/latch-vault-signer-v2.html | cut -c1-64)"
  echo "   Make Latch's vault v2 (new 24 words, Elysium, vault 0, GUARDED with an owner wallet, 72 h, canary ticked),"
  echo "   save the Policy box as latch-vault-v2-policy.json in your home folder, and write down the address. Then:"
  echo "   bash ops/go-live.sh part2 <that address>"
  echo "Send Claude this log too: Claude checks the live pages and commits the site changes."
}

part2() {
  local V2=$ARG
  preflight
  exists4 $V6REC || stop "v6 is not deployed yet: run part1 first"

  CUR=14; step 14 "Latch's vault v2 (g9)"
  if [ -s "$POLICY2" ]; then b4 "cat > /srv/latch-vault-v2-policy.json" < "$POLICY2"
  else exists4 /srv/latch-vault-v2-policy.json || stop "no $POLICY2: save the signer v2's Policy box there (step 13)"; fi
  show4 "bash $ST/g9-vault-v2.sh" || stop "the g9 dry run refused the policy"
  grep -i "^vault " "$OUTF" | grep -qi " $V2 " || stop "g9 would deploy another address than the one the signer v2 showed ($V2). Check the policy file and the address."
  if grep -q '^already deployed' "$OUTF"; then skip "$V2 is a vault v2"
  else
    balance 2000000 || stop "the deploy key needs topping up"
    b4 "bash $ST/g9-vault-v2.sh --send" || stop "the g9 send stopped"
  fi

  CUR=15; step 15 "the new LATCH's launch page (sends nothing)"
  b4 "cd /srv/latch-v6/evm && node -e 'const f=\"latch-v6-launch.json\", s=JSON.parse(require(\"fs\").readFileSync(f,\"utf8\")); s.feeVault=process.argv[1]; require(\"fs\").writeFileSync(f, JSON.stringify(s, null, 2) + \"\\n\")' $V2"
  b4 "cd /srv/latch-v6/evm && mkdir -p dist && node scripts/latch-v6.mjs" || stop "the launch check stopped: nothing to send yet"
  b4 "cat /srv/latch-v6/evm/dist/latch-v6-launch.html" > "$HOMEDIR/latch-v6-launch.html"
  sed -i "s/\"feeVault\": \"[^\"]*\"/\"feeVault\": \"$V2\"/" evm/latch-v6-launch.json
  echo
  echo "PART 2 DONE. Latch's vault v2 $V2 is live, and the launch page is latch-v6-launch.html in your home folder."
  echo "Step 16: announce the move, then open that page in the browser that holds the steward wallet"
  echo "   (0x2bB8312ca9347bbF1c0C2178D62eC2621998f4e5), check it sends to the v6 pad $(rec $V6REC pad), and press Send."
  echo "   The opening price is old LATCH's pool price now. If more than an hour passes, run part2 again: it only rebuilds the page."
  echo "Send Claude the transaction hash and this log."
}

# reads records, the chain and both boxes the way part1 and part2 do, and runs the partial-send marker once; sends nothing
selftest() {
  local f n ok=0
  f=$(rec $PQREC factory) && echo "   rec: vault v1 factory $f" || { echo "   rec FAILED"; ok=1; }
  rec $PQREC nothing.here >/dev/null 2>&1 && { echo "   rec of a missing field should fail"; ok=1; } || echo "   rec of a missing field fails: ok"
  n=$(nonce) && [[ $n =~ ^[0-9]+$ ]] && echo "   nonce: deploy key at $n" || { echo "   nonce FAILED"; ok=1; }
  # no vault v1 is on mainnet yet, so only the "false" answer can be read back here
  [ "$(isvault1 "$(rec $PQREC canary)")" = false ] && echo "   isVault(canary): false" || { echo "   isVault(canary) FAILED"; ok=1; }
  [ "$(isvault1 $DEPLOYER)" = false ] && echo "   isVault(deploy key): false" || { echo "   isVault(deploy key) FAILED"; ok=1; }
  conf_has /etc/systemd/system/latchscan.service.d/v4.conf V4 0x0000000000000000000000000000000000000000 && { echo "   conf_has matched a wrong value"; ok=1; } || echo "   conf_has refuses a wrong value: ok"
  b4 "rm -f $ST/.sending-selftest"; guard_begin selftest; [ "$(b4 "cat $ST/.sending-selftest")" = "$n" ] && echo "   marker holds the nonce: ok" || { echo "   marker FAILED"; ok=1; }
  ( guard_begin selftest ) >/dev/null && echo "   a marker at the same nonce lets the step retry: ok" || { echo "   retry FAILED"; ok=1; }
  b4 "echo 1 > $ST/.sending-selftest"; { ( guard_begin selftest ) || true; } | grep -q "STOPPED.*stopped partway" && echo "   a marker at another nonce stops the run: ok" || { echo "   partial stop FAILED"; ok=1; }
  guard_end selftest; exists4 $ST/.sending-selftest && { echo "   marker not removed"; ok=1; } || echo "   marker removed: ok"
  [ $ok = 0 ] && echo "SELFTEST PASSED" || { echo "SELFTEST FAILED"; exit 1; }
}

case "$CMD" in status) status ;; selftest) selftest ;; part1) part1 ;; part2) part2 ;; esac
