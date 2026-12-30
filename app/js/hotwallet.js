// The wallet's hot key and gas account (PLAN-WALLET.md phase 2, decisions W-1 and W-5).
//
// Hot key: an HSS key made from a random seed in this browser, the same code and journal rules as the hot signer
// (pq/js/signer-v2.mjs). The seed never leaves this browser: no export, no sync, because two devices with one key
// would reuse one-time signatures. The vault lets this key only buy and sell, keeps the proceeds, and caps what it
// spends per day, so whoever gets into this browser can lose at most a day's limit before the 24 words clear the key.
//
// Gas account: an ordinary key, also made here, that pays the gas to send the hot key's signed trades. The vault never
// trusts it, so it can only lose the little HYPE put in it for gas.
import { createWalletClient, encodeFunctionData, decodeEventLog, parseAbi, zeroAddress, getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hotKey, newHotSeed, keyId, pubKey, newJournal, restore, sign, hotTally, burnArgs, abandon, payload, KIND, VAULT_ABI, hex, unhex, DAY } from "../../pq/js/signer-v2.mjs";
import { pub, transport, WHYPE } from "./chain.js";
import { CHAIN, PQVAULT2, V5_PAD, V6_PAD } from "./config.js";
import * as L from "./walletlock.js";

const VAULT = parseAbi([
  "function hot() view returns (uint8 alg, bytes16 I, bytes32 root, uint128 dailyHype, uint16 sellBps)",
  "function hotDay() view returns (uint32)",
  "function hotSpent() view returns (uint128)",
  "function committed() view returns (bool)",
  "function frozen() view returns (bool)",
  "function hotBase(uint32, address) view returns (uint256)",
  "function hotSold(uint32, address) view returns (uint256)",
]);
const FACTORY = parseAbi(["function isVault(address) view returns (bool)", "function nextLeaf(bytes32) view returns (uint32)", "function keyOf(address) view returns (bytes32)"]);
const PAD = parseAbi([
  "function curves(address) view returns (address creator, address quote)",
  "function tokensForQuote(address token, uint256 quoteIn) view returns (uint256)",
  "function quoteBuy(address token, uint256 tokensOut) view returns (uint256 cost, uint256 fee)",
  "function quoteSell(address token, uint256 tokensIn) view returns (uint256 gross, uint256 fee)",
  "function buy(address token, uint256 tokensOut, uint256 maxIn, uint256 deadline) payable",
  "function sell(address token, uint256 tokensIn, uint256 minOut, address to, uint256 deadline)",
]);
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function symbol() view returns (string)"]);
export const BPS = 10000n;
export const HOT_MINUTES = 15; // how long a signed trade stays valid

