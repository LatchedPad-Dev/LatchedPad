// Review 19 PoC (measurement): how much gas LatchBuybackV2.buy() needs when Montra's hook refuses the first sizes and
// the buy halves, against the 600,000 gas the runner gives it (evm/scripts/runner.mjs: act(..., "buy", [], 600_000n)).
// A refused size runs inside try/catch, so a buy that runs short of gas does not revert: it can halve further or end in
// BuySkipped, with lastBuy set either way. For each starting price (moved down by a separate swap of x HYPE before the
// buy) it prints the gas a full-gas buy() used and what buy() does with a 600,000 gas limit.
// Runs on its own private fork of Elysium mainnet (port 18614, chain 31337), like 19-buyback-ref.mjs.
//   cp audits/poc/19-buyback-gas.mjs /tmp/attack/poc/ && cd /tmp/attack && node poc/19-buyback-gas.mjs
import fs from "node:fs";
import { spawn } from "node:child_process";
import solc from "solc";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, formatEther, decodeEventLog } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const PORT = 18614, RPC = `http://127.0.0.1:${PORT}`;
const PM = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1", LATCH = "0x6940e31950470d61731a79bd0C9aA556b4Aa8EF4";
const FEE = 8388608, SPACING = 200, HOOK = "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC", LOCKS = "0x55322952f89652732DcE7E11cb6146e36Fcb376c";
const B = JSON.parse(fs.readFileSync("build/LatchBuybackV2.json", "utf8"));
const chain = { id: 31337, name: "fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 180_000 }) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC, { timeout: 180_000 }) });
const node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { stdio: "ignore", env: { ...process.env, FORK_URL: "https://rpc.elysium.kinetiq.xyz" }, detached: true });
const stop = () => { try { process.kill(-node.pid); } catch {} };
process.on("exit", stop);
for (let i = 0; i < 240; i++) { try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 1000)); } }
if ((await pub.getChainId()) !== 31337) throw new Error("not the private fork");

const src = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;
interface IPM {
    struct PoolKey { address c0; address c1; uint24 fee; int24 ts; address hooks; }
    struct SP { bool z; int256 a; uint160 l; }
    function unlock(bytes calldata) external returns (bytes memory);
    function swap(PoolKey memory, SP memory, bytes calldata) external returns (int256);
    function settle() external payable returns (uint256);
    function take(address, address, uint256) external;
}
contract Mover {
    IPM immutable pm; address immutable latch; address immutable hooks;
    constructor(address pm_, address latch_, address hooks_) { pm = IPM(pm_); latch = latch_; hooks = hooks_; }
    function down() external payable { pm.unlock(abi.encode(msg.value)); }
    function unlockCallback(bytes calldata d) external returns (bytes memory) {
        uint256 amt = abi.decode(d, (uint256));
        int256 delta = pm.swap(IPM.PoolKey(address(0), latch, ${FEE}, ${SPACING}, hooks), IPM.SP(true, -int256(amt), 4295128740), "");
        pm.settle{value: uint256(uint128(-int128(delta >> 128)))}();
        pm.take(latch, address(this), uint256(uint128(int128(delta))));
        return "";
    }
}`;
const out = JSON.parse(solc.compile(JSON.stringify({ language: "Solidity", sources: { "M.sol": { content: src } }, settings: { optimizer: { enabled: true, runs: 200 }, outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } } })));
const Mv = out.contracts["M.sol"].Mover;
const acct = () => privateKeyToAccount(generatePrivateKey());
const [me, keeper] = [acct(), acct()];
for (const a of [me, keeper]) await tc.setBalance({ address: a.address, value: parseEther("10000") });
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC, { timeout: 180_000 }) });
const wait = (hash) => pub.waitForTransactionReceipt({ hash });
const NOFEE = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
const bb = (await wait(await w(me).deployContract({ abi: B.abi, bytecode: B.bytecode, args: [PM, LATCH, FEE, SPACING, HOOK, LOCKS], ...NOFEE }))).contractAddress;
const mv = (await wait(await w(me).deployContract({ abi: Mv.abi, bytecode: "0x" + Mv.evm.bytecode.object, args: [PM, LATCH, HOOK], ...NOFEE }))).contractAddress;
await wait(await w(me).sendTransaction({ to: bb, value: parseEther("10"), ...NOFEE }));
const evs = (r) => r.logs.filter((l) => l.address.toLowerCase() === bb.toLowerCase()).map((l) => { try { return decodeEventLog({ abi: B.abi, ...l }); } catch { return null; } }).filter(Boolean);
const say = (e) => e.map((x) => x.eventName === "Bought" ? `Bought(${formatEther(x.args.hypeSpent)} HYPE)` : x.eventName === "BuySkipped" ? "BuySkipped" : x.eventName).join(", ") || "-";
const isolated = async (fn) => { const id = await tc.snapshot(); try { return await fn(); } finally { await tc.revert({ id }); } };

console.log(`BuybackV2 ${bb} with 10 HYPE (a buy is 0.75 HYPE to lockers + 0.75 HYPE to swap)`);
for (const x of ["0", "0.3", "0.5", "0.52", "0.54", "0.55", "0.56", "0.57", "0.58", "0.59", "0.6"]) {
  const setup = async () => {
    await wait(await w(keeper).writeContract({ address: bb, abi: B.abi, functionName: "poke", ...NOFEE }));
    await tc.mine({ blocks: 1 });
    if (x !== "0") await wait(await w(me).writeContract({ address: mv, abi: Mv.abi, functionName: "down", value: parseEther(x), ...NOFEE }));
  };
  const full = await isolated(async () => { await setup(); const r = await wait(await w(keeper).writeContract({ address: bb, abi: B.abi, functionName: "buy", gas: 15_000_000n, ...NOFEE })); return { gas: r.gasUsed, e: evs(r), status: r.status }; });
  // the runner first simulates with the same limit and skips the call (retrying in 10 minutes) if that fails
  const capped = await isolated(async () => {
    await setup();
    const sim = await pub.simulateContract({ account: keeper, address: bb, abi: B.abi, functionName: "buy", gas: 600_000n }).then(() => "passes", (e) => `fails (${e.details || e.shortMessage})`);
    try { const r = await wait(await w(keeper).writeContract({ address: bb, abi: B.abi, functionName: "buy", gas: 600_000n, ...NOFEE })); return { gas: r.gasUsed, e: evs(r), status: `[runner's simulation ${sim}] ${r.status}` }; }
    catch (e) { return { gas: "-", e: [], status: `[runner's simulation ${sim}] reverted (${e.details || e.shortMessage})` }; }
  });
  console.log(`price moved by a ${x.padEnd(4)} HYPE swap first: full gas -> ${full.status} ${say(full.e)} using ${full.gas} gas | 600k limit -> ${capped.status} ${say(capped.e)} using ${capped.gas} gas`);
}
stop();
process.exit(0);
