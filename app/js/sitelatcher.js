// The site Latcher: LatchedPad's AI agent, in a panel on every page but the coin pages (each coin has its own Latcher).
// It sends what the visitor types to ASK_API and shows the answer as text. On a LatchScan coin or pool page the page
// calls askAbout(), and the Latcher answers about that coin too: the panel sends only which coin it is, and the
// Latcher reads the coin's data from LatchScan itself. It holds no key, reads no wallet and signs
// nothing; a launch it sets up opens on the launch page, where the visitor checks every rule and signs it themselves.
import { ASK_API } from "./config.js";

const LOG_KEY = "latch.ask.log", SID_KEY = "latch.ask.sid", OPEN_KEY = "latch.ask.open";
const START = ["What is LatchedPad?", "Which style should I pick?", "Help me set up a launch", "Can a creator rug?"];
const SAFE_HREF = /^(\/(?!\/)[\w./?=&%-]*|https:\/\/(github\.com\/LatchedPad-Dev\/|x\.com\/latchedpad\b)[\w./?=&%-]*)$/;

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const sid = () => { let s = sessionStorage.getItem(SID_KEY); if (!s) { s = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join(""); sessionStorage.setItem(SID_KEY, s); } return s; };
const load = () => { try { return JSON.parse(sessionStorage.getItem(LOG_KEY) || "[]"); } catch { return []; } };
const save = (log) => { try { sessionStorage.setItem(LOG_KEY, JSON.stringify(log.slice(-40))); } catch { /* full */ } };
let coin = null, adapt = null;
/** Points the Latcher at the coin open on this page: {c: address} or {p: "chain:pool"}, with its symbol. */
export function askAbout(c) { coin = c && (c.c || c.p) ? { ...c, key: c.c || c.p, sym: "$" + String(c.symbol || "this coin").slice(0, 16) } : null; adapt?.(); }
const coinChips = (c) => [`What is ${c.sym}?`, "Who holds the most?", "Anything flagged?", "What are its fees?"];
const href = (h) => (SAFE_HREF.test(String(h || "")) ? (h.startsWith("/") ? h.slice(1) || "./" : h) : null);