// ── storage: IndexedDB on this site, one record per vault for the hot key and one for its gas account ──
const db = new Promise((res, rej) => {
  const r = indexedDB.open("latch-wallet", 1);
  r.onupgradeneeded = () => { r.result.createObjectStore("hot", { keyPath: "id" }); r.result.createObjectStore("gas", { keyPath: "id" }); };
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
const tx = async (store, mode, fn) => { const d = await db; return new Promise((res, rej) => { const t = d.transaction(store, mode); const out = fn(t.objectStore(store)); t.oncomplete = () => res(out.result); t.onerror = () => rej(t.error); }); };
// with the wallet locked (walletlock.js), each record is stored as { id, enc } and opened with the passphrase's key
const unseal = async (raw) => (raw && raw.enc ? { ...(await L.open(raw.enc)), id: raw.id } : raw);
const get = async (store, id) => unseal(await tx(store, "readonly", (s) => s.get(id)));
const put = async (store, r) => {
  const plain = JSON.parse(JSON.stringify(r));
  const row = L.lockOn() ? { id: plain.id, enc: await L.seal(plain) } : plain;
  return tx(store, "readwrite", (s) => s.put(row));
};
const all = async (store) => Promise.all(((await tx(store, "readonly", (s) => s.getAll())) || []).map(unseal));

/** Sets, changes or removes the lock (pass = null removes it). Each record is re-sealed under its own record lock,
 *  read with the old key and written with the new, so a trade signing at the same moment never loses a journal entry.
 *  after() writes what the page keeps elsewhere (its vault list). */
export async function relock(pass, idleMin, { after = async () => {} } = {}) {
  const old = L.currentKey();
  if (L.lockOn() && !old) throw new L.Locked();
  if (pass == null) L.clearLock(); else await L.setLock(pass, idleMin);
  for (const store of ["hot", "gas"]) {
    const ids = await tx(store, "readonly", (s) => s.getAllKeys());
    for (const id of ids) await locked(store === "gas" ? "gas" : id, async () => {
      const raw = await tx(store, "readonly", (s) => s.get(id));
      if (!raw) return;
      await put(store, raw.enc ? { ...(await L.openWith(old, raw.enc)), id: raw.id } : raw);
    });
  }
  await after();
}
/** This browser's gas accounts: { vault id, address }. */
export async function gasAccounts() {
  return (await all("gas")).filter((g) => g.pk && !g.movedTo).map((g) => ({ id: g.id, address: privateKeyToAccount(g.pk).address }));
}
/** Deletes everything the wallet keeps in this browser's database. */
export async function forgetAll() {
  (await db).close();
  await new Promise((res, rej) => { const r = indexedDB.deleteDatabase("latch-wallet"); r.onsuccess = res; r.onerror = () => rej(r.error); r.onblocked = res; });
}
// one tab at a time touches a record, so two tabs never sign with one index
const locked = (name, fn) => navigator.locks.request(`latch-wallet:${name}`, fn);

// ── gas accounts: one per vault (PLAN-PRIVACY P1), so trades from two vaults don't share a payer on chain ──
// A gas account made before this change (one per browser, record "gas") passes to the first vault that asks for one, so
// its HYPE isn't left behind; every other vault gets a new one.
const _gas = new Map();
const gasId = (vault) => `gas:${CHAIN.id}:${getAddress(vault).toLowerCase()}`;
/** The gas account of `vault` in this browser (made on first use when make is true). */
export async function gasAccount(vault, make = false) {
  const id = gasId(vault);
  if (_gas.has(id)) return _gas.get(id);
  const r = await locked("gas", async () => {
    let g = await get("gas", id);
    if (!g) {
      const old = await get("gas", "gas");
      if (old && !old.movedTo) { g = { id, pk: old.pk, made: old.made, from: "browser" }; await put("gas", g); await put("gas", { ...old, movedTo: id }); }
      else if (make) { g = { id, pk: generatePrivateKey(), made: Date.now() }; await put("gas", g); }
    }
    return g;
  });
  if (!r) return null;
  const a = privateKeyToAccount(r.pk);
  _gas.set(id, a);
  return a;
}
const gasClient = (account) => createWalletClient({ account, chain: CHAIN, transport });
/** Sends `data` to the vault `to` from that vault's gas account and waits for it. Refuses early when it can't pay. */
export async function sendFromGas(to, data, value = 0n) {
  const account = await gasAccount(to);
  if (!account) throw new Error("Make the gas account first.");
  const [gas, fees, bal] = await Promise.all([
    pub.estimateGas({ account: account.address, to, data, value }),
    pub.estimateFeesPerGas(),
    pub.getBalance({ address: account.address }),
  ]);
  const limit = (gas * 12n) / 10n, need = limit * fees.maxFeePerGas + value;
  if (bal < need) { const e = new Error(`The gas account has ${fmt(bal)} HYPE and this needs up to ${fmt(need)} HYPE. Add a little HYPE to it.`); e.gasShort = true; throw e; }
  const hash = await gasClient(account).sendTransaction({ to, data, value, gas: limit, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas });
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (rc.status !== "success") throw Object.assign(new Error(`The transaction ran but was refused on chain (${hash}).`), { hash });
  return hash;
}
/** Sends everything in the vault's gas account, less the gas to send it, to `to`. */
export async function withdrawGas(vault, to) {
  const account = await gasAccount(vault);
  if (!account) throw new Error("There is no gas account in this browser.");
  to = getAddress(to);
  const [bal, fees] = await Promise.all([pub.getBalance({ address: account.address }), pub.estimateFeesPerGas()]);
  const cost = 21000n * fees.maxFeePerGas;
  if (bal <= cost) throw new Error("The gas account is empty.");
  const hash = await gasClient(account).sendTransaction({ to, value: bal - cost, gas: 21000n, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas });
  await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  return { hash, sent: bal - cost };
}
const fmt = (w) => (Number(w) / 1e18).toLocaleString("en-US", { maximumFractionDigits: 6 });

// ── the hot key for one vault ──
const recId = (vault) => `${CHAIN.id}:${vault.toLowerCase()}`;
const built = new Map(); // seed -> key (building takes about a million hashes)
export const hotRecord = (vault) => get("hot", recId(vault));
/** The built key for a record (cached). */
export function keyOf(rec) {
  if (!built.has(rec.seed)) built.set(rec.seed, hotKey(unhex(rec.seed)));
  return built.get(rec.seed);
}
/** Makes this browser's hot key for `vault`, or keeps the one it has. `replace` makes a new one in its place. */
export async function makeHot(vault, replace = false) {
  return locked(recId(vault), async () => {
    const old = await hotRecord(vault);
    if (old && !replace) return old;
    const rec = { id: recId(vault), vault: getAddress(vault), seed: hex(newHotSeed()), journal: null, fresh: true, made: Date.now(), replaced: old ? (old.replaced || 0) + 1 : 0 };
    rec.journal = newJournal("hot", rec.vault, keyId(keyOf(rec)));
    await put("hot", rec);
    return rec;
  });
}
export const publicValues = (rec) => pubKey(keyOf(rec));

/** Everything the trade panel needs about a v2 vault and this browser's key, read from the chain. */
export async function readVault(vault, rec = null) {
  if (!PQVAULT2) return { v2: false };
  const f = PQVAULT2.factory;
  const isV2 = await pub.readContract({ address: f, abi: FACTORY, functionName: "isVault", args: [vault] }).catch(() => false);
  if (!isV2) return { v2: false };
  const K = rec ? keyOf(rec) : null;
  const r = (functionName, args = []) => pub.readContract({ address: vault, abi: VAULT, functionName, args });
  const [h, hotDay, hotSpent, committed, frozen, block, next, hype] = await Promise.all([
    r("hot"), r("hotDay"), r("hotSpent"), r("committed"), r("frozen"), pub.getBlock(),
    K ? pub.readContract({ address: f, abi: FACTORY, functionName: "nextLeaf", args: [keyId(K)] }).then(Number) : null,
    pub.getBalance({ address: vault }),
  ]);
  const [alg, I, root, dailyHype, sellBps] = h;
  const now = Number(block.timestamp), today = Math.floor(now / DAY);
  const hot = alg ? { alg, I, root, dailyHype, sellBps: Number(sellBps) } : null;
  return {
    v2: true, committed, frozen, hot, now, today, hype,
    spentToday: hotDay === today ? hotSpent : 0n,
    mine: !!(hot && K && root.toLowerCase() === hex(K.root).toLowerCase()),
    next, // signatures of this browser's key the chain has used
  };
}

/** After the first chain read, a new key's journal starts past the chain's counter, as a restore does. */
export async function syncJournal(vault, next) {
  return locked(recId(vault), async () => {
    const rec = await hotRecord(vault);
    if (rec && rec.fresh) { rec.journal = restore("hot", rec.vault, next, 0, keyId(keyOf(rec))); rec.fresh = false; await put("hot", rec); }
    return rec;
  });
}

// ── coins the vault can trade: v5 and v6 curves (the vault's BUY_CURVE and SELL_CURVE) ──
const coinCache = new Map();
/** { token, ver, pad, quote (null = HYPE), quoteSymbol, symbol } or throws. */
export async function tradeable(token) {
  token = getAddress(token);
  if (coinCache.has(token)) return coinCache.get(token);
  for (const [ver, pad] of [[6, V6_PAD], [5, V5_PAD]]) {
    if (!pad) continue;
    const c = await pub.readContract({ address: pad, abi: PAD, functionName: "curves", args: [token] }).catch(() => null);
    if (!c || c[0] === zeroAddress) continue;
    const q = c[1];
    const hypeQuote = q === zeroAddress || q.toLowerCase() === WHYPE.toLowerCase();
    const [symbol, quoteSymbol] = await Promise.all([
      pub.readContract({ address: token, abi: ERC20, functionName: "symbol" }).catch(() => "coin"),
      hypeQuote ? "HYPE" : pub.readContract({ address: q, abi: ERC20, functionName: "symbol" }).catch(() => "quote"),
    ]);
    const info = { token, ver, pad, quote: hypeQuote ? null : q, quoteSymbol, symbol };
    coinCache.set(token, info);
    return info;
  }
  throw new Error("The vault trades coins from Latch's v5 and v6 launchers. That address isn't one of them.");
}
const bal = (token, who) => pub.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [who] });
/** What the vault holds of the coin and of what it pays with. */
export async function balances(vault, c) {
  const [coin, quote] = await Promise.all([bal(c.token, vault), c.quote ? bal(c.quote, vault) : Promise.all([pub.getBalance({ address: vault }), bal(WHYPE, vault)]).then(([a, b]) => a + b)]);
  return { coin, quote };
}

