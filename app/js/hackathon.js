// The LatchedPad hackathon. This one file drives hackathon.html, the homepage section and the
// LatchScan tags. To update it: set the status and dates, add entries and winners, then deploy and
// sign the release as usual. The rules in full are in HACKATHON.md at the root of the repo.

export const HACKATHON = {
  // "off" hides it everywhere · "soon" · "open" (taking entries) · "judging" · "done" (winners out)
  status: "soon",
  // dates as YYYY-MM-DD, blank until they are set
  opens: "",
  closes: "",
  results: "",
  // where entries go: a public issue form on the repo
  enter: "https://github.com/LatchedPad-Dev/LatchedPad/issues/new?template=hackathon-entry.yml",
  rules: "https://github.com/LatchedPad-Dev/LatchedPad/blob/main/HACKATHON.md",
  // every accepted entry: { token: "0x…", name: "", symbol: "", team: "", category: "" }
  entries: [],
  // winners: { token: "0x…", name: "", symbol: "", team: "", category: "", note: "", review: "" }
  // `review` is a link to the team's published security review, blank if they kept it private
  winners: [],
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
