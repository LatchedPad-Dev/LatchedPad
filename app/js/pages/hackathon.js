// The hackathon page: dates, categories, entries and winners, all from js/hackathon.js.
import { chrome, esc } from "../ui.js";
import { short } from "../chain.js";
import { HACKATHON as H, CATEGORIES, STATUS, catName, fmtDate, winnerLabel, sortedWinners, nextMark, tickTo } from "../hackathon.js";

await chrome("hackathon");
const $ = (id) => document.getElementById(id);
const scan = (a) => `scan?c=${encodeURIComponent(a)}`;
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(a || "");
// entries can arrive by pull request, so every link is checked before it is drawn
const https = (u) => { try { const x = new URL(u); return x.protocol === "https:" ? x.href : ""; } catch { return ""; } };
const forkName = (u) => { const h = https(u); return h ? h.replace(/^https:\/\/(www\.)?github\.com\//, "").replace(/\/$/, "") : ""; };
const coin = (x) => x.name ? `${esc(x.name)}${x.symbol ? ` · $${esc(x.symbol)}` : ""}` : esc(forkName(x.fork) || "Unnamed entry");
const extras = (x) => {
  const out = [];
  const f = https(x.fork); if (f) out.push(`<a href="${esc(f)}" target="_blank" rel="noopener nofollow">Fork ↗</a>`);
  const h = String(x.x || "").replace(/^@/, ""); if (/^[A-Za-z0-9_]{1,15}$/.test(h)) out.push(`<a href="https://x.com/${h}" target="_blank" rel="noopener nofollow">@${h}</a>`);
  const r = https(x.review); if (r) out.push(`<a href="${esc(r)}" target="_blank" rel="noopener nofollow">Security review ↗</a>`);
  return out.length ? `<br><small>${out.join(" · ")}</small>` : "";
};

$("hk-status").textContent = H.status === "soon" && H.opens ? `Hackathon · Competition goes live ${fmtDate(H.opens)}` : `Hackathon · ${STATUS[H.status] || "Elysium"}`;

// the countdown to whatever comes next: going live, entries closing, the results
const mark = nextMark();
if (mark) {
  const pad = (n) => String(n).padStart(2, "0");
  $("hk-count-l").textContent = mark.label;
  $("hk-count-at").textContent = { soon: `Goes live ${fmtDate(H.opens)}`, open: `Entries close ${fmtDate(H.closes)}`, judging: `Winners announced ${fmtDate(H.results)}` }[H.status] || "";
  $("hk-count").hidden = false;
  tickTo(mark, (l) => { $("hk-d").textContent = l.d; $("hk-h").textContent = pad(l.h); $("hk-m").textContent = pad(l.m); $("hk-s").textContent = pad(l.s); });
}
$("hk-dates").innerHTML = [[H.status === "soon" ? "Goes live" : "Opened", H.opens], ["Closes", H.closes], ["Results", H.results]]
  .map(([k, d]) => `<div><small>${k}</small><b style="white-space:normal">${d ? esc(fmtDate(d)) : k === "Closes" && H.untilShort ? esc(H.untilShort) : k === "Results" && H.untilShort ? "After the 20th launch" : "To be announced"}</b></div>`).join("");

const enter = $("hk-enter");
if (H.status === "open") enter.href = H.enter;
else {
  enter.removeAttribute("href"); enter.removeAttribute("target");
  enter.setAttribute("aria-disabled", "true"); enter.style.opacity = ".45"; enter.style.pointerEvents = "none";
  enter.textContent = H.status === "soon" ? "Entries open at go-live" : "Entries closed";
}
$("hk-rules").href = H.rules;
$("hk-list").href = H.list;

$("hk-cats").innerHTML = CATEGORIES.map(([, name, what]) => `<li><span>${esc(name)}</span><span>${esc(what)}</span></li>`).join("");

if (H.winners.length) {
  $("hk-winners-w").hidden = false;
  $("hk-winners").innerHTML = sortedWinners().map((w) => `<li><span>${esc(winnerLabel(w))}</span><span>
    ${isAddr(w.token) ? `<a href="${scan(w.token)}">${coin(w)}</a>` : coin(w)}${w.team ? ` by ${esc(w.team)}` : ""}${w.note ? `<br><small>${esc(w.note)}</small>` : ""}${extras(w)}</span></li>`).join("");
}
if (H.entries.length) {
  $("hk-entries-w").hidden = false;
  $("hk-entries").innerHTML = H.entries.map((e) => `<li><span>${esc(catName(e.category))}</span><span>
    ${isAddr(e.token) ? `<a href="${scan(e.token)}">${coin(e)}</a> <small>${short(e.token)}</small>` : coin(e)}${e.team ? ` by ${esc(e.team)}` : ""}${extras(e)}</span></li>`).join("");
}