/** Plans a trade and checks it against the vault's limits and by a dry run from the vault, before anything is signed.
 *  side "buy": amount is what to spend (HYPE or the quote token); "sell": coins to sell. slipBps: allowed slippage. */
export async function plan(vault, st, c, side, amount, slipBps) {
  if (!st.hot) throw new Error("This vault has no hot key yet.");
  if (!st.mine) throw new Error("The vault's hot key is another one, not this browser's.");
  if (st.frozen) throw new Error("The vault is frozen. Only the 24 words can act.");
  if (st.committed) throw new Error("A COMMITTED vault has no hot key.");
  if (amount <= 0n) throw new Error("Enter an amount.");
  const deadline = st.now + HOT_MINUTES * 60;
  const pr = (functionName, args) => pub.readContract({ address: c.pad, abi: PAD, functionName, args });
  const day = st.today, spentBy = c.quote; // the token a buy spends, or null for HYPE
  const sellCheck = async (token, add) => {
    const [base, sold, held] = await Promise.all([
      pub.readContract({ address: vault, abi: VAULT, functionName: "hotBase", args: [day, token] }),
      pub.readContract({ address: vault, abi: VAULT, functionName: "hotSold", args: [day, token] }),
      bal(token, vault),
    ]);
    const b = base || held, room = (b * BigInt(st.hot.sellBps)) / BPS - sold;
    if (add > room) throw new Error(`That passes the hot key's daily share: it may spend ${st.hot.sellBps / 100}% of what the vault held of this token at its first hot trade today. Room left today: ${fmt(room > 0n ? room : 0n)}.`);
    if (add > held) throw new Error(`The vault holds ${fmt(held)} of it.`);
  };
  if (side === "buy") {
    let out = await pr("tokensForQuote", [c.token, amount]);
    if (!out) throw new Error("That buys nothing at today's price.");
    let [cost, fee] = await pr("quoteBuy", [c.token, out]);
    let maxIn = ((cost + fee) * (BPS + BigInt(slipBps))) / BPS;
    if (spentBy === null) {
      const left = st.hot.dailyHype - st.spentToday;
      if (cost + fee > left) throw new Error(`That passes today's limit: the hot key may spend ${fmt(left > 0n ? left : 0n)} more HYPE today.`);
      if (maxIn > left) maxIn = left; // the price may move less; the vault refunds what isn't used
      if (maxIn > st.hype) { if (cost + fee > st.hype) throw new Error(`The vault holds ${fmt(st.hype)} HYPE.`); maxIn = st.hype; }
    } else await sellCheck(spentBy, maxIn);
    const data = payload.buyCurve(c.ver, c.token, c.quote, out, maxIn, deadline);
    // a buy paid in a token needs the vault's approval, given inside the trade, so only HYPE buys can be run ahead
    if (!spentBy) await dryRun(vault, c.pad, encodeFunctionData({ abi: PAD, functionName: "buy", args: [c.token, out, maxIn, BigInt(deadline)] }), maxIn);
    return { kind: KIND.BUY_CURVE, data, deadline, hype: spentBy ? 0n : maxIn, out, cost: cost + fee, maxIn, text: `Buy ${fmt(out)} ${c.symbol} for about ${fmt(cost + fee)} ${c.quoteSymbol} (at most ${fmt(maxIn)})` };
  }
  await sellCheck(c.token, amount);
  const [gross, fee] = await pr("quoteSell", [c.token, amount]);
  if (gross <= fee) throw new Error("That sells for nothing at today's price.");
  const minOut = ((gross - fee) * (BPS - BigInt(slipBps))) / BPS;
  const data = payload.sellCurve(c.ver, c.token, amount, minOut, deadline);
  await dryRun(vault, c.pad, encodeFunctionData({ abi: PAD, functionName: "sell", args: [c.token, amount, minOut, vault, BigInt(deadline)] }), 0n);
  return { kind: KIND.SELL_CURVE, data, deadline, hype: 0n, out: gross - fee, minOut, text: `Sell ${fmt(amount)} ${c.symbol} for about ${fmt(gross - fee)} ${c.quoteSymbol} (at least ${fmt(minOut)})` };
}
// the pad call the vault will make, run from the vault's address: refuses before a signature is spent
async function dryRun(vault, pad, data, value) {
  try { await pub.call({ account: vault, to: pad, data, value }); }
  catch (e) { throw new Error(`The launcher would refuse it: ${(e.shortMessage || e.message || "").replace(/^Execution reverted.*?:\s*/i, "")}`); }
}

