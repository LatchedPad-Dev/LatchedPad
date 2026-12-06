// The LatchedPad hackathon. The status, dates, entries and winners live in hackathon/hackathon.json at
// the root of the repo (its fields are described in hackathon/README.md); this module bundles that file
// into the hackathon page, the homepage section and the LatchScan tags. After editing the JSON, deploy
// and sign the release as usual. The rules in full are in HACKATHON.md.
import data from "../../hackathon/hackathon.json";

const REPO = "https://github.com/LatchedPad-Dev/LatchedPad";
// A date is "YYYY-MM-DD" or a full time ("2026-12-07T00:00:00Z"). A plain closing date runs to the end of that day, UTC.
const at = (d, end = false) => { if (!d) return null; const t = new Date(/T/.test(d) ? d : `${d}T${end ? "23:59:59" : "00:00:00"}Z`); return isNaN(t) ? null : t; };
// The site moves itself from "soon" to "open" at the opening time, and from "open" to "judging" at the
// closing time, so neither needs a deploy at that moment. "done" and "off" are only ever set by hand.
function statusNow(d) {
  let s = d.status || "soon";
  const now = Date.now(), o = at(d.opens), c = at(d.closes, true);
  if (s === "soon" && o && now >= o) s = "open";
  if (s === "open" && c && now >= c) s = "judging";
  return s;
}
export const HACKATHON = {
  opens: "", closes: "", results: "",
  ...data,
  status: statusNow(data),
  entries: Array.isArray(data.entries) ? data.entries : [],
  winners: Array.isArray(data.winners) ? data.winners : [],
  enter: `${REPO}/blob/main/HACKATHON.md#how-to-enter`,
  rules: `${REPO}/blob/main/HACKATHON.md`,
  list: `${REPO}/blob/main/hackathon/hackathon.json`,
};

export const CATEGORIES = [
  ["rules", "Best rule design", "Rules that fit the coin and protect its holders, set up so a buyer can follow them."],
  ["stages", "Best stage plan", "Market-cap stages that start tight and open up at sensible marks."],
  ["fees", "Best fee split for a community", "Payees, holder rewards, burns, referrals and loyalty fees that build a community."],
  ["hub", "Best use of the Hub", "Locks, the lock marketplace, the rising floor, loans or alliances, put to good use."],
  ["drop", "Best holder drop", "A drop to LATCH holders that brings the coin a real audience on day one."],
  ["build", "Builder track", "A tool built on the open-source repo: a bot that respects the rules, a dashboard, an integration or a new rule."],
];

export const STATUS = {
  soon: "Competition goes live soon",
  open: "Entries open",
  judging: "Judging",
  done: "Winners announced",
};

const low = (a) => String(a || "").toLowerCase();
/** "winner" | "entrant" | null for a token address. */
export function hackTag(token) {
  if (HACKATHON.status === "off" || !token) return null;
  const t = low(token);
  if (HACKATHON.winners.some((w) => low(w.token) === t)) return "winner";
  if (HACKATHON.entries.some((e) => low(e.token) === t)) return "entrant";
  return null;
}
export const hackOn = () => HACKATHON.status !== "off";
export const catName = (k) => (CATEGORIES.find((c) => c[0] === k) || [k, k])[1];
// 15 winners: a winner with "place" 1, 2 or 3 is in the top three; the rest are category winners (two per category)
const placeOf = (w) => ([1, 2, 3].includes(Number(w.place)) ? Number(w.place) : 0);
export const winnerLabel = (w) => (placeOf(w) ? `${["1st", "2nd", "3rd"][placeOf(w) - 1]} overall` : catName(w.category));
/** The top three in order, then the category winners in category order. */
export const sortedWinners = () => {
  const order = (w) => (placeOf(w) || 10 + CATEGORIES.findIndex((c) => c[0] === w.category));
  return [...HACKATHON.winners].sort((a, b) => order(a) - order(b));
};
/** What the countdown counts down to now: going live, entries closing, or the results. null once nothing is ahead. */
export function nextMark() {
  const marks = { soon: ["Competition goes live in", HACKATHON.opens, false], open: ["Entries close in", HACKATHON.closes, true], judging: ["Winners announced in", HACKATHON.results, false] }[HACKATHON.status];
  if (!marks) return null;
  const t = at(marks[1], marks[2]);
  return t && t > Date.now() ? { label: marks[0], at: t } : null;
}
/** Time left as days, hours, minutes and seconds. */
export function left(t) {
  const s = Math.max(0, Math.floor((t - Date.now()) / 1000));
  return { d: Math.floor(s / 86400), h: Math.floor((s % 86400) / 3600), m: Math.floor((s % 3600) / 60), s: s % 60, done: s === 0 };
}
/** Calls `paint` every second until the mark passes, then reloads once so the page shows the next stage. */
export function tickTo(mark, paint) {
  const step = () => { const l = left(mark.at); paint(l); if (l.done) { setTimeout(() => location.reload(), 1500); return; } setTimeout(step, 1000 - (Date.now() % 1000)); };
  step();
}
/** "7 December 2026", or "7 December 2026, 00:00 UTC" when the date carries a time. */
export const fmtDate = (d) => {
  const t = at(d);
  if (!t) return "";
  const day = t.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  return /T/.test(d) ? `${day} at ${t.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" })} UTC` : day;
};
