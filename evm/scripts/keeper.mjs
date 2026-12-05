// Latch auto-pool watcher. For every coin launched on LatchPad, opens a coin/WHYPE pool on Uniswap v3
// (Elysium) so DEX sites can index it: buys a small seed on the coin's curve, creates the 1% pool at the
// curve's price, adds full-range liquidity, then makes one tiny swap so the pool shows as traded.
// Runs from its own gas-only keeper key (KEEPER_KEY_FILE, default keys/keeper.key; it refuses the deploy key), logs
// every transaction to TXLOG before broadcasting, and checks the pool's slot0 against the curve's price before adding
// liquidity and before its swap. Spends at most SEED_HYPE per coin and DAILY_MAX coins a day.
//   node scripts/keeper.mjs --once --dry     look at every coin and say what it would do; sends nothing
//   node scripts/keeper.mjs                  run forever (the latch-keeper service)
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, parseAbi, parseEther, formatEther, defineChain, encodeFunctionData } from "viem";
import { signer, send, priceGuard, v3SqrtPrice, agree } from "./guard.mjs";

const RPC = process.env.RPC || "https://rpc.elysium.kinetiq.xyz";
const PAD = "0x587Fdf18E66eC6249270217a8d887bd4c83D38F9", WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const FACTORY = "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f", NPM = "0xF025e0Fe9E331A0eF05c2ad3C4E9C64b625cda6f", ROUTER = "0x2d01411773c8C24805306E89A41F7855C3c4Fe65";
const FEE = 10000, TICK = 887200;
const SEED_HYPE = parseEther(process.env.SEED_HYPE || "0.02");   // per coin: ~45% buy, ~45% pool, the rest the first swap
const DAILY_MAX = Number(process.env.DAILY_MAX || 20);
const GAS_RESERVE = parseEther("0.004");
const POLL_MS = 15_000;
const STATE = new URL("../keeper-state.json", import.meta.url);
const DRY = process.argv.includes("--dry"), ONCE = process.argv.includes("--once");
const F = { MAX_TX: 1, WALLET_CAP: 2, OPEN_AT: 4, HOURS: 8, WEEKDAYS: 16, LOCKUP: 32, LOTS: 64 };