/** Signs the planned trade with this browser's hot key and returns executeHot calldata. The journal is saved before the
 *  signature is released (rule a). */
export async function signTrade(vault, t) {
  return locked(recId(vault), async () => {
    const rec = await hotRecord(vault);
    if (!rec || rec.fresh) throw new Error("Read the vault first.");
    const K = keyOf(rec);
    const minedNext = await pub.readContract({ address: PQVAULT2.factory, abi: FACTORY, functionName: "nextLeaf", args: [keyId(K)] }).then(Number);
    const before = JSON.stringify(rec);
    const nowSec = Math.floor(Date.now() / 1000);
    const deadline = Math.min(t.deadline, nowSec + 3600);
    const o = sign(rec.journal, K, { chainId: CHAIN.id, kind: t.kind, data: t.data, nowSec, deadline, minedNext, vault: rec.vault });
    hotTally(rec.journal, nowSec, t.hype);
    rec.lastData = encodeFunctionData({ abi: VAULT_ABI, functionName: "executeHot", args: [{ kind: t.kind, payload: t.data }, BigInt(o.deadline), o.sig] });
    rec.lastText = t.text;
    try { await put("hot", rec); } catch (e) { Object.assign(rec, JSON.parse(before)); throw new Error("Couldn't save the key's journal, so the signature was not released: " + e.message); }
    return { index: o.index, deadline: o.deadline, data: rec.lastData, warn: o.warn };
  });
}

