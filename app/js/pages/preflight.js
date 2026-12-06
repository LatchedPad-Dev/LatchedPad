// The preflight page: checks a preflight report (signed or not) in the browser. For a signed one it verifies the
// Ed25519 and ML-DSA-65 signatures against the release public keys, then recomputes the config hash and the checks
// with the same js/preflight.js the launch page and the signing tool use, and shows any difference.
import { chrome, esc } from "../ui.js";
import { checks as runChecks, configHash, canon, simSummary } from "../preflight.js";
import { verifyDoc } from "../preflight-verify.js";
import KEYS from "../../../release/pubkeys.json";

await chrome("preflight");
const $ = (id) => document.getElementById(id);
const MARK = { fail: "✕", warn: "!", info: "i", pass: "✓" };
const row = (k, v) => `<li><span>${k}</span><span>${v}</span></li>`;
const verifySigs = (doc) => verifyDoc(doc, KEYS);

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
  }
  v.push(row("Config hash", ok(hashOk, `matches (${hash.slice(0, 16)}…)`, "does not match the setup in the report")));
  v.push(row("Checks", ok(checksOk, "recomputed here and identical", "recomputed here and different: the list below is the recomputed one")));
  if (sig.signed && sig.ed && sig.pq && hashOk && checksOk) v.unshift(row("Verdict", "✓ Signed by LatchedPad and consistent with this setup."));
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
