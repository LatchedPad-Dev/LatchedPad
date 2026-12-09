// The preflight page: checks a preflight report (signed or not) in the browser. For a signed one it verifies the
// Ed25519 and ML-DSA-65 signatures against the release public keys, then recomputes the config hash and the checks
// with the same js/preflight.js the launch page and the signing tool use, and shows any difference.
import { chrome, esc } from "../ui.js";
import { checks as runChecks, configHash, canon, simSummary } from "../preflight.js";
import { verifyDoc } from "../preflight-verify.js";
import KEYS from "../../../release/pubkeys.json";
import { pub } from "../chain.js";
import { V4_PAD, V5_PAD, V6_PAD } from "../config.js";

await chrome("preflight");
const $ = (id) => document.getElementById(id);
const MARK = { fail: "✕", warn: "!", info: "i", pass: "✓" };
const row = (k, v) => `<li><span>${k}</span><span>${v}</span></li>`;
const verifySigs = (doc) => verifyDoc(doc, KEYS);

// The keys this page checks with come with the site. Show their fingerprints, so anyone can compare them with
// release/pubkeys.json in the public repo, or check a report without the site (release/release.mjs verify-doc).
const fp = async (bytes) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
const KEY_FP = Promise.all([fp(Uint8Array.from(KEYS.ed25519.match(/../g), (b) => parseInt(b, 16))), fp(Uint8Array.from(atob(KEYS.mldsa65), (c) => c.charCodeAt(0)))]);

// A signed report names its coin only when it was signed after launch. Check that coin on chain: its name, symbol,
// a supply no larger than the setup's (coins burn), and the launcher the setup was made for.
const ERC = ["name", "symbol", "totalSupply"].map((n) => ({ type: "function", name: n, stateMutability: "view", inputs: [], outputs: [{ type: n === "totalSupply" ? "uint256" : "string" }] }));
const VENUES = [{ type: "function", name: "venues", stateMutability: "view", inputs: [], outputs: [{ type: "address[]" }] }];
async function coinRow(c, cfg) {
  if (!c) return { ok: false, html: row("Coin", "None named. This report covers a setup, not a launched coin: on its own it says nothing about any coin you are looking at. A report signed after launch names its coin, and this page then checks that coin.") };
  const a = String(c.address || "");
  if (!/^0x[0-9a-fA-F]{40}$/.test(a) || Number(c.chainId) !== 99901) return { ok: false, html: row("Coin", "✕ not an Elysium coin address") };
  try {
    const [name, symbol, supply] = await Promise.all(ERC.map((f) => pub.readContract({ address: a, abi: ERC, functionName: f.name })));
    const pad = (await pub.readContract({ address: a, abi: VENUES, functionName: "venues" }).catch(() => [""]))[0]; // no venues(): not a v4-v6 Latch coin
    const pads = (cfg.pad === "v4" ? [V4_PAD] : [V5_PAD, V6_PAD]).filter(Boolean).map((x) => x.toLowerCase());
    const max = BigInt(String(cfg.supply).split(".")[0] || "0") * 10n ** 18n;
    const bad = [name !== cfg.name && "name", symbol !== cfg.symbol && "symbol", supply > max && "supply", !pads.includes(String(pad).toLowerCase()) && "launcher"].filter(Boolean);
    const link = `<a href="coin.html?c=${a}">${esc(a.slice(0, 8))}…${esc(a.slice(-6))}</a>`;
    return bad.length ? { ok: false, html: row("Coin", `✕ ${link} differs from this setup: ${bad.join(", ")}`) }
      : { ok: true, html: row("Coin", `✓ ${link}: name, symbol, supply and launcher match this setup. Its rules and stages are on its coin page.`) };
  } catch { return { ok: false, html: row("Coin", `✕ could not read ${esc(a)} on Elysium`) }; }
}

