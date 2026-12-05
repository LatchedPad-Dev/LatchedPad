#!/usr/bin/env bash
# Installs LatchScan on web-host: the systemd service (indexer + API on 127.0.0.1:18700) and the /api proxy on
# latchedpad.com. Safe to re-run. scan.latchedpad.com's own site block is added by scan/vhost.sh once its DNS exists.
set -euo pipefail
NODE=$(command -v node)
cat > /etc/systemd/system/latchscan.service <<EOF
[Unit]
Description=LatchScan indexer and API (scan.latchedpad.com/api)
After=network-online.target
[Service]
WorkingDirectory=/srv/latchscan
ExecStart=$NODE --no-warnings server.mjs
Restart=always
RestartSec=5
Environment=PORT=18700
[Install]
WantedBy=multi-user.target
EOF
for p in $(pgrep -f "server.mjs" || true); do [ "$(readlink -f /proc/$p/cwd)" = /srv/latchscan ] && [ "$(systemctl show -p MainPID --value latchscan)" != "$p" ] && kill "$p" || true; done
systemctl daemon-reload
systemctl enable latchscan >/dev/null 2>&1
systemctl restart latchscan
sleep 5
for i in $(seq 1 20); do systemctl is-active -q latchscan && curl -sf 127.0.0.1:18700/api/status >/dev/null && break; sleep 2; done; systemctl is-active latchscan || true
CONF=/etc/nginx/sites-enabled/latchedpad
if ! grep -q "location /api/" "$CONF"; then
  cp "$CONF" "/srv/latchedpad.nginx.bak-$(date +%s)"
  python3 - "$CONF" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
anchor = "    location / { try_files $uri $uri/ =404; }\n"
add = anchor + "    # LatchScan API (holder-drop snapshots, coin data)\n    location /api/ { proxy_pass http://127.0.0.1:18700; proxy_set_header Host $host; proxy_set_header X-Real-IP $remote_addr; proxy_read_timeout 120s; add_header Cache-Control \"no-cache\" always; }\n"
assert anchor in s
open(p, "w").write(s.replace(anchor, add, 1))
PY
fi
nginx -t 2>&1 | tail -1
systemctl reload nginx
sleep 1
curl -s https://latchedpad.com/api/status; echo
