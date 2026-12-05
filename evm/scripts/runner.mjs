// Latch runner. Keeps v2 coins moving on time, from its own gas-only keeper key (KEEPER_KEY_FILE, default
// keys/keeper.key; it refuses the deploy key). Two duties need the deploy key, which is the treasury and the
// buyback's distributor: forwarding swept HYPE to the buyback wallet and the hourly LATCH holder share. They run only
// when TREASURY_KEY_FILE is set; otherwise they wait and say so. Every transaction is written to TXLOG before it is
// broadcast, and hub price snapshots and liquidations are cross-checked on every RPC in RPCS first.
//   - pays out every paired coin's holder rewards once each half hour ends (when there's a pot and holders)
//   - rolls every Snowball (Snowball pad and pair pad) once its hour is up, and runs each paired coin's hourly
//     buy-and-burn (the creator's burn share)
//   - once a day, sweeps Latch's 0.1% from the pair pad to the treasury (the deploy key) and forwards the HYPE part to
//     the buyback wallet
//   - the Latch Hub: hourly price snapshots for every connected token, buybacks once a pot is worth it, alliance
//     buybacks, ending finished locks, and starting the auction of any loan that can be liquidated
//   - triggers the buyback wallet: a buy every 15 minutes (15% of its HYPE into LATCH); every hour a burn of 25% of its
//     LATCH and, as its distributor, the 25% holder share (the list of 100k+ LATCH holders, built from LATCH's transfers)
//   - Latch's own receipts into Latch's post-quantum vault (LATCH_VAULT, checked against the vault factory PQ_FACTORY):
//     once a day the treasury sends every swept quote token other than HYPE to the vault, and, only if
//     VAULT_HYPE_KEEP is set, its HYPE above that amount and above what it still owes the buyback wallet
// Anyone can call these; rolls and payouts pay whoever calls 0.5%. Gas is capped by a daily budget.
//   node scripts/runner.mjs --once --dry     look at every coin and say what it would do; sends nothing
//   node scripts/runner.mjs                  run forever (the latch-runner service)
// Env: RPC, DAILY_GAS_HYPE (0.02), MIN_ROLL_HYPE (0.0005), OTHER_ROLL_HOURS (4), POLL_MS (30000), RESERVE_HYPE (0.002)
// Local testing: SNOW_PAD, PAIR_PAD, WHYPE, BUYBACK, KEY_FILE, STATE_FILE override the mainnet values.
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, parseEther, formatEther, defineChain, parseAbi, encodeFunctionData } from "viem";
import { signer, treasurySigner, treasuryLocked, send, agree } from "./guard.mjs";