async function show(doc, from) {
  $("pf-res-w").hidden = false;
  const cfg = doc?.config;
  if (!cfg || doc.kind !== "latchedpad-preflight" || cfg.v !== 1) {
    $("pf-res-h").textContent = "Not a preflight report";
    $("pf-res-sub").textContent = from;
    $("pf-verdict").innerHTML = row("Format", "This file isn't a LatchedPad preflight report (v1).");
    $("pf-checks").innerHTML = ""; $("pf-sim-w").hidden = true; $("pf-cfg").textContent = "";
    return;
  }
  const sig = verifySigs(doc);
  const hash = await configHash(cfg), recomputed = runChecks(cfg);
  const hashOk = hash === doc.configHash, checksOk = canon(recomputed) === canon(doc.checks || []);
  $("pf-res-h").textContent = `${cfg.name || "Unnamed coin"}${cfg.symbol ? ` · $${cfg.symbol}` : ""}`;
  $("pf-res-sub").textContent = `${from} · ${String(cfg.pad).toUpperCase()} · ${cfg.pair === "hype" ? "HYPE pair" : cfg.pair === "latch" ? "LATCH pair" : "Latch-coin pair"} · set up ${new Date(Number(cfg.at) * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const ok = (b, yes, no) => (b ? `✓ ${yes}` : `✕ ${no}`);
  const v = [];
  if (!sig.signed) v.push(row("Signatures", "Unsigned. This is a report from the launch page. Send it to @latchedpad for a signed review."));
  else {
    v.push(row("Ed25519", ok(sig.ed, "valid, release key", "INVALID")));
    v.push(row("ML-DSA-65", ok(sig.pq, "valid, release key", "INVALID")));
    if (!sig.domain) v.push(row("Domain", "✕ not latchedpad/preflight/v1"));
    if (doc.review) v.push(row("Reviewed", `${esc(doc.review.by || "")} · ${esc(doc.review.at || "")}${doc.review.note ? `<br>${esc(doc.review.note)}` : ""}`));
    const [fe, fq] = await KEY_FP;
    v.push(row("Release keys", `Checked with the keys this site serves: Ed25519 ${fe}…, ML-DSA-65 ${fq}…. Compare them with release/pubkeys.json in the public repo, or check the file without this site: node release/release.mjs verify-doc &lt;report.json&gt; release/pubkeys.json`));
  }
  const coin = sig.signed ? await coinRow(doc.coin, cfg) : { ok: false };
  if (coin.html) v.push(coin.html);
  v.push(row("Config hash", ok(hashOk, `matches (${hash.slice(0, 16)}…)`, "does not match the setup in the report")));
  v.push(row("Checks", ok(checksOk, "recomputed here and identical", "recomputed here and different: the list below is the recomputed one")));
  if (sig.signed && sig.ed && sig.pq && hashOk && checksOk) v.unshift(row("Verdict", coin.ok ? "✓ Signed by LatchedPad for this coin and consistent with this setup." : doc.coin ? "✕ Signed, but the coin it names doesn't match this setup." : "✓ Signed by LatchedPad and consistent with this setup. It names no coin."));
  else if (sig.signed) v.unshift(row("Verdict", "✕ Don't rely on this report."));
  $("pf-verdict").innerHTML = v.join("");
  $("pf-checks").innerHTML = recomputed.map((c) => row(`${MARK[c.status]} ${esc(c.status)}`, `<b style="font-weight:500">${esc(c.title)}</b><br>${esc(c.detail)}`)).join("");
  const s = doc.sim;
  $("pf-sim-w").hidden = !s;
  if (s) {
    const again = simSummary(cfg), same = again && canon(again) === canon(s);
    const rows = [["Snipers' share at 10 min", "sniperAt10", "%"], ["Holders after 24 h", "holders", ""], ["Top 10 wallets' share", "top10", "%"], ["Stage reached", "stage", ""], ["Snipers' result, HYPE", "sniperPnl", ""], ["Holders' result, HYPE", "holderPnl", ""]];
    $("pf-sim").innerHTML = `<ul class="rulelist hk">${rows.map(([t, k, u]) => row(t, `${esc(String(s.withRules?.[k]))}${u} with these rules · ${esc(String(s.noRules?.[k]))}${u} with none`)).join("")}</ul><p class="sub" style="margin-top:10px">${esc(s.note || "")} ${same ? "Recomputed here: identical." : "Recomputed here: slightly different (browsers can round the model's maths differently). The model is not part of the signed checks' verdict."}</p>`;
  }
  $("pf-cfg").textContent = JSON.stringify(cfg, null, 1);
}

$("pf-file").addEventListener("change", async (e) => {
  const f = e.target.files?.[0];
  if (!f) return;
  try { await show(JSON.parse(await f.text()), `File: ${f.name}`); } catch { await show(null, `File: ${f.name}`); }
  $("pf-res-w").scrollIntoView({ behavior: "smooth" });
});

const rid = new URLSearchParams(location.search).get("r");
if (rid && /^[0-9a-f]{16}$/.test(rid)) {
  const r = await fetch(`preflight/${rid}.json`, { cache: "no-store" }).catch(() => null);
  if (r?.ok) await show(await r.json(), `latchedpad.com/preflight/${rid}.json`);
  else { $("pf-res-w").hidden = false; $("pf-res-h").textContent = "Report not found"; $("pf-res-sub").textContent = rid; }
}

const idx = await fetch("preflight/index.json", { cache: "no-store" }).then((r) => (r.ok ? r.json() : [])).catch(() => []);
if (Array.isArray(idx) && idx.length) {
  $("pf-list").innerHTML = idx.filter((x) => /^[0-9a-f]{16}$/.test(x.id)).map((x) => row(esc(String(x.at || "").slice(0, 10)), `<a href="preflight.html?r=${x.id}">${esc(x.name || "Unnamed")}${x.symbol ? ` · $${esc(x.symbol)}` : ""}</a><br><small>${Number(x.fail) || 0} would stop the launch · ${Number(x.warn) || 0} to look at</small>`)).join("");
}
