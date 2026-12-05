// Review 18 PoC: LatchLendV2 shares moved "into their own Latch vault" (as LendV2's notice suggests) cannot be
// withdrawn by any vault from the deployed factory. A vault reaches a lender pool only through LEND_DEPOSIT and
// LEND_WITHDRAW, and both call its immutable LEND, which the factory wires to the live v1 LatchLend.
// On the private fork, inside evm_snapshot / evm_revert: deploy LendV2 (locks = live LatchLocks), deposit 1 HYPE,
// transferShares to the rehearsed treasury vault (made by the rehearsed factory), then read where that vault's
// LEND_WITHDRAW would go.
//   cd /tmp/v5 && node poc/18-lendv2-vault.mjs
import fs from "node:fs";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, formatEther, parseAbi, defineChain, keccak256, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const RPC = "http://127.0.0.1:18559";
const chain = defineChain({ id: 31337, name: "fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
if ((await pub.getChainId()) !== 31337) throw new Error("not the private fork");
const V5 = JSON.parse(fs.readFileSync("deployments/31337-v5.json", "utf8"));
const PQ = JSON.parse(fs.readFileSync("/srv/latch-pq/deployments/31337-pq.json", "utf8"));
const LendV2 = JSON.parse(fs.readFileSync("build/LatchLendV2.json", "utf8"));
const vault = V5.treasury, LOCKS = PQ.wiredTo.LOCKS, LATCH = "0x6940e31950470d61731a79bd0c9aa556b4aa8ef4";
const vAbi = parseAbi(["function LEND() view returns (address)", "function LEND_WITHDRAW() view returns (uint8)", "function LEND_DEPOSIT() view returns (uint8)"]);
const fAbi = parseAbi(["function isVault(address) view returns (bool)"]);

const me = privateKeyToAccount(generatePrivateKey());
const w = createWalletClient({ account: me, chain, transport: http(RPC) });
const wait = (hash) => pub.waitForTransactionReceipt({ hash });
const NOFEE = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
const snap = await tc.snapshot();
try {
  await tc.setBalance({ address: me.address, value: parseEther("10") });
  const lend = (await wait(await w.deployContract({ abi: LendV2.abi, bytecode: LendV2.bytecode, args: [LOCKS], ...NOFEE }))).contractAddress;
  await wait(await w.writeContract({ address: lend, abi: LendV2.abi, functionName: "deposit", args: [LATCH], value: parseEther("1"), ...NOFEE }));
  const shares = await pub.readContract({ address: lend, abi: LendV2.abi, functionName: "sharesOf", args: [LATCH, me.address] });
  await wait(await w.writeContract({ address: lend, abi: LendV2.abi, functionName: "transferShares", args: [LATCH, vault, shares], ...NOFEE }));
  const vShares = await pub.readContract({ address: lend, abi: LendV2.abi, functionName: "sharesOf", args: [LATCH, vault] });
  const vBal = await pub.readContract({ address: lend, abi: LendV2.abi, functionName: "balanceOf", args: [LATCH, vault] });
  const lendOfVault = await pub.readContract({ address: vault, abi: vAbi, functionName: "LEND" });
  const v1Code = await pub.getCode({ address: lendOfVault });
  const sel = keccak256(toHex("transferShares(address,address,uint256)")).slice(2, 10);
  console.log(`LendV2 deployed at ${lend} (locks ${LOCKS})`);
  console.log(`vault ${vault}: factory.isVault = ${await pub.readContract({ address: PQ.factory, abi: fAbi, functionName: "isVault", args: [vault] })}`);
  console.log(`after transferShares: LendV2.sharesOf(LATCH, vault) = ${vShares}, worth ${formatEther(vBal)} HYPE`);
  console.log(`vault.LEND() = ${lendOfVault} (the live v1 LatchLend; has transferShares selector: ${v1Code.includes(sel)})`);
  console.log(`vault.LEND() == LendV2 ? ${lendOfVault.toLowerCase() === lend.toLowerCase()}`);
  console.log(`LEND_WITHDRAW (kind ${await pub.readContract({ address: vault, abi: vAbi, functionName: "LEND_WITHDRAW" })}) calls ILend(LEND).withdraw(...): it can never reach ${lend}; no other vault action calls an arbitrary contract with withdraw(). The 1 HYPE is stuck.`);
} finally { await tc.revert({ id: snap }); }
