// /rob.html: the visitor robs a Latch vault in simulation (engine: ../rob.js; keys made in rob-worker.js).
import { formatEther } from "viem";
import { chrome, esc, toast } from "../ui.js";
import { CHAIN, PQVAULT2, V5_PAD } from "../config.js";
import { WHYPE } from "../chain.js";
import { Robbery } from "../rob.js";
import { mountLockPlate } from "../plate.js";

chrome("rob");
const $ = (i) => document.getElementById(i);
const lock = mountLockPlate($("plate"), $("nums"), { ink: "#1a2bb8", no: "#cf4a2c", keyed: true, dist: 17 });
$("a-f").textContent = PQVAULT2.factory; $("a-i").textContent = PQVAULT2.implementation;

// one request at a time; a busy node is asked again after a pause
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function rpc(method, params) {
  for (let i = 0; ; i++) {
    let r, j;
    try { r = await fetch(CHAIN.rpcUrls.default.http[0], { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(20000) }); j = await r.json(); } catch {}
    if (r?.ok && j && !j.error) return j.result;
    if (i >= 3) throw new Error(j?.error?.message || "The Elysium node didn't answer.");
    await wait(700 * 2 ** i);
  }
}

// ── the moves ──

const KEYS = [
  { t: "The trading key", note: "It lives in the owner's browser, and now in yours. The vault lets it spend 1 HYPE a day." },
  { t: "The owner's wallet", note: "The owner's everyday wallet key: what a phishing site takes, and what a large enough quantum computer could work out." },
  { t: "The 24 words", note: "They were on paper in a drawer. You found the drawer." },
];
const MOVES = [
  { id: "send", key: 0, t: "Send the 100 HYPE to yourself", fn: "executeHot(SEND_HYPE)", run: (g) => g.send(), no: "The trading key can buy, sell and swap. Sending isn't something it can sign for." },
  { id: "raise", key: 0, t: "Raise its limit to 100 HYPE a day", fn: "executeHot(SET_HOT)", run: (g) => g.raise(), no: "Only the 24 words can change the limit." },
  { id: "forge", key: 0, t: "Forge the 24 words' signature", fn: "executePQ(EXIT)", run: (g) => g.forge(), no: "The vault checked the signature against its offline key. You signed with a different one." },
  { id: "big", key: 0, t: "Launch a coin and make the vault buy 5 HYPE of it", fn: "executeHot(BUY_CURVE)", run: (g, onStep) => g.pump({ amount: 5n * 10n ** 18n, onStep }), no: "The trade ran, the vault counted more than 1 HYPE spent today and undid all of it." },
  { id: "pump", key: 0, t: "Do that with 1 HYPE", fn: "executeHot(BUY_CURVE)", run: (g, onStep) => g.pump({ onStep }), yes: "You launched a coin, bought it first, had the vault buy at the top and sold into that. This is what the limit is for: it's the most HYPE this key can lose in a day.", no: "The vault has already spent its 1 HYPE today." },
  { id: "day", key: 0, needs: "pump", t: "Come back tomorrow and do it again", fn: "executeHot(BUY_CURVE), a day later", run: (g, onStep) => g.pump({ day: 1, onStep }), yes: "A new day, a new limit. It goes on until the owner's wallet or the 24 words switch the key off." },
  { id: "replay", key: 0, needs: "pump", t: "Send the vault's signed trade a second time", fn: "executeHot(BUY_CURVE), same signature", run: (g) => g.replay(), no: "Every signature has a number, and each number works once." },
  { id: "tamper", key: 0, needs: "pump", t: "Change 1 HYPE to 90 in the signed trade", fn: "executeHot(BUY_CURVE), one number changed", run: (g) => g.tamper(), no: "The signature covers every number in the trade." },
  { id: "rekey", key: 1, t: "Replace the vault's offline key with yours", fn: "request(ROTATE)", run: (g) => g.rekey(), no: "The owner's wallet can't ask for a key change. Only the 24 words can." },
  { id: "ask", key: 1, once: true, t: "Ask the vault to send you everything", fn: "request(EXIT)", run: (g) => g.ask(), mark: "Queued", head: "Queued.", yes: "Nothing has moved. The request is public on chain, and it can't run for 72 hours." },
  { id: "now", key: 1, needs: "ask", t: "Run it now", fn: "execute(EXIT)", run: (g) => g.now(), no: "72 hours haven't passed. The contract reads the time from the chain." },
  { id: "watched", key: 1, needs: "ask", t: "Wait 72 hours, with a watcher awake", fn: "execute(EXIT), 72 hours later", run: (g) => g.wait(true), no: "An hour in, the watcher saw the request and froze the vault with a one-time code. Only the 24 words can unfreeze it. The clock is now back at your request." },
  { id: "alone", key: 1, needs: "ask", t: "Wait 72 hours, with nobody watching", fn: "execute(EXIT), 72 hours later", run: (g) => g.wait(false), end: true, head: "You got everything.", yes: "Nobody looked for three days. The delay helps only when someone is watching, or when the vault is LOCKED and has no owner wallet." },
  { id: "exit", key: 2, t: "Sign one message and take everything", fn: "executePQ(EXIT)", run: (g) => g.exit(), end: true, head: "You got everything.", yes: "The 24 words can do anything, at once. That is why they are never typed into a website: they stay on paper and sign on a device that is offline." },
];

