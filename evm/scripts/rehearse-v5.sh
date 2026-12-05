#!/usr/bin/env bash
# Dress rehearsal for v5 and LatchBuybackV2 on the private fork that pq/scripts/rehearse-pq.sh left running (the vault
# factory is deployed there). With a throwaway key funded on the fork it makes a stand-in treasury vault, runs the real
# deploy-v5.mjs (every check and read-back), then the v5 smoke test (launches, stages, drop, zap, PQCommit) and the
# BuybackV2 tests against the deployed buyback. Nothing is sent to the real chain; the real deploy key is never read.
#   PQ_RECORD=/srv/latch-pq/deployments/31337-pq.json bash scripts/rehearse-v5.sh      (PORT=18559 by default)
set -euo pipefail
cd "$(dirname "$0")/.."
PORT=${PORT:-18559}
RPC=http://127.0.0.1:$PORT
PQ_RECORD=${PQ_RECORD:-$(pwd)/../pq/deployments/31337-pq.json}
[ -f "$PQ_RECORD" ] || { echo "no vault record at $PQ_RECORD: run pq/scripts/rehearse-pq.sh first"; exit 1; }
curl -s -X POST -H 'content-type: application/json' --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}' $RPC | grep -q '"0x7a69"' || { echo "no private fork on :$PORT: run pq/scripts/rehearse-pq.sh first"; exit 1; }
node scripts/compile.mjs >/dev/null
rm -f deployments/31337-v5.json
KEY=$(mktemp /dev/shm/latch-rehearse-key.XXXXXX); chmod 600 "$KEY"
trap 'shred -u "$KEY" 2>/dev/null || rm -f "$KEY"' EXIT
node -e 'import("viem/accounts").then(m=>process.stdout.write(m.generatePrivateKey()))' > "$KEY"
# fund the throwaway key on the fork, then make a LOCKED stand-in vault for the treasury (Latch's real vault on mainnet)
TREASURY=$(RPC=$RPC KEY=$KEY PQ_RECORD=$PQ_RECORD node --input-type=module -e '
import fs from "node:fs"; import { randomBytes } from "node:crypto";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, toHex } from "viem"; import { privateKeyToAccount } from "viem/accounts";
const chain = { id: 31337, name: "fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [process.env.RPC] } } };
const me = privateKeyToAccount(fs.readFileSync(process.env.KEY, "utf8").trim()), F = JSON.parse(fs.readFileSync(process.env.PQ_RECORD, "utf8")).factory;
const pub = createPublicClient({ chain, transport: http() }), w = createWalletClient({ account: me, chain, transport: http() });
await createTestClient({ chain, mode: "hardhat", transport: http() }).setBalance({ address: me.address, value: parseEther("100") });
const T = { type: "tuple", name: "p", components: [["bytes16","lmsI"],["bytes32","lmsRoot"],["address","owner"],["uint32","delay"],["bytes32","freezeHead"],["bool","startLocked"],["bool","lockOnCanary"]].map(([type, name]) => ({ type, name })) };
const abi = [{ type: "function", name: "deploy", stateMutability: "nonpayable", inputs: [T], outputs: [{ type: "address" }] }, { type: "function", name: "vaultAddress", stateMutability: "view", inputs: [T], outputs: [{ type: "address" }] }, { type: "function", name: "isVault", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] }];
const P = { lmsI: toHex(randomBytes(16)), lmsRoot: toHex(randomBytes(32)), owner: "0x0000000000000000000000000000000000000000", delay: 0, freezeHead: toHex(new Uint8Array(32)), startLocked: true, lockOnCanary: true };
const v = await pub.readContract({ address: F, abi, functionName: "vaultAddress", args: [P] });
await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: F, abi, functionName: "deploy", args: [P], gas: 1_000_000n }) });
if (!(await pub.readContract({ address: F, abi, functionName: "isVault", args: [v] }))) throw new Error("vault not made");
console.log(v);')
echo "throwaway deploy key funded on the fork · stand-in treasury vault $TREASURY"
REHEARSE=1 RPC=$RPC KEY_FILE=$KEY PQ_RECORD=$PQ_RECORD TREASURY=$TREASURY node scripts/deploy-v5.mjs
REHEARSE=1 RPC=$RPC KEY_FILE=$KEY PQ_RECORD=$PQ_RECORD TREASURY=$TREASURY node scripts/deploy-v5.mjs --send
echo "== smoke: v5 launches"
V=5 RPC=$RPC PQ_RECORD=$PQ_RECORD node scripts/smoke-v4.mjs
echo "== BuybackV2 against the deployed buyback"
RPC=$RPC BUYBACK=$(node -e 'console.log(JSON.parse(require("fs").readFileSync("deployments/31337-v5.json","utf8")).buybackV2)') node --test test/buybackv2.fork.mjs
echo "REHEARSAL PASSED · v5 record in deployments/31337-v5.json · fork stays up on :$PORT"
