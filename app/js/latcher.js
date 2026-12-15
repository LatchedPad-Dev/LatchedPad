// A coin's Latcher, the part that runs in the visitor's browser (PLAN-LATCHERS.md, "Explains the coin"): answers
// questions about one coin from its chain data, and reads the signed reports and routine status its server half
// (scan/latcher.mjs) publishes through LatchScan. It holds no key and sends nothing on its own.
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { parseAbi } from "viem";
import { pub, wallet, padRead, wouldRefuse, wouldRefuseModule, coinModules, ruleLines, ruleWords, fmtNum, isVaultV2, stageMcap, balanceOf, formatEther, short } from "./chain.js";
import { SCAN_API, LATCHER_KEYS } from "./config.js";
import { canon } from "./preflight.js";

export const DOMAIN = "latchedpad/latcher/v1";
const VAULT = parseAbi(["function exitPending() view returns (bool)", "function exitDelay() view returns (uint256)", "function freeHype() view returns (uint256)"]);
const E18 = 10n ** 18n;
const pct = (bps) => `${+(Number(bps) / 100).toFixed(2)}%`;
const mins = (s) => (s <= 0 ? "now" : s < 90 ? `in ${Math.ceil(s)} seconds` : s < 5400 ? `in ${Math.ceil(s / 60)} minutes` : `in ${(s / 3600).toFixed(1)} hours`);
const chainNow = async () => Number((await pub.getBlock()).timestamp);

const unhex = (h) => Uint8Array.from(String(h).match(/../g) || [], (b) => parseInt(b, 16));
const unb64 = (s) => Uint8Array.from(atob(String(s)), (c) => c.charCodeAt(0));
/** Checks a Latcher report: both signatures over `${DOMAIN}\n${canonical body}`, and that it names this coin. */
export function verifyReport(doc, coin, keys = LATCHER_KEYS) {
  const { signatures: s, ...body } = doc || {};
  if (!keys) return { ok: false, why: "no Latcher key is published yet" };
  if (!s || s.domain !== DOMAIN) return { ok: false, why: "not signed as a Latcher report" };
  if (String(body.coin || "").toLowerCase() !== String(coin).toLowerCase()) return { ok: false, why: "signed for another coin" };
  const m = new TextEncoder().encode(`${DOMAIN}\n${canon(body)}`);
  const ed = (() => { try { return ed25519.verify(unb64(s.ed25519), m, unhex(keys.ed25519)); } catch { return false; } })();
  const pq = (() => { try { return ml_dsa65.verify(unb64(s.mldsa65), m, unb64(keys.mldsa65)); } catch { return false; } })();
  return ed && pq ? { ok: true } : { ok: false, why: ed ? "the ML-DSA-65 signature fails" : pq ? "the Ed25519 signature fails" : "both signatures fail" };
}

/** The coin's Latcher status and its last reports, each checked, from LatchScan. Null when it has none yet. */
export async function latcherFeed(coin) {
  const r = await fetch(`${SCAN_API}/latcher/${coin.address}`, { cache: "no-cache" }).catch(() => null);
  if (!r?.ok) return null;
  const o = await r.json();
  return { status: o.status || {}, reports: (o.reports || []).map((x) => ({ ...x, check: verifyReport(x, coin.address) })) };
}

// ── answers ─────────────────────────────────────────────────────────────────
// Each answer is a list of lines read from the chain at the moment it's asked. Questions are matched to topics by
// their words; anything else gets the list of what the Latcher can answer.
export const TOPICS = [
  { id: "sell", q: "Can I sell now?", re: /\b(sell|send|transfer|refus|blocked|stuck|exit)\w*/i },
  { id: "buy", q: "Can I buy now?", re: /\bbuy\w*|\bpurchas/i },
  { id: "rules", q: "What rules does it have?", re: /\brules?\b|cooldown|cap\b|lock.?up|hours|red light|allowlist|blocklist/i },
  { id: "vaults", q: "Are the fee vaults doing anything?", re: /vault|queue|withdraw|rug|pull|dev wallet|team/i },
  { id: "fees", q: "What are the fees and who gets them?", re: /\bfees?\b|creator|payee|split|tax/i },
  { id: "stage", q: "What stage is it at?", re: /\bstages?\b|next mark|level/i },
  { id: "pots", q: "When is the next roll, burn and payout?", re: /roll|snowball|burn|buyback|payout|reward|paid|pot/i },
  { id: "day", q: "What happened in the last day?", re: /today|last day|24|volume|holders|summary|recap/i },
  { id: "latcher", q: "What has the Latcher done?", re: /latcher|agent|gas|report|alert|watch/i },
];
export const topicOf = (text) => (TOPICS.find((t) => t.re.test(text || "")) || {}).id || null;

async function refusal(coin, from, to, amount, ctx) {
  const code = await wouldRefuse(coin.address, from, to, amount);
  if (code) return `refused right now: ${ruleWords[code - 1]}`;
  const m = await wouldRefuseModule(coin.address, from, to, amount);
  if (m) { const mod = (await coinModules(coin.address).catch(() => []))[m - 1]; return `refused right now by its ${(ctx.modWords?.[mod?.name] || [mod?.name || "rule"])[0]} rule`; }
  return null;
}

