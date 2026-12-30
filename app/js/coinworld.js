// The coin world panel on a LatchScan coin page (scan/worlds.mjs on the server side).
//   Enter: the wallet (or a vault's active owner wallet) signs a message showing it holds the coin; LatchScan checks
//   the holding and hands back a one-time pass, good for 5 minutes, with a link into the coin's world on Wander Around.
//   Minimum: the coin's creator sets how much of the supply a holder needs (0 to 1%, default 0.01%), signing with the
//   creator wallet or, when the launch named one, the post-quantum profile key. Nothing is sent on chain.
import { esc, toast } from "./ui.js";
import { wallet, fmtNum } from "./chain.js";
import { SCAN_API, COIN_WORLDS } from "./config.js";
import { checkWords, keyFromWords, signProfile } from "./pqprofile.js";
import { getAddress, toHex } from "viem";

const CHAIN = 99901;
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(a || "");
// both must match scan/worlds.mjs exactly, character for character
export const passMessage = ({ symbol, coin, address, nonce, expires }) =>
  `Enter the $${symbol} world on Wander Around\nCoin: ${getAddress(coin)}\nAddress: ${getAddress(address)}\nChain: ${CHAIN}\nNonce: ${nonce}\nExpires: ${expires}\n\nThis signature only shows you hold the coin. It sends nothing and costs nothing.`;
export const builderMessage = ({ coin, address, allowed, ts }) => `LatchScan coin world\nCoin: ${getAddress(coin)}\nBuilder: ${getAddress(address)}\nAllowed: ${allowed ? "yes" : "no"}\nTime: ${ts}`;
const WANDER = "https://wanderaround.io/multiplayer/";
export const settingsMessage = ({ coin, minBps, ts }) => `LatchScan coin world\nCoin: ${getAddress(coin)}\nEntry minimum: ${minBps} basis points of supply\nTime: ${ts}`;

const api = async (path, opts) => {
  const r = await fetch(`${SCAN_API}${path}`, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || `LatchScan answered ${r.status}`), { status: r.status });
  return j;
};
const post = (path, body) => api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const sign = (message) => wallet.provider.request({ method: "personal_sign", params: [toHex(message), wallet.account] });
const pctOf = (bps) => `${(bps / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%`;

