#!/usr/bin/env bash
# The whole Elysium mainnet go-live in one command, once the deploy key holds a little HYPE.
#   ssh ops-host /srv/latch/scripts/go-live.sh
# 1. checks the deploy key: funded, and still at nonce 0 (so the contracts land where the site looks)
# 2. rebuilds and runs the full test suite, locally and on a fork of mainnet; any failure stops here
# 3. deploys LatchToken + LatchPad with the fixed settings and reads every setting back
# 4. checks, from the public RPC, that the pad is at the site's address with the right settings
# Nothing is sent until steps 1 and 2 pass.
set -euo pipefail
cd "$(dirname "$0")/.."
RPC=https://rpc.elysium.kinetiq.xyz
DEPLOYER=0xA37a48C9e395760ffA1d142576d927A4949Acf1f
PAD=0x587Fdf18E66eC6249270217a8d887bd4c83D38F9
IMPL=0x19B37c8d078a0553b7794c221CF3Cf8939998f83
rpc() { curl -s -X POST -H 'content-type: application/json' --data "$1" "$RPC"; }
hex() { node -e 'console.log(BigInt(JSON.parse(require("fs").readFileSync(0)).result).toString())'; }

echo "== 1/4 deploy key"
BAL=$(rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_getBalance\",\"params\":[\"$DEPLOYER\",\"latest\"]}" | hex)
NONCE=$(rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_getTransactionCount\",\"params\":[\"$DEPLOYER\",\"latest\"]}" | hex)
echo "balance $(node -e "console.log(Number(BigInt('$BAL'))/1e18)") HYPE · nonce $NONCE"
[ "$NONCE" = "0" ] || { echo "STOP: the deploy key has already sent a transaction (nonce $NONCE); the addresses would not match the site."; exit 1; }
node -e "process.exit(BigInt('$BAL') >= 3000000000000000n ? 0 : 1)" || { echo "STOP: send at least 0.003 HYPE (0.01 recommended) on Elysium to $DEPLOYER"; exit 1; }

echo "== 2/4 build and tests"
node scripts/compile.mjs
node --test test/pad.test.mjs 2>&1 | grep -E "^# (tests|pass|fail)"
FORK_URL=$RPC node --test test/pad.test.mjs 2>&1 | grep -E "^# (tests|pass|fail)"

echo "== 3/4 deploy to Elysium mainnet"
RPC=$RPC DEPLOYER_KEY=$(cat keys/deployer-mainnet.key) LAUNCH_FEE=0.1 CONFIRM=mainnet node scripts/deploy.mjs

echo "== 4/4 what the site will see"
node --input-type=module -e "
import { createPublicClient, http, parseAbi } from 'viem';
const c = createPublicClient({ transport: http('$RPC') });
const a = parseAbi(['function tokenImplementation() view returns (address)','function feeBps() view returns (uint16)','function maxCreatorShareBps() view returns (uint16)','function launchFee() view returns (uint256)','function minVirtualHype() view returns (uint256)','function maxVirtualHype() view returns (uint256)','function tokenCount() view returns (uint256)']);
const code = await c.getCode({ address: '$PAD' });
const r = (f) => c.readContract({ address: '$PAD', abi: a, functionName: f });
const got = { impl: await r('tokenImplementation'), feeBps: Number(await r('feeBps')), maxCreatorShareBps: Number(await r('maxCreatorShareBps')), launchFee: await r('launchFee'), minVirtual: await r('minVirtualHype'), maxVirtual: await r('maxVirtualHype'), coins: await r('tokenCount') };
const E = 10n ** 18n;
const ok = code && code !== '0x' && got.impl.toLowerCase() === '$IMPL'.toLowerCase() && got.feeBps === 100 && got.maxCreatorShareBps === 5000
  && got.launchFee === E / 10n && got.minVirtual === 5n * E && got.maxVirtual === 500n * E;
console.log({ padCode: code ? code.length / 2 - 1 + ' bytes' : 'none', ...got, launchFee: String(got.launchFee), minVirtual: String(got.minVirtual), maxVirtual: String(got.maxVirtual), coins: String(got.coins) });
if (!ok) { console.error('STOP: the pad does not look the way the site expects'); process.exit(1); }
console.log('Latch is live: https://latchedpad.com switches on by itself on its next load.');
"
