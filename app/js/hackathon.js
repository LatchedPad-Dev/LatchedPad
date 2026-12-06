// The LatchedPad hackathon. The status, dates, entries and winners live in hackathon/hackathon.json at
// the root of the repo (its fields are described in hackathon/README.md); this module bundles that file
// into the hackathon page, the homepage section and the LatchScan tags. After editing the JSON, deploy
// and sign the release as usual. The rules in full are in HACKATHON.md.
import data from "../../hackathon/hackathon.json";

const REPO = "https://github.com/LatchedPad-Dev/LatchedPad";
export const HACKATHON = {
  status: "soon", opens: "", closes: "", results: "",
  ...data,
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
  soon: "Coming soon",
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
export const fmtDate = (d) => (d ? new Date(`${d}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }) : "");
