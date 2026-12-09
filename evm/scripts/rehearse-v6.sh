#!/usr/bin/env bash
# Dress rehearsal for vault v2, v6 and LATCH's move, on a private fork of Elysium mainnet (nothing is sent to the
# real chain; the real deploy key is never read). It starts the fork, deploys v5 there as the v5 go-live will
# (scripts/rehearse-v5.sh, with the live vault factory), then the real deploy-v6.mjs with a throwaway key (every check
# and read-back), then scripts/rehearse-latch-v6.mjs: Latch's fee vault, the new LATCH launched by old LATCH's real
# steward, the real holders moving into vaults, trading, fees and the sweep.
#   bash scripts/rehearse-v6.sh        (PORT=18561; PQ_BUILD=../pq/build compiled from pq/contracts)
set -euo pipefail
cd "$(dirname "$0")/.."
PORT=${PORT:-18561}
RPC=http://127.0.0.1:$PORT
export PQ_BUILD=${PQ_BUILD:-$(cd ../pq && pwd)/build}
[ -f "$PQ_BUILD/LatchPQVaultFactoryV2.json" ] || { echo "no vault v2 build in $PQ_BUILD: run node scripts/compile.mjs in pq/"; exit 1; }
node scripts/compile.mjs >/dev/null
# the fork runs on pq/'s hardhat (2.30): evm/'s 2.22 can't fork Elysium's current blocks (ExcessBlobGasNotSet)
(cd ../pq && FORK_URL=https://rpc.elysium.kinetiq.xyz setsid npx hardhat node --hostname 127.0.0.1 --port $PORT --config hardhat.config.cjs > /tmp/latch-v6-fork.log 2>&1 < /dev/null &)
KEY=$(mktemp /dev/shm/latch-rehearse-key.XXXXXX); chmod 600 "$KEY"
PQREC=$(cd ../pq && pwd)/deployments/31337-pq.json   # beside pq/js and pq/build: the v4/v5 smoke finds them from here
trap '[ -n "${KEEP_FORK:-}" ] || pkill -f "hardhat node --hostname 127.0.0.1 --port $PORT" 2>/dev/null; shred -u "$KEY" 2>/dev/null || rm -f "$KEY"; rm -f "$PQREC"' EXIT   # KEEP_FORK=1 leaves the fork up (for LatchScan or the site); stop it by its PID after
for i in $(seq 1 120); do curl -s -X POST -H 'content-type: application/json' --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}' $RPC | grep -q '"0x7a69"' && break; sleep 1; done
echo "== fork of Elysium mainnet on :$PORT"
# one local block first: on this fork a call at the fork block itself runs with Elysium's chain id (99901) while mined
# transactions use 31337, and the vault factories put block.chainid in their CREATE2 salt
curl -s -X POST -H 'content-type: application/json' --data '{"jsonrpc":"2.0","id":1,"method":"evm_mine"}' $RPC >/dev/null
# the live vault v1 factory and canary, recorded as the fork's
node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));r.chainId=31337;require("fs").writeFileSync(process.argv[2],JSON.stringify(r))' ../pq/deployments/99901-pq.json "$PQREC"
echo "== v5 on the fork (scripts/rehearse-v5.sh)"
PORT=$PORT PQ_RECORD=$PQREC bash scripts/rehearse-v5.sh
echo "== vault v2 and v6 (scripts/deploy-v6.mjs)"
node -e 'import("viem/accounts").then(m=>process.stdout.write(m.generatePrivateKey()))' > "$KEY"
RPC=$RPC KEY=$KEY node --input-type=module -e '
import fs from "node:fs"; import { createTestClient, http, parseEther } from "viem"; import { privateKeyToAccount } from "viem/accounts";
const chain = { id: 31337, name: "fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [process.env.RPC] } } };
await createTestClient({ chain, mode: "hardhat", transport: http() }).setBalance({ address: privateKeyToAccount(fs.readFileSync(process.env.KEY, "utf8").trim()).address, value: parseEther("100") });'
rm -f deployments/31337-v6.json
REHEARSE=1 RPC=$RPC KEY_FILE=$KEY PQ_RECORD=$PQREC V5_RECORD=deployments/31337-v5.json node scripts/deploy-v6.mjs
REHEARSE=1 RPC=$RPC KEY_FILE=$KEY PQ_RECORD=$PQREC V5_RECORD=deployments/31337-v5.json node scripts/deploy-v6.mjs --send
echo "== LATCH to v6 (scripts/rehearse-latch-v6.mjs)"
RPC=$RPC KEY_FILE=$KEY node scripts/rehearse-latch-v6.mjs
echo "REHEARSAL PASSED · v5, vault v2 and v6 deployed on the fork, LATCH moved with its real holders · records in deployments/31337-v5.json and 31337-v6.json"
