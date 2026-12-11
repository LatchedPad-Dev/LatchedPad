import { chrome, esc, toast } from "../ui.js";
import { wallet, explain, fmtNum, short, ago, pub, parseEther, getAddress, zeroAddress } from "../chain.js";
import { explorer } from "../config.js";
import * as hub from "../hub.js";

await chrome("connect");
const $ = (i) => document.getElementById(i);
const halt = () => new Promise(() => {});
const notice = (t) => { $("notice-t").innerHTML = t; $("notice").hidden = false; };
const E = 10n ** 18n;
const hype = (v, d = 4) => `${fmtNum(v, d)} HYPE`;
const price = (v) => (v === 0n ? "—" : `${fmtNum(v, 12)} HYPE`);

// new connections go to Hub v2 once it is live; tokens already on the first Hub stay there
if (hub.HUB2 && !(await hub.hubLive(hub.HUB2))) hub.useHub(hub.HUB1);
if (!(await hub.hubLive())) {
  notice("The Hub goes live on Elysium shortly. This page switches on by itself the moment it does.");
  $("index").hidden = false;
  $("ct-go").disabled = true;
  await halt();
}

/** Parses a decimal amount into base units of `dec` decimals. */
const units = (s, dec = 18) => {
  const t = String(s).replace(/[, _]/g, "");
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const [w, f = ""] = t.split(".");
  return BigInt(w) * 10n ** BigInt(dec) + BigInt((f + "0".repeat(dec)).slice(0, dec));
};
const scaled = (v, dec) => (dec === 18 ? v : dec < 18 ? v * 10n ** BigInt(18 - dec) : v / 10n ** BigInt(dec - 18));
const steps = (el, names) => {
  el.innerHTML = names.map((n) => `<li data-s="${n}">${esc(n)}</li>`).join("");
  return (n) => { for (const li of el.children) { li.className = li.dataset.s === n ? "now" : li.className === "now" ? "done" : li.className; } };
};
async function act(btn, fn, okMsg) {
  const was = btn.textContent;
  btn.disabled = true; btn.textContent = "Confirm in your wallet…";
  try { await fn(); toast(okMsg); await refresh(); }
  catch (e) { toast(explain(e), true); }
  finally { btn.disabled = false; btn.textContent = was; }
}

const param = new URLSearchParams(location.search).get("t");
const preferHub = Number(new URLSearchParams(location.search).get("hub")) || 0; // a link to a coin on both Hubs names one
let T = null, M = null, V = null, ON = [];

