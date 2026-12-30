// The Raise page (PLAN-RAISE.md): the approved raises, each read from LatchRaise on chain, with the actions its state
// allows: put in USDC, close, claim, refund, trade the token's pool, redeem against the floor, and the project's share.
// Page rules from reviews 22, 28 and 28b: exact approvals only, a fresh quote less a small slippage as the minimum out,
// a short deadline, a minimum trade of $0.01, a warning when a trade moves the price by more than 3%, raises matched by
// number and project address (never by name), and every name and symbol escaped.
import { BaseError, ContractFunctionRevertedError, parseUnits, formatUnits, getAddress, decodeEventLog } from "viem";
import { chrome, esc, toast } from "../ui.js";
import { pub, wallet, send, explain, short } from "../chain.js";
import { RAISE, TEST, explorer } from "../config.js";
import { LISTED } from "../raise-list.js";
import { RAISE_ABI, TOKEN_ABI, RAISE_REFUSALS } from "../raise-abi.js";

await chrome("raise");
const $ = (id) => document.getElementById(id);

const SLIP_BPS = 100n; // the minimum out is the fresh quote less 1%
const DEADLINE_S = 600; // trades expire after 10 minutes
const MIN_TRADE = 10_000n; // $0.01 in USDC base units (review 28b R-6)
const WARN_IMPACT = 0.03; // warn when a trade moves the price by more than 3% (R-2)
const GRACE = 30 * 86400;
const OPEN = 1, CLOSED = 2, FAILED = 3;

const usd = (x) => `$${Number(formatUnits(x, 6)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const tok = (x) => Number(formatUnits(x, 18)).toLocaleString("en-US", { maximumFractionDigits: 2 });
// dollars per token from USDC and token amounts (base units), worked out here: the contract's own price views round
// to whole USDC base units per token, which hides the floor's small rises
const per = (usdc, tokens) => `$${tokens > 0n ? ((Number(usdc) / 1e6) / (Number(tokens) / 1e18)).toFixed(7) : "0"}`;
const when = (s) => new Date(Number(s) * 1000).toLocaleString("en-GB", { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
// the chain's clock, which the contract goes by: the latest block's time less this computer's, read once at load
let skew = 0;
const now = () => Math.floor(Date.now() / 1000) + skew;
const link = (a) => `<a href="${explorer("address", a)}" target="_blank" rel="noopener" class="mono">${short(a)}</a>`;
const amountOf = (s, d) => { const v = String(s || "").replace(/[,\s]/g, ""); if (!/^\d+(\.\d+)?$/.test(v)) return null; try { return parseUnits(v, d); } catch { return null; } };

function why(e) {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    const n = r?.data?.errorName;
    if (n && RAISE_REFUSALS[n]) return `Refused: ${RAISE_REFUSALS[n]}.`;
  }
  return explain(e);
}

const R = (functionName, args = []) => pub.readContract({ address: RAISE.raise, abi: RAISE_ABI, functionName, args });
const T = (address, functionName, args = []) => pub.readContract({ address, abi: TOKEN_ABI, functionName, args });

/** Approves exactly `amount` (never unlimited, R-5) when the allowance is short, then runs `act`. */
async function withApproval(token, amount, act, say) {
  const have = await T(token, "allowance", [wallet.account, RAISE.raise]);
  if (have < amount) { say("Approve the exact amount in your wallet…"); await send(token, TOKEN_ABI, "approve", [RAISE.raise, amount]); }
  say("Confirm in your wallet…");
  return act();
}

// ── the listing ─────────────────────────────────────────────────────────────
function listed() {
  if (TEST && RAISE.list) return RAISE.list.split(",").map((p) => { const [id, project] = p.split(":"); return { id: Number(id), project }; });
  return LISTED;
}

let drawing = 0;
async function listRaises() {
  const mine = ++drawing;
  const box = $("rs-list");
  const entries = listed().filter((x) => Number.isInteger(x.id) && x.id > 0 && /^0x[0-9a-fA-F]{40}$/.test(x.project || ""));
  if (!entries.length) { box.innerHTML = `<p class="hint">No raises are listed yet.</p>`; return; }
  box.innerHTML = entries.map((x) => `<article class="rs-raise" id="r-${x.id}" style="border-top:1px solid var(--fg);padding:18px 0"><p class="hint">Reading raise ${x.id}…</p></article>`).join("");
  for (const x of entries) { if (mine !== drawing) return; await drawRaise(x).catch((e) => { const el = $(`r-${x.id}`); if (el) el.innerHTML = `<p class="hint">Couldn't read raise ${x.id}: ${esc(why(e))}</p>`; }); }
}