// the panel appears only once the Latcher answers, so a page never offers a chat that can't reply
export async function mountAsk(page) {
  if (page === "coin" || document.getElementById("lt-panel")) return;
  const up = await fetch(`${ASK_API}/health`, { signal: AbortSignal.timeout(5000) }).then((r) => r.ok && r.json()).then((o) => !!o?.ok).catch(() => false);
  if (!up || document.getElementById("lt-panel")) return;
  const launchPage = page === "launch";
  // it opens from the header and the phone menu (and from links on the page), so nothing floats over the content
  const opens = [...document.querySelectorAll(".nav-ask")];
  let from = null;

  const panel = el("section", "lt-panel"); panel.id = "lt-panel"; panel.hidden = true; panel.setAttribute("aria-label", "Ask the Latcher");
  if (launchPage) panel.classList.add("lt-up");
  const head = el("div", "lt-head");
  const ht = el("p", "font-serif text-2xl leading-none", "Latcher");
  const hs = el("p", "eyebrow mt-1 text-fg-2", "LatchedPad's AI agent");
  const GREET = "Hi. I can explain anything on LatchedPad, or set up a launch from your description for you to check and sign.";
  const hx = el("button", "lt-x", "×"); hx.type = "button"; hx.setAttribute("aria-label", "Close");
  const hwrap = el("div"); hwrap.append(ht, hs); head.append(hwrap, hx);
  const logEl = el("div", "lt-log"); logEl.setAttribute("aria-live", "polite");
  const chips = el("div", "lt-chips");
  const form = el("form", "lt-form");
  const input = el("input"); input.type = "text"; input.maxLength = 600; input.placeholder = "Ask, or describe the coin you want"; input.setAttribute("aria-label", "Your message");
  const send = el("button", "btn px-3 py-2", "Send"); send.type = "submit";
  form.append(input, send);
  const foot = el("p", "lt-foot", "Answers come from LatchedPad's own pages. Not financial advice. It never asks for keys or seed phrases.");
  panel.append(head, logEl, chips, form, foot);
  document.body.append(panel);

  const log = load();
  const scroll = () => { logEl.scrollTop = logEl.scrollHeight; };
  function bubble(m) {
    const b = el("div", m.who === "you" ? "lt-you" : "lt-it");
    b.append(el("p", "", m.text));
    if (m.plan) {
      const ul = el("ul", "lt-plan");
      for (const s of m.plan.says || []) ul.append(el("li", "", s));
      b.append(ul);
      for (const n of m.plan.notes || []) b.append(el("p", "lt-note", n));
      const h = href(m.plan.href);
      if (h) { const a = el("a", "btn mt-2 inline-block px-3 py-2", "Open it on the launch page"); a.href = h; b.append(a); }
      if (m.plan.check) b.append(el("p", "lt-note", m.plan.check));
    }
    if (m.link) { const h = href(m.link.href); if (h) { const a = el("a", "lt-link", m.link.label + " →"); a.href = h; if (/^https:/.test(h)) { a.target = "_blank"; a.rel = "noopener"; } b.append(a); } }
    if (m.related) { const r = el("button", "lt-rel", "Related: " + m.related); r.type = "button"; r.addEventListener("click", () => ask(m.related)); b.append(r); }
    logEl.append(b);
  }
  function chipsFor(list) {
    chips.replaceChildren(...list.map((q) => { const c = el("button", "lt-chip", q); c.type = "button"; c.addEventListener("click", () => ask(q)); return c; }));
    chips.hidden = !list.length;
  }
  if (!log.length) log.push({ who: "it", text: GREET });
  log.forEach(bubble);
  chipsFor(log.length <= 1 ? START : []);

  let busy = false;
  async function ask(text) {
    text = String(text || "").trim().slice(0, 600);
    if (!text || busy) return;
    busy = true; send.disabled = true; input.value = ""; chipsFor([]);
    const you = { who: "you", text }; log.push(you); bubble(you);
    const wait = el("div", "lt-it lt-wait", "…"); logEl.append(wait); scroll();
    let m;
    try {
      const r = await fetch(`${ASK_API}/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, sid: sid(), ...(coin ? { coin: coin.c ? { c: coin.c } : { p: coin.p } } : {}) }) });
      const o = await r.json().catch(() => ({}));
      m = { who: "it", text: String(o.reply || "I couldn't answer just now. Try again in a moment."), link: o.link, plan: o.plan, related: o.related };
    } catch {
      m = { who: "it", text: "I can't be reached right now. Try again in a moment." };
    }
    wait.remove(); log.push(m); bubble(m); save(log); scroll();
    busy = false; send.disabled = false; input.focus();
  }
  form.addEventListener("submit", (e) => { e.preventDefault(); ask(input.value); });

  const setOpen = (on) => {
    panel.hidden = !on; for (const o of opens) o.setAttribute("aria-expanded", String(on));
    sessionStorage.setItem(OPEN_KEY, on ? "1" : "");
    if (on) { scroll(); input.focus({ preventScroll: true }); }
  };
  const back = () => { setOpen(false); if (from?.offsetParent) from.focus(); };
  hx.addEventListener("click", back);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !panel.hidden) back(); });
  // on a coin's page: say which coin it now answers about, once per coin, and offer questions about it
  adapt = () => {
    if (!coin) return;
    for (const o of opens) o.textContent = `Ask about ${coin.sym}`;
    hs.textContent = `On ${coin.sym} · LatchedPad's AI agent`;
    foot.textContent = "Answers come from LatchedPad's own pages and LatchScan's data. Not financial advice. It never asks for keys or seed phrases.";
    if (log.length === 1 && log[0].text === GREET) { log.length = 0; logEl.replaceChildren(); }
    if (log.filter((m) => "about" in m).at(-1)?.about !== coin.key) {
      const m = { who: "it", about: coin.key, text: `You're on ${coin.sym}. Ask me about it (what it is, its holders, anything LatchScan has flagged, its rules) or about anything on LatchedPad. I answer from what LatchScan shows; it isn't financial advice.` };
      log.push(m); bubble(m); save(log);
    }
    if (log.at(-1).about === coin.key) chipsFor(coinChips(coin));
    scroll();
  };
  adapt();
  if (sessionStorage.getItem(OPEN_KEY)) setOpen(true);
  // links on the page that open the Latcher: shown only now that it answers; data-ask="text" puts text in the box
  for (const w of document.querySelectorAll("[data-ask-wrap],.nav-ask")) w.hidden = false;
  for (const a of document.querySelectorAll("[data-ask]")) {
    a.addEventListener("click", (e) => {
      e.preventDefault(); from = a; setOpen(true);
      if (a.dataset.ask) { input.value = a.dataset.ask; input.focus(); }
    });
  }
}