// ── the index: connected tokens and connecting a new one ───────────────────
async function index() {
  $("index").hidden = false;
  const top = hub.H, hubs = [hub.H, ...(hub.H === hub.HUB2 && hub.HUB1 ? [hub.HUB1] : [])];
  const list = (await Promise.all(hubs.map((h) => hub.connected(h).catch(() => [])))).flat();
  if (hub.H.v2) $("ct-sub").textContent = "Paste the token's address. A coin launched on Latch v6 and paired with HYPE connects with its own launch pool, or with its curve if only vaults can hold it, and anyone can connect it (its Latcher does). Coins of Latch's v4 and v5 launchers connect to the first Hub. Any other token is connected by the creator it records, who picks its HYPE pool on Uniswap v3 or Montra and becomes its steward.";
  $("tokens").innerHTML = list.length
    ? list.map((t) => `<li style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:4px 16px;align-items:baseline"><a href="connect.html?t=${t.address}${hub.HUB2 ? `&hub=${t.hub.v2 ? 2 : 1}` : ""}" class="font-serif text-2xl leading-tight">${esc(t.name)} <span class="font-mono text-sm text-fg-2">$${esc(t.symbol)}</span></a><span class="font-mono text-xs text-fg-2">${t.hub.v2 ? "Hub v2 · " : hub.HUB2 ? "first Hub · " : ""}floor ${price(t.floor)} · ${t.coin.kind === 3 ? "curve" : "pool"} ${price(t.spot)}</span></li>`).join("")
    : `<li class="hint">Nothing connected yet. Paste a token's address to connect the first.</li>`;
  let pools = [];
  const input = $("ct-addr");
  input.addEventListener("input", async () => {
    $("ct-go").disabled = true; $("ct-pool-f").hidden = true; $("ct-info").innerHTML = "";
    hub.useHub(top);
    let a; try { a = getAddress(input.value.trim()); } catch { return; }
    $("ct-info").innerHTML = "<div><span>Reading Elysium…</span></div>";
    const [m, onHub, steward, found, lc] = await Promise.all([hub.meta(a), hub.hubOf(a), hub.recordedCreator(a), hub.findPools(a), hub.latchCoin(a)]);
    if (onHub) { $("ct-info").innerHTML = `<div><span>${esc(m.name)} ($${esc(m.symbol)})</span><b><a href="connect.html?t=${a}">already connected: open it</a></b></div>`; return; }
    const mine = wallet.account && steward.toLowerCase() === wallet.account.toLowerCase();
    // a coin of the v4 or v5 launcher exempts the first Hub's contracts, not Hub v2's: it connects to the first Hub
    if (hub.H.v2 && lc.latch && !lc.v2) {
      if (!hub.HUB1) { $("ct-info").innerHTML = `<p class="hint">${esc(m.name)} was launched on Latch v4 or v5. Its rules name the first Hub's contracts, so Hub v2 can't take it.</p>`; return; }
      hub.useHub(hub.HUB1);
    }
    if (hub.H.v2 && lc.latch && (lc.hypePaired || lc.vaultsOnly)) { // Hub v2: a Latch coin connects with its own launch market, by anyone
      pools = [{ kind: "latch" }];
      $("ct-info").innerHTML = `<div><span>Token</span><b>${esc(m.name)} ($${esc(m.symbol)})</b></div>
        <div><span>Launched on</span><b>Latch</b></div>
        <div><span>Connects with</span><b>${lc.vaultsOnly ? "its curve (only vaults can hold this coin)" : "its own launch pool"}</b></div>
        <div><span>Steward</span><b>${steward === zeroAddress ? "none" : `${short(steward)}${mine ? " (you)" : ""}`}</b></div>`;
      $("ct-go").disabled = false;
      $("ct-go").textContent = "Connect";
      return;
    }
    pools = found;
    $("ct-info").innerHTML = `<div><span>Token</span><b>${esc(m.name)} ($${esc(m.symbol)})</b></div>
      <div><span>Steward</span><b>${steward === zeroAddress ? "none recorded: anyone can connect it" : `${short(steward)}${mine ? " (you)" : ""}`}</b></div>
      <div><span>HYPE pools found</span><b>${pools.length || "none"}</b></div>`;
    if (!pools.length) { $("ct-info").insertAdjacentHTML("beforeend", `<p class="hint">It needs a HYPE pool on Uniswap v3 or Montra before it can connect.</p>`); return; }
    $("ct-pool").innerHTML = pools.map((p, i) => `<option value="${i}">${esc(p.label)}${p.depth != null ? ` · ${fmtNum(p.depth, 2)} HYPE deep` : ""}</option>`).join("");
    $("ct-pool-f").hidden = false;
    $("ct-go").disabled = false;
    if (hub.H.v2 && steward === zeroAddress) { $("ct-info").insertAdjacentHTML("beforeend", `<p class="hint">Hub v2 connects a token from outside Latch only from the creator it records, and this one records none.</p>`); $("ct-go").disabled = true; return; }
    if (!hub.H.v2 && lc.latch) $("ct-info").insertAdjacentHTML("beforeend", `<p class="hint">Launched on Latch v4 or v5: it connects to the first Hub, whose contracts its rules name.</p>`);
    if (hub.H.v2) $("ct-info").insertAdjacentHTML("beforeend", `<p class="hint">Hub v2's prices, buybacks and alliance buys for this token come from the pool its creator picks here.</p>`);
    $("ct-go").textContent = steward !== zeroAddress && !mine ? "Connect (only its steward can)" : "Connect";
  });
  $("ct-go").addEventListener("click", async () => {
    const a = getAddress(input.value.trim());
    const p = pools.length === 1 && pools[0].kind === "latch" ? pools[0] : pools[Number($("ct-pool").value)];
    const step = steps($("ct-steps"), ["Connect on chain"]);
    step("Connect on chain");
    try { await hub.importToken(a, p); step(""); toast("Connected"); location.href = `connect.html?t=${a}${hub.HUB2 ? `&hub=${hub.H.v2 ? 2 : 1}` : ""}`; }
    catch (e) { toast(explain(e), true); $("ct-steps").innerHTML = ""; }
  });
}

