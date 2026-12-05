// Deploy Latch pairing beside v1 and Snowball on Elysium mainnet: LatchTokenPair (implementation), then LatchPadPair.
// Wired to Uniswap v3 on Elysium, WHYPE, LATCH, and the v1 and Snowball pads (all checked on chain). Latch's 0.1% goes
// to TREASURY. No owner, no admin: once deployed nothing can change. Earlier pads and their coins are untouched.
//   ssh ops-host TREASURY=0x… node /srv/latch/scripts/deploy-pair.mjs           dry run: checks everything, sends nothing
//   ssh ops-host TREASURY=0x… node /srv/latch/scripts/deploy-pair.mjs --send    deploys
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, parseAbi, formatEther, getContractAddress, encodeDeployData, defineChain, getCreate2Address, keccak256, encodeAbiParameters } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const RPC = "https://rpc.elysium.kinetiq.xyz";
const V1_PAD = "0x587Fdf18E66eC6249270217a8d887bd4c83D38F9";
const SNOW_PAD = "0xe509b40f366593E8B94c1273BF5A496E5337f9AA";
const LATCH = "0x6940e31950470d61731a79bd0c9aa556b4aa8ef4";
const TREASURY = process.env.TREASURY;
const WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const FACTORY = "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f";
const NPM = "0xF025e0Fe9E331A0eF05c2ad3C4E9C64b625cda6f";
const INIT_HASH = "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54";
const TEST = "0x77429a6c5aD74D8E768F0012F7f96314d06C1036", TEST_POOL = "0x0724945DF9A2CD87Af14C1234d86be0061fa0ABe";
const stop = (m) => { console.error(`STOP: ${m} Nothing sent.`); process.exit(1); };

const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Token = A("LatchTokenPair"), Pad = A("LatchPadPair"), V1 = A("LatchPad");
// refuse a stale build: every contract source must be older than the build it was compiled into
{
  const dir = new URL("../contracts/", import.meta.url), built = fs.statSync(new URL("../build/LatchPadPair.json", import.meta.url)).mtimeMs;
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(new URL(e.name + "/", d)) : e.name.endsWith(".sol") ? [new URL(e.name, d)] : []);
  const newer = walk(dir).filter((f) => fs.statSync(f).mtimeMs > built);
  if (newer.length) { console.error("build is older than " + newer.map((f) => f.pathname.split("/contracts/")[1]).join(", ") + ": run node scripts/compile.mjs (it must finish without errors) and the tests first."); process.exit(1); }
}
if (!/^0x[0-9a-fA-F]{40}$/.test(TREASURY || "")) stop("set TREASURY=0x… (the wallet that receives Latch's 0.1%).");
const chain = defineChain({ id: 99901, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 4 }) });
const account = privateKeyToAccount(fs.readFileSync(new URL("../keys/deployer-mainnet.key", import.meta.url), "utf8").trim());
if ((await pub.getChainId()) !== 99901) stop("not Elysium mainnet.");

// 1. Uniswap on Elysium is what the pad will be wired to
const NPM_ABI = parseAbi(["function factory() view returns (address)", "function WETH9() view returns (address)"]);
const FAC_ABI = parseAbi(["function feeAmountTickSpacing(uint24) view returns (int24)", "function getPool(address,address,uint24) view returns (address)"]);
if ((await pub.readContract({ address: NPM, abi: NPM_ABI, functionName: "factory" })).toLowerCase() !== FACTORY.toLowerCase()) stop("position manager's factory mismatch.");
if ((await pub.readContract({ address: NPM, abi: NPM_ABI, functionName: "WETH9" })).toLowerCase() !== WHYPE.toLowerCase()) stop("position manager's WETH9 isn't WHYPE.");
if ((await pub.readContract({ address: FACTORY, abi: FAC_ABI, functionName: "feeAmountTickSpacing", args: [10000] })) !== 200) stop("1% tier isn't spacing 200.");
const [t0, t1] = TEST.toLowerCase() < WHYPE.toLowerCase() ? [TEST, WHYPE] : [WHYPE, TEST];
const computed = getCreate2Address({ from: FACTORY, salt: keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }], [t0, t1, 10000])), bytecodeHash: INIT_HASH });
if (computed !== TEST_POOL || (await pub.readContract({ address: FACTORY, abi: FAC_ABI, functionName: "getPool", args: [TEST, WHYPE, 10000] })) !== TEST_POOL) stop("pool address formula doesn't match Elysium's factory.");
console.log("uniswap  factory, position manager, WHYPE, 1% tier and pool address formula all check out");

