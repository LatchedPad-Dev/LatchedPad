// Deploy Latch to an EVM chain: the token implementation, then LatchPad.
// The pad has no owner and no admin functions: once deployed, nothing about it can change.
//
//   RPC=…            chain RPC (Elysium mainnet: https://rpc.elysium.kinetiq.xyz)
//   DEPLOYER_KEY=0x… key that pays gas (only needs a little HYPE)
//   LAUNCH_FEE=0.1   HYPE per launch; seeds each new coin's own buyback pool (decimal string)
//   CONFIRM=mainnet  required when the chain id is 99901
//
// Prints addresses and writes deployments/<chainId>.json for the site.
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, parseEther, formatEther, getContractAddress, encodeDeployData } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Token = A("LatchToken"), Pad = A("LatchPad");
const { RPC, DEPLOYER_KEY, LAUNCH_FEE = "0.1", CONFIRM } = process.env;
if (!RPC || !DEPLOYER_KEY) { console.error("set RPC and DEPLOYER_KEY"); process.exit(1); }

const PARAMS = {
  feeBps: 100,              // 1% of each trade
  maxCreatorShareBps: 5000, // creators choose up to 50% of the fee; the rest buys that coin back
  minVirtual: parseEther("5"),
  maxVirtual: parseEther("500"),
  launchFee: parseEther(LAUNCH_FEE),
};

const probe = createPublicClient({ transport: http(RPC) });
const chainId = await probe.getChainId();
const chain = { id: chainId, name: `chain-${chainId}`, nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });
const account = privateKeyToAccount(DEPLOYER_KEY);
const w = createWalletClient({ account, chain, transport: http(RPC) });

if (chainId === 99901 && CONFIRM !== "mainnet") { console.error("Elysium MAINNET: re-run with CONFIRM=mainnet"); process.exit(1); }
// the settings are permanent: on mainnet the launch fee is pinned to the value the site and docs state
if (chainId === 99901 && LAUNCH_FEE !== "0.1") { console.error(`Refusing: LAUNCH_FEE must be 0.1 on mainnet (got ${LAUNCH_FEE})`); process.exit(1); }

// The live site already points at the addresses this key's first two transactions create
// (app/js/config.js). Refuse to deploy anywhere else, so the site never needs an update.
const SITE = { deployer: "0xA37a48C9e395760ffA1d142576d927A4949Acf1f", impl: "0x19B37c8d078a0553b7794c221CF3Cf8939998f83", pad: "0x587Fdf18E66eC6249270217a8d887bd4c83D38F9" };
const nonce = await pub.getTransactionCount({ address: account.address });
const willImpl = getContractAddress({ from: account.address, nonce: BigInt(nonce) });
const willPad = getContractAddress({ from: account.address, nonce: BigInt(nonce) + 1n });
const matchesSite = account.address === SITE.deployer && nonce === 0 && willImpl === SITE.impl && willPad === SITE.pad;
console.log(`will deploy impl ${willImpl}, pad ${willPad} (nonce ${nonce}) · ${matchesSite ? "matches the site" : "does NOT match the site's addresses"}`);
if (chainId === 99901 && !matchesSite) { console.error("Refusing: on mainnet the deploy must land at the addresses the site expects (fresh deploy key, nonce 0)."); process.exit(1); }
const bal = await pub.getBalance({ address: account.address });
const gasPrice = await pub.getGasPrice();
console.log(`chain ${chainId} · deployer ${account.address} · balance ${formatEther(bal)} HYPE · gas price ${gasPrice} wei`);
// estimate both deploys against this chain (on Elysium this includes the parent-chain data cost)
const padArgs = (impl) => [impl, PARAMS.feeBps, PARAMS.maxCreatorShareBps, PARAMS.minVirtual, PARAMS.maxVirtual, PARAMS.launchFee];
const estImpl = await pub.estimateGas({ account, data: Token.bytecode });
const estPad = await pub.estimateGas({ account, data: encodeDeployData({ abi: Pad.abi, bytecode: Pad.bytecode, args: padArgs(willImpl) }), nonce: nonce + 1 }).catch(() => 2_000_000n);
const blockGas = (await pub.getBlock()).gasLimit;
console.log(`gas estimate: impl ${estImpl}, pad ${estPad} · block gas limit ${blockGas}`);
if (estImpl > blockGas || estPad > blockGas) { console.error("Refusing: a deploy would not fit in a block"); process.exit(1); }
const need = (gasPrice * (estImpl + estPad) * 3n) / 2n; // 50% headroom for gas price moves
console.log(`estimated cost ≈ ${formatEther(gasPrice * (estImpl + estPad))} HYPE`);
if (bal < need) { console.error(`not enough HYPE: need about ${formatEther(need)}`); process.exit(1); }

async function deploy(art, args, label) {
  const hash = await w.deployContract({ abi: art.abi, bytecode: art.bytecode, args });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${label} deploy failed: ${hash}`);
  console.log(`${label.padEnd(16)} ${r.contractAddress}  gas ${r.gasUsed}  tx ${hash}`);
  return r;
}
const implR = await deploy(Token, [], "LatchToken impl");
const impl = implR.contractAddress;
const padR = await deploy(Pad, padArgs(impl), "LatchPad");
const pad = padR.contractAddress;

// read back every setting before anyone relies on it
const rd = (fn, args = []) => pub.readContract({ address: pad, abi: Pad.abi, functionName: fn, args });
const got = {
  impl: await rd("tokenImplementation"), feeBps: Number(await rd("feeBps")), maxCreatorShareBps: Number(await rd("maxCreatorShareBps")),
  minVirtual: await rd("minVirtualHype"), maxVirtual: await rd("maxVirtualHype"), launchFee: await rd("launchFee"), count: await rd("tokenCount"),
};
if (got.impl.toLowerCase() !== impl.toLowerCase() || got.feeBps !== PARAMS.feeBps || got.maxCreatorShareBps !== PARAMS.maxCreatorShareBps
  || got.minVirtual !== PARAMS.minVirtual || got.maxVirtual !== PARAMS.maxVirtual || got.launchFee !== PARAMS.launchFee || got.count !== 0n) throw new Error("read-back mismatch");
console.log("read-back ok");

const out = { chainId, pad, tokenImplementation: impl, deployedAtBlock: Number(padR.blockNumber), params: { ...PARAMS, minVirtual: String(PARAMS.minVirtual), maxVirtual: String(PARAMS.maxVirtual), launchFee: String(PARAMS.launchFee) } };
fs.mkdirSync(new URL("../deployments/", import.meta.url), { recursive: true });
fs.writeFileSync(new URL(`../deployments/${chainId}.json`, import.meta.url), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
if (pad.toLowerCase() !== willPad.toLowerCase() || impl.toLowerCase() !== willImpl.toLowerCase()) throw new Error(`deployed at unexpected addresses: impl ${impl}, pad ${pad}`);
console.log(matchesSite ? "deployed at the site's addresses: the site is now live, no update needed" : "deployed (test chain)");
