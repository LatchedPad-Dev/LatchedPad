// Shared chrome: header (brand, nav, network, wallet) and footer.
import { wallet, restoreWallet, live, detect, short } from "./chain.js";
import { mountAsk } from "./sitelatcher.js";
import { TEST, CHAIN, RAISE } from "./config.js";
import { hackOn } from "./hackathon.js";

const MARK = `<svg viewBox="-3 0 17 25" aria-hidden="true" class="h-[1.7rem] w-[1.15rem] text-ink" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M10 1.5a3 3 0 1 1 0 6"/><path d="M10 7.5V17a6 6 0 1 1-6-6"/><path d="M4 11l-2.5 3.5"/></svg>`;
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
export const X_URL = "https://x.com/latchedpad";
const REPO = "https://github.com/LatchedPad-Dev/LatchedPad";
export const CA = "0x6940e31950470d61731a79bd0c9aa556b4aa8ef4";
const HOME = "./";
const home = (h) => (document.body.classList.contains("home") ? h : `${HOME}${h}`);

/** page: "home" | "launch" | "coin" | "connect" */
export async function chrome(page) {
  if (TEST) await import("./testwallet.js").then((m) => m.install());

  const main = [["Coins", home("#explore"), "home"], ["Rules", home("#rules")], ["Simulator", home("#simulator"), "sim"], ["LatchScan", "scan", "scan"], ["Vaults", "rob.html", "rob"]];
  const more = [...(hackOn() ? [["Hackathon", "hackathon.html"]] : []), ["Wallet", "wallet.html"], ...(RAISE ? [["Raise", "raise.html"]] : []), ["Connect a token", "connect.html"], ["Alerts", "alerts.html"], ["Timeline", "timeline.html"], ["Privacy", "privacy.html"], ["GitHub", REPO], ["X @latchedpad", X_URL]];
  const ext = (a) => (/^https:/.test(a) ? ' target="_blank" rel="noopener"' : "");
  const list = (xs) => xs.map(([t, a, p]) => `<a href="${a}"${ext(a)}${p && p === page && page !== "home" ? ' aria-current="page"' : ""}>${t}</a>`).join("");
  const ca = `<div class="nav-ca" title="${CA}"><span>$LATCH</span><code>${CA.slice(0, 6)}…${CA.slice(-4)}</code><button type="button" data-ca aria-label="Copy the LATCH contract address">Copy</button></div>`;
  const h = document.createElement("header");
  h.className = "nav";
  h.innerHTML = `<div class="nav-in">
    <a href="${HOME}" class="nav-brand" aria-label="Latch home">${MARK}Latch</a>
    <nav class="nav-links" aria-label="Sections">${list(main)}<details class="nav-more"><summary>More</summary><div class="nav-drop">${list(more)}${ca}</div></details></nav>
    <div class="nav-act">
      <button type="button" class="nav-text nav-ask" data-ask="" hidden>Ask</button>
      <button type="button" class="nav-text" data-wallet data-slot="wallet">Connect wallet</button>
      <a href="launch.html" class="btn" ${page === "launch" ? 'aria-current="page"' : ""}><span>Launch<span class="max-md:hidden"> a coin</span></span></a>
      <details class="nav-menu"><summary class="nav-text" style="display:block">Menu</summary><div class="nav-sheet"><nav aria-label="Menu">${list(main)}<button type="button" class="nav-ask" data-ask="" hidden>Ask the Latcher</button><div class="small">${list(more)}</div></nav><button type="button" class="btn btn-ghost" data-wallet>Connect wallet</button>${ca}</div></details>
    </div>
  </div>`;
  document.body.prepend(h);
  mountAsk(page); // not awaited: the header never waits on the Latcher

  // is Latch deployed yet? The header paints first.
  await detect();
  for (const cp of h.querySelectorAll("[data-ca]")) cp.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(CA); }
    catch { const ta = document.createElement("textarea"); ta.value = CA; document.body.append(ta); ta.select(); document.execCommand("copy"); ta.remove(); }
    cp.textContent = "Copied"; toast("LATCH contract address copied"); setTimeout(() => (cp.textContent = "Copy"), 1600);
  });
  // an open menu closes on Escape, on a click outside it, and once a link in it is followed
  const menus = [...h.querySelectorAll("details")];
  const shut = (d) => { if (d.open) { d.open = false; document.documentElement.style.overflow = ""; } };
  document.addEventListener("click", (e) => menus.forEach((d) => { if (!d.contains(e.target) || e.target.closest(".nav-drop a,.nav-sheet a,.nav-sheet .nav-ask")) shut(d); }));
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") menus.forEach((d) => { if (d.open) { shut(d); d.querySelector("summary").focus(); } }); });
  h.querySelector(".nav-menu").addEventListener("toggle", (e) => { document.documentElement.style.overflow = e.target.open ? "hidden" : ""; e.target.querySelector("summary").textContent = e.target.open ? "Close" : "Menu"; });
  const btns = [...h.querySelectorAll("[data-wallet]")];
  const paint = () => btns.forEach((b) => { b.textContent = wallet.account ? short(wallet.account) : "Connect wallet"; b.title = wallet.account ? "Click to disconnect" : ""; b.classList.toggle("on", !!wallet.account); });
  wallet.on(paint);
  for (const b of btns) b.addEventListener("click", async () => {
    try { if (wallet.account) await wallet.disconnect(); else await wallet.connect(); }
    catch (e) { toast(e.message || String(e), true); }
  });
  restoreWallet();

  const f = document.createElement("footer");
  f.className = "ft";
  const col = (t, xs) => `<div><p class="t">${t}</p>${list(xs)}</div>`;
  f.innerHTML = `<div class="ft-in"><div><p class="nav-brand">${MARK}Latch</p><p class="mt-3 max-w-[19rem] text-fg-2">Coins that carry their own rules, on ${esc(CHAIN.name)}, chain ${CHAIN.id}. No owner and no admin keys. Rules are fixed at launch.</p></div>
    ${col("Coins", [["All coins", home("#explore")], ["Launch a coin", "launch.html"], ...(RAISE ? [["Raise", "raise.html"]] : []), ["Connect a token", "connect.html"], ...(hackOn() ? [["Hackathon", "hackathon.html"]] : [])])}
    ${col("Tools", [["LatchScan", "scan"], ["Simulator", home("#simulator")], ["Crowd model", "simulation.html"], ["Alerts", "alerts.html"]])}
    ${col("Safety", [["Wallet", "wallet.html"], ["Rob a vault", "rob.html"], ["Contracts", home("#docs")], ["Preflight", "preflight.html"], ["Privacy", "privacy.html"]])}
    ${col("Latch", [["Timeline", "timeline.html"], ["GitHub", REPO], ["X @latchedpad", X_URL], ["$LATCH", `scan?c=${CA}`]])}</div>`;
  document.body.append(f);
}

let toastT;
export function toast(msg, bad = false) {
  let t = document.querySelector(".toast");
  if (!t) { t = document.createElement("div"); t.className = "toast"; t.setAttribute("role", "status"); document.body.append(t); }
  t.textContent = msg; t.classList.toggle("bad", bad); t.classList.add("show");
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("show"), 5200);
}