const PAD_ABI = JSON.parse(fs.readFileSync(new URL("../build/LatchPad.json", import.meta.url), "utf8")).abi;
const TOKEN_ABI = JSON.parse(fs.readFileSync(new URL("../build/LatchToken.json", import.meta.url), "utf8")).abi;
const ERC20 = parseAbi(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const FAC = parseAbi(["function getPool(address,address,uint24) view returns (address)"]);
const POOL = parseAbi(["function liquidity() view returns (uint128)"]);
const NPM_ABI = parseAbi([
  "function createAndInitializePoolIfNecessary(address token0, address token1, uint24 fee, uint160 sqrtPriceX96) payable returns (address pool)",
  "struct MintParams { address token0; address token1; uint24 fee; int24 tickLower; int24 tickUpper; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; address recipient; uint256 deadline; }",
  "function mint(MintParams params) payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function refundETH() payable", "function multicall(bytes[] data) payable returns (bytes[] results)",
]);
const ROUTER_ABI = parseAbi([
  "function factory() view returns (address)", "function WETH9() view returns (address)",
  "struct ExactInputSingleParams { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }",
  "function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)",
]);
const ZERO = "0x0000000000000000000000000000000000000000";

const account = signer();
const pub = createPublicClient({ transport: http(RPC, { retryCount: 4, retryDelay: 1500 }) });
const chain = defineChain({ id: await pub.getChainId(), name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const wallet = createWalletClient({ account, chain, transport: http(RPC) });
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const load = () => { try { return JSON.parse(fs.readFileSync(STATE, "utf8")); } catch { return { coins: {}, days: {} }; } };
const save = (s) => { if (!DRY) fs.writeFileSync(STATE, JSON.stringify(s, null, 1)); };
const today = () => new Date().toISOString().slice(0, 10);
const wait = async (hash, what) => { const r = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 }); if (r.status !== "success") throw new Error(`${what} reverted (${hash})`); log(`   ${what}: ${hash}`); return r; };
/** Sign, log, broadcast, wait. */
const W = async (what, address, abi, functionName, args, value) => wait(await send(wallet, pub, account, { to: address, data: encodeFunctionData({ abi, functionName, args }), value }, what), what);
const sqrt = (n) => { if (n < 2n) return n; let x = n, y = (x + 1n) / 2n; while (y < x) { x = y; y = (x + n / x) / 2n; } return x; };

// the router must be Uniswap's, on the same factory and wrapping HYPE as WHYPE
if ((await pub.readContract({ address: ROUTER, abi: ROUTER_ABI, functionName: "factory" })).toLowerCase() !== FACTORY.toLowerCase()) throw new Error("router factory mismatch");
if ((await pub.readContract({ address: ROUTER, abi: ROUTER_ABI, functionName: "WETH9" })).toLowerCase() !== WHYPE.toLowerCase()) throw new Error("router WETH9 mismatch");

/** Whether this coin's rules let a DEX pool work right now: "go", "wait" (retry later) or "skip" (never). */
function ruleGate(c) {
  const now = Math.floor(Date.now() / 1000), f = Number(c.flags);
  if (f & F.LOTS) return ["skip", "whole lots: most swaps would be refused"];
  if (f & F.OPEN_AT && now < Number(c.openTs)) return ["wait", "not open yet"];
  if (f & F.LOCKUP && now < Number(c.unlockTs)) return ["wait", "holders locked up"];
  if (f & F.HOURS) { const h = Math.floor((now % 86400) / 3600), s = Number(c.hoursStart), e = Number(c.hoursEnd); const open = s < e ? h >= s && h < e : h >= s || h < e; if (!open) return ["wait", "outside trading hours"]; }
  if (f & F.WEEKDAYS) { const wd = (Math.floor(now / 86400) + 3) % 7; if (!(Number(c.weekdayMask) & (1 << wd))) return ["wait", "not a trading day"]; }
  return ["go", ""];
}

async function seed(coin, name) {
  const buyHype = (SEED_HYPE * 45n) / 100n, poolHype = (SEED_HYPE * 45n) / 100n, swapHype = SEED_HYPE - buyHype - poolHype;
  const c = await pub.readContract({ address: coin, abi: TOKEN_ABI, functionName: "claims" });
  // 1. buy a seed on the curve, within the coin's own limits
  let out = await pub.readContract({ address: PAD, abi: PAD_ABI, functionName: "tokensForHype", args: [coin, buyHype] });
  if (Number(c.flags) & F.MAX_TX && out > c.maxTx) out = c.maxTx;
  if (Number(c.flags) & F.WALLET_CAP) { const cap = await pub.readContract({ address: coin, abi: TOKEN_ABI, functionName: "capAt", args: [BigInt(Math.floor(Date.now() / 1000))] }); if (out > cap / 2n) out = cap / 2n; }
  const refuse = await pub.readContract({ address: coin, abi: TOKEN_ABI, functionName: "wouldRefuse", args: [PAD, account.address, out] });
  if (Number(refuse)) throw new Error(`the coin would refuse the seed buy (rule ${refuse})`);
  const [cost, fee] = await pub.readContract({ address: PAD, abi: PAD_ABI, functionName: "quoteBuy", args: [coin, out] });
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
  if (DRY) { log(`   would buy ${formatEther(out)} ${name} for ${formatEther(cost + fee)} HYPE, pool it with ${formatEther(poolHype)} HYPE, then swap ${formatEther(swapHype)} HYPE`); return; }
  await W("seed bought", PAD, PAD_ABI, "buy", [coin, out, deadline], ((cost + fee) * 101n) / 100n);
  const held = await pub.readContract({ address: coin, abi: ERC20, functionName: "balanceOf", args: [account.address] });
  // 2. create the pool at the curve's price
  const priceE18 = await pub.readContract({ address: PAD, abi: PAD_ABI, functionName: "priceE18", args: [coin] });
  const coinFirst = BigInt(coin) < BigInt(WHYPE), [t0, t1] = coinFirst ? [coin, WHYPE] : [WHYPE, coin];
  const ratioE18 = coinFirst ? priceE18 : (10n ** 36n) / priceE18;
  const sqrtPriceX96 = sqrt((ratioE18 * 2n ** 192n) / 10n ** 18n);
  await W("pool created", NPM, NPM_ABI, "createAndInitializePoolIfNecessary", [t0, t1, FEE, sqrtPriceX96]);
  const pool = await pub.readContract({ address: FACTORY, abi: FAC, functionName: "getPool", args: [coin, WHYPE, FEE] });
  // slot0 pre-flight: a pool someone else opened first may sit at another price; liquidity goes in only at the curve's
  const check = async (step) => priceGuard(`${name} ${step}`, await agree(`${name} slot0`, (cl, b) => v3SqrtPrice(cl, pool, b)), sqrtPriceX96);
  await check("before adding liquidity");
  const r2 = await pub.readContract({ address: coin, abi: TOKEN_ABI, functionName: "wouldRefuse", args: [account.address, pool, held] });
  if (Number(r2)) throw new Error(`the coin would refuse a deposit into its pool (rule ${r2})`);
  // 3. full-range liquidity: the seed plus HYPE (wrapped by Uniswap)
  await W("approved", coin, ERC20, "approve", [NPM, held]);
  const [a0, a1] = coinFirst ? [held, poolHype] : [poolHype, held];
  const calls = [
    encodeFunctionData({ abi: NPM_ABI, functionName: "mint", args: [{ token0: t0, token1: t1, fee: FEE, tickLower: -TICK, tickUpper: TICK, amount0Desired: a0, amount1Desired: a1, amount0Min: (a0 * 80n) / 100n, amount1Min: (a1 * 80n) / 100n, recipient: account.address, deadline }] }),
    encodeFunctionData({ abi: NPM_ABI, functionName: "refundETH" }),
  ];
  await W("liquidity added", NPM, NPM_ABI, "multicall", [calls], poolHype);
  await check("before its first swap");
  // 4. one tiny swap so DEX sites list the pool
  const params = { tokenIn: WHYPE, tokenOut: coin, fee: FEE, recipient: account.address, amountIn: swapHype, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n };
  const { result: q } = await pub.simulateContract({ account, address: ROUTER, abi: ROUTER_ABI, functionName: "exactInputSingle", args: [params], value: swapHype });
  params.amountOutMinimum = (q * 97n) / 100n;
  await W("first swap", ROUTER, ROUTER_ABI, "exactInputSingle", [params], swapHype);
  log(`   ${name} is on Uniswap: https://dexscreener.com/elysium/${pool.toLowerCase()}`);
}

async function pass(state) {
  const n = Number(await pub.readContract({ address: PAD, abi: PAD_ABI, functionName: "tokenCount" }));
  if (!n) return;
  const coins = await pub.readContract({ address: PAD, abi: PAD_ABI, functionName: "tokensPage", args: [0n, BigInt(n)] });
  for (const coin of coins) {
    const key = coin.toLowerCase(), s = state.coins[key] || {};
    if (s.status === "done" || s.status === "skip") continue;
    if (s.retryAt && Date.now() < s.retryAt) continue;
    const name = await pub.readContract({ address: coin, abi: TOKEN_ABI, functionName: "symbol" }).catch(() => coin);
    const pool = await pub.readContract({ address: FACTORY, abi: FAC, functionName: "getPool", args: [coin, WHYPE, FEE] });
    if (!(DRY && process.env.FORCE?.toLowerCase() === key) && pool !== ZERO && (await pub.readContract({ address: pool, abi: POOL, functionName: "liquidity" })) > 0n) { log(`${name}: already has a pool (${pool}), nothing to do`); state.coins[key] = { status: "done", pool, note: "found" }; save(state); continue; }
    const c = await pub.readContract({ address: coin, abi: TOKEN_ABI, functionName: "claims" });
    const [gate, why] = ruleGate(c);
    if (gate === "skip") { log(`${name}: skipped for good (${why})`); state.coins[key] = { status: "skip", note: why }; save(state); continue; }
    if (gate === "wait") { log(`${name}: waiting (${why})`); state.coins[key] = { ...s, status: "wait", note: why, retryAt: Date.now() + 10 * 60_000 }; save(state); continue; }
    const d = today(); state.days[d] = state.days[d] || 0;
    if (state.days[d] >= DAILY_MAX) { log(`daily limit of ${DAILY_MAX} pools reached; ${name} waits until tomorrow`); return; }
    const bal = await pub.getBalance({ address: account.address });
    if (bal < SEED_HYPE + GAS_RESERVE) { log(`LOW BALANCE: the keeper key has ${formatEther(bal)} HYPE; needs ${formatEther(SEED_HYPE + GAS_RESERVE)} to pool ${name}. Send HYPE on Elysium to ${account.address}.`); if (!DRY) return; }
    log(`${name} (${coin}): opening its Uniswap pool`);
    try { await seed(coin, name); if (!DRY) { state.coins[key] = { status: "done", at: Date.now() }; state.days[d]++; save(state); } }
    catch (e) { const tries = (s.tries || 0) + 1; log(`${name}: failed (${e.shortMessage || e.message}); retry ${tries}/3 later`); state.coins[key] = { status: tries >= 3 ? "skip" : "wait", tries, note: String(e.shortMessage || e.message).slice(0, 200), retryAt: Date.now() + 15 * 60_000 }; save(state); }
  }
}

log(`latch keeper · ${account.address} · ${formatEther(SEED_HYPE)} HYPE per coin · max ${DAILY_MAX} a day${DRY ? " · DRY RUN" : ""}`);
const state = load();
do { try { await pass(state); } catch (e) { log("pass failed:", e.shortMessage || e.message); } if (!ONCE) await sleep(POLL_MS); } while (!ONCE);
