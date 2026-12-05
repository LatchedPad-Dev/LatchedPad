// Deploy one vault from the policy JSON the offline signer shows in step 2 (copy it into a file). Anyone can deploy
// any vault; the policy alone decides who controls it, so the key that pays the gas gets no power over it.
//   node scripts/make-vault.mjs policy.json            dry run: checks the policy, prints the address, sends nothing
//   node scripts/make-vault.mjs policy.json --send     deploys it
// Prints the vault address and its key id: the runner's LATCH_VAULT and LATCH_VAULT_KEY when it is Latch's vault.
// Uses deployments/<chain>-pq.json for the factory. REHEARSE=1 RPC=… for the private fork. KEY_FILE pays the gas
// (default /srv/latch/keys/deployer-mainnet.key).
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, defineChain, getAddress, formatEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const REHEARSE = process.env.REHEARSE === "1";
const RPC = REHEARSE ? process.env.RPC || "http://127.0.0.1:18559" : "https://rpc.elysium.kinetiq.xyz";
const CHAIN_ID = REHEARSE ? 31337 : 99901;
const KEY_FILE = process.env.KEY_FILE || "/srv/latch/keys/deployer-mainnet.key";
const stop = (m) => { console.error(`STOP: ${m} Nothing sent.`); process.exit(1); };
const file = process.argv[2];
if (!file || !fs.existsSync(file)) stop("give the policy JSON file from the signer.");
const rec = JSON.parse(fs.readFileSync(new URL(`../deployments/${CHAIN_ID}-pq.json`, import.meta.url), "utf8"));
const raw = JSON.parse(fs.readFileSync(file, "utf8"));
const P = { lmsI: raw.lmsI, lmsRoot: raw.lmsRoot, owner: getAddress(raw.owner), delay: Number(raw.delay), freezeHead: raw.freezeHead, startLocked: !!raw.startLocked, lockOnCanary: !!raw.lockOnCanary };
if (!/^0x[0-9a-f]{32}$/i.test(P.lmsI) || !/^0x[0-9a-f]{64}$/i.test(P.lmsRoot) || !/^0x[0-9a-f]{64}$/i.test(P.freezeHead)) stop("the policy JSON is not the signer's.");
const T = { type: "tuple", name: "p", components: [["bytes16", "lmsI"], ["bytes32", "lmsRoot"], ["address", "owner"], ["uint32", "delay"], ["bytes32", "freezeHead"], ["bool", "startLocked"], ["bool", "lockOnCanary"]].map(([type, name]) => ({ type, name })) };
const abi = [
  { type: "function", name: "deploy", stateMutability: "nonpayable", inputs: [T], outputs: [{ type: "address" }] },
  { type: "function", name: "vaultAddress", stateMutability: "view", inputs: [T], outputs: [{ type: "address" }] },
  { type: "function", name: "valid", stateMutability: "view", inputs: [T], outputs: [{ type: "bool" }] },
  { type: "function", name: "isVault", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "keyOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bytes32" }] },
];
const chain = defineChain({ id: CHAIN_ID, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 4 }) });
if ((await pub.getChainId()) !== CHAIN_ID) stop(REHEARSE ? "not the local fork." : "not Elysium mainnet.");
const F = rec.factory, read = (functionName, args) => pub.readContract({ address: F, abi, functionName, args });
if (!(await read("valid", [P]))) stop("the factory refuses this policy.");
const v = await read("vaultAddress", [P]);
console.log(`policy   ${P.startLocked ? "LOCKED" : `GUARDED, owner ${P.owner}, delay ${P.delay / 3600} h`}${P.lockOnCanary ? ", locks if the canary fires" : ""}`);
console.log(`vault    ${v} (factory ${F}, chain ${CHAIN_ID}) · balance ${formatEther(await pub.getBalance({ address: v }))} HYPE`);
if (await read("isVault", [v])) { console.log(`already deployed · LATCH_VAULT=${v} LATCH_VAULT_KEY=${await read("keyOf", [v])}`); process.exit(0); }
if (!process.argv.includes("--send")) { console.log("dry run: nothing sent. Check the address equals the signer's, then add --send."); process.exit(0); }
if (!fs.existsSync(KEY_FILE)) stop(`no key at ${KEY_FILE}.`);
const w = createWalletClient({ account: privateKeyToAccount(fs.readFileSync(KEY_FILE, "utf8").trim()), chain, transport: http(RPC) });
const r = await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: F, abi, functionName: "deploy", args: [P], gas: 1_000_000n }) });
if (r.status !== "success" || !(await read("isVault", [v]))) stop(`deploy failed (${r.transactionHash}).`);
console.log(`deployed · tx ${r.transactionHash} · LATCH_VAULT=${v} LATCH_VAULT_KEY=${await read("keyOf", [v])}`);
