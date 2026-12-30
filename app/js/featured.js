// The coins with a drawing of their own: meta/featured.json lists them by address, each one added on the day it
// launches (ops/feature-coin.sh). Names, prices and market caps always come from the chain; the file only holds the
// drawing, one line about the coin and a short summary of its rules.
import { sigil } from "./art.js";
import { RULES } from "./chain.js";
import { esc } from "./ui.js";

const ADDR = /^0x[0-9a-f]{40}$/i, IMG = /^img\/coins\/[\w-]+\.webp$/;
let list;
export const featured = () => (list ||= fetch("meta/featured.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : { coins: [] }))
  .then((o) => (Array.isArray(o.coins) ? o.coins : []).filter((c) => ADDR.test(c.address) && IMG.test(c.img))).catch(() => []));
export const featuredFor = async (a) => (await featured()).find((c) => c.address.toLowerCase() === String(a).toLowerCase()) || null;

/** A coin's own picture when its metadata is hosted on latchedpad.com (other hosts aren't fetched), else its sigil. */
export async function coinPicture(coin) {
  const own = "https://latchedpad.com";
  if (/^https:\/\/latchedpad\.com\/meta\/[\w.-]+\.json$/.test(coin.uri || "")) {
    const m = await fetch(coin.uri.replace(own, ""), { cache: "no-cache" }).then((r) => r.json()).catch(() => null);
    if (typeof m?.image === "string" && /^https:\/\/latchedpad\.com\/meta\/[\w.-]+\.(png|jpg|webp)$/.test(m.image)) return `<img src="${m.image.replace(own, "")}" alt="" loading="lazy">`;
  }
  return sigil(coin.address, coin.symbol, RULES.map((r) => !!(coin.claims.flags & r.flag)));
}
/** The engraved part that stands for a rule, by the rule's name. */
export const rulePart = (name) => {
  const n = String(name).toLowerCase();
  const p = /venue|dex|latch-only/.test(n) ? ["key", 66] : /cap|max|holder|allow|block|wallets only/.test(n) ? ["block", 34] : /hour|day|cooldown|lock|open|light|fomo/.test(n) ? ["ratchet", 56] : /bundle|lot|dust/.test(n) ? ["key", 66] : ["padlock", 40];
  return `<img src="img/art/${p[0]}.webp" alt="" width="${p[1]}" loading="lazy">`;
};
