// The timeline page: what has been built, day by day, and what comes next, from timeline/timeline.json at the root
// of the repo. The timeline film (trailer/timeline) reads the same file.
import { chrome, esc } from "../ui.js";
import T from "../../../timeline/timeline.json";

await chrome("timeline");
const $ = (id) => document.getElementById(id);
const day = (d) => new Date(`${d}T12:00:00Z`);
const fmt = (d) => day(d).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const item = (when, x, now = false) => `<li${now ? ' class="now"' : ""}><span class="d">${esc(when)}</span><div><h3>${esc(x.title)}</h3><p>${esc(x.text)}</p></div></li>`;

$("tl-done").innerHTML = T.done.map((x) => item(fmt(x.date), x)).join("");
$("tl-next").innerHTML = T.next.map((x) => item(x.when, x, x.when === "Now")).join("");
$("tl-days").textContent = Math.round((day(T.updated) - day(T.done[0].date)) / 864e5) + 1;
$("tl-n").textContent = T.done.length;
$("tl-up").textContent = fmt(T.updated);
