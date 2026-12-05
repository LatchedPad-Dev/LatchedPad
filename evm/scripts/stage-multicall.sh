#!/bin/sh
# copy Multicall3 from Elysium into the local staging chain (the site reads through it)
A=0xcA11bde05977b3631167028862bE2a173976CA11
CODE=$(curl -s -X POST -H "content-type: application/json" --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_getCode\",\"params\":[\"$A\",\"latest\"]}" https://rpc.elysium.kinetiq.xyz | node -pe "JSON.parse(require(\"fs\").readFileSync(0)).result")
curl -s -X POST -H "content-type: application/json" --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"hardhat_setCode\",\"params\":[\"$A\",\"$CODE\"]}" ${RPC:-http://127.0.0.1:18547}
echo
