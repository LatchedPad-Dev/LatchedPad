#!/usr/bin/env bash
# Start a private fork of Elysium mainnet on 127.0.0.1:18548, deploy Latch to it with the
# real deploy script, and fund two fresh test wallets. Prints the values the site's test
# mode needs. Nothing here touches the real chain except reading its state.
#   bash scripts/fork-env.sh        start + deploy
#   bash scripts/fork-env.sh stop   stop the fork
set -euo pipefail
cd "$(dirname "$0")/.."
PORT=18548
if [ "${1:-}" = "stop" ]; then P=$(ss -ltnp | grep ":$PORT " | grep -o "pid=[0-9]*" | cut -d= -f2 | head -1); [ -n "$P" ] && kill "$P" && echo stopped || echo "not running"; exit 0; fi
rpc() { curl -s -X POST -H 'content-type: application/json' --data "$1" http://127.0.0.1:$PORT; }
if ! rpc '{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}' >/dev/null 2>&1; then
  FORK_URL=https://rpc.elysium.kinetiq.xyz setsid npx hardhat node --hostname 127.0.0.1 --port $PORT --config hardhat.config.cjs >/tmp/latch-fork.log 2>&1 < /dev/null &
  for i in $(seq 1 90); do rpc '{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}' >/dev/null 2>&1 && break; sleep 1; done
fi
key() { echo 0x$(openssl rand -hex 32); }
addr() { node -e 'import("viem/accounts").then(m=>console.log(m.privateKeyToAccount(process.argv[1]).address))' "$1"; }
fund() { rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"hardhat_setBalance\",\"params\":[\"$1\",\"0x3635C9ADC5DEA00000\"]}" >/dev/null; }
DK=$(key); DA=$(addr $DK); fund $DA
U1=$(key); A1=$(addr $U1); fund $A1
U2=$(key); A2=$(addr $U2); fund $A2
RPC=http://127.0.0.1:$PORT DEPLOYER_KEY=$DK LAUNCH_FEE=0.1 node scripts/deploy.mjs > /tmp/latch-fork-deploy.log
PAD=$(node -e 'console.log(JSON.parse(require("fs").readFileSync("deployments/31337.json")).pad)')
BLOCK=$(node -e 'console.log(JSON.parse(require("fs").readFileSync("deployments/31337.json")).deployedAtBlock)')
echo "{\"pad\":\"$PAD\",\"block\":$BLOCK,\"owner\":\"$DA\",\"ownerKey\":\"$DK\",\"user1\":\"$A1\",\"user1Key\":\"$U1\",\"user2\":\"$A2\",\"user2Key\":\"$U2\"}"
