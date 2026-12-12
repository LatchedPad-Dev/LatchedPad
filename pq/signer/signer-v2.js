// Latch vault v2 signer (cold): offline by design, like v1. Keys come from the 24 words; the only network use is the
// optional chain check in step 3. Same journal rules as v1: one journal per key, written under a lock before any
// signature is shown, one signature in flight at a time.
import * as S from "../js/signer-v2.mjs";
import { keccak_256 } from "@noble/hashes/sha3";
import { encodeFunctionData, parseEther, isAddress, getAddress } from "viem";

const $ = (id) => document.getElementById(id);
const DEPLOYED = { 99901: { factory: "0x37167ebc315D13e760cc2B51B22dde76a7781ac5", implementation: "0xcdc70BE7961255AD357700547aE3FF854c3De089" }, 99801: null }; // vault v2 on Elysium mainnet, from deployments/99901-v6.json (ops/apply-signer-v2.sh)
const deployment = (chainId) => DEPLOYED[chainId] || { factory: $("factory").value.trim(), implementation: $("impl").value.trim() };
let master = null, K = null, KS = null, signIndex = null, Pol = null, vault = null, journal = null, keyChain = null, keyIndex = null, deployed = null, watchers = [], last = null;

const db = new Promise((res, rej) => {
  const r = indexedDB.open("latch-vault-signer-v2", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("keys", { keyPath: "key" });
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
const tx = async (mode, fn) => { const d = await db; return new Promise((res, rej) => { const t = d.transaction("keys", mode); const out = fn(t.objectStore("keys")); t.oncomplete = () => res(out.result); t.onerror = () => rej(t.error); }); };
const loadJournal = (key) => tx("readonly", (s) => s.get(key));
const saveJournal = (j) => tx("readwrite", (s) => s.put(JSON.parse(JSON.stringify(j))));
const withJournal = (key, fn) => navigator.locks.request(`latch-vault-signer-v2:${key}`, async () => fn(await loadJournal(key)));
const show = (id, on = true) => { $(id).hidden = !on; };
function msg(id, text, bad = false) { const e = $(id); e.textContent = text; e.className = bad ? "note bad" : "note"; }
const json = (x) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2);
const lines = (s) => s.split(/[\s,]+/).filter(Boolean);

// ── 1. phrase ────────────────────────────────────────────────────────────────
let drill = null;
$("new").onclick = () => {
  const phrase = S.newPhrase();
  $("words").innerHTML = phrase.split(" ").map((w, i) => `<li><span>${i + 1}</span>${w}</li>`).join("");
  show("newbox");
  drill = { phrase, idx: [...new Set([...crypto.getRandomValues(new Uint8Array(3))].map((x) => x % 24))] };
  $("drillq").textContent = `Write the words down, hide them, then type words ${drill.idx.map((i) => i + 1).join(", ")}:`;
};
$("drillgo").onclick = () => {
  const typed = $("drilla").value.trim().toLowerCase().split(/\s+/);
  const want = drill.idx.map((i) => drill.phrase.split(" ")[i]);
  if (typed.join(" ") !== want.join(" ")) return msg("drillmsg", "Those words don't match. Check what you wrote down.", true);
  $("words").innerHTML = "";
  use(drill.phrase);
};
$("restore").onclick = () => use($("phrase").value);
function use(phrase) {
  try { master = S.masterFrom(phrase); } catch (e) { return msg("phrasemsg", e.message, true); }
  $("phrase").value = "";
  show("step1", false); show("step2");
}

// ── 2. key and policy ────────────────────────────────────────────────────────
$("mode").onchange = () => show("guarded", $("mode").value === "guarded");
$("keygen").onclick = async () => {
  const chainId = Number($("chain").value), j = Number($("index").value);
  const dep = deployment(chainId);
  if (!isAddress(dep.factory) || !isAddress(dep.implementation)) return msg("keymsg", "Enter the factory and implementation addresses from the signed manifest.", true);
  if (!master) return msg("keymsg", "Enter your phrase first.", true);
  try {
    watchers = lines($("watchers").value).map((a) => getAddress(a));
  } catch { return msg("keymsg", "A watcher address is not valid.", true); }
  msg("keymsg", "Building the key (about 1 million hashes)…");
  await new Promise((r) => setTimeout(r, 30));
  const t = performance.now();
  K = S.coldKey(master, chainId, j);
  // after a rotation the vault keeps its address (from the policy's key) and signs with the new key (audits/23 L-1)
  const si = $("signidx").value.trim();
  signIndex = si === "" ? j : Number(si);
  KS = signIndex === j ? K : S.coldKey(master, chainId, signIndex);
  const ms = Math.round(performance.now() - t);
  const guarded = $("mode").value === "guarded";
  try {
    const common = { committed: $("committed").checked, bounty: parseEther($("bounty").value.trim() || "0"), watchers };
    Pol = S.policy(K, master, chainId, j, guarded
      ? { ...common, owner: getAddress($("owner").value.trim()), delay: Math.round(Number($("delay").value) * 3600), lockOnCanary: $("canary").checked }
      : { ...common, startLocked: true });
  } catch (e) { return msg("keymsg", e.message, true); }
  vault = S.vaultAddress(Pol, chainId, dep.factory, dep.implementation);
  keyChain = chainId; keyIndex = j; deployed = null; last = null;
  $("mined").value = ""; $("rnext").value = "";
  const key = S.keyId(KS);
  const notes = [];
  await withJournal(key, async (stored) => {
    journal = stored;
    if (!journal) {
      journal = { ...S.newJournal("cold", vault, key), fresh: true };
      notes.push("This device has no record for this key. Before signing, read the chain in step 3 (or restore in step 5).");
    } else if (!journal.vaults.includes(vault)) {
      notes.push(`This key already signed for ${journal.vaults.join(", ")} with another policy. They share one counter, which this device keeps for all of them.`);
      journal.vaults.push(vault);
    }
    journal.vault = vault;
    await saveJournal(journal);
  });
  $("vault").textContent = vault;
  $("policy").textContent = json(Pol);
  msg("keymsg", [`Key built in ${(ms / 1000).toFixed(1)} s. Key id ${key.slice(0, 10)}…${key.slice(-8)} (sites show it to check a vault address). Signatures of this key used on this device: ${journal.next}.`, ...notes].join(" "), notes.length > 0);
  show("step3"); show("step4"); show("step5");
};

// ── 3. optional chain check ──────────────────────────────────────────────────
$("check").onclick = async () => {
  const url = $("rpc").value.trim();
  const call = async (method, params) => { const r = await (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (r.error) throw new Error(r.error.message); return r.result; };
  try {
    if (!Pol) throw new Error("build the key in step 2 first");
    if (Number($("chain").value) !== keyChain) return msg("checkmsg", "The chain changed after the key was built. Build the key again for this chain.", true);
    const served = Number(BigInt(await call("eth_chainId", [])));
    if (served !== keyChain) return msg("checkmsg", `This RPC serves chain ${served}, and the key was built for chain ${keyChain}. Nothing was read.`, true);
    const dep = deployment(keyChain);
    const want = { factory: $("hfactory").value.trim().toLowerCase(), implementation: $("himpl").value.trim().toLowerCase() };
    const out = [];
    for (const k of ["factory", "implementation"]) {
      const code = await call("eth_getCode", [dep[k], "latest"]);
      if (!code || code === "0x") { out.push(`${k}: NO CODE at ${dep[k]}`); continue; }
      const h = S.hex(keccak_256(S.unhex(code)));
      out.push(`${k}: ${want[k] ? (h === want[k] ? "code hash matches the manifest" : "CODE HASH DOES NOT MATCH THE MANIFEST: " + h) : "code hash " + h + " (paste the manifest's hash to compare)"}`);
    }
    const ec = async (functionName, args = []) => call("eth_call", [{ to: dep.factory, data: encodeFunctionData({ abi: S.FACTORY_ABI, functionName, args }) }, "latest"]);
    const implOnChain = getAddress("0x" + (await ec("implementation")).slice(-40));
    if (implOnChain !== getAddress(dep.implementation)) out.push(`implementation: THE FACTORY'S IMPLEMENTATION IS ${implOnChain}. Fix the address above and build the key again.`);
    const addrOnChain = getAddress("0x" + (await ec("vaultAddress", [Pol])).slice(-40));
    if (addrOnChain !== vault) out.push(`vault: THE FACTORY GIVES ${addrOnChain} FOR THIS POLICY, and this page computed ${vault}. Do not use either until they agree.`);
    const valid = BigInt(await ec("valid", [Pol])) === 1n;
    const vcode = await call("eth_getCode", [vault, "latest"]);
    deployed = !!(vcode && vcode !== "0x");
    if (!valid) out.push("vault: THE FACTORY REFUSES THIS POLICY. Do not send anything to this address.");
    else out.push(`vault: ${deployed ? "deployed" : "not deployed yet; anyone can deploy it with the factory's deploy(policy)"}`);
    const next = Number(BigInt(await ec("nextLeaf", [S.keyId(KS)])));
    if (deployed) {
      const onchainKey = await ec("keyOf", [vault]);
      if (onchainKey.toLowerCase() !== S.keyId(KS).toLowerCase()) out.push(`key: THE VAULT SIGNS WITH ANOTHER KEY (${onchainKey}). If it was rotated, enter the new key's vault number under "Signing key" and build again.`);
    }
    if (out.some((l) => /NOT MATCH|NO CODE|IMPLEMENTATION IS|FACTORY GIVES|REFUSES|ANOTHER KEY/.test(l))) return msg("checkmsg", out.concat("The counter was not taken from this read.").join("\n"), true);
    $("mined").value = next; $("rnext").value = next;
    await withJournal(S.keyId(KS), async (stored) => {
      if (stored && !stored.fresh) { journal = { ...stored, vault }; return; }
      journal = { ...S.restore("cold", vault, next, 0, S.keyId(KS)), vaults: (stored || journal).vaults };
      await saveJournal(journal);
      out.push(`This device had no record for this key, so it starts at signature ${journal.next}, past anything another device may have signed.`);
    });
    out.push(`signatures of this key used on chain: ${next}; on this device: ${journal.next}${next > journal.next ? ". THE CHAIN IS AHEAD OF THIS DEVICE: run Restore before signing." : ""}`);
    msg("checkmsg", out.join("\n"), out.some((l) => /NOT MATCH|NO CODE|AHEAD|IMPLEMENTATION IS|FACTORY GIVES|REFUSES/.test(l)));
  } catch (e) { msg("checkmsg", "Could not read from that RPC: " + e.message, true); }
};

// ── 4. sign ──────────────────────────────────────────────────────────────────
const FORMS = ["hype", "erc20", "buy", "exit", "sethot", "claim", "bounty", "rotate", "redeem", "lock", "borrow", "unlock", "steward", "propose", "allysign"];
const FORM_OF = { hype: "hype", erc20: "erc20", buy: "buy", exit: "exit", sethot: "sethot", ack: "claim", dispute: "claim", bounty: "bounty", rotate: "rotate",
  redeem: "redeem", lock: "lock", borrow: "borrow", unlock: "unlock", steward: "steward", propose: "propose", allysign: "allysign" };
const num = (id, what) => { const v = $(id).value.trim(); if (!/^\d+(\.\d+)?$/.test(v)) throw new Error(`Type ${what} as a plain number.`); return v; };
$("kind").onchange = () => { for (const f of FORMS) show("f-" + f, FORM_OF[$("kind").value] === f); };
function action(kindName) {
  const K2 = S.KIND, P = S.payload;
  switch (kindName) {
    case "hype": return [K2.SEND_HYPE, P.sendHype(getAddress($("h-to").value.trim()), parseEther($("h-amt").value.trim()))];
    case "erc20": return [K2.SEND_ERC20, P.sendErc20(getAddress($("e-token").value.trim()), getAddress($("e-to").value.trim()), BigInt($("e-amt").value.trim()))];
    case "buy": {
      const ver = Number($("u-ver").value), out = $("u-out").value.trim(), max = $("u-max").value.trim();
      if (ver !== 5 && ver !== 6) throw new Error("The pad version is 5 or 6.");
      if (!/^\d+(\.\d+)?$/.test(out) || !/^\d+(\.\d+)?$/.test(max)) throw new Error("Type the coins to buy and the most HYPE to pay as plain numbers.");
      const hours = Math.min(24, Math.max(0.1, Number($("hours").value)));
      return [K2.BUY_CURVE, P.buyCurve(ver, getAddress($("u-token").value.trim()), null, parseEther(out), parseEther(max), Math.floor(Date.now() / 1000) + Math.round(hours * 3600))];
    }
    case "redeem": return [K2.HUB_REDEEM, P.hubRedeem(getAddress($("d-token").value.trim()), parseEther(num("d-amt", "the coins to redeem")), parseEther(num("d-min", "the least HYPE to accept")))];
    case "lock": {
      const days = Number($("l-days").value);
      if (!(days >= 7 && days <= 365)) throw new Error("A lock lasts 7 to 365 days.");
      return [K2.LOCK, P.lock(getAddress($("l-token").value.trim()), parseEther(num("l-amt", "the coins to lock")), Math.round(days * 86400))];
    }
    case "borrow": return [K2.LOCK_BORROW, P.lockBorrow(BigInt($("o-id").value.trim()), parseEther(num("o-amt", "the HYPE to borrow")))];
    case "unlock": return [K2.LOCK_WITHDRAW, P.lockWithdraw(BigInt($("w-id").value.trim()), vault)];
    case "steward": return [K2.HUB_SET_STEWARD, P.hubSetSteward(getAddress($("st-token").value.trim()), getAddress($("st-to").value.trim()))];
    case "propose": {
      const members = lines($("a-members").value).map((a) => getAddress(a));
      if (members.length < 2 || members.length > 5) throw new Error("An alliance has 2 to 5 coins.");
      const bps = Math.round(Number($("a-burn").value) * 100);
      if (!(bps >= 0 && bps <= 10000)) throw new Error("The burned share is a percentage from 0 to 100.");
      return [K2.ALLIANCE_PROPOSE, P.alliancePropose(members, bps)];
    }
    case "allysign": return [K2.ALLIANCE_SIGN, P.allianceSign(BigInt($("g-id").value.trim()), getAddress($("g-token").value.trim()))];
    case "exit": return [K2.EXIT, P.exit(getAddress($("x-to").value.trim()), lines($("x-tokens").value).map((a) => getAddress(a)), lines($("x-locks").value).map(BigInt))];
    case "sethot": {
      if (Pol.committed) throw new Error("A COMMITTED vault has no hot key.");
      const pk = { alg: Number($("s-alg").value), I: $("s-i").value.trim(), root: $("s-root").value.trim() };
      if (!/^0x[0-9a-fA-F]{32}$/.test(pk.I) || !/^0x[0-9a-fA-F]{64}$/.test(pk.root)) throw new Error("Paste the hot key's I (16 bytes) and root (32 bytes) from the hot signer.");
      const bps = Math.round(Number($("s-share").value) * 100);
      if (!(bps >= 0 && bps <= 10000)) throw new Error("The daily sell share is a percentage from 0 to 100.");
      return [K2.SET_HOT, P.setHot(pk, parseEther($("s-daily").value.trim()), bps)];
    }
    case "clearhot": return [K2.CLEAR_HOT, P.none()];
    case "unfreeze": return [K2.UNFREEZE, P.none()];
    case "ack": return [K2.ACK_FREEZE, P.claim($("c-id").value.trim())];
    case "dispute": return [K2.DISPUTE_FREEZE, P.claim($("c-id").value.trim())];
    case "bounty": return [K2.BOUNTY_WITHDRAW, P.bountyWithdraw(getAddress($("b-to").value.trim()), parseEther($("b-amt").value.trim()))];
    case "rotate": {
      const n = Number($("r-index").value);
      if (!(n >= 0) || n === signIndex || n === keyIndex) throw new Error("Pick a vault number on this phrase that this vault has not used as its key.");
      const nk = S.coldKey(master, keyChain, n);
      return [K2.ROTATE, P.rotate(S.pubKey(nk))];
    }
    default: return [K2.VETO, "0x"];
  }
}
$("sign").onclick = async () => {
  if (Number($("chain").value) !== keyChain) return msg("signmsg", "The chain changed after the key was built. Build the key again for this chain.", true);
  if ($("mined").value === "") return msg("signmsg", "Read the chain in step 3 first (or type the key's counter if you read it yourself).", true);
  if (deployed === false) return msg("signmsg", "The vault is not deployed yet. Anyone can deploy it with the factory's deploy(policy); then read the chain again and sign.", true);
  const nowSec = Math.floor(Date.now() / 1000), minedNext = Number($("mined").value);
  try {
    msg("signmsg", "Signing…");
    await new Promise((r) => setTimeout(r, 30));
    const [kind, data] = action($("kind").value);
    const hours = Math.min(24, Math.max(0.1, Number($("hours").value)));
    const out = await withJournal(journal.key, async (stored) => {
      if (stored) journal = { ...stored, vault };
      if (journal.fresh) throw new Error("This device has no record for this key yet. Read the chain in step 3, or restore in step 5, first.");
      const before = JSON.stringify(journal);
      const o = S.sign(journal, KS, { chainId: keyChain, kind, data, nowSec, deadline: nowSec + Math.round(hours * 3600), minedNext, vault });
      try { await saveJournal(journal); } catch (e) { journal = JSON.parse(before); throw new Error("Could not save the journal, so the signature was not released: " + e.message); }
      return o;
    });
    last = { kind, payload: data };
    $("out").value = kind === S.KIND.VETO
      ? encodeFunctionData({ abi: S.VAULT_ABI, functionName: "vetoAll", args: [BigInt(out.deadline), out.sig] })
      : encodeFunctionData({ abi: S.VAULT_ABI, functionName: "executePQ", args: [last, BigInt(out.deadline), out.sig] });
    const waits = kind === S.KIND.ROTATE || (Pol.committed && ![S.KIND.CLEAR_HOT, S.KIND.ADD_FREEZE, S.KIND.UNFREEZE, S.KIND.ACK_FREEZE, S.KIND.DISPUTE_FREEZE, S.KIND.VETO].includes(kind));
    msg("signmsg", `Signature ${out.index}, valid until ${new Date(out.deadline * 1000).toISOString()}. Send this data to ${vault} from any account. To retry, re-send these same bytes.${waits ? " This action is queued, not run: once its wait is over, enter its queue id below and send the data that makes." : ""} ${out.warn || ""}`);
  } catch (e) { msg("signmsg", e.message, true); }
};
$("queued").onclick = () => {
  if (!last) return msg("signmsg", "Sign the action on this page first.", true);
  const id = $("qid").value.trim();
  if (!/^\d+$/.test(id)) return msg("signmsg", "Enter the queue id from the vault's Requested event.", true);
  $("out").value = encodeFunctionData({ abi: S.VAULT_ABI, functionName: "executeQueued", args: [BigInt(id), last] });
  msg("signmsg", `Runs queued request ${id} once its wait is over. Any account can send it; it needs no new signature.`);
};
$("copy").onclick = () => navigator.clipboard.writeText($("out").value);
$("burn").onclick = async () => {
  if (!journal) return msg("signmsg", "Build the key first.", true);
  try {
    const args = await withJournal(journal.key, async (stored) => { if (stored) journal = { ...stored, vault }; return S.burnArgs(journal, Math.floor(Date.now() / 1000)); });
    if (!args) return msg("signmsg", "No signature is pending on this device.");
    $("out").value = encodeFunctionData({ abi: S.VAULT_ABI, functionName: "burnLeaf", args });
    msg("signmsg", `Burn data for signature ${journal.inflight.index}. Send it to ${journal.inflight.vault || vault} from any account. It moves nothing; once it is mined, read the chain again and sign.`);
  } catch (e) { msg("signmsg", e.message, true); }
};

// Review 24 L-1: a signature made before the vault's key changed can't run or be burned; drop it after its deadline.
$("abandon").onclick = async () => {
  if (!journal) return msg("signmsg", "Build the key first.", true);
  if (!journal.inflight) return msg("signmsg", "No signature is pending on this device.");
  const url = $("rpc").value.trim();
  const call = async (method, params) => { const r = await (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (r.error) throw new Error(r.error.message); return r.result; };
  try {
    const served = Number(BigInt(await call("eth_chainId", [])));
    if (served !== keyChain) return msg("signmsg", `The RPC in step 3 serves chain ${served}, and the key was built for chain ${keyChain}. Nothing was read.`, true);
    const target = journal.inflight.vault || vault;
    const onchainKey = await call("eth_call", [{ to: deployment(keyChain).factory, data: encodeFunctionData({ abi: S.FACTORY_ABI, functionName: "keyOf", args: [target] }) }, "latest"]);
    const same = onchainKey.toLowerCase() === S.keyId(KS).toLowerCase();
    const chainNow = Number(BigInt((await call("eth_getBlockByNumber", ["latest", false])).timestamp)); // the vault checks deadlines against block time (review 24b N-4)
    const idx = await withJournal(journal.key, async (stored) => {
      if (stored) journal = { ...stored, vault };
      const i = S.abandon(journal, chainNow, same);
      await saveJournal(journal);
      return i;
    });
    msg("signmsg", `Signature ${idx} abandoned: ${target} now signs with another key, so it can never run. This device will not sign index ${idx} again. Export the journal.`);
  } catch (e) { msg("signmsg", e.message, true); }
};

// ── 5. freeze codes, journal ─────────────────────────────────────────────────
$("freeze").onclick = () => {
  const n = Number($("freezen").value);
  if (!(n >= 1 && n <= watchers.length)) return msg("freezemsg", `This vault has ${watchers.length} watcher${watchers.length === 1 ? "" : "s"}. Pick a number from 1 to ${watchers.length}.`, true);
  const secret = S.freezeSecret(master, keyChain, keyIndex, n), payee = watchers[n - 1];
  $("out").value = encodeFunctionData({ abi: S.VAULT_ABI, functionName: "freeze", args: [secret, payee] });
  msg("freezemsg", `Code ${n}: ${secret}, for watcher ${payee}. Give it to that watcher only. It works once: it voids every queued request, stops the owner wallet and the hot key until you unfreeze, and opens a bounty claim for ${payee}. It cannot move funds.`);
};
$("export").onclick = () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(journal, null, 2)], { type: "application/json" }));
  a.download = `latch-vault-v2-journal-${journal.key}.json`;
  a.click();
};
$("restorej").onclick = async () => {
  const onchain = Number($("rnext").value);
  if (!(onchain >= 0)) return msg("restoremsg", "Enter nextLeaf for this key from the factory.", true);
  if (!KS) return msg("restoremsg", "Build the key in step 2 first.", true);
  await withJournal(S.keyId(KS), async (stored) => {
    const base = stored && !stored.fresh ? stored : null;
    journal = { ...S.restore("cold", vault, onchain, base ? base.next : 0, S.keyId(KS), base ? base.inflight : null), vaults: stored ? stored.vaults : [vault] };
    await saveJournal(journal);
  });
  msg("restoremsg", `Journal set to signature ${journal.next}: 8 past the higher of the chain's counter and this device's.${journal.inflight ? ` Signature ${journal.inflight.index} is still pending: it runs, or is burned after its deadline, before the next one.` : ""}`);
};
