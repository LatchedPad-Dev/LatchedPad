#!/usr/bin/env bash
# Installs LatchScan's markets indexer (market.mjs, 127.0.0.1:18701, /api/m/) and its findings memory on the Tree of Life
# spine (spine.py + o7spine_v1.py, 127.0.0.1:18702, /api/s/) on web-host, beside the Latch index. Safe to re-run.
set -euo pipefail
cd /srv/latchscan
NODE=$(command -v node)
node --check market.mjs
python3 -c "import numpy, o7spine_v1"
cat > /etc/systemd/system/latchscan-markets.service <<EOF
[Unit]
Description=LatchScan markets: every DEX pool on Elysium, plus Solana, Ethereum and Robinhood Chain (/api/m)
After=network-online.target
[Service]
WorkingDirectory=/srv/latchscan
ExecStart=$NODE --no-warnings market.mjs
Restart=always
RestartSec=10
Environment=PORT=18701
Environment=RPS=6
Environment=BACKFILL_DAYS=7
Environment=CAP_GB=8
[Install]
WantedBy=multi-user.target
EOF
cat > /etc/systemd/system/latchscan-spine.service <<EOF
[Unit]
Description=LatchScan findings on the Tree of Life spine (/api/s)
After=latchscan-markets.service
[Service]
WorkingDirectory=/srv/latchscan
ExecStart=/usr/bin/python3 -u spine.py
Restart=always
RestartSec=10
Environment=PORT=18702
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable latchscan-markets latchscan-spine >/dev/null 2>&1
systemctl restart latchscan-markets
sleep 3
systemctl restart latchscan-spine
CONF=/etc/nginx/sites-enabled/latchedpad
if ! grep -q "location /api/m/" "$CONF"; then
  cp "$CONF" "/srv/latchedpad.nginx.bak-$(date +%s)"
  python3 - "$CONF" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
anchor = "    location /api/ {"
add = ("    # LatchScan markets and findings\n"
       "    location /api/m/ { proxy_pass http://127.0.0.1:18701; proxy_set_header Host $host; proxy_read_timeout 60s; }\n"
       "    location /api/s/ { proxy_pass http://127.0.0.1:18702; proxy_set_header Host $host; proxy_read_timeout 60s; }\n")
assert anchor in s
open(p, "w").write(s.replace(anchor, add + anchor, 1))
PY
fi
nginx -t 2>&1 | tail -1
systemctl reload nginx
sleep 4
systemctl is-active latchscan latchscan-markets latchscan-spine
curl -s https://latchedpad.com/api/m/status | head -c 300; echo
curl -s https://latchedpad.com/api/s/status | head -c 300; echo