/** The signature this browser released that the chain hasn't used yet, if any, and what can be done about it. */
export async function inFlight(vault, st) {
  const rec = await hotRecord(vault);
  const f = rec?.journal?.inflight;
  if (!f) return null;
  if (st.next != null && st.next > f.index) return null; // it ran
  const now = Math.floor(Date.now() / 1000);
  return { index: f.index, deadline: f.deadline, text: rec.lastText || "", data: rec.lastData || null, expired: now > f.deadline, abandonable: !st.mine && now > f.deadline + 600 };
}
/** Retires an expired signature on chain (burnLeaf; it moves nothing), sent from the gas account. */
export async function burn(vault) {
  const rec = await hotRecord(vault);
  const args = burnArgs(rec.journal, Math.floor(Date.now() / 1000));
  if (!args) throw new Error("No signature is waiting.");
  return sendFromGas(vault, encodeFunctionData({ abi: VAULT_ABI, functionName: "burnLeaf", args }));
}
/** Drops a waiting signature that can never run because the vault's hot key is no longer this one. */
export async function drop(vault, st) {
  return locked(recId(vault), async () => {
    const rec = await hotRecord(vault);
    const idx = abandon(rec.journal, st.now, st.mine);
    await put("hot", rec);
    return idx;
  });
}

