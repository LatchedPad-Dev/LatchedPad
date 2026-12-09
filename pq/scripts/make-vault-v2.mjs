// Deploy one vault v2 from the policy JSON the offline signer v2 shows in step 2 (copy it into a file). Anyone can
// deploy any vault; the policy alone decides who controls it, so the key that pays the gas gets no power over it.
//   node scripts/make-vault-v2.mjs policy.json            dry run: checks the policy, prints the address, sends nothing
//   node scripts/make-vault-v2.mjs policy.json --send     deploys it
// The vault v2 factory comes from evm/deployments/<chain>-v6.json (V6_RECORD to override). REHEARSE=1 RPC=… for the
// private fork. KEY_FILE pays the gas (default /srv/latch/keys/deployer-mainnet.key).
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, defineChain, getAddress, formatEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const REHEARSE = process.env.REHEARSE === "1";
const RPC = REHEARSE ? process.env.RPC || "http://127.0.0.1:18559" : "https://rpc.elysium.kinetiq.xyz";
const CHAIN_ID = REHEARSE ? 31337 : 99901;
const KEY_FILE = process.env.KEY_FILE || "/srv/latch/keys/deployer-mainnet.key";
const stop = (m) => { console.error(`STOP: ${m} Nothing sent.`); process.exit(1); };
const file = process.argv[2];
if (!file || !fs.existsSync(file)) stop("give the policy JSON file from the signer v2.");
const V6 = JSON.parse(fs.readFileSync(process.env.V6_RECORD || new URL(`../../evm/deployments/${CHAIN_ID}-v6.json`, import.meta.url), "utf8"));
const F = JSON.parse(fs.readFileSync(new URL("../build/LatchPQVaultFactoryV2.json", import.meta.url), "utf8"));
const raw = JSON.parse(fs.readFileSync(file, "utf8"));
const P = { alg: Number(raw.alg), lmsI: raw.lmsI, lmsRoot: raw.lmsRoot, owner: getAddress(raw.owner), delay: Number(raw.delay), startLocked: !!raw.startLocked,
  lockOnCanary: !!raw.lockOnCanary, committed: !!raw.committed, bounty: BigInt(raw.bounty ?? 0), freezeHashes: raw.freezeHashes ?? [] };
if (!/^0x[0-9a-f]{32}$/i.test(P.lmsI) || !/^0x[0-9a-f]{64}$/i.test(P.lmsRoot) || !P.freezeHashes.every((h) => /^0x[0-9a-f]{64}$/i.test(h))) stop("the policy JSON is not the signer v2's.");
const chain = defineChain({ id: CHAIN_ID, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 4 }) });
if ((await pub.getChainId()) !== CHAIN_ID) stop(REHEARSE ? "not the local fork." : "not Elysium mainnet.");
const read = (functionName, args) => pub.readContract({ address: V6.vaultFactoryV2, abi: F.abi, functionName, args });
if (!(await read("valid", [P]))) stop("the factory refuses this policy.");
const v = await read("vaultAddress", [P]);
console.log(`policy   ${P.alg === 2 ? "HSS" : "LMS"} key · ${P.startLocked ? "LOCKED" : `GUARDED, owner ${P.owner}, delay ${P.delay / 3600} h`}${P.lockOnCanary ? ", locks if the canary fires" : ""}${P.committed ? ", COMMITTED (30-day notice)" : ""} · bounty ${formatEther(P.bounty)} HYPE · ${P.freezeHashes.length} watcher(s)`);
console.log(`vault    ${v} (vault v2 factory ${V6.vaultFactoryV2}, chain ${CHAIN_ID}) · balance ${formatEther(await pub.getBalance({ address: v }))} HYPE`);
if (await read("isVault", [v])) { console.log(`already deployed · key ${await read("keyOf", [v])}`); process.exit(0); }
if (!process.argv.includes("--send")) { console.log("dry run: nothing sent. Check the address equals the signer's, then add --send."); process.exit(0); }
const account = privateKeyToAccount(fs.readFileSync(KEY_FILE, "utf8").trim());
const w = createWalletClient({ account, chain, transport: http(RPC, { timeout: 120_000 }) });
const r = await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: V6.vaultFactoryV2, abi: F.abi, functionName: "deploy", args: [P], gas: 1_500_000n }) });
if (r.status !== "success" || !(await read("isVault", [v]))) stop("the deploy reverted.");
console.log(`LIVE     vault v2 ${v} · key ${await read("keyOf", [v])} · tx ${r.transactionHash}`);
