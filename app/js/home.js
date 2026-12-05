// Shared by the three home pages: live figures and coins from Elysium. Before the first
// launch the grids show EXAMPLE coins (always labelled as examples) so each design reads
// as it will when trading is live; the hero animations are labelled as demonstrations.
import { live, padInfo, listCoins, fmtNum, RULES } from "./chain.js";

const E = 10n ** 18n;
const F = { MAX_TX: 1, WALLET_CAP: 2, OPEN_AT: 4, HOURS: 8, WEEKDAYS: 16, LOCKUP: 32, LOTS: 64 };
const SUP = 1_000_000_000n * E;
const pct = (p) => (SUP * BigInt(Math.round(p * 100))) / 10_000n;
const ago = (s) => Math.floor(Date.now() / 1000) - s;
function example(name, symbol, flags, extra, sold, trades, volumeHype, share, launchedAgo) {
  const claims = { flags, maxTx: 0n, capStart: 0n, capEnd: 0n, rampSecs: 0, openTs: 0n, unlockTs: 0n, hoursStart: 0, hoursEnd: 0, weekdayMask: 0, lot: 0n, ...extra };
  const v = 30 + volumeHype * 0.52, mcap = BigInt(Math.round(v * (1 + sold / 40) * 100)) * E / 100n;
  const fee = volumeHype * 0.01;
  return { example: true, address: null, name, symbol, claims, launched: ago(launchedAgo), supply: SUP, mcapE18: mcap, sold,
    curve: { trades, volume: BigInt(Math.round(volumeHype * 100)) * E / 100n, creatorShareBps: share * 100, buybackPool: BigInt(Math.round(fee * (1 - share / 100) * 1e4)) * E / 10_000n, burned: pct(sold / 60) }, burnedPct: sold / 60 };
}
/** Examples only: one per rule mix, so the grid shows what each rule looks like on a card. */
export const EXAMPLES = [
  example("Night Market", "NIGHT", F.MAX_TX | F.WALLET_CAP | F.HOURS, { maxTx: pct(1), capStart: pct(2), capEnd: pct(2), hoursStart: 13, hoursEnd: 21 }, 62, 412, 184, 15, 720),
  example("Hourly Print", "PRINT", F.WALLET_CAP | F.HOURS | F.WEEKDAYS, { capStart: pct(1), capEnd: pct(3), rampSecs: 21600, hoursStart: 0, hoursEnd: 12, weekdayMask: 31 }, 38, 196, 77, 20, 3100),
  example("Whole Lots", "LOTS", F.MAX_TX | F.LOTS, { maxTx: pct(1), lot: 1000n * E }, 71, 530, 241, 10, 8600),
  example("Slow Vault", "VAULT", F.WALLET_CAP | F.LOCKUP, { capStart: pct(2), capEnd: pct(2), unlockTs: BigInt(Math.floor(Date.now() / 1000) + 86400 * 6) }, 24, 88, 31, 25, 14400),
  example("No Snipe", "SNIPE", F.MAX_TX | F.WALLET_CAP | F.OPEN_AT, { maxTx: pct(0.5), capStart: pct(1), capEnd: pct(1), openTs: BigInt(Math.floor(Date.now() / 1000) - 3600) }, 55, 301, 129, 30, 30000),
  example("Weekday Only", "WKND", F.WEEKDAYS, { weekdayMask: 31 }, 17, 54, 18, 50, 52000),
];

export async function homeData() {
  if (!live()) return { live: false, info: null, coins: EXAMPLES, examples: true };
  const [info, coins] = await Promise.all([padInfo().catch(() => null), listCoins(24).catch(() => [])]);
  return coins.length ? { live: true, info, coins, examples: false } : { live: true, info, coins: EXAMPLES, examples: true };
}
export const EXAMPLE_NOTE = "Example coins: these show what Latch coins look like. Real coins appear here the moment they launch.";

/** The 7-flag strip of a coin's rules: [bool × 7] in RULES order. */
export const ruleBits = (claims) => RULES.map((r) => !!(claims.flags & r.flag));
export const ruleNames = (claims) => RULES.filter((r) => claims.flags & r.flag).map((r) => r.name);
export const coinHref = (c) => (c.address ? `coin.html?c=${c.address}` : "launch.html");

/** Buyback figures: live totals across listed coins, or the real mechanics before launch. */
export function figures(d) {
  if (!d.live || d.examples) return [
    ["Every trade pays", "1%", "on every Latch coin's curve"],
    ["The creator keeps", "0–50%", "of that fee, chosen at launch"],
    ["The rest buys back", "the same coin", "and burns it: each coin buys itself back"],
  ];
  const pools = d.coins.reduce((a, c) => a + c.curve.buybackPool, 0n);
  const vol = d.coins.reduce((a, c) => a + c.curve.volume, 0n);
  return [
    ["Launches", String(d.info?.count ?? d.coins.length), "coins on Latch"],
    ["Waiting to buy back", `${fmtNum(pools, 4)} HYPE`, "in the coins' own buyback pools"],
    ["Traded", `${fmtNum(vol)} HYPE`, "across the coins shown"],
  ];
}

// demonstration coins for the hero animations
export const DEMO = [
  ["NIGHT", [1, 1, 0, 1, 0, 0, 0]], ["PRINT", [0, 1, 0, 1, 1, 0, 0]], ["LOTS", [1, 0, 0, 0, 0, 0, 1]],
  ["VAULT", [0, 1, 0, 0, 0, 1, 0]], ["SNIPE", [1, 1, 1, 0, 0, 0, 0]], ["WKND", [0, 0, 0, 0, 1, 0, 0]],
];
