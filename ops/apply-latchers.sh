#!/usr/bin/env bash
# After go-live 12 (g12-latchers.sh on web-host): reads the Latchers' two public report keys from web-host
# (/srv/latch-latcher-keys/pub.json, the public half only; the seeds beside it are never read), checks their form, and
# writes them into app/js/config.js (LATCHER_KEYS_LIVE) and release/latcher-pubkeys.json here. The coin page and
# `release.mjs verify-doc` then check every Latcher report against them. Edits two files; sends nothing to any chain.
# Run from the repo folder in Git Bash:   bash ops/apply-latchers.sh
# On a copy:   PUB=/path/on/web-host/pub.json OUT=/tmp/config.js KEYS_OUT=/tmp/latcher-pubkeys.json bash ops/apply-latchers.sh
set -euo pipefail
cd "$(dirname "$0")/.."
PUB=${PUB:-/srv/latch-latcher-keys/pub.json}
OUT=${OUT:-app/js/config.js}
KEYS_OUT=${KEYS_OUT:-release/latcher-pubkeys.json}
grep -q '^const LATCHER_KEYS_LIVE = ' "$OUT" || { echo "apply-latchers: no LATCHER_KEYS_LIVE line in $OUT" >&2; exit 1; }
SSH="ssh"; ssh -o ConnectTimeout=8 -o BatchMode=yes web-host true 2>/dev/null || SSH="ssh -J ops-host"

# this PC has no Node: the keys file goes through ops-host's node for the checks
lines=$($SSH web-host "cat '$PUB'" | ssh ops-host "node -e '
const die = (m) => { console.error(\"apply-latchers: \" + m); process.exit(1); };
let k; try { k = JSON.parse(require(\"fs\").readFileSync(0, \"utf8\")); } catch { die(\"pub.json is not JSON\"); }
if (k.domain !== \"latchedpad/latcher/v1\") die(\"the domain is not latchedpad/latcher/v1\");
if (!/^[0-9a-f]{64}$/.test(k.ed25519 || \"\")) die(\"the Ed25519 key is not 32 bytes of hex\");
const pq = Buffer.from(k.mldsa65 || \"\", \"base64\");
if (pq.length !== 1952 || pq.toString(\"base64\") !== k.mldsa65) die(\"the ML-DSA-65 key is not 1952 bytes of base64\");
const o = { domain: k.domain, ed25519: k.ed25519, mldsa65: k.mldsa65 };
console.log(\"const LATCHER_KEYS_LIVE = \" + JSON.stringify(o) + \"; // from web-host /srv/latch-latcher-keys/pub.json (g12); same as release/latcher-pubkeys.json\");
console.log(\"FILE \" + JSON.stringify(o));
'")
cfg=$(printf '%s\n' "$lines" | grep '^const LATCHER_KEYS_LIVE = {' || true)
file=$(printf '%s\n' "$lines" | sed -n 's/^FILE //p')
[ -n "$cfg" ] && [ -n "$file" ] || { echo "apply-latchers: the keys did not come back" >&2; exit 1; }

L="$cfg" awk '/^const LATCHER_KEYS_LIVE = /{ print ENVIRON["L"]; next } { print }' "$OUT" > "$OUT.tmp" && mv "$OUT.tmp" "$OUT"
printf '%s\n' "$file" | ssh ops-host "node -e 'process.stdout.write(JSON.stringify(JSON.parse(require(\"fs\").readFileSync(0, \"utf8\")), null, 1) + \"\\n\")'" > "$KEYS_OUT"
echo "written to $OUT (LATCHER_KEYS_LIVE) and $KEYS_OUT: Ed25519 $(printf '%s' "$file" | sed 's/.*"ed25519":"\([0-9a-f]\{16\}\).*/\1/')…"
