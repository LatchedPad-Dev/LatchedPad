#!/usr/bin/env bash
# Dress rehearsal for the v3 go-live on a private fork of Elysium mainnet: gives the REAL deploy key gas on the fork
# only, runs the real deploy-v3.mjs against it (rules, token, pad, zap, with every read-back check), and leaves the fork
# running on 127.0.0.1:18548 so the site and record-launch.cjs (MODE=fork) can launch and trade on it.
# Nothing is sent to the real chain.
#   bash scripts/rehearse-v3.sh
set -euo pipefail
cd "$(dirname "$0")/.."
PORT=18548
rpc() { curl -s -X POST -H 'content-type: application/json' --data "$1" http://127.0.0.1:$PORT; }
pkill -f "hardhat node --hostname 127.0.0.1 --port $PORT" 2>/dev/null || true
sleep 1
FORK_URL=https://rpc.elysium.kinetiq.xyz setsid npx hardhat node --hostname 127.0.0.1 --port $PORT --config hardhat.config.cjs >/tmp/latch-rehearse-v3.log 2>&1 < /dev/null &
for i in $(seq 1 120); do rpc '{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}' 2>/dev/null | grep -q result && break; sleep 1; done
ADDR=$(node -e 'import("viem/accounts").then(m=>console.log(m.privateKeyToAccount(require("fs").readFileSync("keys/deployer-mainnet.key","utf8").trim()).address))')
rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"hardhat_setBalance\",\"params\":[\"$ADDR\",\"0x429D069189E0000\"]}" >/dev/null   # 0.3 HYPE, on the fork only
rpc '{"jsonrpc":"2.0","id":1,"method":"evm_mine","params":[]}' >/dev/null   # reads at the forked block itself panic in hardhat; one local block fixes it
echo "fork up on :$PORT · deploy key $ADDR given 0.3 HYPE on the fork (what the operator will send for real)"
REHEARSE=1 RPC=http://127.0.0.1:$PORT TREASURY=$ADDR node scripts/deploy-v3.mjs --send
