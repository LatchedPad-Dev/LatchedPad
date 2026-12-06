// The hackathon page: dates, categories, entries and winners, all from js/hackathon.js.
import { chrome, esc } from "../ui.js";
import { short } from "../chain.js";
import { HACKATHON as H, CATEGORIES, STATUS, catName, fmtDate } from "../hackathon.js";

await chrome("hackathon");
const $ = (id) => document.getElementById(id);
const scan = (a) => `scan?c=${encodeURIComponent(a)}`;
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(a || "");
const coin = (x) => `${esc(x.name || "Unnamed coin")}${x.symbol ? ` · $${esc(x.symbol)}` : ""}`;

$("hk-status").textContent = `Hackathon · ${STATUS[H.status] || "Elysium"}`;
$("hk-dates").innerHTML = [["Opens", H.opens], ["Closes", H.closes], ["Results", H.results]]
  .map(([k, d]) => `<div><small>${k}</small><b>${d ? esc(fmtDate(d)) : "To be announced"}</b></div>`).join("");

const enter = $("hk-enter");
if (H.status === "open") enter.href = H.enter;
else {
  enter.removeAttribute("href"); enter.removeAttribute("target");
  enter.setAttribute("aria-disabled", "true"); enter.style.opacity = ".45"; enter.style.pointerEvents = "none";
  enter.textContent = H.status === "soon" ? "Entries open soon" : "Entries closed";
}
$("hk-rules").href = H.rules;

$("hk-cats").innerHTML = CATEGORIES.map(([, name, what]) => `<li><span>${esc(name)}</span><span>${esc(what)}</span></li>`).join("");

if (H.winners.length) {
  $("hk-winners-w").hidden = false;
  $("hk-winners").innerHTML = H.winners.map((w) => `<li><span>${esc(catName(w.category))}</span><span>
    ${isAddr(w.token) ? `<a href="${scan(w.token)}">${coin(w)}</a>` : coin(w)}${w.team ? ` by ${esc(w.team)}` : ""}${w.note ? `<br><small>${esc(w.note)}</small>` : ""}
    ${w.review ? `<br><a href="${esc(w.review)}" target="_blank" rel="noopener">Security review ↗</a>` : ""}</span></li>`).join("");
}
if (H.entries.length) {
  $("hk-entries-w").hidden = false;
  $("hk-entries").innerHTML = H.entries.map((e) => `<li><span>${esc(catName(e.category))}</span><span>
    ${isAddr(e.token) ? `<a href="${scan(e.token)}">${coin(e)}</a> <small>${short(e.token)}</small>` : coin(e)}${e.team ? ` by ${esc(e.team)}` : ""}</span></li>`).join("");
}