// ── one token ───────────────────────────────────────────────────────────────
async function refresh() {
  [M, V] = await Promise.all([hub.meta(T), hub.vault(T)]);
  const c = V.coin, U = `$${M.symbol}`;
  document.title = `${M.name} (${U}) · Connect · Latch`;
  $("kick").textContent = `${U} · connected to ${hub.H.v2 ? "Hub v2" : "the Hub"} · Elysium`;
  $("title").textContent = M.name;
  $("sub").innerHTML = `Supply ${fmtNum(scaled(M.supply, M.decimals))} · <a href="${explorer("address", T)}" target="_blank" rel="noopener">${short(T)} ↗︎</a>${c.kind === 1 ? ` · <a href="https://dexscreener.com/elysium/${c.pool.toLowerCase()}" target="_blank" rel="noopener">DexScreener ↗︎</a>` : ""}`;
  $("stats").hidden = false;
  $("st-spot").textContent = price(V.spot);
  const closed = V.floor === 0n && c.floor + c.floorLent > 0n; // the token's supply grew after it was connected
  $("st-floor").textContent = closed ? "closed: supply grew" : price(V.floor);
  $("st-locked").textContent = `${fmtNum(scaled(V.pool.locked, M.decimals))} ${U}`;
  $("st-burned").textContent = `${fmtNum(scaled(c.burned, M.decimals))} ${U}`;
  for (const id of ["lk-unit", "rd-unit"]) $(id).textContent = U;
  $("fl-p").textContent = closed ? "closed: the supply grew after connecting" : price(V.floor);
  $("fl-t").textContent = hype(c.floor);
  $("fl-l").textContent = hype(c.floorLent);
  $("fl-s").textContent = price(V.spot);
  $("bb-pot").textContent = hype(c.buybackPot);
  const wait = Number(c.lastBuy) + 3600 - V.now;
  $("bb-next").textContent = V.buyNext === 0n ? "nothing in the pot" : V.buyReady ? `${hype(V.buyNext)} · ready now`
    : wait > 0 ? `${hype(V.buyNext)} · in ${Math.ceil(wait / 60)} min` : c.snaps < 3 ? `${hype(V.buyNext)} · after three hourly prices` : `${hype(V.buyNext)} · waits for the price to settle`;
  $("bb-bought").textContent = `${fmtNum(scaled(c.boughtTokens, M.decimals))} ${U} for ${hype(c.boughtHype)}`;
  $("ab-addr").innerHTML = `<a href="${explorer("address", T)}" target="_blank" rel="noopener">${short(T)}</a>`;
  $("ab-steward").textContent = c.steward === zeroAddress ? "none" : short(c.steward);
  $("ab-pool").textContent = c.kind === 1 ? `Uniswap v3 ${short(c.pool)}` : c.kind === 3 ? "its curve on Latch v6" : "Montra · Uniswap v4";
  const other = ON.find((h) => h !== hub.H);
  $("ab-hub").innerHTML = `${hub.H.v2 ? "Hub v2" : hub.HUB2 ? "the first Hub" : "the Hub"} · <a href="${explorer("address", hub.H.hub)}" target="_blank" rel="noopener">${short(hub.H.hub)}</a>${other ? ` · also on ${other.v2 ? "Hub v2" : "the first Hub"}: <a href="connect.html?t=${T}&hub=${other.v2 ? 2 : 1}">open it there</a>` : ""}`;
  // a vaults-only coin: wallets can't hold it or its locks, so locking, redeeming and buying a lock happen from a vault
  const vo = c.kind === 3;
  $("vo-note").hidden = !vo;
  if (vo) $("vo-note").textContent = `Only vaults can hold $${M.symbol} and its locks. Lock it, borrow from the floor, redeem at the floor and end a lock from your vault, with the vault signer page. Anyone can fund it and run its buybacks from here.`;
  $("lk-go").disabled = vo; $("rd-go").disabled = vo || closed;
  $("mk").hidden = vo;
  $("lp").hidden = !hub.H.lend;
  if (!hub.H.v2) poolNote(c).catch(() => {});
  else if (c.kind !== 3) hub.latchCoin(T).then((l) => { // Hub v2: say when the token's creator picked its pool
    $("ab-pool-note").textContent = l.latch && l.hypePaired ? "" : `Its creator connected it with this pool. Hub v2's prices, buybacks and alliance buys for it come from this pool, so they're only as good as its trading.`;
  }).catch(() => {});
  $("ab-when").textContent = ago(Number(c.imported));
  lockQuote(); redeemQuote();
  await Promise.all([paintMine(), paintMarket(), paintAlliance(), paintLend(), paintSteward()]).catch((e) => console.warn(e));
}

