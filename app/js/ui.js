// Shared chrome: header (brand, nav, network, wallet) and footer.
import { wallet, restoreWallet, live, detect, short } from "./chain.js";
import { TEST, CHAIN } from "./config.js";
import { hackOn } from "./hackathon.js";

const MARK = `<svg viewBox="0 0 20 26" aria-hidden="true" class="h-6 w-5 text-ink" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M10 1.5a3 3 0 1 1 0 6"/><path d="M10 7.5V17a6 6 0 1 1-6-6"/><path d="M4 11l-2.5 3.5"/></svg>`;
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
export const X_URL = "https://x.com/latchedpad";
export const CA = "0x6940e31950470d61731a79bd0c9aa556b4aa8ef4";
const HOME = "./";
const home = (h) => (document.body.classList.contains("home") ? h : `${HOME}${h}`);

/** page: "home" | "launch" | "coin" | "connect" */
export async function chrome(page) {
  if (TEST) await import("./testwallet.js").then((m) => m.install());

  const links = [["Explore", "#explore"], ["Rules", "#rules"], ["Simulator", "#simulator"], ...(hackOn() ? [["Hackathon", "hackathon.html"]] : [])];
  const h = document.createElement("header");
  h.className = "sticky top-0 z-40 border-b border-foreground bg-background/90 backdrop-blur-md";
  h.innerHTML = `<div class="mx-auto flex h-14 max-w-[90rem] items-center gap-3 px-4 md:gap-8 md:px-7">
    <a href="${HOME}" class="flex shrink-0 items-center gap-2 font-serif text-[1.7rem] leading-none tracking-wide" aria-label="Latch home">${MARK}Latch</a>
    <nav aria-label="Sections" class="eyebrow hidden shrink-0 gap-6 whitespace-nowrap text-fg-2 xl:flex">${links.map(([t, a]) => `<a href="${home(a)}" class="border-b border-transparent py-1.5 transition-colors hover:border-foreground hover:text-foreground">${t}</a>`).join("")}<a href="${X_URL}" target="_blank" rel="noopener" class="border-b border-transparent py-1.5 transition-colors hover:border-foreground hover:text-foreground">X ↗</a></nav>
    <div class="ml-auto flex items-center gap-2 sm:gap-3">
      <div class="flex shrink-0 items-stretch border border-foreground font-mono text-[0.68rem] leading-none" title="${CA}">
        <span class="flex items-center border-r border-foreground px-2 text-fg-2">CA</span>
        <code class="hidden items-center px-2 text-foreground sm:flex"><span class="2xl:hidden">${CA.slice(0, 6)}…${CA.slice(-4)}</span><span class="hidden 2xl:inline">${CA}</span></code>
        <button type="button" id="ca-copy" aria-label="Copy contract address" class="eyebrow border-l border-foreground px-2 text-ink hover:bg-ink hover:text-ink-foreground">Copy</button>
      </div>
      <p data-slot="pad-status" id="pad-status" class="hidden items-center gap-2 font-mono text-[0.72rem] whitespace-nowrap text-fg-2 xl:flex"><i class="size-[7px] border border-fg-2"></i><span>${TEST ? "Elysium fork" : "Elysium"}</span></p>
      <a href="${X_URL}" target="_blank" rel="noopener" aria-label="Latch on X" class="eyebrow hidden shrink-0 px-1 text-fg-2 hover:text-foreground sm:inline xl:hidden">X</a>
      <a href="scan" class="eyebrow hidden shrink-0 px-1 hover:text-foreground min-[360px]:inline ${page === "scan" ? "text-ink" : "text-fg-2"}" ${page === "scan" ? 'aria-current="page"' : ""}>Scan</a>
      <span class="hidden lg:inline-flex"><a href="connect.html" class="btn btn-ghost ghost" ${page === "connect" ? 'aria-current="page"' : ""}>Connect a token</a></span>
      <span class="max-sm:hidden"><a href="launch.html" class="btn" ${page === "launch" ? 'aria-current="page"' : ""}>Launch<span class="max-sm:hidden">&nbsp;a coin</span></a></span>
      <button type="button" id="connect" data-slot="wallet" class="btn btn-ghost max-sm:px-3">Connect<span class="max-sm:hidden">&nbsp;wallet</span></button>
    </div>
  </div>`;
  document.body.prepend(h);

  // is Latch deployed yet? The header paints first; the answer fills in a moment later.
  await detect();
  const ps = h.querySelector("#pad-status");
  ps.querySelector("i").className = `size-[7px] border ${live() ? "border-ink bg-ink" : "border-fg-2"}`;
  ps.querySelector("span").textContent = live() ? (TEST ? "Live on Elysium fork" : "Live on Elysium") : "Pad not deployed yet";

  const cp = h.querySelector("#ca-copy");
  cp.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(CA); }
    catch { const ta = document.createElement("textarea"); ta.value = CA; document.body.append(ta); ta.select(); document.execCommand("copy"); ta.remove(); }
    cp.textContent = "Copied"; toast("Contract address copied"); setTimeout(() => (cp.textContent = "Copy"), 1600);
  });
  const btn = h.querySelector("#connect");
  const paint = () => { btn.innerHTML = wallet.account ? esc(short(wallet.account)) : `Connect<span class="max-sm:hidden">&nbsp;wallet</span>`; btn.classList.toggle("text-ink", !!wallet.account); };
  wallet.on(paint);
  btn.addEventListener("click", async () => {
    try { if (wallet.account) await wallet.disconnect(); else await wallet.connect(); }
    catch (e) { toast(e.message || String(e), true); }
  });
  restoreWallet();

  const f = document.createElement("footer");
  f.className = "border-t border-foreground";
  f.innerHTML = `<div class="mx-auto flex max-w-[90rem] flex-col gap-2 px-4 py-6 font-mono text-[0.72rem] text-fg-2 md:flex-row md:items-center md:justify-between md:px-7">
    <span>Latch · coins with their rules in the contract · ${esc(CHAIN.name)} ${CHAIN.id}</span>
    <span>No owner · no admin keys · rules fixed at launch</span>
    <span class="flex gap-5"><a href="launch.html" class="underline underline-offset-4 hover:text-foreground">Launch</a><a href="scan" class="underline underline-offset-4 hover:text-foreground">LatchScan</a><a href="connect.html" class="underline underline-offset-4 hover:text-foreground">Connect</a>${hackOn() ? `<a href="hackathon.html" class="underline underline-offset-4 hover:text-foreground">Hackathon</a>` : ""}<a href="${X_URL}" target="_blank" rel="noopener" class="underline underline-offset-4 hover:text-foreground">X @latchedpad</a></span>
  </div>`;
  document.body.append(f);
}

let toastT;
export function toast(msg, bad = false) {
  let t = document.querySelector(".toast");
  if (!t) { t = document.createElement("div"); t.className = "toast"; t.setAttribute("role", "status"); document.body.append(t); }
  t.textContent = msg; t.classList.toggle("bad", bad); t.classList.add("show");
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("show"), 5200);
}
