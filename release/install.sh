#!/usr/bin/env bash
# Puts the release tool on web-host and ops-host at /srv/latch-release with its pinned dependencies (npm ci).
set -euo pipefail
cd "$(dirname "$0")"
for h in web-host ops-host; do
  tar -czf - release.mjs package.json package-lock.json | ssh $h "mkdir -p /srv/latch-release && tar --no-same-owner -xzf - -C /srv/latch-release && cd /srv/latch-release && npm ci --silent --no-audit --no-fund && echo $h ready"
done