function lockQuote() {
  const days = Number($("lk-days").value);
  $("lk-days-o").textContent = days >= 365 ? "1 year" : `${days} days`;
  const amt = units($("lk-amt").value || "0", M.decimals) || 0n;
  const w = hub.weightFor(amt, days);
  const share = V.pool.totalWeight + w > 0n ? Number((w * 10000n) / (V.pool.totalWeight + w)) / 100 : 0;
  const boost = 1 + Math.max(0, days - 7) / 358;
  $("lk-q").innerHTML = `<div><span>Reward weight</span><b>${boost.toFixed(2)}x</b></div><div><span>Your share of rewards</span><b>${amt ? share + "%" : "—"}</b></div><div><span>Unlocks</span><b>${new Date(Date.now() + days * 864e5).toLocaleDateString()}</b></div>`;
}
function redeemQuote() {
  const amt = units($("rd-amt").value || "0", M.decimals) || 0n;
  const out = V.floorSupply ? ((V.coin.floor + V.coin.floorLent) * amt) / V.floorSupply : 0n;
  $("rd-q").innerHTML = amt ? `<div><span>You get</span><b>${hype(out, 8)}</b></div>${out > V.coin.floor ? `<div><span></span><b>more than the floor holds free right now</b></div>` : ""}` : "";
}

async function paintMine() {
  if (!wallet.account) { $("lk-bal").textContent = "Connect a wallet to lock."; $("mine-list").innerHTML = `<p class="hint">Connect a wallet to see your positions.</p>`; return; }
  const bal = await hub.tokenBalance(T, wallet.account);
  $("lk-bal").textContent = `You hold ${fmtNum(scaled(bal, M.decimals))} $${M.symbol}.`;
  const all = (await hub.myLocks(wallet.account)).filter((p) => p.token.toLowerCase() === T.toLowerCase());
  const credit = await hub.lockCredit(wallet.account);
  const now = Date.now() / 1000;
  $("mine-list").innerHTML = (all.length ? all.map((p) => {
    const ended = now >= Number(p.end);
    return `<div class="border-t border-hairline py-4" data-id="${p.id}">
      <p class="flex items-baseline justify-between"><b class="font-serif text-2xl">#${p.id}</b><span class="font-mono text-xs text-fg-2">${fmtNum(scaled(p.amount, M.decimals))} $${esc(M.symbol)} · ${ended ? "ended" : `unlocks ${new Date(Number(p.end) * 1000).toLocaleDateString()}`}</span></p>
      <div class="quote" style="margin:8px 0">
        <div><span>Rewards waiting</span><b>${hype(p.earned, 6)}</b></div>
        <div><span>Owed to lenders · to the floor</span><b>${hype(p.owesLenders, 6)} · ${hype(p.owesFloor, 6)}</b></div>
        <div><span>Can borrow from the floor</span><b>${hype(p.canFloor, 6)}</b></div>
        ${p.listPrice ? `<div><span>Listed at</span><b>${hype(p.listPrice)}</b></div>` : ""}
        ${p.auction ? `<div><span>In liquidation auction</span><b>${hype(p.auction.price)} now</b></div>` : ""}
      </div>
      <div class="grid grid-cols-2 gap-2 sm:grid-cols-3">
        <button class="btn ghost" data-a="claim">Claim</button>
        <button class="btn ghost" data-a="borrow" ${p.canFloor === 0n ? "disabled" : ""}>Borrow max</button>
        <button class="btn ghost" data-a="repay" ${p.owesLenders + p.owesFloor === 0n ? "disabled" : ""}>Repay all</button>
        ${p.listPrice ? `<button class="btn ghost" data-a="unlist">Unlist</button>` : `<button class="btn ghost" data-a="list" ${p.auction ? "disabled" : ""}>List for sale</button>`}
        <button class="btn ghost" data-a="withdraw" ${ended ? "" : "disabled"}>Withdraw</button>
      </div></div>`;
  }).join("") : `<p class="hint">No positions in this token yet.</p>`) + (credit > 0n ? `<p class="hint" style="margin-top:12px">${hype(credit)} from a sale is waiting for you. <button class="btn ghost" id="credit-go">Collect</button></p>` : "");
  $("credit-go")?.addEventListener("click", (ev) => act(ev.target, () => hub.withdrawCredit(), "Collected"));
  for (const row of $("mine-list").querySelectorAll("[data-id]")) {
    const p = all.find((x) => String(x.id) === row.dataset.id);
    row.addEventListener("click", (ev) => {
      const a = ev.target.dataset?.a; if (!a) return;
      if (a === "claim") act(ev.target, () => hub.claim(p.id), "Rewards claimed");
      if (a === "borrow") act(ev.target, () => hub.borrow(p.id, (p.canFloor * 999n) / 1000n, 0n), "Borrowed");
      if (a === "repay") act(ev.target, () => hub.repay(p.id, p.owesLenders + p.owesFloor + (p.owesLenders / 100n) + 1n), "Repaid");
      if (a === "withdraw") act(ev.target, () => hub.withdraw(p.id), "Withdrawn");
      if (a === "unlist") act(ev.target, () => hub.unlist(p.id), "Listing removed");
      if (a === "list") {
        const v = prompt("Price in HYPE (it stays listed until it sells, you unlist it, or it moves):");
        const wei = v && units(v);
        if (wei) act(ev.target, () => hub.list(p.id, wei, wei, 0), "Listed");
      }
    });
  }
}