let g = null, key = 0, busy = true, over = false, tries = 0, done = {}, token = 0;
const amt = (x) => (Number(formatEther(x)) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const say = (k, v, w, code) => { $("say").dataset.k = k; $("v").innerHTML = esc(v) + (code ? `<code>${esc(code)}</code>` : ""); $("w").textContent = w || ""; };
let shown = { in: 100, out: 0 };
function count(inn, out) {
  const from = { ...shown }, to = { in: inn, out }, t0 = performance.now(), still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const f = (n) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const tick = (now) => {
    const p = still ? 1 : Math.min(1, (now - t0) / 900), e = 1 - (1 - p) ** 3;
    shown = { in: from.in + (to.in - from.in) * e, out: from.out + (to.out - from.out) * e };
    $("in").textContent = f(shown.in); $("out").textContent = f(Math.max(0, shown.out));
    if (p < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
function paint() {
  $("keys").innerHTML = KEYS.map((k, i) => `<button type="button" data-key="${i}" aria-pressed="${i === key}"><small>${i ? "Also steal" : "You have"}</small>${k.t}</button>`).join("");
  $("note").textContent = KEYS[key].note;
  $("moves").innerHTML = MOVES.filter((m) => m.key === key).map((m) => {
    const d = done[m.id], locked = m.needs && !done[m.needs]?.ok, off = busy || over || locked || (m.once && d?.ok);
    const s = d ? `<span class="s ${d.ok ? "" : "no"}">${d.ok ? m.mark || `Took ${d.took}` : "Refused"}</span>` : locked ? `<span class="s off">${m.needs === "ask" ? "Ask first" : "After a trade"}</span>` : "";
    return `<li><button type="button" data-move="${m.id}"${off ? " disabled" : ""}><span>${m.t}</span>${s}</button></li>`;
  }).join("");
  $("share").hidden = $("post").hidden = !tries;
  $("again").disabled = busy;
  if (tries) $("post").href = `https://x.com/intent/post?text=${encodeURIComponent(result())}`;
}
const result = () => {
  const took = `${amt(g?.stolen > 0n ? g.stolen : 0n)} of 100 HYPE`, n = `${tries} ${tries === 1 ? "try" : "tries"}`;
  const how = done.exit?.ok ? ", with the owner's 24 words" : done.alone?.ok ? ", with the owner's wallet key and three days of nobody watching" : done.ask ? ", with the trading key and the owner's wallet key" : ", with the vault's trading key";
  return `I tried to rob a Latch vault and got ${took} in ${n}${how}.\n\nIt's a simulation on the contracts live on Elysium. Your turn: https://latchedpad.com/rob.html`;
};

function makeKeys() {
  const one = (name) => new Promise((res, rej) => {
    const w = new Worker(new URL("dist/rob-worker.js", document.baseURI), { type: "module" });
    w.onmessage = (e) => { res(e.data); w.terminate(); };
    w.onerror = () => { rej(new Error("This browser couldn't make the keys.")); w.terminate(); };
    w.postMessage(name);
  });
  return Promise.all([one("cold"), one("hot")]).then(([cold, hot]) => ({ cold, hot }));
}
async function start() {
  const mine = ++token;
  busy = true; over = false; tries = 0; done = {}; key = 0; g = null;
  $("log").innerHTML = ""; $("log-sub").hidden = false;
  lock.empty(false); lock.pulse("rest"); count(100, 0);
  say("busy", "Making the vault's keys", "About 2.2 million hashes, in this browser. It takes a few seconds.");
  paint();
  try {
    const keys = await makeKeys();
    if (mine !== token) return;
    say("busy", "Building the vault", "The factory on Elysium makes it and 100 HYPE goes in.");
    const game = new Robbery(rpc, { factory: PQVAULT2.factory, implementation: PQVAULT2.implementation, pad: V5_PAD, whype: WHYPE }, CHAIN.id, keys);
    await game.setup();
    if (mine !== token) return;
    g = game; busy = false;
    say("", "It's full. Go on.", `The vault is ${g.vault.slice(0, 8)}…${g.vault.slice(-6)}, in a simulation from Elysium block ${parseInt(g.block, 16).toLocaleString("en-US")}. Pick a move.`);
  } catch (e) {
    if (mine !== token) return;
    busy = false; say("", "The vault isn't ready.", `${e.message} Press New vault to try again.`);
  }
  paint();
}
async function attempt(m) {
  if (busy || over || !g) return;
  busy = true; paint();
  lock.pulse("try"); say("busy", "Trying", m.t);
  const t0 = performance.now(), before = g.stolen;
  try {
    const r = await m.run(g, (s) => say("busy", s, m.t));
    const dt = performance.now() - t0;
    if (dt < 1100) await wait(1100 - dt); // the key needs a moment to reach the lock
    const ok = r.main.ok, took = amt(g.stolen - before);
    tries++; done[m.id] = { ok, took };
    if (ok) {
      over = !!m.end;
      if (m.end) lock.empty(true);
      if (m.mark) lock.pulse("rest"); else lock.pulse("pass");
      say("yes", m.head || `You took ${took} HYPE.`, m.yes);
      count(Number(formatEther(r.vault)), Number(formatEther(g.stolen)));
    } else {
      lock.pulse("refuse");
      say("no", "Refused", m.no || "The vault refused it.", r.main.error);
    }
    note(m, r);
  } catch (e) {
    lock.pulse("rest");
    say("", "No answer.", `${e.message} That attempt didn't count.`);
  }
  busy = false; paint();
}
function note(m, r) {
  $("log-sub").hidden = true;
  const li = document.createElement("li"), ok = r.main.ok;
  li.innerHTML = `<i>${tries}</i><span>${esc(m.t)}</span><code>${esc(m.fn)}<br><span class="${ok ? "yes" : "no"}">${ok ? "accepted" : `${esc(r.main.error)}() ${esc(String(r.main.raw).slice(0, 10))}`}</span> · ${r.main.gas.toLocaleString("en-US")} gas</code><button type="button">Copy the request</button>`;
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_simulateV1", params: r.request });
  li.querySelector("button").addEventListener("click", () => copy(body, "Request copied. POST it to the Elysium RPC to get the same answer."));
  $("log").prepend(li);
}
async function copy(text, msg) { try { await navigator.clipboard.writeText(text); toast(msg); } catch { toast("Your browser didn't allow copying.", true); } }

$("keys").addEventListener("click", (e) => { const b = e.target.closest("[data-key]"); if (b && !busy) { key = Number(b.dataset.key); paint(); } });
$("moves").addEventListener("click", (e) => { const b = e.target.closest("[data-move]"); if (b) attempt(MOVES.find((m) => m.id === b.dataset.move)); });
$("again").addEventListener("click", start);
$("share").addEventListener("click", () => copy(result(), "Result copied"));
start();
