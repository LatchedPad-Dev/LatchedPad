// Review 19 PoC: LatchLendV2's vault refusal (review 18, M-1 fix) only looks at the code hash `to` has right now.
// A vault's address is known before it is deployed (factory.vaultAddress(P), CREATE2), and the launch page hands out
// such counterfactual vault addresses as payees. transferShares to that address passes (no code yet), then anyone
// deploys the vault, and the shares sit at an address whose only lender call is ILend(LEND).withdraw on LatchLend v1.
// Runs on its own private hardhat chain (port 18611, chain 31337, no fork); it starts and stops the node itself.
//   cp audits/poc/19-lendv2-counterfactual.mjs /tmp/attack/poc/ && cd /tmp/attack && node poc/19-lendv2-counterfactual.mjs
//   (reads evm artifacts from ./build and vault artifacts from $PQ_BUILD, default /tmp/attack-pq/build)
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, formatEther, keccak256, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const PORT = 18611, RPC = `http://127.0.0.1:${PORT}`;
const PQ = process.env.PQ_BUILD || "/tmp/attack-pq/build";
const A = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const LendV2 = A("build/LatchLendV2.json"), Factory = A(`${PQ}/LatchPQVaultFactory.json`), Vault = A(`${PQ}/LatchPQVault.json`), Canary = A(`${PQ}/LatchCanary.json`);
const chain = { id: 31337, name: "private", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });
const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const node = spawn("npx", ["hardhat", "node", "--port", String(PORT), "--config", "hardhat.config.cjs"], { stdio: "ignore", env: { ...process.env, FORK_URL: "" }, detached: true });
const stop = () => { try { process.kill(-node.pid); } catch {} };
process.on("exit", stop);
for (let i = 0; i < 120; i++) { try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
if ((await pub.getChainId()) !== 31337) throw new Error("not the private chain");

const acct = () => privateKeyToAccount(generatePrivateKey());
const [deployer, alice, bob] = [acct(), acct(), acct()];
for (const a of [deployer, alice, bob]) await tc.setBalance({ address: a.address, value: parseEther("1000") });
const w = (a) => createWalletClient({ account: a, chain, transport: http(RPC) });
const wait = (hash) => pub.waitForTransactionReceipt({ hash });
const deploy = async (art, args) => (await wait(await w(deployer).deployContract({ abi: art.abi, bytecode: art.bytecode, args, gas: 12_000_000n }))).contractAddress;
const send = async (a, address, abi, functionName, args, value) => {
  const r = await wait(await w(a).writeContract({ address, abi, functionName, args, value, gas: 3_000_000n }));
  if (r.status !== "success") throw new Error(`${functionName} reverted`);
  return r;
};
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });

// the vault factory as deploy-pq wires it: LEND is LatchLend v1 (a stand-in address here), fixed in the implementation
const V1_LEND = "0x41bf3438D408398bcAE9789F87fCC9df6e21B086";
const dummy = (n) => "0x" + n.toString(16).padStart(40, "0");
const canary = await deploy(Canary, [dummy(0xc4)]);
const factory = await deploy(Factory, [canary, dummy(0x4), dummy(0x10c5), V1_LEND, dummy(0x40b), dummy(0xa11), dummy(0xeee)]);
const impl = await read(factory, Factory.abi, "implementation");
const cloneHash = keccak256(`0x363d3d373d3d3d363d73${impl.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`);
const lend = await deploy(LendV2, [dummy(0x10c5), cloneHash]); // LendV2 told the vault clone code hash, as deploy-v5 does
console.log(`factory ${factory}  implementation ${impl}  vault clone code hash ${cloneHash}`);
console.log(`LendV2 ${lend}  vaultCodeHash ${await read(lend, LendV2.abi, "vaultCodeHash")}`);

const TOKEN = dummy(0x70c0); // the lender pool's token (any address keys a pool)
await send(alice, lend, LendV2.abi, "deposit", [TOKEN], parseEther("10"));
const shares = await read(lend, LendV2.abi, "sharesOf", [TOKEN, alice.address]);
console.log(`alice deposits 10 HYPE: ${shares} shares, worth ${formatEther(await read(lend, LendV2.abi, "balanceOf", [TOKEN, alice.address]))} HYPE`);

// alice's vault policy (what the launch page builds); its address is known before anyone deploys it
const P = { lmsI: toHex(1n, { size: 16 }), lmsRoot: keccak256("0x01"), owner: alice.address, delay: 48 * 3600, freezeHead: "0x" + "00".repeat(32), startLocked: false, lockOnCanary: true };
const vault = await read(factory, Factory.abi, "vaultAddress", [P]);
console.log(`alice's vault address (counterfactual): ${vault}, code now: ${await pub.getCode({ address: vault }) ?? "0x"}`);

await send(alice, lend, LendV2.abi, "transferShares", [TOKEN, vault, shares]);
console.log(`transferShares(token, vault, ${shares}) succeeded: VaultCannotWithdraw did not fire`);

await send(bob, factory, Factory.abi, "deploy", [P]); // anyone may deploy any valid policy's vault
const code = await pub.getCode({ address: vault });
console.log(`vault deployed by bob: isVault=${await read(factory, Factory.abi, "isVault", [vault])}, code hash ${keccak256(code)} == LendV2.vaultCodeHash: ${keccak256(code) === cloneHash}`);
console.log(`LendV2.sharesOf(token, vault) = ${await read(lend, LendV2.abi, "sharesOf", [TOKEN, vault])}, worth ${formatEther(await read(lend, LendV2.abi, "balanceOf", [TOKEN, vault]))} HYPE`);
console.log(`vault.LEND() = ${await read(vault, Vault.abi, "LEND")}; == LendV2? ${(await read(vault, Vault.abi, "LEND")).toLowerCase() === lend.toLowerCase()}`);

// the same transfer to the now-deployed vault is refused, so the guard exists; it just looked too early
await send(bob, lend, LendV2.abi, "deposit", [TOKEN], parseEther("1"));
const bs = await read(lend, LendV2.abi, "sharesOf", [TOKEN, bob.address]);
const refused = await pub.simulateContract({ account: bob, address: lend, abi: LendV2.abi, functionName: "transferShares", args: [TOKEN, vault, bs] }).then(() => "passed", (e) => { for (let x = e; x; x = x.cause) if (x.data?.errorName) return `reverted ${x.data.errorName}`; return "reverted"; });
console.log(`bob's transferShares to the deployed vault: ${refused}`);
// LendV2.withdraw needs msg.sender == vault; the vault's only lender call is LEND_WITHDRAW -> ILend(LEND).withdraw on v1
const vaultCanReach = Vault.abi.some((e) => e.type === "function" && e.stateMutability !== "view" && /lend/i.test(e.name));
console.log(`vault has a function that takes a lender address: ${vaultCanReach}; the 10 HYPE behind alice's shares cannot be withdrawn`);
stop();
process.exit(0);
