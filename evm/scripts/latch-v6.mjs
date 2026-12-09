// The new LATCH: a vaults-only coin on the v6 pad that today's LATCH migrates into (PLAN-V5-V6.md 3.5). Only old
// LATCH's Hub steward can launch it, so this script sends nothing. It checks everything, simulates the launch from the
// steward's address, and writes dist/latch-v6-launch.html: one button that sends that exact transaction from the
// steward's browser wallet.
//   node scripts/latch-v6.mjs [settings.json]      default latch-v6-launch.json
// Starting price: with virtualQuoteHype null, the new curve opens at old LATCH's pool price divided by the swap rate,
// so a holder's coins are worth the same on both sides at launch.
// REHEARSE=1 RPC=… on the private fork; there, --send-impersonated sends it as the steward (scripts/rehearse-v6.sh).
import fs from "node:fs";
import { createPublicClient, createWalletClient, createTestClient, http, formatEther, parseEther, defineChain, parseAbi, keccak256, encodeAbiParameters, parseAbiParameters, encodeFunctionData, getAddress } from "viem";

const REHEARSE = process.env.REHEARSE === "1";
const RPC = REHEARSE ? process.env.RPC || "http://127.0.0.1:18559" : "https://rpc.elysium.kinetiq.xyz";
const CHAIN_ID = REHEARSE ? 31337 : 99901;
const OLD = "0x6940e31950470d61731a79bd0c9aa556b4aa8ef4", DEAD = "0x000000000000000000000000000000000000dEaD", ZERO = "0x0000000000000000000000000000000000000000";
const stop = (m) => { console.error(`STOP: ${m}`); process.exit(1); };
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url)));
const Core = A("LatchPadV6"), Ext = A("LatchPadV5Ext"), Drop = A("LatchDropV6"), Token = A("LatchTokenV6");
const ERRS = [Token, Drop].flatMap((x) => x.abi.filter((e) => e.type === "error"));
const PadAbi = [...Core.abi, ...Ext.abi.filter((e) => e.type !== "constructor" && !Core.abi.some((c) => c.type === e.type && c.name === e.name)), ...ERRS];
const V6 = JSON.parse(fs.readFileSync(process.env.V6_RECORD || new URL(`../deployments/${CHAIN_ID}-v6.json`, import.meta.url), "utf8"));
const HUB = JSON.parse(fs.readFileSync(new URL("../deployments/99901-hub.json", import.meta.url), "utf8"));
const S = JSON.parse(fs.readFileSync(process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : new URL("../latch-v6-launch.json", import.meta.url), "utf8"));

const chain = defineChain({ id: CHAIN_ID, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 4, timeout: 120_000 }) });
if ((await pub.getChainId()) !== CHAIN_ID) stop("wrong chain.");
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const E = 10n ** 18n;

// old LATCH: its steward, circulating supply and price in its v4 pool (currency0 HYPE, currency1 LATCH)
const hubAbi = [{ type: "function", name: "coin", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "tuple", components: ["uint8 kind", "address pool", "uint24 fee", "int24 tickSpacing", "address hooks", "address steward", "uint64 imported", "uint64 lastBuy", "uint64 lastSnap", "uint8 snaps", "uint8 snapIdx", "uint64 lastMove", "uint256 supplyCap", "uint256 buybackPot", "uint256 floor", "uint256 floorLent", "uint256 deposited", "uint256 boughtHype", "uint256 boughtTokens", "uint256 burned", "uint256 held", "uint256[6] prices", "uint256[6] depths"].map((s) => { const [type, name] = s.split(" "); return { type, name }; }) }] }];
const steward = getAddress((await read(HUB.hub, hubAbi, "coin", [OLD])).steward);
const erc = parseAbi(["function totalSupply() view returns (uint256)", "function balanceOf(address) view returns (uint256)"]);
const oldCirc = (await read(OLD, erc, "totalSupply")) - (await read(OLD, erc, "balanceOf", [DEAD])) - (await read(OLD, erc, "balanceOf", [ZERO]));
const lp = V6.latchPool;
const id = keccak256(encodeAbiParameters(parseAbiParameters("address,address,uint24,int24,address"), [ZERO, OLD, lp.fee, lp.tickSpacing, lp.hooks]));
const slot0 = BigInt(await read(lp.manager, parseAbi(["function extsload(bytes32) view returns (bytes32)"]), "extsload", [keccak256(encodeAbiParameters(parseAbiParameters("bytes32,uint256"), [id, 6n]))]));
const sqrtP = slot0 & ((1n << 160n) - 1n);
if (sqrtP === 0n) stop("old LATCH's pool wasn't found.");
const Q = 1n << 96n;
const oldPriceE18 = (Q * Q * E) / (sqrtP * sqrtP); // HYPE wei per whole old LATCH (pool price is LATCH per HYPE)