async function paintMarket() {
  const items = await hub.market(T).catch(() => []);
  $("mk-list").innerHTML = items.length ? items.map((p) => `<div class="border-t border-hairline py-3" data-id="${p.id}" style="display:grid;grid-template-columns:1fr auto;gap:12px;align-items:center">
      <span class="font-mono text-xs"><b class="font-serif text-xl">#${p.id}</b> · ${fmtNum(scaled(p.amount, M.decimals))} $${esc(M.symbol)} · ends ${new Date(Number(p.end) * 1000).toLocaleDateString()} · rewards ${hype(p.earned, 6)}${p.owesLenders + p.owesFloor ? ` · owes ${hype(p.owesLenders + p.owesFloor, 6)}` : ""}</span>
      <button class="btn ghost" data-a="${p.auction ? "auction" : "buy"}">${p.auction ? `Auction ${hype(p.auction.price)}` : `Buy ${hype(p.listPrice)}`}</button></div>`).join("")
    : `<p class="hint">Nothing for sale right now.</p>`;
  for (const row of $("mk-list").querySelectorAll("[data-id]")) {
    const p = items.find((x) => String(x.id) === row.dataset.id);
    row.addEventListener("click", (ev) => {
      if (ev.target.dataset?.a === "buy") act(ev.target, () => hub.buyPosition(p.id, p.listPrice), `Bought #${p.id}`);
      if (ev.target.dataset?.a === "auction") act(ev.target, () => hub.buyAuction(p.id, p.auction.price + p.auction.price / 100n), `Bought #${p.id}`);
    });
  }
}