const A = {
  async sell(coin, ctx) {
    if (!wallet.account) return ["Connect a wallet and I'll check a sale of your own balance against every rule this coin carries, as the coin itself would right now."];
    const bal = await balanceOf(coin.address, wallet.account);
    if (bal === 0n) return [`This wallet holds no $${coin.symbol}.`];
    const why = await refusal(coin, wallet.account, coin.pad, bal, ctx);
    if (!why) return [`Yes. Selling all ${fmtNum(Number(formatEther(bal)))} $${coin.symbol} back to the curve passes every rule right now.`, "Checked with the coin's own wouldRefuse, the same test every transfer runs."];
    const half = await refusal(coin, wallet.account, coin.pad, bal / 2n, ctx);
    return [`Selling all of it would be ${why}.`, half ? `Selling half would be ${half} too.` : "Selling half of it passes right now."];
  },
  async buy(coin, ctx) {
    if (coin.vaultsOnly) return [`Only Latch vaults can hold $${coin.symbol}: buy it from a vault (the vault v2 signer's "Buy a coin on a Latch curve").`];
    if (!wallet.account) return ["Connect a wallet and I'll check a buy into it against every rule."];
    const one = E18 * 1000n;
    const why = await refusal(coin, coin.pad, wallet.account, one, ctx);
    return [why ? `A buy into this wallet would be ${why}.` : "Yes: a buy into this wallet passes every rule right now (checked for 1,000 coins; caps can refuse bigger ones)."];
  },
  async rules(coin, ctx) {
    const lines = ruleLines(coin.claims).map(([, n, t]) => `${n}: ${t}.`);
    const mods = await coinModules(coin.address).catch(() => []);
    for (const m of mods) { const [n, t] = ctx.modWords?.[m.name] || [m.name, ""]; lines.push(`${n}: ${t}`); }
    const win = coin.v4x?.windows || [];
    if (win.some((w) => w.from || w.until !== 255)) lines.push("Some rules switch on or off by stage; the Rules panel shows which.");
    return lines.length ? lines : ["No transfer rules: it moves like any token."];
  },
  async fees(coin) {
    const cv = coin.curve, x = coin.v4x;
    const sb = 10000 - cv.creatorBps - cv.rewardsBps - (cv.burnBps || 0);
    const out = [`Every trade on the curve pays ${pct(cv.feeBps)}. Of that: creator ${pct(cv.creatorBps)}, holder rewards ${pct(cv.rewardsBps)}, buy-and-burn ${pct(cv.burnBps || 0)}, locked pool ${pct(sb)}.`];
    if (x?.payees?.length) {
      const kinds = await Promise.all(x.payees.map((p) => isVaultV2(p.to).catch(() => false)));
      out.push(`The creator's part goes to ${x.payees.map((p, i) => `${short(p.to)} (${pct(p.bps)}${kinds[i] ? ", a vault v2" : ""})`).join(", ")}.`);
    }
    if (x?.loyaltyBps) out.push(`Selling within ${Math.round(x.loyaltySecs / 3600)}h of buying adds up to ${pct(x.loyaltyBps)} more, paid to holder rewards.`);
    if (x?.refBps) out.push(`A referrer named on a trade earns ${pct(x.refBps)} of the creator's part.`);
    return out;
  },
  async stage(coin) {
    const x = coin.v4x;
    if (!x?.stages?.length) return ["This coin has one stage: its fees never change."];
    const i = coin.curve.stage, n = x.stages.length, U = coin.unit;
    const out = [`Stage ${i + 1} of ${n}.`];
    if (i + 1 >= n) return [...out, "It's at its last stage."];
    const next = x.stages[i + 1], mcap = await stageMcap(coin.address).catch(() => null);
    out.push(`The next stage starts at a market cap of ${fmtNum(Number(formatEther(next.mcap)))} ${U}${mcap != null ? `; it's ${fmtNum(Number(formatEther(mcap)))} ${U} now` : ""}.`);
    if (coin.curve.crossedAt) { const left = coin.curve.crossedAt + x.stageHold - (await chainNow()); out.push(left > 0 ? `It's above the mark; the stage moves ${mins(left)} if it holds.` : "It has held the mark: the next trade or the Latcher moves it up."); }
    out.push(`Then the fee is ${pct(next.feeBps)}: creator ${pct(next.creatorBps)}, holders ${pct(next.rewardsBps)}, burns ${pct(next.burnBps)}.`);
    return out;
  },
  async pots(coin) {
    const U = coin.unit, f = (v) => fmtNum(Number(formatEther(v)), 4);
    const [[roll, rollReady], [burn, burnReady], [pot, payReady], interval, t] = await Promise.all([
      padRead(coin.address, "rollQuote", [coin.address]), padRead(coin.address, "burnQuote", [coin.address]).catch(() => [0n, false]),
      padRead(coin.address, "payoutQuote", [coin.address]).catch(() => [0n, false]), padRead(coin.address, "ROLL_INTERVAL").then(Number).catch(() => 3600), chainNow(),
    ]);
    const cv = coin.curve;
    return [
      roll > 0n ? `Locked pool: ${f(roll)} ${U} to roll, ${rollReady ? "ready now" : mins(cv.lastBuybackTime + interval - t)}.` : "Locked pool: nothing to roll yet.",
      burn > 0n ? `Buy-and-burn: ${f(burn)} ${U}, ${burnReady ? "ready now" : mins(cv.lastBurnTime + interval - t)}.` : "Buy-and-burn: nothing in the pot.",
      pot > 0n ? `Holder rewards: ${f(pot)} ${U} in the pot, ${payReady ? "payable now" : `paid at the end of this half hour`}.` : "Holder rewards: the pot is empty.",
      `Paid out so far: ${f(cv.rewardsPaid || 0n)} ${U}. Burned: ${fmtNum(Number(formatEther(cv.burned || 0n)))} $${coin.symbol}.`,
    ];
  },
  async vaults(coin) {
    const ps = coin.v4x?.payees || [];
    if (!ps.length) return ["This coin has no fee payees beyond its creator's wallet."];
    const out = [];
    for (const p of ps) {
      if (!(await isVaultV2(p.to).catch(() => false))) { out.push(`${short(p.to)} is a wallet, not a vault: what it does with its fees isn't held to any notice.`); continue; }
      const [pending, delay, free] = await Promise.all(["exitPending", "exitDelay", "freeHype"].map((fn) => pub.readContract({ address: p.to, abi: VAULT, functionName: fn }).catch(() => null)));
      out.push(`${short(p.to)} (vault v2): ${pending ? "a value-moving request is queued" : "nothing queued"}; ${delay ? `every withdrawal waits ${Math.round(Number(delay) / 86400)} days` : "no withdrawal notice set"}${free != null ? `; ${fmtNum(Number(formatEther(free)), 4)} HYPE spendable` : ""}.`);
    }
    out.push("The Latcher reports every queued request on this page, signed, as soon as it is queued.");
    return out;
  },
  async day(coin) {
    const r = await fetch(`${SCAN_API}/coin/${coin.address}`).catch(() => null);
    if (!r?.ok) return ["LatchScan isn't answering, so I can't sum up the last day right now."];
    const s = await r.json();
    const out = [];
    if (s.vol24 != null) out.push(`Volume in the last 24 hours: ${fmtNum(s.vol24, 3)} ${coin.unit}${s.trades24 != null ? ` over ${s.trades24} trades` : ""}.`);
    if (s.change24 != null) out.push(`Price change: ${s.change24 >= 0 ? "+" : ""}${(+s.change24).toFixed(1)}%.`);
    if (s.holders != null) out.push(`Holders: ${s.holders}.`);
    return out.length ? out : ["LatchScan has no trades for this coin in the last day."];
  },
  async latcher(coin) {
    const f = await latcherFeed(coin);
    if (!f) return ["This coin's Latcher has posted nothing yet. It starts watching once Latchers are switched on for its launcher."];
    const s = f.status, out = [];
    if (s.runsRoutines) {
      const done = Object.entries(s.routines || {}).filter(([, v]) => v?.ok).map(([k, v]) => `${{ advanceStage: "stage move", payout: "holder payout", roll: "locked pool roll", buyBurn: "buy-and-burn", "hub2.connect": "connected to Hub v2", "hub2.poke": "Hub v2 price snapshot", "hub2.buyback": "Hub v2 buyback", "hub2.expire": "ended a finished lock", "hub2.run": "alliance run" }[k] || k} ${new Date(v.at * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`);
      out.push(done.length ? `Last routines: ${done.join("; ")}.` : "It hasn't needed to run a routine yet.");
      out.push(`Its gas wallet ${short(s.gasWallet)} holds ${fmtNum(+s.gasBalance, 4)} HYPE.`);
    } else out.push("It watches and reports; this launcher's routines are run by Latch's runner.");
    const ok = f.reports.filter((x) => x.check.ok).length;
    out.push(`${f.reports.length} recent reports${f.reports.length ? `, ${ok} with valid signatures for this coin` : ""}.`);
    if (f.reports[0]) out.push(`Latest: ${f.reports[0].title} (${f.reports[0].at.replace("T", " ").slice(0, 16)} UTC).`);
    return out;
  },
};

/** Answers a question (or a topic id) about `coin`. ctx.modWords: rule module names to words. */
export async function ask(coin, text, ctx = {}) {
  const id = A[text] ? text : topicOf(text);
  if (!id) return { id: null, lines: ["I answer about this coin only, from what its contracts say right now. Try one of these:", ...TOPICS.map((t) => `· ${t.q}`)] };
  try { return { id, lines: await A[id](coin, ctx) }; }
  catch (e) { return { id, lines: [`I couldn't read that from the chain just now (${e.shortMessage || e.message}). Try again in a moment.`] }; }
}