// the launch
const supply = BigInt(S.supplyWhole) * E;
const setAside = (supply * BigInt(S.migrateBps)) / 10000n;
const reserve = supply - setAside;
const virtualQuote = S.virtualQuoteHype != null ? parseEther(String(S.virtualQuoteHype)) : (oldPriceE18 * oldCirc * reserve) / (setAside * E); // new price = old price × oldCirc / setAside
if (!/^0x[0-9a-fA-F]{40}$/.test(S.feeVault || "")) stop("set feeVault in the settings: Latch's vault v2 address (make it with the offline signer v2, then pq/scripts/make-vault-v2.mjs).");
const vfAbi = parseAbi(["function isVault(address) view returns (bool)"]);
if (!(await read(V6.vaultFactoryV2, vfAbi, "isVault", [S.feeVault]))) stop(`feeVault ${S.feeVault} is not a vault from the vault v2 factory ${V6.vaultFactoryV2}: deploy it first.`);
const why = await read(V6.drop, Drop.abi, "canMigrate", [OLD, steward]);
if (why !== 0) stop(`the drop refuses the migration for the steward ${steward}: canMigrate = ${why} (1 not on the Hub, 2 under 7 days, 3 under six snapshots, 4 under 5 HYPE, 5 not steward, 6 one open).`);
const L = {
  name: S.name, symbol: S.symbol, uri: S.uri, supply, quote: V6.deps.whype, virtualQuote, sniperBps: 0, sniperSecs: 0, rules: [],
  claims: { flags: S.vaultsOnly ? 1 << 7 : 0, maxTx: 0n, capStart: 0n, capEnd: 0n, rampSecs: 0, openTs: 0n, unlockTs: 0n, hoursStart: 0, hoursEnd: 0, weekdayMask: 0, lot: 0n },
  stages: S.stages.map((s) => ({ mcap: parseEther(String(s.mcapHype)), feeBps: s.feeBps, creatorBps: s.creatorBps, rewardsBps: s.rewardsBps, burnBps: s.burnBps })),
  payees: [{ to: getAddress(S.feeVault), bps: 10000 }], extra: { refBps: 0, loyaltyBps: 0, loyaltySecs: 0 },
  dropCfg: { bps: 0, root: "0x" + "00".repeat(32), holdersOf: ZERO, snapshotBlock: 0n }, pqCommit: "0x" + "00".repeat(32),
  migrate: { from: OLD, bps: S.migrateBps, windowDays: S.windowDays },
};
// latchV6 is set once, by this launch (review 24a N-2): it must still be unset, and these settings must keep the new
// LATCH pairable (no rules, no loyalty fee, VAULTS_ONLY only; the pad's pairable check runs again after the launch)
if ((await read(V6.pad, PadAbi, "latchV6")) !== ZERO) stop(`the v6 pad already has a new LATCH: ${await read(V6.pad, PadAbi, "latchV6")}.`);
if (L.rules.length || L.extra.loyaltyBps || L.claims.flags !== 1 << 7) stop("the new LATCH must be vaults-only with no rules and no loyalty fee, or it could not be a pair (review 24a N-1, N-2).");
const value = BigInt(V6.launchFee);
const sim = await pub.simulateContract({ account: steward, address: V6.pad, abi: PadAbi, functionName: "launch", args: [L], value }).catch((e) => stop(`the launch would revert: ${e.shortMessage || e.message}`));
const token = sim.result;
const gas = ((await pub.estimateGas({ account: steward, to: V6.pad, data: encodeFunctionData({ abi: PadAbi, functionName: "launch", args: [L] }), value })) * 13n) / 10n;
const fmt = (wei) => Number(wei) / 1e18;
console.log(`old LATCH   ${OLD} · steward ${steward} · circulating ${fmt(oldCirc).toLocaleString("en")} · pool price ${fmt(oldPriceE18).toExponential(4)} HYPE each`);
console.log(`new LATCH   ${token} (predicted) · supply ${S.supplyWhole.toLocaleString("en")} · ${S.vaultsOnly ? "VAULTS_ONLY" : "any holder"} · fee seat ${S.feeVault}`);
console.log(`migration   ${S.migrateBps / 100}% set aside (${fmt(setAside).toLocaleString("en")}) · rate ${(fmt(setAside) / fmt(oldCirc)).toFixed(6)} new per old · window ${S.windowDays} days · release 30 days`);
console.log(`curve       ${fmt(reserve).toLocaleString("en")} on the curve · virtual ${fmt(virtualQuote)} HYPE · opening price ${(fmt(virtualQuote) / fmt(reserve)).toExponential(4)} HYPE each`);
console.log(`transaction to ${V6.pad} · value ${formatEther(value)} HYPE · gas limit ${gas} · simulated from the steward: OK`);