const RPC = process.env.RPC || "https://rpc.elysium.kinetiq.xyz";
const SNOW_PAD = process.env.SNOW_PAD ?? "0xe509b40f366593E8B94c1273BF5A496E5337f9AA";
const PAIR_PAD = process.env.PAIR_PAD ?? (() => { try { return JSON.parse(fs.readFileSync(new URL("../deployments/99901-pair.json", import.meta.url), "utf8")).pad; } catch { return "0x3523AA1e78b6F051878d5aC80705AE1803eFf875"; } })();
const WHYPE = (process.env.WHYPE || "0xbA876237B0F021A6c6D852d6c26E107997cC5E81").toLowerCase();
const STATE = process.env.STATE_FILE ? new URL(`file://${process.env.STATE_FILE}`) : new URL("../runner-state.json", import.meta.url);
const HUBD = (() => { try { return JSON.parse(fs.readFileSync(new URL("../deployments/99901-hub.json", import.meta.url), "utf8")); } catch { return null; } })();
const HUB = process.env.HUB === "" ? null : process.env.HUB ? { hub: process.env.HUB, locks: process.env.LOCKS, alliances: process.env.ALLIANCES, deployedAtBlock: Number(process.env.HUB_BLOCK || 0) } : HUBD;
const MIN_HUB_BUY = parseEther(process.env.MIN_HUB_BUY_HYPE || "0.005");
// every v3 launcher: the first (99901-v3.json, Latch Coin's) and the one that opens pools at launch (99901-v3b.json)
const v3rec = (f) => { try { return JSON.parse(fs.readFileSync(new URL(`../deployments/${f}`, import.meta.url), "utf8")).pad; } catch { return ""; } };
const V3_PADS = (process.env.V3_PADS != null ? process.env.V3_PADS.split(",") : [v3rec("99901-v3.json"), v3rec("99901-v3b.json")]).filter(Boolean);
const isV3 = (a) => V3_PADS.some((x) => x.toLowerCase() === a.toLowerCase());
// the v4 launcher (stages, payees, referrals, loyalty fee, holder drops): one address, core + extension ABIs merged
const V4_PAD = process.env.V4_PAD ?? v3rec("99901-v4.json");
const isV4 = (a) => !!V4_PAD && V4_PAD.toLowerCase() === a.toLowerCase();
const PAIR_PADS = [PAIR_PAD, ...V3_PADS, V4_PAD].filter(Boolean);
const BUYBACK = process.env.BUYBACK ?? (() => { try { return JSON.parse(fs.readFileSync(new URL("../deployments/99901-buyback.json", import.meta.url), "utf8")).buyback; } catch { return ""; } })();
const DAILY_GAS = parseEther(process.env.DAILY_GAS_HYPE || "0.03");
const MIN_ROLL_HYPE = parseEther(process.env.MIN_ROLL_HYPE || "0.0005");
const OTHER_ROLL_MS = Number(process.env.OTHER_ROLL_HOURS || 4) * 3600_000;
const RESERVE = parseEther(process.env.RESERVE_HYPE || "0.002");
const POLL_MS = Number(process.env.POLL_MS || 30_000);
const SWEEP_MIN_HYPE = parseEther("0.001");
const DRY = process.argv.includes("--dry"), ONCE = process.argv.includes("--once");
// fixed gas for rolls: the pad needs 1M gas left before its Uniswap step, so an estimate can come in short
const GAS_FIRST_ROLL = 7_000_000n, GAS_ROLL = 3_500_000n;

const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url), "utf8")).abi;
const SP = A("LatchPadSnowball"), PPAIR = A("LatchPadPair"), PT = A("LatchTokenPair"), BB = A("LatchBuyback");
const V3P = (() => { try { return A("LatchPadV3"); } catch { return null; } })();
const V4P = (() => { try { return [...A("LatchPadV4"), ...A("LatchPadV4Ext").filter((x) => x.type === "function")]; } catch { return null; } })();
const HB = A("LatchHub"), LK = A("LatchLocks"), AL = A("LatchAlliances");
const SYM = parseAbi(["function symbol() view returns (string)"]);
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"]);
const BB2 = parseAbi(["function refTime() view returns (uint64)", "function poke()"]); // LatchBuybackV2 only
const PQF = parseAbi(["function isVault(address) view returns (bool)", "function keyOf(address) view returns (bytes32)"]);
const LATCH_VAULT = process.env.LATCH_VAULT || "", PQ_FACTORY = process.env.PQ_FACTORY || "";
// the LMS key of Latch's own vault (keccak256(I || root), shown by the signer): pinned, so an address that is some other
// factory vault, such as a look-alike made by grinding a policy, is refused
const LATCH_VAULT_KEY = (process.env.LATCH_VAULT_KEY || "").toLowerCase();
const VAULT_HYPE_KEEP = process.env.VAULT_HYPE_KEEP ? parseEther(process.env.VAULT_HYPE_KEEP) : null;