/** c: the coin as /api/coin/<addr> returns it. */
export async function coinWorldPanel(c) {
  const $ = (i) => document.getElementById(i);
  const box = $("c-world");
  if (!box) return;
  let s;
  try { s = await api(`/world/settings/${c.address}`); } catch { return; } // LatchScan without coin worlds: no panel
  box.hidden = false;
  $("cw-title").textContent = `The $${c.symbol} world`;
  const paintMin = () => {
    $("cw-min").innerHTML = s.minBps === 0
      ? `Open to every holder of $${esc(c.symbol)}.`
      : `Open to holders of at least <b>${fmtNum(s.minimum, 4)} $${esc(c.symbol)}</b> (${pctOf(s.minBps)} of supply). The creator can always enter.`;
    $("cw-min-by").textContent = (s.open ? "Anyone can walk in and look around; only holders join it. " : "") + (s.setBy === "default" ? "This is the default; the creator can change it." : `Set by ${s.setBy}.`);
    const visit = $("cw-visit");
    visit.hidden = !s.open || !COIN_WORLDS.open;
    visit.href = `${WANDER}?world=${getAddress(c.address)}`;
  };
  paintMin();

  // ── enter ──
  const enter = $("cw-enter"), note = $("cw-note"), go = $("cw-go");
  if (!COIN_WORLDS.open) {
    enter.disabled = true;
    note.hidden = false;
    note.textContent = "Worlds open when coin worlds go live on Wander Around.";
  }
  enter.addEventListener("click", async () => {
    const vault = $("cw-vault").value.trim();
    if (vault && !isAddr(vault)) return toast("That vault address isn't a 0x address.", true);
    enter.disabled = true; enter.textContent = "Sign in your wallet…"; go.hidden = true;
    try {
      if (!wallet.account) await wallet.connect();
      const n = await api("/world/nonce");
      const address = vault || wallet.account;
      const signature = await sign(passMessage({ symbol: c.symbol, coin: c.address, address, nonce: n.nonce, expires: n.expires }));
      const r = await post("/world/pass", vault ? { coin: c.address, vault, nonce: n.nonce, expires: n.expires, signature } : { coin: c.address, address, nonce: n.nonce, expires: n.expires, signature });
      go.href = r.url; go.hidden = false;
      note.hidden = false;
      note.textContent = `Your pass works once and lasts 5 minutes (until ${new Date(r.expires * 1000).toLocaleTimeString()}). Sign in to Wander Around in the tab that opens.`;
      window.open(r.url, "_blank", "noopener");
    } catch (e) {
      toast(e?.shortMessage || e?.message || String(e), true);
    }
    enter.disabled = !COIN_WORLDS.open; enter.textContent = "Sign and enter";
  });

  // ── the creator's minimum ──
  const editor = () => {
    const mine = wallet.account && wallet.account.toLowerCase() === c.creator.toLowerCase();
    const locked = s.setBy === "the launch's profile key";
    $("cw-set").hidden = !mine && !c.pqCommit;
    $("cw-pq").hidden = !c.pqCommit;
    $("cw-save").hidden = !mine || locked;
    $("cw-pct").value = (s.minBps / 100).toFixed(2);
  };
  wallet.on(editor); editor();
  const readBps = () => {
    const v = Number($("cw-pct").value);
    if (!Number.isFinite(v) || v < 0 || v > 1) throw new Error("The minimum is 0 to 1% of supply.");
    return Math.round(v * 100);
  };
  const saved = async () => { s = await api(`/world/settings/${c.address}`); paintMin(); editor(); };
  // ── the creator's caretakers (Wander's builder role: they can change anyone's things) ──
  const paintBuilders = async () => {
    try {
      const r = await api(`/world/builders/${c.address}`);
      $("cw-blist").innerHTML = r.builders.length ? r.builders.map((a) => `<li><a href="scan?w=${a}">${esc(a)}</a></li>`).join("") : `<li class="empty">No caretakers yet besides you.</li>`;
    } catch { $("cw-blist").innerHTML = ""; }
  };
  const setBuilder = async (allowed, btn) => {
    const address = $("cw-baddr").value.trim();
    if (!isAddr(address)) return toast("That isn't a 0x address.", true);
    const keep = btn.textContent; btn.disabled = true; btn.textContent = "Signing…";
    try {
      const ts = Math.floor(Date.now() / 1000), msg = builderMessage({ coin: c.address, address, allowed, ts });
      let body;
      if (c.pqCommit && $("cw-words").value.trim()) {
        const bad = await checkWords($("cw-words").value);
        if (bad) throw new Error(bad);
        const key = await keyFromWords($("cw-words").value);
        if (key.commit.toLowerCase() !== String(c.pqCommit).toLowerCase()) throw new Error("Those words make a different key from the one named at this coin's launch.");
        body = { coin: c.address, address, allowed, ts, pq: signProfile(key, msg) };
      } else {
        if (!wallet.account) await wallet.connect();
        body = { coin: c.address, address, allowed, ts, signature: await sign(msg) };
      }
      await post("/world/builders", body);
      $("cw-baddr").value = "";
      await paintBuilders();
      toast(allowed ? "They can look after the world from their next visit." : "They're no longer a caretaker.");
    } catch (e) { toast(e?.shortMessage || e?.message || String(e), true); }
    btn.disabled = false; btn.textContent = keep;
  };
  $("cw-badd").addEventListener("click", () => setBuilder(true, $("cw-badd")));
  $("cw-bdel").addEventListener("click", () => setBuilder(false, $("cw-bdel")));
  paintBuilders();

  $("cw-save").addEventListener("click", async () => {
    const b = $("cw-save"); b.disabled = true; b.textContent = "Sign in your wallet…";
    try {
      const minBps = readBps();
      if (!wallet.account) await wallet.connect();
      const ts = Math.floor(Date.now() / 1000);
      const signature = await sign(settingsMessage({ coin: c.address, minBps, ts }));
      await post("/world/settings", { coin: c.address, minBps, ts, signature }); await saved();
      toast("World minimum saved.");
    } catch (e) { toast(e?.shortMessage || e?.message || String(e), true); }
    b.disabled = false; b.textContent = "Sign and save";
  });
  $("cw-save-pq").addEventListener("click", async () => {
    const b = $("cw-save-pq"); b.disabled = true; b.textContent = "Signing…";
    try {
      const minBps = readBps();
      const bad = await checkWords($("cw-words").value);
      if (bad) throw new Error(bad);
      const key = await keyFromWords($("cw-words").value);
      if (key.commit.toLowerCase() !== String(c.pqCommit).toLowerCase()) throw new Error("Those words make a different key from the one named at this coin's launch.");
      const ts = Math.floor(Date.now() / 1000);
      await post("/world/settings", { coin: c.address, minBps, ts, pq: signProfile(key, settingsMessage({ coin: c.address, minBps, ts })) });
      $("cw-words").value = "";
      await saved();
      toast("World minimum saved, signed with the post-quantum key named at launch.");
    } catch (e) { toast(e?.message || String(e), true); }
    b.disabled = false; b.textContent = "Sign with the profile key";
  });
}
