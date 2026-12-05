#!/usr/bin/env bash
# Dress rehearsal for the mainnet deploy, on a private fork of Elysium mainnet:
# gives the REAL deploy key gas on the fork only, runs the real deploy script with it,
# and checks the contracts land at the addresses the live site already expects.
# Nothing is sent to the real chain. Leaves the fork running on 127.0.0.1:18548.
set -euo pipefail
cd "$(dirname "$0")/.."
PORT=18548
rpc() { curl -s -X POST -H 'content-type: application/json' --data "$1" http://127.0.0.1:$PORT; }
bash scripts/fork-env.sh stop >/dev/null 2>&1 || true
sleep 1
FORK_URL=https://rpc.elysium.kinetiq.xyz setsid npx hardhat node --hostname 127.0.0.1 --port $PORT --config hardhat.config.cjs >/tmp/latch-rehearse.log 2>&1 < /dev/null &
for i in $(seq 1 90); do rpc '{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}' >/dev/null 2>&1 && break; sleep 1; done
KEY=$(cat keys/deployer-mainnet.key)
ADDR=$(node -e 'import("viem/accounts").then(m=>console.log(m.privateKeyToAccount(process.argv[1]).address))' "$KEY")
rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"hardhat_setBalance\",\"params\":[\"$ADDR\",\"0x2386F26FC10000\"]}" >/dev/null   # 0.01 HYPE, on the fork only
echo "fork up · deployer $ADDR funded with 0.01 HYPE on the fork"
RPC=http://127.0.0.1:$PORT DEPLOYER_KEY=$KEY LAUNCH_FEE=0.1 node scripts/deploy.mjs 2>&1 | grep -v '^  \|^{\|^}'
rm -f deployments/31337.json
U1=0x$(openssl rand -hex 32); A1=$(node -e 'import("viem/accounts").then(m=>console.log(m.privateKeyToAccount(process.argv[1]).address))' "$U1")
U2=0x$(openssl rand -hex 32); A2=$(node -e 'import("viem/accounts").then(m=>console.log(m.privateKeyToAccount(process.argv[1]).address))' "$U2")
for a in $A1 $A2; do rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"hardhat_setBalance\",\"params\":[\"$a\",\"0x3635C9ADC5DEA00000\"]}" >/dev/null; done
echo "TESTKEYS $U1 $U2"
