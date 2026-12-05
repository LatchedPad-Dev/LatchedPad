#!/usr/bin/env bash
# Run at boot by latch-locked-alert.service: if the deploy key is locked, alert once (ALERT_NTFY and/or ALERT_WEBHOOK
# from /srv/latch-alert.env), so the operator unlocks it. Until then the runner's two treasury duties wait.
UNLOCKED=${UNLOCKED:-/dev/shm/latch/deployer.key}
sleep "${ALERT_DELAY:-30}"
[ -e "$UNLOCKED" ] && exit 0
m="$(hostname) restarted and the deploy key is locked: the hourly LATCH holder share and the HYPE forward wait until you unlock it from your PC."
[ -n "${ALERT_NTFY:-}" ] && curl -fsS -m 20 -d "$m" "$ALERT_NTFY" >/dev/null
[ -n "${ALERT_WEBHOOK:-}" ] && curl -fsS -m 20 -H "content-type: application/json" -d "{\"content\":\"$m\",\"text\":\"$m\"}" "$ALERT_WEBHOOK" >/dev/null
exit 0
