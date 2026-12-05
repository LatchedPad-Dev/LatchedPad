// Latch vault signer: the page. Offline by design. It needs no network for keys, addresses or signatures; the only
// network use is the optional "Check on chain" step, which reads public data from an RPC the user types in.
import * as S from "../js/signer-core.mjs";
import { keccak_256 } from "@noble/hashes/sha3";
import { encodeFunctionData, parseEther, isAddress, getAddress } from "viem";

const $ = (id) => document.getElementById(id);
const VAULT_ABI = [
  { type: "function", name: "executePQ", stateMutability: "nonpayable", inputs: [{ name: "a", type: "tuple", components: [{ name: "kind", type: "uint8" }, { name: "payload", type: "bytes" }] }, { name: "deadline", type: "uint64" }, { name: "q", type: "uint32" }, { name: "lmsSig", type: "bytes" }], outputs: [] },
  { type: "function", name: "vetoAll", stateMutability: "nonpayable", inputs: [{ name: "deadline", type: "uint64" }, { name: "q", type: "uint32" }, { name: "lmsSig", type: "bytes" }], outputs: [] },
  { type: "function", name: "freeze", stateMutability: "nonpayable", inputs: [{ name: "preimage", type: "bytes32" }], outputs: [] },
  { type: "function", name: "burnLeaf", stateMutability: "nonpayable", inputs: [{ name: "kind", type: "uint8" }, { name: "payloadHash", type: "bytes32" }, { name: "deadline", type: "uint64" }, { name: "q", type: "uint32" }, { name: "lmsSig", type: "bytes" }], outputs: [] },
];
const POLICY_T = { name: "p", type: "tuple", components: [{ name: "lmsI", type: "bytes16" }, { name: "lmsRoot", type: "bytes32" }, { name: "owner", type: "address" }, { name: "delay", type: "uint32" }, { name: "freezeHead", type: "bytes32" }, { name: "startLocked", type: "bool" }, { name: "lockOnCanary", type: "bool" }] };
const FACTORY_ABI = [
  { type: "function", name: "nextLeaf", stateMutability: "view", inputs: [{ name: "key", type: "bytes32" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "valid", stateMutability: "view", inputs: [POLICY_T], outputs: [{ type: "bool" }] },
  { type: "function", name: "vaultAddress", stateMutability: "view", inputs: [POLICY_T], outputs: [{ type: "address" }] },
  { type: "function", name: "implementation", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
];
// Filled in from the signed release manifest once the factory is deployed. Until then the page asks for them.
const DEPLOYED = { 99901: { factory: "0x945b894957C214617BB7335f9AFc13d1238F6a9a", implementation: "0x0Cbf66543c8015994842CEbB905B7150C09baF70" }, 99801: null };

const deployment = (chainId) => DEPLOYED[chainId] || { factory: $("factory").value.trim(), implementation: $("impl").value.trim() };
let master = null, K = null, P = null, vault = null, journal = null, keyChain = null, deployed = null;

// ── journal in IndexedDB, written before any signature is shown (rule a) ─────
// One journal per LMS key. The factory counts leaves per key, and every policy built on one phrase, chain and index
// shares that key, so the journal is stored under the key (keccak256(I || root)) and lists every vault it signed for.
const db = new Promise((res, rej) => {
  const r = indexedDB.open("latch-vault-signer", 2);
  r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains("keys")) r.result.createObjectStore("keys", { keyPath: "key" }); };
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
const tx = async (mode, fn) => { const d = await db; return new Promise((res, rej) => { const t = d.transaction("keys", mode); const out = fn(t.objectStore("keys")); t.oncomplete = () => res(out.result); t.onerror = () => rej(t.error); }); };
const loadJournal = (key) => tx("readonly", (s) => s.get(key));
const saveJournal = (j) => tx("readwrite", (s) => s.put(JSON.parse(JSON.stringify(j))));
// every read-modify-write of a key's journal runs under one lock per key and starts from storage, so two tabs on one
// device can never both release a signature on the same leaf (audits/17 F2)
const withJournal = (key, fn) => navigator.locks.request(`latch-vault-signer:${key}`, async () => fn(await loadJournal(key)));

function show(id, on = true) { $(id).hidden = !on; }
function msg(id, text, bad = false) { const e = $(id); e.textContent = text; e.className = bad ? "note bad" : "note"; }

// ── 1. phrase ────────────────────────────────────────────────────────────────
let drill = null;
$("new").onclick = () => {
  const phrase = S.newPhrase();
  $("words").innerHTML = phrase.split(" ").map((w, i) => `<li><span>${i + 1}</span>${w}</li>`).join("");
  show("newbox");
  const idx = [...crypto.getRandomValues(new Uint8Array(3))].map((x) => x % 24);
  drill = { phrase, idx: [...new Set(idx)] };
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
  msg("keymsg", "Building the key (about 1 million hashes)…");
  await new Promise((r) => setTimeout(r, 30));
  const t = performance.now();
  K = S.keygen(master, chainId, j);
  const ms = Math.round(performance.now() - t);
  const guarded = $("mode").value === "guarded";
  try {
    P = S.policy(K, guarded ? { owner: getAddress($("owner").value.trim()), delay: Math.round(Number($("delay").value) * 3600), lockOnCanary: $("canary").checked } : { startLocked: true });
  } catch (e) { return msg("keymsg", e.message, true); }
  vault = S.vaultAddress(P, chainId, dep.factory, dep.implementation);
  keyChain = chainId; deployed = null;
  $("mined").value = ""; $("rnext").value = ""; // a counter read for another key must not carry over (audits/17 F5)
  const key = S.keyId(P);
  const notes = [];
  await withJournal(key, async (stored) => {
    journal = stored;
    if (!journal) {
      // a key this device has never signed with: the chain may already have used some of its leaves (another device,
      // or another policy on the same index), so signing waits for a chain read (step 3) or a restore
      journal = { ...S.newJournal(vault, key), fresh: true };
      notes.push("This device has no record for this key. Before signing, read the chain in step 3 (or restore in step 5).");
    } else if (!journal.vaults.includes(vault)) {
      notes.push(`This phrase, chain and index already signed for ${journal.vaults.join(", ")} with another policy. Every vault on this index shares one key and one leaf counter, which this device keeps for all of them.`);
      journal.vaults.push(vault);
    }
    journal.vault = vault;
    await saveJournal(journal);
  });
  $("vault").textContent = vault;
  $("policy").textContent = JSON.stringify(P, null, 2);
  msg("keymsg", [`Key built in ${(ms / 1000).toFixed(1)} s. Leaves of this key used on this device: ${journal.next} of 1024.`, ...notes].join(" "), notes.length > 0);
  show("step3"); show("step4"); show("step5");
};

// ── 3. optional chain check ──────────────────────────────────────────────────
// Reads public data only: code at the factory and implementation (compared with the manifest's code hashes), whether
// the vault exists yet, and the factory's leaf counter for this key (fills the "mined" and restore fields).
$("check").onclick = async () => {
  const url = $("rpc").value.trim();
  const call = async (method, params) => { const r = await (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (r.error) throw new Error(r.error.message); return r.result; };
  try {
    if (!P) throw new Error("build the key in step 2 first");
    if (Number($("chain").value) !== keyChain) return msg("checkmsg", "The chain changed after the key was built. Build the key again for this chain.", true);
    const served = Number(BigInt(await call("eth_chainId", [])));
    if (served !== keyChain) return msg("checkmsg", `This RPC serves chain ${served}, and the key was built for chain ${keyChain}. Nothing was read; use an RPC for chain ${keyChain}.`, true);
    const dep = deployment(keyChain);
    const want = { factory: $("hfactory").value.trim().toLowerCase(), implementation: $("himpl").value.trim().toLowerCase() };
    const lines = [];
    for (const k of ["factory", "implementation"]) {
      const code = await call("eth_getCode", [dep[k], "latest"]);
      if (!code || code === "0x") { lines.push(`${k}: NO CODE at ${dep[k]}`); continue; }
      const h = S.hex(keccak_256(S.unhex(code)));
      lines.push(`${k}: ${want[k] ? (h === want[k] ? "code hash matches the manifest" : "CODE HASH DOES NOT MATCH THE MANIFEST: " + h) : "code hash " + h + " (paste the manifest's hash to compare)"}`);
    }
    const ec = async (functionName, args = []) => call("eth_call", [{ to: dep.factory, data: encodeFunctionData({ abi: FACTORY_ABI, functionName, args }) }, "latest"]);
    const implOnChain = getAddress("0x" + (await ec("implementation")).slice(-40));
    if (implOnChain !== getAddress(dep.implementation)) lines.push(`implementation: THE FACTORY'S IMPLEMENTATION IS ${implOnChain}, and a different address was typed above. Fix it and build the key again.`);
    const addrOnChain = getAddress("0x" + (await ec("vaultAddress", [P])).slice(-40));
    if (addrOnChain !== vault) lines.push(`vault: THE FACTORY GIVES ${addrOnChain} FOR THIS POLICY, and this page computed ${vault}. Do not use either until they agree.`);
    const vcode = await call("eth_getCode", [vault, "latest"]);
    deployed = !!(vcode && vcode !== "0x");
    const valid = BigInt(await call("eth_call", [{ to: dep.factory, data: encodeFunctionData({ abi: FACTORY_ABI, functionName: "valid", args: [P] }) }, "latest"])) === 1n;
    if (!valid) lines.push("vault: THE FACTORY REFUSES THIS POLICY. Do not send anything to this address.");
    else lines.push(`vault: ${vcode && vcode !== "0x" ? "deployed" : "not deployed yet; fees can already be sent to this address"}`);
    const next = Number(BigInt(await call("eth_call", [{ to: dep.factory, data: encodeFunctionData({ abi: FACTORY_ABI, functionName: "nextLeaf", args: [S.keyId(P)] }) }, "latest"])));
    if (lines.some((l) => /NOT MATCH|NO CODE|IMPLEMENTATION IS|FACTORY GIVES|REFUSES/.test(l))) return msg("checkmsg", lines.concat("The leaf counter was not taken from this read.").join(String.fromCharCode(10)), true);
    $("mined").value = next; $("rnext").value = next;
    // under the key's lock, from storage: another tab may have set up this key since this tab built it (audits/17 F2)
    await withJournal(S.keyId(P), async (stored) => {
      if (stored && !stored.fresh) { journal = { ...stored, vault }; return; }
      // no record of this key on this device: another device may hold a released signature at the chain's counter,
      // so this device starts past it, as a restore does
      const vaults = (stored || journal).vaults;
      journal = { ...S.restore(vault, next, 0, S.keyId(P)), vaults };
      await saveJournal(journal);
      lines.push(`This device had no record for this key, so it starts at leaf ${journal.next}, past anything another device may have signed.`);
    });
    lines.push(`leaves of this key used on chain: ${next}; on this device: ${journal.next}${next > journal.next ? ". THE CHAIN IS AHEAD OF THIS DEVICE: run Restore before signing." : ""}`);
    msg("checkmsg", lines.join(String.fromCharCode(10)), lines.some((l) => /NOT MATCH|NO CODE|AHEAD|IMPLEMENTATION IS|FACTORY GIVES|REFUSES/.test(l)));
  } catch (e) { msg("checkmsg", "Could not read from that RPC: " + e.message, true); }
};

// ── 4. sign ──────────────────────────────────────────────────────────────────
$("kind").onchange = () => { for (const k of ["hype", "erc20", "exit"]) show("f-" + k, $("kind").value === k); };
$("sign").onclick = async () => {
  const kindName = $("kind").value, chainId = keyChain;
  if (Number($("chain").value) !== keyChain) return msg("signmsg", "The chain changed after the key was built. Build the key again for this chain.", true);
  if ($("mined").value === "") return msg("signmsg", "Read the chain in step 3 first (or type the key's leaf counter if you read it yourself).", true);
  if (deployed === false) return msg("signmsg", "The vault is not deployed yet. Anyone can deploy it with the factory's deploy(policy); then read the chain again and sign.", true);
  const nowSec = Math.floor(Date.now() / 1000);
  const minedNext = $("mined").value === "" ? null : Number($("mined").value);
  let kind, data = new Uint8Array();
  try {
    if (kindName === "hype") { kind = S.KIND.SEND_HYPE; data = S.payload.sendHype(getAddress($("h-to").value.trim()), parseEther($("h-amt").value.trim())); }
    else if (kindName === "erc20") { kind = S.KIND.SEND_ERC20; data = S.payload.sendErc20(getAddress($("e-token").value.trim()), getAddress($("e-to").value.trim()), BigInt($("e-amt").value.trim())); }
    else if (kindName === "exit") {
      const tokens = $("x-tokens").value.split(/[\s,]+/).filter(Boolean).map((a) => getAddress(a));
      const locks = $("x-locks").value.split(/[\s,]+/).filter(Boolean).map((x) => BigInt(x));
      kind = S.KIND.EXIT; data = S.payload.exit(getAddress($("x-to").value.trim()), tokens, locks);
    } else kind = S.KIND.VETO;
    const hours = Math.min(24, Math.max(0.1, Number($("hours").value)));
    // sign mutates the journal; save it before the signature is shown (rule a)
    // one tab at a time: under a lock, re-read the journal from storage, sign, and save before releasing anything
    const out = await withJournal(journal.key, async (stored) => {
      if (stored) journal = { ...stored, vault };
      if (journal.fresh) throw new Error("This device has no record for this key yet. Read the chain in step 3, or restore in step 5, first.");
      const before = JSON.stringify(journal);
      const o = S.sign(journal, K, { chainId, kind, data, nowSec, deadline: nowSec + Math.round(hours * 3600), minedNext, vault });
      try { await saveJournal(journal); } catch (e) { journal = JSON.parse(before); throw new Error("Could not save the journal, so the signature was not released: " + e.message); }
      return o;
    });
    const calldata = kind === S.KIND.VETO
      ? encodeFunctionData({ abi: VAULT_ABI, functionName: "vetoAll", args: [BigInt(out.deadline), out.q, out.sig] })
      : encodeFunctionData({ abi: VAULT_ABI, functionName: "executePQ", args: [{ kind, payload: S.hex(data) }, BigInt(out.deadline), out.q, out.sig] });
    $("out").value = calldata;
    msg("signmsg", `Leaf ${out.q}, valid until ${new Date(out.deadline * 1000).toISOString()}. Send this data to ${vault} from any account, or give it to any relayer. To retry, re-send these same bytes. ${out.warn || ""}`);
  } catch (e) { msg("signmsg", e.message, true); }
};
$("copy").onclick = () => navigator.clipboard.writeText($("out").value);
// retire the pending signature's leaf: the same signature, sent to burnLeaf, moves the key's counter past it
// (only after its deadline: the vault refuses to burn a signature that could still run)
$("burn").onclick = async () => {
  if (!journal) return msg("signmsg", "Build the key first.", true);
  try {
    const args = await withJournal(journal.key, async (stored) => { if (stored) journal = { ...stored, vault }; return S.burnArgs(journal, Math.floor(Date.now() / 1000)); });
    if (!args) return msg("signmsg", "No signature is pending on this device.");
    $("out").value = encodeFunctionData({ abi: VAULT_ABI, functionName: "burnLeaf", args });
    msg("signmsg", `Burn data for leaf ${args[3]}. Send it to ${journal.inflight.vault || vault} from any account. It moves nothing; once it is mined, read the chain again and sign.`);
  } catch (e) { msg("signmsg", e.message, true); }
};

// ── freeze preimage for a watchtower ─────────────────────────────────────────
$("freeze").onclick = () => {
  const n = Number($("freezen").value);
  if (!(n >= 1 && n <= S.FREEZE_LEN)) return msg("freezemsg", `Pick a number from 1 to ${S.FREEZE_LEN}.`, true);
  const pre = S.hex(K.chain[S.FREEZE_LEN - n]);
  $("out").value = encodeFunctionData({ abi: VAULT_ABI, functionName: "freeze", args: [pre] });
  msg("freezemsg", `Freeze #${n}: preimage ${pre}. Whoever holds it can cancel pending owner requests up to ${n} times (code #${n} also gives the codes below it). It cannot move funds.`);
};

// ── journal export, import, restore ──────────────────────────────────────────
$("export").onclick = () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(journal, null, 2)], { type: "application/json" }));
  a.download = `latch-vault-journal-${journal.key}.json`;
  a.click();
};
$("restorej").onclick = async () => {
  const onchain = Number($("rnext").value);
  if (!(onchain >= 0)) return msg("restoremsg", "Enter nextLeaf for this key from the factory.", true);
  if (!P) return msg("restoremsg", "Build the key in step 2 first.", true);
  // under the key's lock, from storage, so a stale tab cannot move the journal back (audits/17 F2)
  await withJournal(S.keyId(P), async (stored) => {
    const base = stored && !stored.fresh ? stored : null;
    const vaults = stored ? stored.vaults : [vault];
    journal = { ...S.restore(vault, onchain, base ? base.next : 0, S.keyId(P), base ? base.inflight : null), vaults };
    await saveJournal(journal);
  });
  msg("restoremsg", `Journal set to leaf ${journal.next}: 8 past the higher of the chain's counter and this device's.${journal.inflight ? ` Leaf ${journal.inflight.q} is still pending: it runs, or is burned after its deadline, before the next signature.` : ""}`);
};
