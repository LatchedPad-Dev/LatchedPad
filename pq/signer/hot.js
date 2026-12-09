// Latch hot signer: an in-browser hash-based key for trading from a v2 vault. Its seed is made here and never leaves
// this browser: no export, no sync, because two devices with one key would reuse signatures and break it. The vault
// lets this key only buy and sell, keeps the proceeds, and caps what it can spend per day, so malware on this
// computer can lose at most a day's limit before the cold key clears it.
import * as S from "../js/signer-v2.mjs";
import { encodeFunctionData, parseEther, parseUnits, isAddress, getAddress } from "viem";

const $ = (id) => document.getElementById(id);
let rec = null, K = null, chainId = null, vault = null, factory = null;
const HOT_ABI = [{ type: "function", name: "hot", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }, { type: "bytes16" }, { type: "bytes32" }, { type: "uint128" }, { type: "uint16" }] }];

const db = new Promise((res, rej) => {
  const r = indexedDB.open("latch-hot-signer", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("hot", { keyPath: "id" });
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
const tx = async (mode, fn) => { const d = await db; return new Promise((res, rej) => { const t = d.transaction("hot", mode); const out = fn(t.objectStore("hot")); t.oncomplete = () => res(out.result); t.onerror = () => rej(t.error); }); };
const load = (id) => tx("readonly", (s) => s.get(id));
const save = (r) => tx("readwrite", (s) => s.put(JSON.parse(JSON.stringify(r))));
const withRec = (id, fn) => navigator.locks.request(`latch-hot-signer:${id}`, async () => fn(await load(id)));
const show = (id, on = true) => { $(id).hidden = !on; };
function msg(id, text, bad = false) { const e = $(id); e.textContent = text; e.className = bad ? "note bad" : "note"; }
const recId = () => `${chainId}:${vault.toLowerCase()}`;
async function rpc(method, params) {
  const r = await (await fetch($("rpc").value.trim(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
  if (r.error) throw new Error(r.error.message);
  return r.result;
}

// ── 1. vault and key ─────────────────────────────────────────────────────────
$("open").onclick = async () => {
  try {
    chainId = Number($("chain").value);
    if (!isAddress($("vault").value.trim()) || !isAddress($("factory").value.trim())) throw new Error("Enter the vault and factory addresses.");
    vault = getAddress($("vault").value.trim()); factory = getAddress($("factory").value.trim());
    msg("keymsg", "Building the hot key (about 1 million hashes)…");
    await new Promise((r) => setTimeout(r, 30));
    const made = await withRec(recId(), async (stored) => {
      if (stored) { rec = stored; return false; }
      rec = { id: recId(), seed: S.hex(S.newHotSeed()), journal: null, fresh: true };
      await save(rec);
      return true;
    });
    K = S.hotKey(S.unhex(rec.seed));
    const pk = S.pubKey(K);
    if (!rec.journal) { rec.journal = { ...S.newJournal("hot", vault, S.keyId(K)) }; await withRec(recId(), async () => save(rec)); }
    $("pk").textContent = `algorithm ${pk.alg}\nI    ${pk.I}\nroot ${pk.root}`;
    msg("keymsg", made
      ? "A new hot key was made in this browser. Paste the three values below into the cold signer's \"Set the hot key\", with the daily limits you want. Until that runs, the vault refuses this key."
      : `This browser's hot key for ${vault}. Signatures used here: ${rec.journal.next}.`);
    show("step2"); show("step3");
  } catch (e) { msg("keymsg", e.message, true); }
};

// replace a key that may be stolen: a new seed; the old key stays on the vault until the cold key clears it (audits/23 L-2)
$("replace").onclick = async () => {
  if (!vault) return msg("keymsg", "Open the vault first.", true);
  if (!$("sure").checked) return msg("keymsg", "Tick the box to confirm. The old key keeps working on the vault until the offline signer clears it or sets the new one.", true);
  await withRec(recId(), async () => { rec = { id: recId(), seed: S.hex(S.newHotSeed()), journal: null, fresh: true }; await save(rec); });
  $("sure").checked = false;
  $("open").click();
};

// ── 2. chain counter ─────────────────────────────────────────────────────────
// Reads the factory's counter for this key. A browser with no record of this key starts past it, as a restore does.
$("read").onclick = async () => {
  try {
    const served = Number(BigInt(await rpc("eth_chainId", [])));
    if (served !== chainId) return msg("readmsg", `This RPC serves chain ${served}, not ${chainId}. Nothing was read.`, true);
    const next = Number(BigInt(await rpc("eth_call", [{ to: factory, data: encodeFunctionData({ abi: S.FACTORY_ABI, functionName: "nextLeaf", args: [S.keyId(K)] }) }, "latest"])));
    $("mined").value = next;
    const h = await rpc("eth_call", [{ to: vault, data: encodeFunctionData({ abi: HOT_ABI, functionName: "hot" }) }, "latest"]);
    const onVault = "0x" + h.slice(2 + 64 * 2, 2 + 64 * 3);
    const setHere = onVault.toLowerCase() === S.hex(K.root).toLowerCase();
    await withRec(recId(), async (stored) => {
      rec = stored;
      if (rec.fresh) {
        rec.journal = S.restore("hot", vault, next, 0, S.keyId(K));
        rec.fresh = false;
        await save(rec);
      }
    });
    msg("readmsg", `Signatures of this key used on chain: ${next}; in this browser: ${rec.journal.next}.${setHere ? "" : " THE VAULT'S HOT KEY IS NOT THIS ONE: set it with the offline signer before trading."}${next > rec.journal.next ? " THE CHAIN IS AHEAD OF THIS BROWSER. This key was used somewhere else: clear it with the cold signer and make a new one." : ""}`, next > rec.journal.next || !setHere);
  } catch (e) { msg("readmsg", "Could not read from that RPC: " + e.message, true); }
};

// ── 3. trade ─────────────────────────────────────────────────────────────────
$("kind").onchange = () => { for (const k of ["buy", "sell", "swap"]) show("f-" + k, $("kind").value === k); };
const addrOr0 = (s) => (s.trim() === "" || /^hype$/i.test(s.trim()) ? null : getAddress(s.trim()));
function trade(deadline) {
  const P = S.payload, ver = Number($("ver").value);
  if ($("kind").value === "buy") {
    const quote = addrOr0($("b-quote").value);
    return [S.KIND.BUY_CURVE, P.buyCurve(ver, getAddress($("b-token").value.trim()), quote, parseEther($("b-out").value.trim()), quote ? parseUnits($("b-max").value.trim(), 18) : parseEther($("b-max").value.trim()), deadline), quote ? 0n : parseEther($("b-max").value.trim())];
  }
  if ($("kind").value === "sell") return [S.KIND.SELL_CURVE, P.sellCurve(ver, getAddress($("s-token").value.trim()), parseEther($("s-in").value.trim()), parseEther($("s-min").value.trim() || "0"), deadline), 0n];
  const tin = addrOr0($("w-in").value), tout = addrOr0($("w-out").value);
  return [S.KIND.SWAP_V3, P.swapV3(tin, tout, Number($("w-fee").value), parseEther($("w-amt").value.trim()), parseEther($("w-min").value.trim() || "0"), deadline), tin ? 0n : parseEther($("w-amt").value.trim())];
}
let lastData = null;
$("sign").onclick = async () => {
  if ($("mined").value === "") return msg("signmsg", "Read the chain in step 2 first.", true);
  const nowSec = Math.floor(Date.now() / 1000), minedNext = Number($("mined").value);
  const mins = Math.min(60, Math.max(1, Number($("mins").value)));
  try {
    msg("signmsg", "Signing…");
    await new Promise((r) => setTimeout(r, 30));
    const deadline = nowSec + mins * 60;
    const [kind, data, hype] = trade(deadline);
    const out = await withRec(recId(), async (stored) => {
      rec = stored;
      if (rec.fresh) throw new Error("Read the chain in step 2 first.");
      const before = JSON.stringify(rec);
      const o = S.sign(rec.journal, K, { chainId, kind, data, nowSec, deadline, minedNext, vault });
      S.hotTally(rec.journal, nowSec, hype);
      try { await save(rec); } catch (e) { rec = JSON.parse(before); throw new Error("Could not save the journal, so the signature was not released: " + e.message); }
      return o;
    });
    lastData = encodeFunctionData({ abi: S.VAULT_ABI, functionName: "executeHot", args: [{ kind, payload: data }, BigInt(out.deadline), out.sig] });
    $("out").value = lastData;
    msg("signmsg", `Signature ${out.index}, valid for ${mins} minutes. Send it to ${vault} from any account. To retry, re-send these same bytes. HYPE spent by this browser today, as far as it knows: ${Number(BigInt(rec.journal.spent)) / 1e18}. The vault enforces the real limit.`);
  } catch (e) { msg("signmsg", e.message, true); }
};
$("copy").onclick = () => navigator.clipboard.writeText($("out").value);
$("wallet").onclick = async () => {
  const eth = window.ethereum;
  if (!eth) return msg("signmsg", "No browser wallet found. Copy the data and send it from any account.", true);
  if (!$("out").value) return msg("signmsg", "Sign a trade first.", true);
  try {
    const [from] = await eth.request({ method: "eth_requestAccounts" });
    const hash = await eth.request({ method: "eth_sendTransaction", params: [{ from, to: vault, data: $("out").value }] });
    msg("signmsg", `Sent: ${hash}. Read the chain again once it is mined.`);
  } catch (e) { msg("signmsg", "The wallet did not send it: " + (e.message || e), true); }
};
// Review 24 L-1: after the hot key is cleared or replaced, a pending hot signature can't run or be burned.
$("abandon").onclick = async () => {
  try {
    const served = Number(BigInt(await rpc("eth_chainId", [])));
    if (served !== chainId) return msg("signmsg", `This RPC serves chain ${served}, not ${chainId}. Nothing was read.`, true);
    const h = await rpc("eth_call", [{ to: vault, data: encodeFunctionData({ abi: HOT_ABI, functionName: "hot" }) }, "latest"]);
    const same = ("0x" + h.slice(2 + 64 * 2, 2 + 64 * 3)).toLowerCase() === S.hex(K.root).toLowerCase();
    const chainNow = Number(BigInt((await rpc("eth_getBlockByNumber", ["latest", false])).timestamp)); // block time, as the vault checks it (review 24b N-4)
    const idx = await withRec(recId(), async (stored) => { rec = stored; const i = S.abandon(rec.journal, chainNow, same); await save(rec); return i; });
    msg("signmsg", `Signature ${idx} abandoned: the vault's hot key is no longer this one, so it can never run. This browser will not sign index ${idx} again.`);
  } catch (e) { msg("signmsg", e.message, true); }
};
$("burn").onclick = async () => {
  try {
    const args = await withRec(recId(), async (stored) => { rec = stored; return S.burnArgs(rec.journal, Math.floor(Date.now() / 1000)); });
    if (!args) return msg("signmsg", "No signature is pending in this browser.");
    $("out").value = encodeFunctionData({ abi: S.VAULT_ABI, functionName: "burnLeaf", args });
    msg("signmsg", `Burn data for signature ${rec.journal.inflight.index}. Send it to ${vault}. It moves nothing; once it is mined, read the chain again and sign.`);
  } catch (e) { msg("signmsg", e.message, true); }
};
