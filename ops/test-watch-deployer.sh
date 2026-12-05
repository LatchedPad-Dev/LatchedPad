#!/usr/bin/env bash
# Gate test: a deploy-key transaction the runner did not log raises the alert. Runs on ops-host against a private
# fork (port 18561); the deploy key is impersonated on the fork, so no key is read. Needs ops/ and scripts/guard.mjs
# in /srv/latch.
set -u
W=$(mktemp -d); cd /srv/latch
PORT=18561; F=http://127.0.0.1:$PORT; D=0xA37a48C9e395760ffA1d142576d927A4949Acf1f
rpc() { curl -s -X POST -H "content-type: application/json" --data "$1" $F; }
(cd /srv/latch && FORK_URL=https://rpc.elysium.kinetiq.xyz setsid npx hardhat node --hostname 127.0.0.1 --port $PORT --config hardhat.config.cjs >/tmp/p0-fork2.log 2>&1 < /dev/null &)
for i in $(seq 1 90); do rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_chainId\"}" | grep -q result && break; sleep 1; done
# webhook receiver
cat > $W/recv.mjs <<"R"
import http from "node:http"; import fs from "node:fs";
http.createServer((q, s) => { let b = ""; q.on("data", (d) => (b += d)).on("end", () => { fs.appendFileSync(process.env.HOOK, new Date().toISOString() + " " + b + "\n"); s.end("ok"); }); }).listen(18562, "127.0.0.1");
R
: ; (HOOK=$W/hook.txt setsid timeout 120 node $W/recv.mjs >/dev/null 2>&1 &)
(RPC=$F TXLOG=$PWD/$W/txlog-test.jsonl STATE_FILE=$PWD/$W/watch-state.json POLL_MS=200 ALERT_WEBHOOK=http://127.0.0.1:18562/ setsid timeout 100 node ops/watch-deployer.mjs > $W/watch.log 2>&1 &)
sleep 4
rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"hardhat_impersonateAccount\",\"params\":[\"$D\"]}" >/dev/null
N=$(rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_getTransactionCount\",\"params\":[\"$D\",\"pending\"]}" | grep -o "0x[0-9a-f]*" | head -1); N=$((N))
echo "deploy key nonce on the fork: $N"
echo "== 1. a transaction the runner logged first (nonce $N)"
echo "{\"t\":\"test\",\"from\":\"$D\",\"nonce\":$N,\"hash\":\"(fork)\",\"purpose\":\"test logged\"}" >> $W/txlog-test.jsonl
rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_sendTransaction\",\"params\":[{\"from\":\"$D\",\"to\":\"0x000000000000000000000000000000000000dEaD\",\"value\":\"0x1\"}]}" | grep -o "0x[0-9a-f]\{64\}"
sleep 2
echo "== 2. a transaction nobody logged (nonce $((N+1)))"
T0=$(date +%s.%N)
rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_sendTransaction\",\"params\":[{\"from\":\"$D\",\"to\":\"0x000000000000000000000000000000000000bEEF\",\"value\":\"0x2386F26FC10000\"}]}" | grep -o "0x[0-9a-f]\{64\}"
for i in $(seq 1 50); do [ -s $W/hook.txt ] && break; sleep 0.1; done
T1=$(date +%s.%N); echo "webhook received after $(echo "$T1 - $T0" | bc) s"
echo "-- watcher log:"; cut -c1-260 $W/watch.log
echo "-- webhook body:"; cut -c1-300 $W/hook.txt
echo "== 3. guard.send logs the hash before broadcast, and it is the mined hash"
K=0x$(openssl rand -hex 32); echo $K > $W/k2.key
A=$(node -e "import(\"viem/accounts\").then(m=>console.log(m.privateKeyToAccount(process.argv[1]).address))" $K)
rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"hardhat_setBalance\",\"params\":[\"$A\",\"0x8AC7230489E80000\"]}" >/dev/null
KEEPER_KEY_FILE=$PWD/$W/k2.key TXLOG=$PWD/$W/txlog-send.jsonl node --input-type=module -e "
import { createPublicClient, createWalletClient, http, defineChain } from \"viem\"; import { signer, send } from \"./scripts/guard.mjs\"; import fs from \"node:fs\";
const pub = createPublicClient({ transport: http(\"$F\") }); const chain = defineChain({ id: await pub.getChainId(), name: \"f\", nativeCurrency: { name: \"HYPE\", symbol: \"HYPE\", decimals: 18 }, rpcUrls: { default: { http: [\"$F\"] } } });
const account = signer(); const wallet = createWalletClient({ account, chain, transport: http(\"$F\") });
const hash = await send(wallet, pub, account, { to: \"0x000000000000000000000000000000000000dEaD\", value: 1n }, \"test\");
const line = JSON.parse(fs.readFileSync(\"$W/txlog-send.jsonl\", \"utf8\").trim().split(\"\n\").at(-1));
const r = await pub.waitForTransactionReceipt({ hash });
console.log(\"logged\", line.hash.slice(0, 14), \"nonce\", line.nonce, \"· mined\", r.transactionHash.slice(0, 14), r.status, \"· match:\", line.hash === r.transactionHash);"
P=$(ss -ltnp | grep ":$PORT " | grep -o "pid=[0-9]*" | cut -d= -f2 | head -1); [ -n "$P" ] && kill $P && echo "fork stopped"
rm -f $W/k2.key