async function readRaise(id) {
  const a = await R("raises", [BigInt(id)]);
  const [name, symbol, project, token, start, end, closedAt, state, softCap, hardCap, walletCap, raised, projectTotal, projectPaid] = a;
  return { id, name, symbol, project, token, start: Number(start), end: Number(end), closedAt: Number(closedAt), state: Number(state), softCap, hardCap, walletCap, raised, projectTotal, projectPaid };
}

async function drawRaise(entry) {
  const el = $(`r-${entry.id}`);
  const r = await readRaise(entry.id);
  // a listing names a raise by number and project address; anything else doesn't show (review 28 R-1)
  if (r.state === 0 || r.project.toLowerCase() !== entry.project.toLowerCase()) { el.remove(); return; }
  const me = wallet.account;
  const mine = me ? await R("contributed", [BigInt(r.id), me]) : 0n;
  const pct = r.hardCap > 0n ? Number((r.raised * 10000n) / r.hardCap) / 100 : 0;
  const extra = [
    /^https:\/\//.test(entry.site || "") ? `<a href="${esc(entry.site)}" target="_blank" rel="noopener nofollow">Site ↗</a>` : "",
    /^[A-Za-z0-9_]{1,15}$/.test(entry.x || "") ? `<a href="https://x.com/${entry.x}" target="_blank" rel="noopener nofollow">@${entry.x}</a>` : "",
  ].filter(Boolean).join(" · ");

  let status, body = "";
  const t = now();
  if (r.state === OPEN && t < r.start) status = `Opens ${when(r.start)}`;
  else if (r.state === OPEN && t < r.end) status = `Open · ends ${when(r.end)}`;
  else if (r.state === OPEN && r.raised >= r.softCap && t <= r.end + GRACE) status = "Sale ended · ready to close";
  else if (r.state === OPEN || r.state === FAILED) status = "Ended below its minimum · refunds open";
  else status = `Closed ${when(r.closedAt)}`;

  const head = `<h3 style="margin:0;font:400 30px/1.1 var(--f-serif)">${esc(r.name)} <span class="mono" style="font-size:15px">$${esc(r.symbol)}</span></h3>
    <p class="k" style="margin:6px 0 10px">Raise ${r.id} · ${esc(status)}</p>
    ${entry.about ? `<p style="max-width:44em">${esc(entry.about)}</p>` : ""}${extra ? `<p class="hint">${extra}</p>` : ""}
    <div class="stats"><div><small>Raised</small><b>${usd(r.raised)}</b></div><div><small>Minimum</small><b>${usd(r.softCap)}</b></div><div><small>Maximum</small><b>${usd(r.hardCap)}</b></div><div><small>Per wallet</small><b>${r.walletCap ? usd(r.walletCap) : "No limit"}</b></div></div>
    <p class="hint" style="margin-top:8px">Project ${link(r.project)} · ${pct.toFixed(1)}% of the maximum${r.token !== "0x0000000000000000000000000000000000000000" ? ` · token ${link(r.token)}` : ""}</p>`;

  // ── the sale ──
  if (r.state === OPEN && t >= r.start && t < r.end) {
    const left = r.walletCap > 0n ? (r.walletCap > mine ? r.walletCap - mine : 0n) : null;
    body = `<p class="hint">${me ? `You've put in ${usd(mine)}${left !== null ? `; up to ${usd(left)} more from this wallet` : ""}.` : "Connect a wallet to take part."} You get 1,000 tokens for each USDC when the raise closes.</p>
      <form data-act="contribute"><label class="amount"><span class="sr">USDC to put in</span><input type="text" inputmode="decimal" placeholder="0.00" autocomplete="off"><span>USDC</span></label>
      <div class="verdict" hidden></div><button class="btn wide" type="submit">Put in USDC</button></form>`;
  } else if (r.state === OPEN && t >= r.end && r.raised >= r.softCap && t <= r.end + GRACE) {
    body = `<p class="notice">Whoever closes the raise can trade its new pool first, in the same transaction. If you put in, close it yourself or claim right after it closes.</p>
      <div class="verdict" hidden></div><button class="btn wide" type="button" data-act="close">Close the raise</button>`;
  } else if ((r.state === OPEN && t >= r.end) || r.state === FAILED) {
    body = mine > 0n ? `<div class="verdict" hidden></div><button class="btn wide" type="button" data-act="refund">Take back ${usd(mine)}</button>` : `<p class="hint">${me ? "This wallet has nothing to take back." : "Connect a wallet to take back what you put in."}</p>`;
  } else if (r.state === CLOSED) {
    body = (mine > 0n ? `<p class="notice">You have ${tok(mine * 10n ** 15n)} tokens to claim.</p><div class="verdict" hidden></div><button class="btn wide" type="button" data-act="claim">Claim your tokens</button>` : "")
      + await closedPanel(r);
  }
  if (me && r.state === CLOSED) body += await projectPanel(r);
  if (mine !== undefined && wallet.account !== me) return; // the wallet changed while reading
  el.innerHTML = head + `<div class="rs-act" style="margin-top:16px;max-width:36rem">${body}</div>`;
  wire(el, r);
}

// ── after the close: the floor, the pool, trading and redeeming ─────────────
async function closedPanel(r) {
  const [floor, pool, supply] = await Promise.all([R("floorOf", [r.token]), R("poolOf", [r.token]), T(r.token, "totalSupply")]);
  const me = wallet.account;
  const [ub, tb] = me ? await Promise.all([T(RAISE.usdc, "balanceOf", [me]), T(r.token, "balanceOf", [me])]) : [0n, 0n];
  return `<div class="stats" style="margin-top:16px"><div><small>Floor</small><b>${usd(floor)}</b></div><div><small>Floor per token</small><b>${per(floor, supply)}</b></div><div><small>Pool price</small><b>${per(pool[0], pool[1])}</b></div><div><small>Supply</small><b>${tok(supply)}</b></div></div>
    <p class="hint">The pool holds ${usd(pool[0])} and ${tok(pool[1])} tokens. Its price is a spot price that one trade moves. Only this pool feeds the floor: pools others open for the token elsewhere don't.</p>
    <div class="tabs2" role="tablist" style="margin-top:14px"><button type="button" role="tab" aria-selected="true" data-side="buy">Buy</button><button type="button" role="tab" aria-selected="false" data-side="sell">Sell</button><button type="button" role="tab" aria-selected="false" data-side="redeem">Redeem</button></div>
    <form data-act="trade" data-side="buy" style="margin-top:12px"><label class="amount"><span class="sr">Amount</span><input type="text" inputmode="decimal" placeholder="0.00" autocomplete="off"><span data-unit>USDC</span></label>
    <div class="quote" data-quote></div><div class="verdict" hidden></div><button class="btn wide" type="submit">Buy</button>
    <p class="hint" data-bal>${me ? `This wallet: ${usd(ub)} USDC · ${tok(tb)} $${esc(r.symbol)}` : "Connect a wallet to trade."}</p></form>`;
}

async function projectPanel(r) {
  const me = wallet.account.toLowerCase();
  const pending = await R("pendingProject", [BigInt(r.id)]);
  let out = "";
  if (me === r.project.toLowerCase()) {
    const rel = await R("released", [BigInt(r.id)]);
    const due = rel - r.projectPaid;
    out += `<h3 style="margin-top:22px">The project's share</h3><p class="hint">${usd(r.projectPaid)} paid of ${usd(r.projectTotal)}; ${usd(due)} released and ready. The rest is released evenly until ${when(r.closedAt + 90 * 86400)}.</p>
      <div class="verdict" hidden></div><button class="btn ghost wide" type="button" data-act="claimProject"${due > 0n ? "" : " disabled"}>Take ${usd(due)}</button>
      <form data-act="move" style="margin-top:12px"><label class="field"><span>Move the project's share to (the new address then accepts)</span><input type="text" placeholder="0x…" autocomplete="off"></label>
      ${pending !== "0x0000000000000000000000000000000000000000" ? `<p class="hint">Waiting for ${link(pending)} to accept.</p>` : ""}<button class="btn ghost wide" type="submit" style="margin-top:8px">Start the move</button></form>`;
  }
  if (me === pending.toLowerCase()) out += `<h3 style="margin-top:22px">Take over the project's share</h3><div class="verdict" hidden></div><button class="btn wide" type="button" data-act="accept">Accept raise ${r.id}'s project share</button>`;
  return out;
}

function wire(el, r) {
  const verdict = (node, msg, ok) => { const v = node.querySelector(".verdict") || el.querySelector(".verdict"); if (!v) return; v.hidden = !msg; v.className = `verdict${ok === true ? " ok" : ok === false ? " no" : ""}`; v.textContent = msg || ""; };
  const run = async (node, btn, fn, done) => {
    try { btn.disabled = true; await fn((m) => verdict(node, m)); verdict(node, done, true); toast(done); setTimeout(() => drawRaise(listed().find((x) => x.id === r.id)), 1200); }
    catch (e) { verdict(node, why(e), false); }
    finally { btn.disabled = false; }
  };
  const ensure = async () => { if (!wallet.account) await wallet.connect(); };

  el.querySelector('form[data-act="contribute"]')?.addEventListener("submit", (ev) => {
    ev.preventDefault(); const f = ev.currentTarget, btn = f.querySelector("button");
    const amt = amountOf(f.querySelector("input").value, 6);
    if (!amt || amt === 0n) return verdict(f, "Type an amount of USDC.", false);
    run(f, btn, async (say) => {
      await ensure();
      // the raise takes only what fits under its maximum and the wallet limit: check first, so the approval is exact
      const cur = await readRaise(r.id), had = await R("contributed", [BigInt(r.id), wallet.account]);
      let room = cur.hardCap - cur.raised;
      if (cur.walletCap > 0n) { const left = cur.walletCap > had ? cur.walletCap - had : 0n; if (left < room) room = left; }
      if (room === 0n) throw new Error("This raise can't take more from this wallet.");
      if (amt > room) throw new Error(`This raise can take at most ${usd(room)} more from this wallet. Put in that or less.`);
      await withApproval(RAISE.usdc, amt, () => send(RAISE.raise, RAISE_ABI, "contribute", [BigInt(r.id), amt]), say);
    }, "Done: you're in the raise.");
  });
  for (const [act, fn, done] of [["close", "close", "Closed. Buyers can claim now."], ["refund", "refund", "Refunded."], ["claim", "claim", "Claimed: the tokens are in your wallet."], ["claimProject", "claimProject", "Paid to the project's address."], ["accept", "acceptProject", "The project's share is yours now."]]) {
    const b = el.querySelector(`button[data-act="${act}"]`);
    b?.addEventListener("click", () => run(b.parentElement, b, async (say) => { await ensure(); say("Confirm in your wallet…"); await send(RAISE.raise, RAISE_ABI, fn, [BigInt(r.id)]); }, done));
  }
  el.querySelector('form[data-act="move"]')?.addEventListener("submit", (ev) => {
    ev.preventDefault(); const f = ev.currentTarget, btn = f.querySelector("button");
    let to; try { to = getAddress(f.querySelector("input").value.trim()); } catch { return verdict(f, "That isn't an address.", false); }
    run(f, btn, async (say) => { say("Confirm in your wallet…"); await send(RAISE.raise, RAISE_ABI, "moveProject", [BigInt(r.id), to]); }, "Started. The new address has to accept on this page.");
  });

  // trading and redeeming
  const form = el.querySelector('form[data-act="trade"]');
  if (!form) return;
  const input = form.querySelector("input"), q = form.querySelector("[data-quote]"), unit = form.querySelector("[data-unit]"), go = form.querySelector('button[type="submit"]');
  let plan = null, seq = 0;
  for (const tab of el.querySelectorAll(".tabs2 button")) tab.addEventListener("click", () => {
    for (const x of el.querySelectorAll(".tabs2 button")) x.setAttribute("aria-selected", String(x === tab));
    form.dataset.side = tab.dataset.side; unit.textContent = tab.dataset.side === "buy" ? "USDC" : `$${r.symbol}`;
    go.textContent = { buy: "Buy", sell: "Sell", redeem: "Redeem for USDC" }[tab.dataset.side];
    input.value = ""; q.textContent = ""; plan = null; verdict(form, "");
  });
  const quote = async () => {
    const my = ++seq, side = form.dataset.side; plan = null; verdict(form, "");
    const amt = amountOf(input.value, side === "buy" ? 6 : 18);
    if (!amt) { q.textContent = ""; return; }
    try {
      const pool = await R("poolOf", [r.token]);
      const spot = Number(pool[0]) / Number(pool[1]); // USDC base units per token base unit
      if (side === "buy") {
        if (amt < MIN_TRADE) { q.textContent = "The smallest trade is $0.01."; return; }
        const [out, fee] = await R("buyQuote", [r.token, amt]);
        const impact = Number(amt - fee) / Number(out) / spot - 1;
        plan = { side, amt, min: (out * (10000n - SLIP_BPS)) / 10000n, impact };
        q.innerHTML = `You get about ${tok(out)} $${esc(r.symbol)}<br>Fee to the floor: ${usd(fee)} · at least ${tok(plan.min)} or nothing trades`;
      } else if (side === "sell") {
        const [out, fee] = await R("sellQuote", [r.token, amt]);
        if (out < MIN_TRADE) { q.textContent = "The smallest trade is $0.01."; return; }
        const impact = 1 - Number(out) / Number(amt - fee) / spot;
        plan = { side, amt, min: (out * (10000n - SLIP_BPS)) / 10000n, impact };
        q.innerHTML = `You get about ${usd(out)}<br>Burned as the fee: ${tok(fee)} $${esc(r.symbol)} · at least ${usd(plan.min)} or nothing trades`;
      } else {
        const out = await R("redeemQuote", [r.token, amt]);
        if (out === 0n) { q.textContent = "That's too few tokens to redeem."; return; }
        plan = { side, amt, min: out, impact: 0 };
        q.innerHTML = `You get ${usd(out)} from the floor, after the 3% that stays in it. The tokens are burned.`;
      }
      if (my !== seq) return;
      if (plan.impact > WARN_IMPACT) verdict(form, `On average you'd ${side === "buy" ? "pay" : "get"} about ${(plan.impact * 100).toFixed(1)}% ${side === "buy" ? "more" : "less"} than the pool's price now. The pool is a quarter of the raise, so it can be thin.`, false);
    } catch (e) { if (my === seq) q.textContent = why(e); }
  };
  let tq; input.addEventListener("input", () => { clearTimeout(tq); tq = setTimeout(quote, 250); });
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    if (!plan) return verdict(form, "Type an amount first.", false);
    const p = plan;
    run(form, go, async (say) => {
      await ensure();
      const deadline = BigInt(now() + DEADLINE_S);
      if (p.side === "buy") await withApproval(RAISE.usdc, p.amt, () => send(RAISE.raise, RAISE_ABI, "buy", [r.token, p.amt, p.min, wallet.account, deadline]), say);
      else if (p.side === "sell") await withApproval(r.token, p.amt, () => send(RAISE.raise, RAISE_ABI, "sell", [r.token, p.amt, p.min, wallet.account, deadline]), say);
      else await withApproval(r.token, p.amt, () => send(RAISE.raise, RAISE_ABI, "redeem", [r.token, p.amt, p.min]), say);
    }, { buy: "Bought.", sell: "Sold.", redeem: "Redeemed: the USDC is in your wallet." }[p.side]);
  });
}

// ── opening a raise ─────────────────────────────────────────────────────────
function newRaiseForm() {
  const f = $("rs-new"), v = $("n-v"), btn = $("n-go");
  const say = (m, ok) => { v.hidden = !m; v.className = `verdict${ok === true ? " ok" : ok === false ? " no" : ""}`; v.textContent = m || ""; };
  f.addEventListener("submit", async (ev) => {
    ev.preventDefault(); say("");
    const name = $("n-name").value.trim(), symbol = $("n-sym").value.trim();
    const enc = new TextEncoder();
    if (!name || enc.encode(name).length > 32) return say("The name needs 1 to 32 bytes.", false);
    if (!symbol || enc.encode(symbol).length > 12) return say("The symbol needs 1 to 12 bytes.", false);
    const min = amountOf($("n-min").value, 6), max = amountOf($("n-max").value, 6);
    const capS = $("n-cap").value.trim(), cap = capS ? amountOf(capS, 6) : 0n;
    if (!min || min < 1_000_000_000n) return say("The minimum has to be at least 1,000 USDC.", false);
    if (!max || max < min || max > 1_000_000_000_000_000n) return say("The maximum has to be at least the minimum and at most 1,000,000,000 USDC.", false);
    if (cap === null) return say("The per-wallet limit isn't a number.", false);
    const hours = Number($("n-hours").value);
    if (!Number.isInteger(hours) || hours < 1 || hours > 336) return say("The sale lasts 1 to 336 hours.", false);
    let start = 0n;
    if ($("n-start").value) {
      const s = Math.floor(new Date($("n-start").value).getTime() / 1000);
      if (!(s > now() + 60) || s > now() + 30 * 86400) return say("The start has to be in the future and at most 30 days ahead. Leave it empty to open now.", false);
      start = BigInt(s);
    }
    let project; try { project = getAddress($("n-proj").value.trim()); } catch { return say("The project address isn't an address.", false); }
    try {
      btn.disabled = true;
      if (!wallet.account) await wallet.connect();
      say("Confirm in your wallet…");
      const rc = await send(RAISE.raise, RAISE_ABI, "create", [name, symbol, min, max, cap, start, BigInt(hours * 3600), project]);
      let id = null;
      for (const l of rc.logs) { try { const d = decodeEventLog({ abi: RAISE_ABI, data: l.data, topics: l.topics }); if (d.eventName === "Created") id = d.args.id; } catch {} }
      say(`Raise ${id ?? "?"} is open on chain. To have it listed here, DM @latchedpad with its number (${id ?? "?"}) and the project address ${project}.`, true);
    } catch (e) { say(why(e), false); }
    finally { btn.disabled = false; }
  });
}

// ── start (last, so every declaration above is in place) ─────────────────────
// Off until LatchRaise is deployed.
if (!RAISE) {
  $("rs-status").textContent = "Latch Raise · not live yet";
  $("rs-off").hidden = false;
} else {
  $("rs-status").textContent = TEST ? "Latch Raise · Elysium fork" : "Latch Raise · Elysium";
  try { skew = Number((await pub.getBlock()).timestamp) - Math.floor(Date.now() / 1000); } catch {}
  $("rs-list-w").hidden = false;
  $("rs-new-w").hidden = false;
  listRaises();
  wallet.on(() => listRaises());
  newRaiseForm();
}