async function paintAlliance() {
  const id = V.alliance;
  const props = await hub.proposals(T).catch(() => []);
  const steward = wallet.account && V.coin.steward.toLowerCase() === wallet.account.toLowerCase();
  const syms = async (members) => Promise.all(members.map((m) => hub.meta(m).then((x) => `$${x.symbol}`)));
  let html = "";
  if (id) {
    const a = await hub.alliance(id);
    const names = await syms(a.members);
    html += `<div class="quote" style="margin:0 0 12px"><div><span>Members</span><b>${names.map(esc).join(" · ")}</b></div><div><span>Shared treasury</span><b>${hype(a.treasury)}</b></div><div><span>Bought back so far</span><b>${hype(a.spent)} in ${a.runs} runs</b></div><div><span>Of what it buys</span><b>${a.burnBps / 100}% burned · ${100 - a.burnBps / 100}% held</b></div><div><span>Next run</span><b>${a.next ? (a.ready ? `${hype(a.next)} · ready now` : hype(a.next)) : "treasury empty"}</b></div></div>
      <button class="btn ghost wide" id="al-run" ${a.ready ? "" : "disabled"}>Run the alliance buyback</button>`;
  } else html += `<p class="hint">Not in an alliance.</p>`;
  const open = props.filter((p) => !p.active && !p.ended);
  for (const p of open) {
    const names = await syms(p.members);
    const mineToSign = steward && p.members.some((m, i) => m.toLowerCase() === T.toLowerCase() && !p.signed[i]);
    html += `<div class="border-t border-hairline py-3"><p class="font-mono text-xs">Proposed alliance #${p.id}: ${names.map((n, i) => `${esc(n)} ${p.signed[i] ? "✓" : "…"}`).join(" · ")} · ${p.burnBps / 100}% burned</p>${mineToSign ? `<button class="btn wide" data-sign="${p.id}" style="margin-top:8px">Sign for $${esc(M.symbol)}</button>` : ""}</div>`;
  }
  if (steward && !id) html += `<div class="border-t border-hairline pt-3"><label class="field"><span>Propose an alliance with (addresses of connected tokens, comma-separated)</span><input type="text" id="al-with" placeholder="0x…, 0x…" spellcheck="false"></label>
    <label class="mt-3 block"><span class="flex items-baseline justify-between font-mono text-xs"><span class="text-fg-2">Burn this much of what it buys (the rest is held)</span><output id="al-burn-o" class="text-sm">50%</output></span><input type="range" id="al-burn" class="mt-1 text-foreground" min="0" max="100" step="5" value="50"></label>
    <button class="btn ghost wide" id="al-prop" style="margin-top:12px">Propose</button></div>`;
  $("al-body").innerHTML = html;
  $("al-run")?.addEventListener("click", (ev) => act(ev.target, () => hub.runAlliance(id), "Alliance buyback ran"));
  for (const b of $("al-body").querySelectorAll("[data-sign]")) b.addEventListener("click", (ev) => act(ev.target, () => hub.sign(BigInt(b.dataset.sign), T), "Signed"));
  $("al-burn")?.addEventListener("input", () => ($("al-burn-o").textContent = `${$("al-burn").value}%`));
  $("al-prop")?.addEventListener("click", (ev) => {
    let others; try { others = $("al-with").value.split(",").map((s) => getAddress(s.trim())); } catch { toast("One of those isn't an address.", true); return; }
    act(ev.target, () => hub.propose([getAddress(T), ...others], Number($("al-burn").value) * 100), "Proposed: the other stewards can sign now");
  });
}

async function paintLend() {
  const l = await hub.lendPool(T, wallet.account);
  if (!l) return;
  $("lp-assets").textContent = hype(l.assets);
  $("lp-cash").textContent = hype(l.cash);
  $("lp-rate").textContent = `${(l.rate / 100).toFixed(1)}% a year`;
  $("lp-cap").textContent = hype(l.depthCap);
  $("lp-mine").textContent = wallet.account ? hype(l.mine, 6) : "—";
  $("lp-wd").disabled = !l.shares;
  $("lp-wd").onclick = (ev) => act(ev.target, () => hub.lendWithdraw(T, l.shares), "Withdrawn");
}

// Anyone can connect a token first and choose its pool (the Hub can't change that), so say when a deeper HYPE pool
// exists than the one the token was connected with: its prices, buybacks and depth come from that pool.
let _pools;
async function poolNote(c) {
  _pools ||= await hub.findPools(T);
  const v3 = _pools.filter((p) => p.kind === "v3"), best = v3[0];
  const cur = c.kind === 1 ? v3.find((p) => p.pool.toLowerCase() === c.pool.toLowerCase()) : null;
  const thin = best && cur && best.pool !== cur.pool && best.depth > cur.depth * 2n;
  $("ab-pool-note").textContent = !thin ? "" : `This token was connected with a pool holding ${hype(cur.depth)}, and a deeper one holds ${hype(best.depth)} (${best.label}). Anyone can connect a token first and choose its pool, and the Hub's prices, buybacks and depth come from that pool. ${c.steward === zeroAddress ? "This token has no steward, so it keeps this pool." : "Its steward can move it to the deeper pool a week after it was connected."}`;
}

