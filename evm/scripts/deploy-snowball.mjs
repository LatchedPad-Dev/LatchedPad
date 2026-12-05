// Deploy Latch Snowball beside v1 on Elysium mainnet: LatchTokenSnowball (implementation), then LatchPadSnowball.
// Same economics as the live v1 pad (read from it on chain), wired to Uniswap v3 on Elysium (checked on chain).
// No owner, no admin: once deployed nothing can change. v1 and its coins are untouched.
//   ssh ops-host node /srv/latch/scripts/deploy-snowball.mjs           dry run: checks everything, sends nothing
//   ssh ops-host node /srv/latch/scripts/deploy-snowball.mjs --send    deploys
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, parseAbi, formatEther, getContractAddress, encodeDeployData, defineChain, getCreate2Address, keccak256, encodeAbiParameters } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const RPC = "https://rpc.elysium.kinetiq.xyz";
const V1_PAD = "0x587Fdf18E66eC6249270217a8d887bd4c83D38F9";
const WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const FACTORY = "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f";
const NPM = "0xF025e0Fe9E331A0eF05c2ad3C4E9C64b625cda6f";
const INIT_HASH = "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54";
const TEST = "0x77429a6c5aD74D8E768F0012F7f96314d06C1036", TEST_POOL = "0x0724945DF9A2CD87Af14C1234d86be0061fa0ABe";
const stop = (m) => { console.error(`STOP: ${m} Nothing sent.`); process.exit(1); };

const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Token = A("LatchTokenSnowball"), Pad = A("LatchPadSnowball"), V1 = A("LatchPad");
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

// 2. same economics as v1
const v1 = (fn) => pub.readContract({ address: V1_PAD, abi: V1.abi, functionName: fn });
const P = { feeBps: Number(await v1("feeBps")), share: Number(await v1("maxCreatorShareBps")), minV: await v1("minVirtualHype"), maxV: await v1("maxVirtualHype"), fee: await v1("launchFee") };
console.log(`params   copied from v1: fee ${P.feeBps / 100}% · creator share up to ${P.share / 100}% · virtual ${formatEther(P.minV)}–${formatEther(P.maxV)} HYPE · launch fee ${formatEther(P.fee)} HYPE`);

// 3. cost
const nonce = await pub.getTransactionCount({ address: account.address });
const willImpl = getContractAddress({ from: account.address, nonce: BigInt(nonce) });
const willPad = getContractAddress({ from: account.address, nonce: BigInt(nonce) + 1n });
const padArgs = [willImpl, P.feeBps, P.share, P.minV, P.maxV, P.fee, WHYPE, FACTORY, NPM, INIT_HASH];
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
const ok = (await rd("tokenImplementation")).toLowerCase() === implR.contractAddress.toLowerCase() && Number(await rd("feeBps")) === P.feeBps
  && Number(await rd("maxCreatorShareBps")) === P.share && (await rd("minVirtualHype")) === P.minV && (await rd("maxVirtualHype")) === P.maxV
  && (await rd("launchFee")) === P.fee && (await rd("whype")).toLowerCase() === WHYPE.toLowerCase() && (await rd("v3Factory")).toLowerCase() === FACTORY.toLowerCase()
  && (await rd("positions")).toLowerCase() === NPM.toLowerCase() && (await rd("poolInitCodeHash")) === INIT_HASH && (await rd("tokenCount")) === 0n;
if (!ok) stop("read-back mismatch: do not use this deploy.");
fs.writeFileSync(new URL("../deployments/99901-snowball.json", import.meta.url), JSON.stringify({ chainId: 99901, pad, tokenImplementation: implR.contractAddress, deployedAtBlock: Number(padR.blockNumber), uniswap: { factory: FACTORY, positions: NPM, whype: WHYPE } }, null, 2));
console.log(`LIVE     Snowball pad ${pad} · all settings read back correctly · saved deployments/99901-snowball.json`);
