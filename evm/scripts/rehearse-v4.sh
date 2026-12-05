#!/usr/bin/env bash
# Dress rehearsal for the v4 launcher on a private fork of Elysium mainnet: runs the real deploy-v4.mjs (with every
# read-back check) using the real deploy key's balance on the fork only, then smoke-v4.mjs. The fork stays up on
# 127.0.0.1:18549 for the site to use. Nothing is sent to the real chain.
#   bash scripts/rehearse-v4.sh
set -euo pipefail
cd "$(dirname "$0")/.."
PORT=18549
rpc() { curl -s -X POST -H 'content-type: application/json' --data "$1" http://127.0.0.1:$PORT; }
pkill -f "[h]ardhat node --hostname 127.0.0.1 --port $PORT" 2>/dev/null || true
sleep 1
rm -f deployments/31337-v4.json
FORK_URL=https://rpc.elysium.kinetiq.xyz setsid npx hardhat node --hostname 127.0.0.1 --port $PORT --config hardhat.config.cjs >/tmp/latch-rehearse-v4.log 2>&1 < /dev/null &
for i in $(seq 1 120); do rpc '{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}' 2>/dev/null | grep -q result && break; sleep 1; done
ADDR=$(node -e 'import("viem/accounts").then(m=>console.log(m.privateKeyToAccount(require("fs").readFileSync("keys/deployer-mainnet.key","utf8").trim()).address))')
rpc '{"jsonrpc":"2.0","id":1,"method":"evm_mine","params":[]}' >/dev/null
echo "fork up on :$PORT · deploy key $ADDR uses its real balance, on the fork only"
REHEARSE=1 RPC=http://127.0.0.1:$PORT TREASURY=$ADDR node scripts/deploy-v4.mjs --send
RPC=http://127.0.0.1:$PORT node scripts/smoke-v4.mjs
