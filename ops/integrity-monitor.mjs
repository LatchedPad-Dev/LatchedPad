// Integrity monitor for latchedpad.com, run every 15 minutes from a second host (ops-host). Records the TLS protocol
// and key-exchange group, the certificate's type and expiry, the security headers, the 404 page, which of a short
// list of ports answer, and the SHA-256 of every served file. Any change from the last run raises an alert, except
// file changes that match a release manifest signed with both release keys (a normal deploy).
//   node ops/integrity-monitor.mjs            one run (the systemd timer runs it every 15 minutes)
// Env: SITE (https://latchedpad.com), STATE_FILE, PUBKEYS (release/pubkeys.json), RELEASE_TOOL (path to release.mjs),
//      ALERT_WEBHOOK, ALERT_NTFY, PORTS (22,80,443,3000,8080,18700,18701,18702)
import fs from "node:fs";
import net from "node:net";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

const SITE = (process.env.SITE || "https://latchedpad.com").replace(/\/$/, "");
const HOST = new URL(SITE).hostname;
const STATE = process.env.STATE_FILE || new URL("./integrity-state.json", import.meta.url).pathname;
const PORTS = (process.env.PORTS || "22,80,443,3000,8080,18700,18701,18702").split(",").map(Number);
const PAGES = ["/", "/index.html", "/launch.html", "/coin.html", "/connect.html", "/scan.html", "/simulation.html", "/scan", "/simulation"];
const HEADERS = ["content-security-policy", "strict-transport-security", "x-content-type-options", "referrer-policy", "x-frame-options", "server"];
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const log = (...a) => console.log(new Date().toISOString(), ...a);

async function alert(text) {
  log("ALERT", text);
  if (process.env.ALERT_WEBHOOK) await fetch(process.env.ALERT_WEBHOOK, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, content: text }) }).catch(() => {});
  if (process.env.ALERT_NTFY) await fetch(process.env.ALERT_NTFY, { method: "POST", headers: { Title: "latchedpad.com changed" }, body: text }).catch(() => {});
}

function tls() {
  let out = "";
  try { out = execFileSync("sh", ["-c", `openssl s_client -connect ${HOST}:443 -servername ${HOST} -brief </dev/null 2>&1`], { timeout: 15000 }).toString(); }
  catch (e) { out = String(e.stdout || ""); }
  const pick = (re) => (out.match(re) || [])[1]?.trim() || null;
  let cert = {};
  try {
    const pem = execFileSync("sh", ["-c", `openssl s_client -connect ${HOST}:443 -servername ${HOST} </dev/null 2>/dev/null | openssl x509 -noout -enddate -text`], { timeout: 15000 }).toString();
    cert = { expires: (pem.match(/notAfter=(.*)/) || [])[1], key: (pem.match(/Public Key Algorithm: (.*)/) || [])[1]?.trim(), issuer: (pem.match(/Issuer: (.*)/) || [])[1]?.trim() };
  } catch {}
  return { protocol: pick(/Protocol version: (.*)/), group: pick(/(?:Negotiated TLS1\.3 group|Server Temp Key|Peer Temp Key): (.*)/), cipher: pick(/Ciphersuite: (.*)/), cert };
}
const port = (p) => new Promise((r) => { const s = net.connect({ host: HOST, port: p, timeout: 3000 }); s.on("connect", () => { s.destroy(); r(true); }); s.on("timeout", () => { s.destroy(); r(false); }); s.on("error", () => r(false)); });

async function files() {
  // the file list: from the signed manifest when there is one, else the pages and every asset they reference
  const out = {};
  let list = [];
  const man = await fetch(`${SITE}/release/manifest.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (man?.files) list = Object.keys(man.files).map((f) => "/" + f);
  else {
    const seen = new Set(PAGES);
    for (const p of PAGES) {
      const html = await fetch(SITE + p).then((r) => r.text()).catch(() => "");
      for (const m of html.matchAll(/(?:src|href)="(\/?[^"#?:]+\.(?:js|css|png|jpg|webp|svg|woff2|json))"/g)) seen.add(m[1].startsWith("/") ? m[1] : "/" + m[1]);
    }
    list = [...seen];
  }
  for (const f of [...new Set([...PAGES, ...list])]) { const r = await fetch(SITE + f).catch(() => null); out[f] = r?.ok ? sha(Buffer.from(await r.arrayBuffer())) : `HTTP ${r?.status ?? "error"}`; }
  return { files: out, manifest: man };
}

function manifestValid(man) {
  // both signatures must verify against the pinned public keys (release.mjs does the check)
  if (!man?.signatures) return false;
  const tool = process.env.RELEASE_TOOL || new URL("../release/release.mjs", import.meta.url).pathname;
  const keys = process.env.PUBKEYS || new URL("../release/pubkeys.json", import.meta.url).pathname;
  if (!fs.existsSync(tool) || !fs.existsSync(keys)) return false;
  const tmp = `/tmp/latch-manifest-${process.pid}.json`;
  fs.writeFileSync(tmp, JSON.stringify(man));
  try { execFileSync("node", [tool, "verify", tmp, SITE, keys], { timeout: 120000, stdio: "pipe" }); return true; } catch { return false; } finally { fs.rmSync(tmp, { force: true }); }
}

const head = await fetch(SITE + "/").catch(() => null);
const nf = await fetch(SITE + "/this-page-does-not-exist-" + Date.now() % 1000).catch(() => null);
const { files: fh, manifest } = await files();
const now = {
  tls: tls(),
  headers: Object.fromEntries(HEADERS.map((h) => [h, head?.headers.get(h) ?? null])),
  notFound: { status: nf?.status ?? null, body: nf ? sha(Buffer.from(await nf.arrayBuffer())) : null },
  ports: Object.fromEntries(await Promise.all(PORTS.map(async (p) => [p, await port(p)]))),
  files: fh,
};
const prev = (() => { try { return JSON.parse(fs.readFileSync(STATE, "utf8")); } catch { return null; } })();
if (!prev) log(`baseline: ${Object.keys(now.files).length} files, TLS ${now.tls.protocol} ${now.tls.group}, cert ${now.tls.cert.key} until ${now.tls.cert.expires}, open ports ${Object.entries(now.ports).filter(([, o]) => o).map(([p]) => p).join(",")}`);
else {
  const diffs = [];
  for (const k of ["tls", "headers", "notFound", "ports"]) if (JSON.stringify(prev[k]) !== JSON.stringify(now[k])) diffs.push(`${k}: ${JSON.stringify(prev[k])} -> ${JSON.stringify(now[k])}`);
  const changed = [...new Set([...Object.keys(prev.files), ...Object.keys(now.files)])].filter((f) => prev.files[f] !== now.files[f]);
  if (changed.length) {
    if (manifestValid(manifest)) log(`${changed.length} files changed, matching a release signed with both keys`);
    else diffs.push(`${changed.length} files changed without a valid signed release: ${changed.slice(0, 8).join(", ")}${changed.length > 8 ? "…" : ""}`);
  }
  const days = now.tls.cert.expires ? (Date.parse(now.tls.cert.expires) - Date.now()) / 86400_000 : null;
  if (days !== null && days < 14) diffs.push(`certificate expires in ${days.toFixed(1)} days`);
  if (diffs.length) await alert(`latchedpad.com changed:\n- ${diffs.join("\n- ")}`);
  else log("no change");
}
fs.writeFileSync(STATE, JSON.stringify(now, null, 1));
