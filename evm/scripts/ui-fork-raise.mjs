// A private fork of Elysium for testing app/raise.html: LatchRaise with raises in each state, and a test wallet.
// Nothing here sends anything to the real chain. The node keeps running after this exits; its pid is printed.
//   node scripts/ui-fork-raise.mjs   then tunnel port 18563 and open, on localhost:
//   raise.html?rpc=http://127.0.0.1:18563&chain=31337&raise=<raise>&usdc=<usdc>&raiseList=<list>&testkey=<testKey>
// The test key is made fresh each run and only ever holds fork balances.
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, parseAbi, defineChain } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const PORT = 18563, RPC = `http://127.0.0.1:${PORT}`, FORK = "https://rpc.elysium.kinetiq.xyz";
const USDC = "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65", WHALE = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1";
const Raise = JSON.parse(fs.readFileSync(new URL("../build/LatchRaise.json", import.meta.url)));
const ERC20 = parseAbi(["function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)"]);
const chain = defineChain({ id: 31337, name: "fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 600_000 }) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC, { timeout: 600_000 }) });
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC, { timeout: 600_000 }) });
const D = 10n ** 6n, H = 3600n;

const node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", env: { ...process.env, FORK_URL: FORK }, detached: true });
node.unref();
for (let i = 0; i < 240; i++) { try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
console.log("node pid", node.pid, "fork block", await pub.getBlockNumber());

const testKey = generatePrivateKey();
const [deployer, alice, bob, other, tester] = [generatePrivateKey(), generatePrivateKey(), generatePrivateKey(), generatePrivateKey(), testKey].map((k) => privateKeyToAccount(k));
const send = async (a, address, abi, functionName, args = []) => {
  const r = await pub.waitForTransactionReceipt({ hash: await w(a).writeContract({ address, abi, functionName, args, gas: 12_000_000n }) });
  if (r.status !== "success") throw new Error(functionName + " reverted");
  return r;
};
for (const a of [deployer, alice, bob, other, tester]) await tc.setBalance({ address: a.address, value: parseEther("100") });
await tc.setBalance({ address: WHALE, value: parseEther("10") });
await tc.impersonateAccount({ address: WHALE });
for (const [a, amt] of [[alice, 40_000n], [bob, 20_000n], [tester, 20_000n]]) {
  await pub.waitForTransactionReceipt({ hash: await w({ address: WHALE, type: "json-rpc" }).writeContract({ address: USDC, abi: ERC20, functionName: "transfer", args: [a.address, amt * D], account: WHALE }) });
}
const raise = (await pub.waitForTransactionReceipt({ hash: await w(deployer).deployContract({ abi: Raise.abi, bytecode: Raise.bytecode, args: [USDC] }) })).contractAddress;
const R = (a, fn, args) => send(a, raise, Raise.abi, fn, args);
const put = async (a, id, amt) => { await send(a, USDC, ERC20, "approve", [raise, amt * D]); await R(a, "contribute", [id, amt * D]); };

// 1 closed (the tester is its project and hasn't claimed), 2 ready to close, 3 ended short (refunds)
await R(deployer, "create", ["Fork Closed", "FCLS", 1_000n * D, 50_000n * D, 0n, 0n, H, tester.address]);
await R(deployer, "create", ["Fork Ready", "FRDY", 1_000n * D, 10_000n * D, 0n, 0n, H, other.address]);
await R(deployer, "create", ["Fork Short", "FSHT", 5_000n * D, 10_000n * D, 0n, 0n, H, other.address]);
await put(alice, 1n, 20_000n); await put(tester, 1n, 5_000n);
await put(bob, 2n, 3_000n); await put(tester, 2n, 2_000n);
await put(tester, 3n, 1_000n);
await tc.increaseTime({ seconds: 7200 }); await tc.mine({ blocks: 1 });
await R(alice, "close", [1n]);
await R(alice, "claim", [1n]);
const token = (await pub.readContract({ address: raise, abi: Raise.abi, functionName: "raises", args: [1n] }))[3];
// 4 open now with a wallet limit, 5 opens in two days with markup in its name (it must show as text)
await R(deployer, "create", ["Fork Open", "FOPN", 1_000n * D, 100_000n * D, 10_000n * D, 0n, 7n * 24n * H, other.address]);
const later = BigInt((await pub.getBlock()).timestamp) + 2n * 24n * H;
await R(deployer, "create", ["<b>Fork</b> Later", "<i>FL", 1_000n * D, 10_000n * D, 0n, later, 24n * H, other.address]);
await put(bob, 4n, 3_000n);
console.log(JSON.stringify({ raise, usdc: USDC, token, tester: tester.address, testKey, other: other.address, list: `1:${tester.address},2:${other.address},3:${other.address},4:${other.address},5:${other.address},6:${bob.address}` }));
process.exit(0);
