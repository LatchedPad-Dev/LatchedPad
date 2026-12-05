#!/usr/bin/env bash
# scan.latchedpad.com on web-host: the same files as latchedpad.com, opening on LatchScan (scan.html), with /api proxied to
# the LatchScan service. Run once the DNS A record scan.latchedpad.com -> <web host address> exists. Safe to re-run.
set -euo pipefail
IP="${WEB_HOST_IP:?set WEB_HOST_IP to the web host public address}"
got=$(getent hosts scan.latchedpad.com | awk '{print $1}' | head -1 || true)
if [ "$got" != "$IP" ]; then echo "scan.latchedpad.com resolves to '${got:-nothing}', not $IP yet. Add the A record, wait a few minutes, re-run."; exit 1; fi
CONF=/etc/nginx/sites-enabled/latchscan
if [ ! -f "$CONF" ]; then
cat > "$CONF" <<'EOF'
# LatchScan at scan.latchedpad.com: the Latch site's files, opening on scan.html; /api is the LatchScan service.
server {
    listen 80; listen [::]:80;
    server_name scan.latchedpad.com;
    root /var/www/hooked;
    index scan.html;
    location = / { try_files /scan.html =404; }
    location / { try_files $uri $uri/ =404; }
    location /api/ { proxy_pass http://127.0.0.1:18700; proxy_set_header Host $host; proxy_set_header X-Real-IP $remote_addr; proxy_read_timeout 120s; add_header Cache-Control "no-cache" always; }
    gzip on; gzip_types application/javascript text/css image/svg+xml;
    add_header Cache-Control "no-cache";
    add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' https://rpc.elysium.kinetiq.xyz https://rpc.hyperliquid.xyz; frame-src https://dexscreener.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'" always;
    add_header X-Content-Type-Options nosniff always;
    add_header Referrer-Policy strict-origin-when-cross-origin always;
    add_header Permissions-Policy "camera=(), microphone=(), geolocation=(), payment=()" always;
}
EOF
fi
nginx -t 2>&1 | tail -1
systemctl reload nginx
[ -d /etc/letsencrypt/live/scan.latchedpad.com ] || certbot --nginx -d scan.latchedpad.com --non-interactive --redirect
nginx -t 2>&1 | tail -1 && systemctl reload nginx
sleep 1
curl -s -o /dev/null -w "scan.latchedpad.com: %{http_code}\n" https://scan.latchedpad.com/
curl -s https://scan.latchedpad.com/api/status; echo