// 2. pads, LATCH, treasury
const v1 = (fn) => pub.readContract({ address: V1_PAD, abi: V1.abi, functionName: fn });
const P = { fee: await v1("launchFee") };
for (const [n, a] of [["v1 pad", V1_PAD], ["Snowball pad", SNOW_PAD], ["LATCH", LATCH]]) if (((await pub.getCode({ address: a })) || "0x") === "0x") stop(`${n} has no code at ${a}.`);
const sym = await pub.readContract({ address: LATCH, abi: parseAbi(["function symbol() view returns (string)"]), functionName: "symbol" });
if (sym !== "Latch") stop(`LATCH's symbol is ${sym}.`);
const tcode = (await pub.getCode({ address: TREASURY })) || "0x";
console.log(`params   launch fee ${formatEther(P.fee)} HYPE (as v1) · LATCH ${LATCH} · treasury ${TREASURY}${tcode === "0x" ? " (a wallet)" : " (a contract: make sure it can receive HYPE)"}`);

// 3. cost
const nonce = await pub.getTransactionCount({ address: account.address });
const willImpl = getContractAddress({ from: account.address, nonce: BigInt(nonce) });
const willPad = getContractAddress({ from: account.address, nonce: BigInt(nonce) + 1n });
const padArgs = [willImpl, P.fee, WHYPE, LATCH, TREASURY, V1_PAD, SNOW_PAD, FACTORY, NPM, INIT_HASH];
const gasPrice = await pub.getGasPrice();
const eImpl = await pub.estimateGas({ account, data: Token.bytecode });
const ePad = await pub.estimateGas({ account, data: encodeDeployData({ abi: Pad.abi, bytecode: Pad.bytecode, args: padArgs }) });
const cost = gasPrice * (eImpl + ePad), bal = await pub.getBalance({ address: account.address });
console.log(`deploy   impl → ${willImpl}, pad → ${willPad} (key ${account.address}, nonce ${nonce})`);
console.log(`cost     ≈ ${formatEther(cost)} HYPE (gas ${eImpl} + ${ePad} at ${gasPrice} wei) · key holds ${formatEther(bal)} HYPE`);
if (bal < (cost * 3n) / 2n) stop(`the deploy key needs about ${formatEther((cost * 3n) / 2n)} HYPE.`);
if (!process.argv.includes("--send")) { console.log("dry run: nothing sent. Add --send to deploy."); process.exit(0); }

// 4. deploy and read back
const w = createWalletClient({ account, chain, transport: http(RPC) });
async function deploy(art, args, label) {
  const hash = await w.deployContract({ abi: art.abi, bytecode: art.bytecode, args });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") stop(`${label} deploy reverted (${hash}).`);
  console.log(`${label.padEnd(9)}${r.contractAddress} · block ${r.blockNumber} · tx ${hash}`);
  return r;
}
const implR = await deploy(Token, [], "impl");
const padR = await deploy(Pad, [implR.contractAddress, ...padArgs.slice(1)], "pad");
const pad = padR.contractAddress;
const rd = (fn) => pub.readContract({ address: pad, abi: Pad.abi, functionName: fn });
const eq = async (fn, v) => String(await rd(fn)).toLowerCase() === String(v).toLowerCase();
const ok = (await eq("tokenImplementation", implR.contractAddress)) && (await eq("launchFee", P.fee)) && (await eq("whype", WHYPE)) && (await eq("latch", LATCH))
  && (await eq("treasury", TREASURY)) && (await eq("v1Pad", V1_PAD)) && (await eq("snowballPad", SNOW_PAD)) && (await eq("v3Factory", FACTORY))
  && (await rd("positions")).toLowerCase() === NPM.toLowerCase() && (await rd("poolInitCodeHash")) === INIT_HASH && (await rd("tokenCount")) === 0n;
if (!ok) stop("read-back mismatch: do not use this deploy.");
fs.writeFileSync(new URL("../deployments/99901-pair.json", import.meta.url), JSON.stringify({ chainId: 99901, pad, tokenImplementation: implR.contractAddress, txs: { impl: implR.transactionHash, pad: padR.transactionHash }, deployedAtBlock: Number(padR.blockNumber), treasury: TREASURY, latch: LATCH, uniswap: { factory: FACTORY, positions: NPM, whype: WHYPE } }, null, 2));
console.log(`LIVE     Pair pad ${pad} · all settings read back correctly · saved deployments/99901-pair.json`);