// ── cold actions by QR (phase 3): the wallet builds the request, the offline signer signs, the gas account sends ──
const COLD = parseAbi([
  "function executePQ((uint8 kind, bytes payload) a, uint64 deadline, bytes sig) returns (uint256)",
  "function executeQueued(uint256 id, (uint8 kind, bytes payload) a)",
  "function vetoAll(uint64 deadline, bytes sig)",
  "function burnLeaf(bool hotKey, uint8 kind, bytes32 payloadHash, uint64 deadline, bytes sig)",
  "function freeze(bytes32 secret, address payee)",
  "event Requested(uint256 indexed id, uint8 kind, bytes32 actionHash, uint64 readyAt, bool pq, bytes payload)",
]);
/** Signatures of the vault's cold key the chain has used (the signer's "mined" counter). */
export async function coldNext(vault) {
  const key = await pub.readContract({ address: PQVAULT2.factory, abi: FACTORY, functionName: "keyOf", args: [vault] });
  return Number(await pub.readContract({ address: PQVAULT2.factory, abi: FACTORY, functionName: "nextLeaf", args: [key] }));
}
/** Calldata for a signed message from the signer: sig -> executePQ / vetoAll, burn -> burnLeaf. */
export function coldCall(m) {
  if (m.t === "burn") return encodeFunctionData({ abi: COLD, functionName: "burnLeaf", args: [false, m.kind, m.hash, BigInt(m.deadline), m.sig] });
  if (m.kind === KIND.VETO) return encodeFunctionData({ abi: COLD, functionName: "vetoAll", args: [BigInt(m.deadline), m.sig] });
  return encodeFunctionData({ abi: COLD, functionName: "executePQ", args: [{ kind: m.kind, payload: m.data }, BigInt(m.deadline), m.sig] });
}
/** Sends a signed cold action from the gas account. Returns { hash, queued: { id, readyAt } | null }. */
export async function sendCold(vault, m) {
  const hash = await sendFromGas(vault, coldCall(m));
  const rc = await pub.getTransactionReceipt({ hash });
  let queued = null;
  for (const l of rc.logs) {
    if (l.address.toLowerCase() !== vault.toLowerCase()) continue;
    try { const e = decodeEventLog({ abi: COLD, data: l.data, topics: l.topics }); if (e.eventName === "Requested") queued = { id: Number(e.args.id), readyAt: Number(e.args.readyAt) }; } catch {}
  }
  return { hash, queued };
}
/** Runs a queued cold-key request once its wait is over (no new signature). */
export const runQueued = (vault, id, kind, payload) => sendFromGas(vault, encodeFunctionData({ abi: COLD, functionName: "executeQueued", args: [BigInt(id), { kind, payload }] }));
/** Sends a watcher's freeze code. */
export const sendFreeze = (vault, secret, payee) => sendFromGas(vault, encodeFunctionData({ abi: COLD, functionName: "freeze", args: [secret, getAddress(payee)] }));