async function paintSteward() {
  // a coin on its curve keeps it; on Hub v2 a Latch coin keeps its launch market, and moves go only to v3 pools
  const mine = wallet.account && V.coin.steward.toLowerCase() === wallet.account.toLowerCase() && V.coin.kind !== 3 && !(hub.H.v2 && (await hub.latchCoin(T)).latch);
  $("st-box").hidden = !mine;
  if (!mine) return;
  const pools = (await hub.findPools(T)).filter((p) => !hub.H.v2 || p.kind === "v3");
  $("st-pool").innerHTML = pools.map((p, i) => `<option value="${i}">${esc(p.label)}${p.depth != null ? ` · ${fmtNum(p.depth, 2)} HYPE deep` : ""}</option>`).join("");
  $("st-move").onclick = (ev) => act(ev.target, () => hub.movePool(T, pools[Number($("st-pool").value)]), "Moved to the deeper pool");
}

// deposit split sliders
const SPLIT = [["Lockers' rewards", 4000], ["Buybacks", 3000], ["Rising Floor", 2000], ["Alliance (else buybacks)", 1000]];
function sliders() {
  $("dp-sliders").innerHTML = SPLIT.map(([n, v], i) => `<label class="mt-3 block"><span class="flex items-baseline justify-between font-mono text-xs"><span class="text-fg-2">${n}</span><output id="dp-o${i}" class="text-sm">${v / 100}%</output></span><input type="range" id="dp-s${i}" class="mt-1 text-foreground" min="0" max="100" step="5" value="${v / 100}"></label>`).join("") + `<p class="hint" id="dp-sum"></p>`;
  const sum = () => SPLIT.reduce((s, _, i) => s + Number($(`dp-s${i}`).value), 0);
  const paint = () => { SPLIT.forEach((_, i) => ($(`dp-o${i}`).textContent = `${$(`dp-s${i}`).value}%`)); const s = sum(); $("dp-sum").textContent = s === 100 ? "" : `Adds up to ${s}%: it has to be 100%.`; $("dp-go").disabled = s !== 100; };
  SPLIT.forEach((_, i) => $(`dp-s${i}`).addEventListener("input", paint));
  paint();
}

async function token() {
  try { T = getAddress(param); } catch { notice("That isn't a token address."); await halt(); }
  ON = await hub.hubsOf(T);
  const on = await hub.hubOf(T, preferHub);
  if (!on) {
    notice(`That token isn't connected yet. <a href="connect.html">Connect it here</a>.`);
    await halt();
  }
  hub.useHub(on);
  $("body").hidden = false;
  sliders();
  $("lk-amt").addEventListener("input", lockQuote);
  $("lk-days").addEventListener("input", lockQuote);
  $("rd-amt").addEventListener("input", redeemQuote);
  $("lk-go").addEventListener("click", async (ev) => {
    const amt = units($("lk-amt").value, M.decimals);
    if (!amt) return toast("Enter an amount to lock.", true);
    const step = steps($("lk-steps"), ["approve", "lock"]);
    await act(ev.target, () => hub.lock(T, amt, Number($("lk-days").value), step), "Locked: your position is below");
    $("lk-steps").innerHTML = "";
  });
  $("rd-go").addEventListener("click", (ev) => {
    const amt = units($("rd-amt").value, M.decimals);
    if (!amt) return toast("Enter how many coins to redeem.", true);
    act(ev.target, () => hub.redeem(T, amt), "Redeemed");
  });
  $("dp-go").addEventListener("click", (ev) => {
    const v = units($("dp-amt").value);
    if (!v) return toast("Enter how much HYPE to send.", true);
    act(ev.target, () => hub.deposit(T, SPLIT.map((_, i) => Number($(`dp-s${i}`).value) * 100), v), "Sent to the vault");
  });
  $("bb-go").addEventListener("click", (ev) => act(ev.target, () => hub.runBuyback(T), "Buyback ran"));
  // Lending is closed on this site: the Hub judges lender loans with hourly snapshots of the pool's price, and a
  // snapshot can be pushed 10% an hour by a swap in the same transaction, so a few hours of that can liquidate a
  // healthy loan. Floor loans can't be liquidated and stay open. Withdrawing stays open. (Red-flag review, 2026-12-08.)
  $("lp-dep").disabled = true;
  $("lp-amt").disabled = true;
  wallet.on(() => refresh().catch(() => {}));
  await refresh();
  setInterval(() => refresh().catch(() => {}), 30_000);
}

if (param) await token();
else await index();
