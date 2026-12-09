// Checks that the source of every Latch contract on Elysium is in this repo, exactly as the explorer published it.
//   node tools/check-deployed-sources.mjs
// Reads every address in evm/deployments/99901-*.json, fetches the verified source from the Elysium explorer
// (Blockscout checked when it was published that it compiles to the code on chain) and compares each contract's own
// file with evm/contracts/ or, for a contract deployed from an older version of a file, with evm/deployed-src/.
// Prints one line per contract and exits 1 if a contract's own file is in neither place or isn't published.
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const API = "https://elysium.kinetiq.xyz/api";
const norm = (s) => s.replace(/\r\n/g, "\n");

// every file in evm/deployed-src, by name
const archived = new Map();
const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith(".sol")) { const k = e.name; archived.set(k, [...(archived.get(k) || []), p]); } } };
walk(path.join(root, "evm/deployed-src"));

const recs = fs.readdirSync(path.join(root, "evm/deployments")).filter((f) => /^99901.*\.json$/.test(f) && !/unused|noburn/.test(f));
const addrs = new Set();
const collect = (o) => { for (const v of Object.values(o)) { if (typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) && !/^0x0{40}$/.test(v)) addrs.add(v.toLowerCase()); else if (v && typeof v === "object") collect(v); } };
for (const f of recs) collect(JSON.parse(fs.readFileSync(path.join(root, "evm/deployments", f), "utf8")));

let bad = 0;
for (const a of [...addrs].sort()) {
  const r = (await (await fetch(`${API}?module=contract&action=getsourcecode&address=${a}`)).json()).result?.[0] || {};
  const name = r.ContractName || "";
  if (!/^(Latch|Rule)/.test(name)) continue; // Uniswap, WHYPE, the bridge, wallets: not Latch's
  let src = (r.SourceCode || "").trim();
  if (!src) { console.log(`${a}  ${name}  NOT PUBLISHED`); bad++; continue; }
  if (src.startsWith("{{")) src = src.slice(1, -1);
  let files;
  try { files = JSON.parse(src).sources; } catch { files = { [r.ContractFileName || `contracts/${name}.sol`]: { content: src } }; }
  const own = r.ContractFileName && files[r.ContractFileName] ? r.ContractFileName
    : Object.keys(files).find((k) => new RegExp(`\\bcontract\\s+${name}\\b`).test(files[k].content));
  const body = norm(files[own].content);
  const inRepo = path.join(root, "evm", own);
  let where = null;
  if (fs.existsSync(inRepo) && norm(fs.readFileSync(inRepo, "utf8")) === body) where = `evm/${own}`;
  else for (const p of archived.get(path.basename(own)) || []) if (norm(fs.readFileSync(p, "utf8")) === body) where = path.relative(root, p).replace(/\\/g, "/");
  console.log(`${a}  ${name.padEnd(22)} ${where ? `matches ${where}` : `DIFFERS from evm/${own} and anything in evm/deployed-src`}`);
  if (!where) bad++;
}
console.log(bad ? `${bad} contract(s) without their exact source here` : "every Latch contract's own source is here exactly as published");
process.exit(bad ? 1 : 0);
