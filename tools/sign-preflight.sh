#!/usr/bin/env bash
# Sign a preflight report for a creator (the signed config review every hackathon entrant gets).
#   bash tools/sign-preflight.sh <report.json> ["reviewer note"]
# 1. web-host recomputes the report from its config with the same app/js/preflight.js the site runs, so a signed report
#    always matches the checks, whatever was sent in.
# 2. ops-host signs it with the release keys under the domain latchedpad/preflight/v1 (never the release domain).
#    Needs the release tool with sign-doc on ops-host: The operator runs `bash release/install.sh` once.
# 3. It is saved to app/preflight/<id>.json and listed in app/preflight/index.json. `bash deploy.sh` then publishes
#    it at latchedpad.com/preflight.html?r=<id>, where anyone can check both signatures in their browser.
set -euo pipefail
cd "$(dirname "$0")/.."
IN="${1:?usage: sign-preflight.sh <report.json> [note]}"; NOTE="${2:-}"
SSH="ssh"; ssh -o ConnectTimeout=8 -o BatchMode=yes web-host true 2>/dev/null || SSH="ssh -J ops-host"
W=/srv/latch-preflight
tar -czf - -C app js/preflight.js js/sim/engine.js -C ../tools preflight.mjs \
  | $SSH web-host "rm -rf $W && mkdir -p $W && tar --no-same-owner -xzf - -C $W && echo '{\"type\":\"module\"}' > $W/package.json"
BODY=$($SSH web-host "cd $W && node preflight.mjs body $(printf %q "$NOTE")" < "$IN")
SIGNED=$(printf '%s' "$BODY" | ssh ops-host "cd /srv/latch-release && node release.mjs sign-doc /srv/latch-release-keys latchedpad/preflight/v1")
mkdir -p app/preflight
printf '%s' "$SIGNED" | python -c '
import json, sys, os
d = json.load(sys.stdin)
rid = d["configHash"][:16]
assert all(c in "0123456789abcdef" for c in rid)
open(os.path.join("app", "preflight", rid + ".json"), "w", newline="\n").write(json.dumps(d, indent=1) + "\n")
p = os.path.join("app", "preflight", "index.json")
idx = json.load(open(p)) if os.path.exists(p) else []
idx = [x for x in idx if x["id"] != rid]
cfg, ch = d["config"], d["checks"]
idx.insert(0, {"id": rid, "name": cfg.get("name", ""), "symbol": cfg.get("symbol", ""), "at": d["review"]["at"],
  "fail": sum(c["status"] == "fail" for c in ch), "warn": sum(c["status"] == "warn" for c in ch)})
open(p, "w", newline="\n").write(json.dumps(idx, indent=1) + "\n")
print(f"signed: app/preflight/{rid}.json  ->  https://latchedpad.com/preflight.html?r={rid}  (publish with: bash deploy.sh)")
'