if (process.argv.includes("--send-impersonated")) {
  if (!REHEARSE) stop("--send-impersonated is for the private fork only.");
  const tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
  await tc.impersonateAccount({ address: steward });
  await tc.setBalance({ address: steward, value: parseEther("10") });
  const hash = await createWalletClient({ chain, transport: http(RPC) }).writeContract({ account: steward, address: V6.pad, abi: PadAbi, functionName: "launch", args: [L], value, gas });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") stop("the launch reverted on the fork.");
  await tc.stopImpersonatingAccount({ address: steward });
  if ((await read(V6.pad, PadAbi, "latchV6")).toLowerCase() !== token.toLowerCase() || !(await read(V6.pad, PadAbi, "pairable", [token]))) stop("after the launch the pad doesn't record the new LATCH as latchV6, or won't take it as a pair.");
  console.log(`LAUNCHED    new LATCH ${token} on the fork · gas ${r.gasUsed} · the pad records it as latchV6 and takes it as a pair`);
  process.exit(0);
}

const data = encodeFunctionData({ abi: PadAbi, functionName: "launch", args: [L] });
const tx = { to: V6.pad, value: "0x" + value.toString(16), data, gas: "0x" + gas.toString(16) };
const page = `<!doctype html><meta charset="utf-8"><title>Launch the new LATCH</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 16px}code,textarea{font:12px ui-monospace,monospace}textarea{width:100%;height:120px}button{font-size:16px;padding:8px 16px}</style>
<h1>Launch the new LATCH</h1>
<p>Send this from old LATCH's Hub steward, <code>${steward}</code>, on Elysium (chain ${CHAIN_ID}). It launches <b>${S.name} (${S.symbol})</b> on the v6 pad <code>${V6.pad}</code>, ${S.vaultsOnly ? "vaults only" : "any holder"}, sets aside ${S.migrateBps / 100}% for old LATCH holders for ${S.windowDays} days, and pays its fees to <code>${S.feeVault}</code>. Value ${formatEther(value)} HYPE (the launch fee). It was simulated from the steward's address and succeeds; the new coin's address will be <code>${token}</code>.</p>
<p><button id="go">Send from my wallet</button> <span id="msg"></span></p>
<p>Data (check: to ${V6.pad}, value ${formatEther(value)} HYPE):</p><textarea readonly>${data}</textarea>
<script>
const TX = ${JSON.stringify(tx)}, STEWARD = "${steward.toLowerCase()}", CHAIN = "0x${CHAIN_ID.toString(16)}";
const msg = (t) => { document.getElementById("msg").textContent = t; };
document.getElementById("go").onclick = async () => {
  const eth = window.ethereum; if (!eth) return msg("No browser wallet found.");
  try {
    const [from] = await eth.request({ method: "eth_requestAccounts" });
    if (from.toLowerCase() !== STEWARD) return msg("Switch the wallet to the steward " + STEWARD + ". Nothing sent.");
    if ((await eth.request({ method: "eth_chainId" })).toLowerCase() !== CHAIN) return msg("Switch the wallet to Elysium (chain ${CHAIN_ID}). Nothing sent.");
    const hash = await eth.request({ method: "eth_sendTransaction", params: [{ from, ...TX }] });
    msg("Sent: " + hash + ". Send it to Claude.");
  } catch (e) { msg("Not sent: " + (e.message || e)); }
};
</script>`;
fs.mkdirSync(new URL("../dist/", import.meta.url), { recursive: true });
fs.writeFileSync(new URL("../dist/latch-v6-launch.html", import.meta.url), page);
console.log("PAGE        dist/latch-v6-launch.html: open it in the browser that holds the steward wallet and press the button.");
