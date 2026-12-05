#!/usr/bin/env bash
# Dress rehearsal for the post-quantum vaults on a private fork of Elysium mainnet: runs the real deploy-pq.mjs (every
# check and read-back) with a throwaway key funded on the fork, then the fees smoke test against the deployed factory
# (live v4 pad fees for each quote type into a vault, then out under LMS signatures). The fork stays up on
# 127.0.0.1:$PORT for the site's test link. Nothing is sent to the real chain; the real deploy key is never read.
#   bash scripts/rehearse-pq.sh            (PORT=18559 by default)
set -euo pipefail
cd "$(dirname "$0")/.."
PORT=${PORT:-18559}
RPC=http://127.0.0.1:$PORT
rpc() { curl -s -X POST -H 'content-type: application/json' --data "$1" $RPC; }
pkill -f "[h]ardhat node --hostname 127.0.0.1 --port $PORT" 2>/dev/null || true
sleep 1
node scripts/compile.mjs >/dev/null
rm -f deployments/31337-pq.json
FORK_URL=https://rpc.elysium.kinetiq.xyz setsid npx hardhat node --hostname 127.0.0.1 --port $PORT --config hardhat.config.cjs >/tmp/latch-rehearse-pq.log 2>&1 < /dev/null &
for i in $(seq 1 120); do rpc '{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}' 2>/dev/null | grep -q result && break; sleep 1; done
KEY=$(mktemp /dev/shm/latch-rehearse-key.XXXXXX); chmod 600 "$KEY"
trap 'shred -u "$KEY" 2>/dev/null || rm -f "$KEY"' EXIT
node -e 'import("viem/accounts").then(m=>process.stdout.write(m.generatePrivateKey()))' > "$KEY"
ADDR=$(node -e 'import("viem/accounts").then(m=>console.log(m.privateKeyToAccount(require("fs").readFileSync(process.argv[1],"utf8").trim()).address))' "$KEY")
rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"hardhat_setBalance\",\"params\":[\"$ADDR\",\"0x56BC75E2D63100000\"]}" >/dev/null
echo "fork up on :$PORT · throwaway deploy key $ADDR (100 HYPE on the fork only)"
REHEARSE=1 RPC=$RPC KEY_FILE=$KEY node scripts/deploy-pq.mjs
REHEARSE=1 RPC=$RPC KEY_FILE=$KEY node scripts/deploy-pq.mjs --send
FACTORY=$(node -e 'console.log(JSON.parse(require("fs").readFileSync("deployments/31337-pq.json","utf8")).factory)')
IMPL=$(node -e 'console.log(JSON.parse(require("fs").readFileSync("deployments/31337-pq.json","utf8")).implementation)')
echo "== smoke: live v4 pad fees into a vault from this factory, then out under LMS signatures"
RPC=$RPC FACTORY=$FACTORY node test/fees.fork.mjs
echo "REHEARSAL PASSED · fork stays up on :$PORT"
echo "site test link: https://latchedpad.com/?rpc=http://127.0.0.1:$PORT&pqf=$FACTORY&pqi=$IMPL  (over an ssh tunnel: ssh -L $PORT:127.0.0.1:$PORT ops-host)"