const account = signer(), treasury = treasurySigner();
const pub = createPublicClient({ transport: http(RPC, { retryCount: 4, retryDelay: 1500 }) });
const chain = defineChain({ id: await pub.getChainId(), name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const wallet = createWalletClient({ account, chain, transport: http(RPC) });
const account_ = account;
const twallet = treasury && createWalletClient({ account: treasury, chain, transport: http(RPC) });
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const today = () => new Date().toISOString().slice(0, 10);
const load = () => { try { return JSON.parse(fs.readFileSync(STATE, "utf8")); } catch { return { days: {}, rolled: {}, retry: {}, sweptAt: 0 }; } };
const save = (s) => { if (!DRY) fs.writeFileSync(STATE, JSON.stringify(s, null, 1)); };
const R = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const fmt = (v, q) => `${formatEther(v)} ${q === WHYPE ? "HYPE" : "(pair token)"}`;
const names = {};
const nameOf = async (t) => (names[t] ??= await R(t, SYM, "symbol").catch(() => t.slice(0, 10)));

async function list(pad, abi) {
  const n = Number(await R(pad, abi, "tokenCount"));
  const out = [];
  for (let i = 0; i < n; i += 200) out.push(...(await R(pad, abi, "tokensPage", [BigInt(i), BigInt(Math.min(200, n - i))])));
  return out;
}

/** Simulate, check the budget and balance, send, and book the gas actually spent. */
async function act(state, what, address, abi, functionName, args, gas, asTreasury = false) {
  const account = asTreasury ? treasury : account_, wallet_ = asTreasury ? twallet : wallet;
  const key = `${functionName}:${args.join(",")}`.toLowerCase();
  if (state.retry[key] && Date.now() < state.retry[key]) return;
  // a buyback buy or poke that can't run now is tried again within a minute: its reference window lasts 8 minutes
  const later = key === "buy:" || key === "poke:" ? 60_000 : 600_000;
  try { await pub.simulateContract({ account, address, abi, functionName, args, gas }); }
  catch (e) { log(`${what}: not now (${e.shortMessage || e.message}); trying again in ${later / 60_000} minute(s)`); state.retry[key] = Date.now() + later; return; }
  const price = await pub.getGasPrice();
  const limit = gas ?? ((await pub.estimateGas({ account, to: address, data: encodeFunctionData({ abi, functionName, args }) })) * 13n) / 10n + 100_000n;
  const worst = limit * price, d = today(), spent = BigInt(state.days[d] || "0");
  if (spent + worst > DAILY_GAS) { log(`${what}: today's gas budget (${formatEther(DAILY_GAS)} HYPE) is used up; waiting for tomorrow`); return "budget"; }
  const bal = await pub.getBalance({ address: account.address });
  if (bal < worst + RESERVE) { log(`LOW BALANCE: ${account.address} has ${formatEther(bal)} HYPE; ${what} needs up to ${formatEther(worst)} for gas. Send HYPE on Elysium to ${account.address}.`); return "budget"; }
  if (DRY) { log(`${what}: would send (up to ${formatEther(worst)} HYPE gas)`); return; }
  const hash = await send(wallet_, pub, account, { to: address, data: encodeFunctionData({ abi, functionName, args }), gas: limit }, what);
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  const cost = r.gasUsed * (r.effectiveGasPrice ?? price);
  state.days[d] = String(spent + cost);
  for (const k of Object.keys(state.days)) if (k < new Date(Date.now() - 14 * 86400_000).toISOString().slice(0, 10)) delete state.days[k];
  if (r.status !== "success") { log(`${what}: REVERTED ${hash}`); state.retry[key] = Date.now() + later; save(state); return; }
  delete state.retry[key];
  save(state);
  log(`${what}: done · gas ${formatEther(cost)} HYPE · ${hash}`);
  return "sent";
}

// LATCH balances, kept up to date from LATCH's Transfer events (public data anyone can recompute)
const TRANSFER = { type: "event", name: "Transfer", inputs: [{ name: "from", type: "address", indexed: true }, { name: "to", type: "address", indexed: true }, { name: "value", type: "uint256", indexed: false }] };
const LATCH_FROM_BLOCK = BigInt(process.env.LATCH_FROM_BLOCK || "14887700");
const holders = { scanned: LATCH_FROM_BLOCK - 1n, bal: new Map(), code: new Map() };
async function holderList() {
  const latch = await R(BUYBACK, BB, "latch"), min = await R(BUYBACK, BB, "MIN_HOLD"), max = Number(await R(BUYBACK, BB, "MAX_HOLDERS"));
  const skip = new Set([BUYBACK, await R(BUYBACK, BB, "manager"), await R(BUYBACK, BB, "hooks"), latch, "0x000000000000000000000000000000000000dEaD", "0x0000000000000000000000000000000000000000"].map((a) => a.toLowerCase()));
  const head = await pub.getBlockNumber();
  for (let from = holders.scanned + 1n; from <= head; from += 50_000n) {
    const to = from + 49_999n > head ? head : from + 49_999n;
    for (const l of await pub.getLogs({ address: latch, event: TRANSFER, fromBlock: from, toBlock: to })) {
      const f = l.args.from.toLowerCase(), t = l.args.to.toLowerCase(), v = l.args.value;
      holders.bal.set(f, (holders.bal.get(f) || 0n) - v);
      holders.bal.set(t, (holders.bal.get(t) || 0n) + v);
    }
    holders.scanned = to;
  }
  const big = [...holders.bal].filter(([a, b]) => b >= min && !skip.has(a)).sort((x, y) => (y[1] > x[1] ? 1 : -1));
  const out = [];
  for (const [a] of big) {
    if (!holders.code.has(a)) { const c = (await pub.getCode({ address: a })) || "0x"; holders.code.set(a, c === "0x" || (c.length === 48 && c.startsWith("0xef0100"))); }
    if (holders.code.get(a)) out.push(a);
    if (out.length >= max) break;
  }
  return out.sort((x, y) => (BigInt(x) < BigInt(y) ? -1 : 1)); // the contract wants ascending order (no repeats)
}

/** agree() across RPCS; on any disagreement or error it logs and returns null, so the step is skipped this pass. */
const checked = (what, read) => agree(what, read).catch((e) => { log(e.shortMessage || e.message); return null; });

// The Latch Hub: hourly price snapshots (loans need them), buybacks, alliance runs, ending locks, liquidations.
const hubScan = { locks: 0n, ids: new Set(), alliances: new Set(), scanned: 0n };
async function hubPass(state) {
  const n = Number(await R(HUB.hub, HB, "tokenCount"));
  for (let i = 0; i < n; i++) {
    const t = await R(HUB.hub, HB, "tokens", [BigInt(i)]);
    const c = await R(HUB.hub, HB, "coin", [t]);
    if (Date.now() / 1000 >= Number(c.lastSnap) + 3600 && (await checked(`hub: price snapshot ${t}`, (cl, b) => cl.readContract({ address: HUB.hub, abi: HB, functionName: "coin", args: [t], blockNumber: b }))))
      if ((await act(state, `hub: price snapshot ${await nameOf(t)}`, HUB.hub, HB, "poke", [t], 200_000n)) === "budget") return "budget";
    const [amount, ready] = await R(HUB.hub, HB, "buyQuote", [t]);
    if (ready && amount >= MIN_HUB_BUY)
      if ((await act(state, `hub: buy back and burn ${await nameOf(t)} (${formatEther(amount)} HYPE)`, HUB.hub, HB, "buyback", [t], 700_000n)) === "budget") return "budget";
  }
  // v3 coins connect to the Hub as soon as their Snowball pool exists (Latch's contracts are exempt in them)
  for (const [V3_PAD, V3X] of [...(V3P ? V3_PADS.map((a) => [a, V3P]) : []), ...(V4_PAD && V4P ? [[V4_PAD, V4P]] : [])]) for (const t of await list(V3_PAD, V3X)) {
    if (await R(HUB.hub, HB, "isImported", [t])) continue;
    const pool = await R(V3_PAD, V3X, "poolFor", [t, await R(V3_PAD, V3X, "whype")]);
    const c = await R(V3_PAD, V3X, "curves", [t]);
    if (c[1].toLowerCase() !== WHYPE || ((await pub.getCode({ address: pool })) || "0x") === "0x") continue;
    if ((await act(state, `hub: connect ${await nameOf(t)} (${isV4(V3_PAD) ? "v4" : "v3"} coin, its pool is open)`, HUB.hub, HB, "importV3", [t, pool], 900_000n)) === "budget") return "budget";
  }
  // positions and alliances, from the contracts' events
  const head = await pub.getBlockNumber();
  const from0 = hubScan.scanned ? hubScan.scanned + 1n : BigInt(HUB.deployedAtBlock || 0);
  const LOCKED = LK.find((x) => x.type === "event" && x.name === "Locked"), PROPOSED = AL.find((x) => x.type === "event" && x.name === "Proposed");
  for (let b = from0; b <= head; b += 50_000n) {
    const to = b + 49_999n > head ? head : b + 49_999n;
    for (const l of await pub.getLogs({ address: HUB.locks, event: LOCKED, fromBlock: b, toBlock: to })) hubScan.ids.add(l.args.id);
    for (const l of await pub.getLogs({ address: HUB.alliances, event: PROPOSED, fromBlock: b, toBlock: to })) hubScan.alliances.add(l.args.id);
    hubScan.scanned = to;
  }
  for (const id of hubScan.alliances) {
    const [amount, ready] = await R(HUB.alliances, AL, "runQuote", [id]);
    if (ready && amount >= MIN_HUB_BUY)
      if ((await act(state, `hub: alliance #${id} buyback (${formatEther(amount)} HYPE)`, HUB.alliances, AL, "run", [id], 3_000_000n)) === "budget") return "budget";
  }
  const now = Date.now() / 1000;
  for (const id of [...hubScan.ids]) {
    const l = await R(HUB.locks, LK, "lockInfo", [id]);
    if (l.token === "0x0000000000000000000000000000000000000000") { hubScan.ids.delete(id); continue; } // withdrawn
    if ((await R(HUB.locks, LK, "liquidatable", [id])) && (await checked(`hub: liquidation of #${id}`, (cl, b) => cl.readContract({ address: HUB.locks, abi: LK, functionName: "liquidatable", args: [id], blockNumber: b }))) === true)
      if ((await act(state, `hub: start liquidation of position #${id}`, HUB.locks, LK, "liquidate", [id], 600_000n)) === "budget") return "budget";
    if (!l.expired && now > Number(l.end))
      if ((await act(state, `hub: end position #${id} (its lock is over)`, HUB.locks, LK, "expire", [id], 200_000n)) === "budget") return "budget";
  }
}

async function pass(state) {
  if (HUB && (await hubPass(state)) === "budget") return;
  // the buyback wallet: forward any swept HYPE first, then buy and burn when due
  if (BUYBACK) {
    if (state.forward && BigInt(state.forward) > 0n) {
      const amt = BigInt(state.forward);
      if (DRY) log(`forward ${formatEther(amt)} HYPE to the buyback wallet: would send`);
      else if (!treasury) { if (!state.fwdNote || Date.now() - state.fwdNote > 86400_000) { state.fwdNote = Date.now(); save(state); log(`forward ${formatEther(amt)} HYPE to the buyback wallet: waiting for the treasury key (the swept HYPE sits in the treasury until the operator forwards it)`); } }
      else {
        const bal = await pub.getBalance({ address: treasury.address });
        if (bal < amt + RESERVE) log(`forward ${formatEther(amt)} HYPE: waiting, the treasury holds only ${formatEther(bal)}`);
        else {
          const hash = await send(twallet, pub, treasury, { to: BUYBACK, value: amt }, `forward ${formatEther(amt)} HYPE to the buyback wallet`);
          const r = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
          if (r.status === "success") { state.forward = "0"; save(state); log(`forwarded ${formatEther(amt)} HYPE (Latch's 0.1%) to the buyback wallet · ${hash}`); }
        }
      }
    }
    // LatchBuybackV2 buys against a reference window: the first poke opens it, and the reference is the highest price
    // poked in it, so the runner pokes once in every window (a low price poked inside one transaction is overruled).
    // It opens one 2.5 minutes before a buy is due; a buy may use it from 2 to 10 minutes. v1 has no refTime.
    const [hype, buyReady] = await R(BUYBACK, BB, "buyQuote");
    const refTime = await R(BUYBACK, BB2, "refTime").catch(() => null);
    if (refTime !== null && hype > 0n) {
      const now = Date.now() / 1000, open = refTime > 0n && now <= Number(refTime) + 600;
      const due = Number(await R(BUYBACK, BB, "lastBuy")) + 15 * 60 - 150;
      if (open ? state.bbWindow !== String(refTime) : now >= due) {
        const res = await act(state, open ? "buyback: poke the price in the open reference window" : "buyback: open a reference window", BUYBACK, BB2, "poke", [], 150_000n);
        if (res === "budget") return;
        if (res === "sent") { state.bbWindow = String(await R(BUYBACK, BB2, "refTime")); save(state); }
      }
    }
    // up to 8 sizes tried (about 60k gas each refused one), then the swap and the lockers' payment
    if (buyReady && hype > 0n && (await act(state, `buyback: buy LATCH with ${formatEther(hype)} HYPE`, BUYBACK, BB, "buy", [], 1_200_000n)) === "budget") return;
    const [burnAmt, burnReady] = await R(BUYBACK, BB, "burnQuote");
    if (burnReady && burnAmt > 0n && (await act(state, `buyback: burn ${formatEther(burnAmt)} LATCH`, BUYBACK, BB, "burn", [], 300_000n)) === "budget") return;
    // LatchBuybackV2 has no holder share (its locker half needs no key), so a missing shareQuote means none
    const [shareAmt, shareReady] = await R(BUYBACK, BB, "shareQuote").catch(() => [0n, false]);
    if (shareReady && shareAmt > 0n && !treasury && (!state.shareNote || Date.now() - state.shareNote > 86400_000)) { state.shareNote = Date.now(); save(state); log(`buyback: ${formatEther(shareAmt)} LATCH holder share is ready; it needs the distributor (treasury) key, so it waits`); }
    if (shareReady && shareAmt > 0n && treasury && (await R(BUYBACK, BB, "distributor")).toLowerCase() === treasury.address.toLowerCase()) {
      const list = await holderList();
      if (!list.length) log("buyback: no LATCH holder has 100k+ yet; the holder share waits");
      else if ((await act(state, `buyback: share ${formatEther(shareAmt)} LATCH among ${list.length} holders`, BUYBACK, BB, "share", [list], undefined, true)) === "budget") return;
    }
  }
  // Snowball pad: every coin is HYPE-quoted
  if (SNOW_PAD) for (const t of await list(SNOW_PAD, SP)) {
    const [amount, ready] = await R(SNOW_PAD, SP, "rollQuote", [t]);
    if (!ready || amount < MIN_ROLL_HYPE) continue;
    const c = await R(SNOW_PAD, SP, "curves", [t]);
    if ((await act(state, `roll ${await nameOf(t)} (${fmt(amount, WHYPE)})`, SNOW_PAD, SP, "roll", [t], c[15] === 0n ? GAS_FIRST_ROLL : GAS_ROLL)) === "budget") return;
  }
  for (const pd of PAIR_PADS) if ((await pairPadPass(state, pd)) === "budget") return;
  if (LATCH_VAULT) await vaultPass(state);
}

// Latch's receipts into Latch's post-quantum vault. The pads' treasury is fixed to the deploy key until v5, so what it
// receives is forwarded from there. The vault must be a vault the factory made and its LMS key must equal
// LATCH_VAULT_KEY; anything else is refused before anything moves. Only what the sweeps brought in is forwarded
// (state.vaultOwed, per token), never other tokens the treasury key holds.
async function vaultPass(state) {
  if (!treasury) { if (!state.vaultNote || Date.now() - state.vaultNote > 86400_000) { state.vaultNote = Date.now(); save(state); log("vault: forwarding to Latch's vault needs the treasury key, so it waits"); } return; }
  if (Date.now() - (state.vaultAt || 0) < 86400_000) return;
  if (!PQ_FACTORY || !(await R(PQ_FACTORY, PQF, "isVault", [LATCH_VAULT]).catch(() => false))) { log(`vault: ${LATCH_VAULT} is not a vault from the factory ${PQ_FACTORY || "(PQ_FACTORY unset)"}; nothing forwarded`); return; }
  const key = String(await R(PQ_FACTORY, PQF, "keyOf", [LATCH_VAULT])).toLowerCase();
  if (!LATCH_VAULT_KEY || key !== LATCH_VAULT_KEY) { log(`vault: ${LATCH_VAULT} has key ${key}, and LATCH_VAULT_KEY is ${LATCH_VAULT_KEY || "unset"}; nothing forwarded`); return; }
  for (const [t, owedS] of Object.entries(state.vaultOwed || {})) {
    const bal = await R(t, ERC20, "balanceOf", [treasury.address]);
    const amt = bal < BigInt(owedS) ? bal : BigInt(owedS);
    if (amt === 0n) continue;
    const res = await act(state, `vault: send ${formatEther(amt)} ${await nameOf(t)} to Latch's vault`, t, ERC20, "transfer", [LATCH_VAULT, amt], undefined, true);
    if (res === "budget") return;
    if (res === "sent") { state.vaultOwed[t] = String(BigInt(state.vaultOwed[t]) - amt); save(state); }
  }
  if (VAULT_HYPE_KEEP !== null) {
    const bal = await pub.getBalance({ address: treasury.address });
    const keep = VAULT_HYPE_KEEP + BigInt(state.forward || "0") + parseEther("0.01"); // plus gas for the treasury's own duties
    const amt = bal > keep ? bal - keep : 0n;
    if (amt >= parseEther("0.01")) {
      if (DRY) log(`vault: send ${formatEther(amt)} HYPE to Latch's vault: would send`);
      else {
        const hash = await send(twallet, pub, treasury, { to: LATCH_VAULT, value: amt }, `vault: send ${formatEther(amt)} HYPE to Latch's vault`);
        const r = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
        log(`vault: ${r.status === "success" ? "sent" : "REVERTED"} ${formatEther(amt)} HYPE to Latch's vault · ${hash}`);
      }
    }
  }
  if (!DRY) { state.vaultAt = Date.now(); save(state); }
}

// A paired pad (the pairing pad, the v3 launcher): payouts, rolls, burns and Latch's daily 0.1% sweep.
async function pairPadPass(state, PAIR_PAD) {
  const PP = isV4(PAIR_PAD) ? V4P : isV3(PAIR_PAD) ? V3P : PPAIR;
  const quotes = new Set();
  for (const t of await list(PAIR_PAD, PP)) {
    const c = await R(PAIR_PAD, PP, "curves", [t]);
    const q = c[1].toLowerCase();
    quotes.add(q);
    // v4: move a coin up a stage once its market cap has held the next mark for the hold time (trades do this too;
    // this covers a coin nobody trades). advanceStage re-checks the mark, so a stale read costs only a revert-free no-op.
    const full = isV4(PAIR_PAD) ? await R(PAIR_PAD, PP, "curve", [t]) : null;
    if (full && full.crossedAt > 0n && Date.now() / 1000 >= Number(full.crossedAt) + 600)
      if ((await act(state, `move ${await nameOf(t)} up to stage ${full.stage + 2}`, PAIR_PAD, PP, "advanceStage", [t], 300_000n)) === "budget") return "budget";
    // holder rewards: once the half hour is over, if there's a pot and anyone to pay
    const [pot, due] = await R(PAIR_PAD, PP, "payoutQuote", [t]);
    if (due && pot > 0n && (q !== WHYPE || pot >= MIN_ROLL_HYPE) && (await R(t, PT, "members")).length > 0) // HYPE pots: not worth the gas below the roll floor
      if ((await act(state, `pay out ${await nameOf(t)} (${fmt(pot, q)})`, PAIR_PAD, PP, "payout", [t])) === "budget") return "budget";
    // Snowball: HYPE pairs when the roll is worth it; other pairs at most every few hours (their value isn't priced here)
    const [amount, ready] = await R(PAIR_PAD, PP, "rollQuote", [t]);
    if (!ready || amount === 0n) continue;
    if (q === WHYPE ? amount < MIN_ROLL_HYPE : Date.now() - (state.rolled[t.toLowerCase()] || 0) < OTHER_ROLL_MS) continue;
    const res = await act(state, `roll ${await nameOf(t)} (${fmt(amount, q)})`, PAIR_PAD, PP, "roll", [t], (full ? full.positionId : c[20]) === 0n ? GAS_FIRST_ROLL : GAS_ROLL);
    if (res === "budget") return "budget";
    if (res === "sent") { state.rolled[t.toLowerCase()] = Date.now(); save(state); }
  }
  // burns: the same pacing as rolls (HYPE pairs when worth it, other pairs at most every few hours)
  if (PP.some((x) => x.name === "burnQuote")) for (const t of await list(PAIR_PAD, PP)) {
    const c = await R(PAIR_PAD, PP, "curves", [t]);
    const q = c[1].toLowerCase();
    const [amount, ready] = await R(PAIR_PAD, PP, "burnQuote", [t]);
    if (!ready || amount === 0n) continue;
    const k = "burn:" + t.toLowerCase();
    if (q === WHYPE ? amount < MIN_ROLL_HYPE : Date.now() - (state.rolled[k] || 0) < OTHER_ROLL_MS) continue;
    const res = await act(state, `buy back and burn ${await nameOf(t)} (${fmt(amount, q)})`, PAIR_PAD, PP, "buyBurn", [t], 600_000n);
    if (res === "budget") return "budget";
    if (res === "sent") { state.rolled[k] = Date.now(); save(state); }
  }
  // Latch's 0.1%: once a day, HYPE first (it pays for the gas above)
  // each pad keeps its own day (the pairing pad's older timestamp lives in state.sweptAt)
  const sk = PAIR_PAD.toLowerCase(), last = (state.swept || {})[sk] ?? (isV3(PAIR_PAD) || isV4(PAIR_PAD) ? 0 : state.sweptAt || 0);
  if (Date.now() - last > 86400_000) {
    const hypeOwed = (await R(PAIR_PAD, PP, "treasuryOwed", [WHYPE])) + (await R(PAIR_PAD, PP, "treasuryHype"));
    if (hypeOwed >= SWEEP_MIN_HYPE && (await act(state, `sweep ${formatEther(hypeOwed)} HYPE to the treasury`, PAIR_PAD, PP, "sweepTreasury", [WHYPE])) === "sent" && BUYBACK) {
      state.forward = String(BigInt(state.forward || "0") + hypeOwed); save(state); // sent on the next pass
    }
    for (const q of quotes) {
      if (q === WHYPE) continue;
      const owed = await R(PAIR_PAD, PP, "treasuryOwed", [q]);
      if (owed > 0n && (await act(state, `sweep ${await nameOf(q)} to the treasury`, PAIR_PAD, PP, "sweepTreasury", [q])) === "sent") {
        const k = q.toLowerCase(); // this amount is forwarded to Latch's vault by vaultPass
        state.vaultOwed = { ...(state.vaultOwed || {}), [k]: String(BigInt((state.vaultOwed || {})[k] || "0") + owed) }; save(state);
      }
    }
    if (!DRY) { state.swept = { ...(state.swept || {}), [sk]: Date.now() }; save(state); }
  }
}

log(`latch runner · keeper ${account.address} · treasury duties ${treasury ? "on" : treasuryLocked() ? "off (the deploy key is locked; unlock it to turn them on)" : "off (no TREASURY_KEY_FILE)"} · gas budget ${formatEther(DAILY_GAS)} HYPE/day${DRY ? " · DRY RUN" : ""}`);
const state = load();
do { try { await pass(state); } catch (e) { log("pass failed:", e.shortMessage || e.message); } if (!ONCE) await sleep(POLL_MS); } while (!ONCE);
