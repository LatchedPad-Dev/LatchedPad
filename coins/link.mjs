// The launch link for one of the coins in this folder: the launch page opens with everything filled in, and nothing is
// sent until a wallet signs.   node coins/link.mjs cat     (cat, inu, owl or turtle)
import fs from "node:fs";
import { pathToFileURL } from "node:url";

export const COINS = ["cat", "inu", "owl", "turtle"];
export const coin = (k) => JSON.parse(fs.readFileSync(new URL(`./${k}.json`, import.meta.url), "utf8"));
export function link(k, site = "https://latchedpad.com/") {
  const c = coin(k), q = [];
  if (c.launch.style) q.push(`style=${c.launch.style}`);
  q.push(`name=${encodeURIComponent(c.name)}`, `symbol=${c.symbol}`, `uri=${c.metadata}`, `drop=${c.holderDropPct}`);
  if (c.launch.plan) q.push(`plan=${Buffer.from(JSON.stringify(c.launch.plan)).toString("base64url")}`);
  return `${site}launch.html?${q.join("&")}`;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(link(process.argv[2]));
