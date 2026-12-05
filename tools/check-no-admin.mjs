// Checks "no owner, no admin keys, no upgrades" three ways.
//  1. Source: scans evm/contracts for owner, role, setter, upgrade, pause, selfdestruct and delegatecall patterns and
//     prints every hit with its line, so a reader can see each one and why it is there.
//  2. Compiler: compiles evm/contracts with the repo's own settings and searches the compiler's optimized Yul for
//     delegatecall( and selfdestruct(. This is what the deployed code can actually execute; raw bytecode scans give
//     false alarms because embedded data (metadata hashes, creation code a pad carries) contains those byte values.
//  3. Chain: for every live address in evm/deployments/99901*.json it reports whether the address is an EIP-1167
//     clone (and of what), the EIP-1967 implementation and admin slots (set on upgradeable proxies), every fixed role
//     address (treasury, distributor, owner, admin), and the code hash. Records named "unused" are retired builds.
// Run from the repo root after `cd evm && npm ci`:
//   node tools/check-no-admin.mjs [--rpc https://rpc.elysium.kinetiq.xyz] [--no-chain]
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const args = process.argv.slice(2);
const RPC = args.includes("--rpc") ? args[args.indexOf("--rpc") + 1] : "https://rpc.elysium.kinetiq.xyz";
const dir = path.join(root, "evm", "contracts");
const files = fs.readdirSync(dir).filter((x) => x.endsWith(".sol"));

// ── 1. source ────────────────────────────────────────────────────────────────
const PATTERNS = [
  [/\bOwnable\b|\bonlyOwner\b|\bAccessControl\b|\bonlyRole\b/, "owner or role access control"],
  [/\bfunction\s+(set|update|change)[A-Z]\w*\s*\(/, "setter (check who may call it)"],
  [/upgradeTo|UUPS|TransparentUpgradeable|ERC1967|Initializable/, "upgrade machinery"],
  [/selfdestruct/, "selfdestruct"],
  [/delegatecall/, "delegatecall"],
  [/\bpause\(|whenNotPaused|Pausable/, "pause switch"],
];
let hits = 0;
console.log("== 1. source scan: evm/contracts (test mocks excluded)");
for (const f of files) {
  fs.readFileSync(path.join(dir, f), "utf8").split(/\r?\n/).forEach((l, i) => {
    const code = l.replace(/\/\/.*$/, "");
    for (const [re, what] of PATTERNS) if (re.test(code)) { hits++; console.log(`  ${f}:${i + 1}  [${what}]  ${l.trim().slice(0, 140)}`); }
  });
}
console.log(`  ${hits} line(s) to read. Expected: LatchPadV4 delegatecalls its fixed LatchPadV4Ext (an immutable set in the`);
console.log("  constructor and checked there); Hub.setSteward is callable only by that coin's current steward.");

// ── 2. compiler ──────────────────────────────────────────────────────────────
console.log("\n== 2. compiler check: delegatecall / selfdestruct in the optimized Yul of each contract");
const req = createRequire(path.join(root, "evm", "package.json"));
const solc = req("solc");
const nm = path.join(root, "evm", "node_modules");
const sources = Object.fromEntries(files.map((f) => [`contracts/${f}`, { content: fs.readFileSync(path.join(dir, f), "utf8") }]));
const input = { language: "Solidity", sources, settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: "cancun", outputSelection: { "*": { "*": ["irOptimized"] } } } };
const out = JSON.parse(solc.compile(JSON.stringify(input), { import: (p) => { const f = p.startsWith("@") ? path.join(nm, p) : path.join(root, "evm", p); return fs.existsSync(f) ? { contents: fs.readFileSync(f, "utf8") } : { error: "not found" }; } }));
const errs = (out.errors || []).filter((e) => e.severity === "error");
if (errs.length) { for (const e of errs) console.error(e.formattedMessage); process.exit(1); }
let found = 0;
for (const [file, cs] of Object.entries(out.contracts || {})) {
  if (!file.startsWith("contracts/")) continue;
  for (const [name, c] of Object.entries(cs)) {
    const ir = c.irOptimized || "";
    for (const op of ["delegatecall", "selfdestruct"]) {
      const re = new RegExp(`\\b${op}\\(`, "g");
      let m;
      while ((m = re.exec(ir))) {
        const objs = [...ir.slice(0, m.index).matchAll(/object\s+"([^"]+)"/g)];
        const inside = objs.length ? objs[objs.length - 1][1] : name;
        found++;
        console.log(`  ${file} ${name}: ${op} in Yul object "${inside}"`);
      }
    }
  }
}
console.log(found ? `  ${found} occurrence(s); expected only LatchPadV4 (and its base) calling LatchPadV4Ext.` : "  none");
if (args.includes("--no-chain")) process.exit(0);

// ── 3. chain ─────────────────────────────────────────────────────────────────
let id = 0;
async function rpc(method, params) {
  for (let t = 0; t < 8; t++) {
    await new Promise((res) => setTimeout(res, 250)); // stay under the public RPC's rate limit
    const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) }).catch(() => null);
    const j = r ? await r.json().catch(() => ({})) : {};
    if (j.result !== undefined) return j.result;
    // a revert is an answer (the contract has no such getter); only rate limits and network errors are retried
    if (j.error && !/rate|limit|too many|-3201[67]/i.test(`${j.error.code} ${j.error.message}`)) return null;
    await new Promise((res) => setTimeout(res, 1500 * (t + 1)));
  }
  throw new Error(`${method} failed`);
}
const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const ADMIN_SLOT = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103";
const ROLE_GETTERS = { treasury: "0x61d027b3", distributor: "0xbfe10928", owner: "0x8da5cb5b", admin: "0xf851a440" };
// record keys that name contracts Latch uses but did not write
const EXTERNAL = /^(manager|poolManager|hooks|factory|v3Factory|positions|npm|router|swapRouter|quoter|latch|whype|weth|currency\d|multicall)$/i;
const addrs = new Map();
for (const f of fs.readdirSync(path.join(root, "evm", "deployments")).filter((x) => /^99901.*\.json$/.test(x) && !/unused/.test(x))) {
  (function walk(o, k) {
    if (typeof o === "string" && /^0x[0-9a-fA-F]{40}$/.test(o)) { if (!addrs.has(o.toLowerCase())) addrs.set(o.toLowerCase(), `${f}:${k}`); }
    else if (o && typeof o === "object") for (const [kk, v] of Object.entries(o)) walk(v, kk);
  })(JSON.parse(fs.readFileSync(path.join(root, "evm", "deployments", f), "utf8")), "");
}
console.log(`\n== 3. chain: ${addrs.size} addresses from evm/deployments, via ${RPC}`);
for (const [a, where] of addrs) {
  const external = EXTERNAL.test(where.split(":")[1]);
  const code = await rpc("eth_getCode", [a, "latest"]);
  if (!code || code === "0x") { console.log(`  ${a}  ${where}  (no code: an account, not a contract)`); continue; }
  const clone = /^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/i.exec(code);
  const impl = await rpc("eth_getStorageAt", [a, IMPL_SLOT, "latest"]);
  const admin = await rpc("eth_getStorageAt", [a, ADMIN_SLOT, "latest"]);
  const roles = [];
  if (!external) for (const [name, sel] of Object.entries(ROLE_GETTERS)) {
    const r = await rpc("eth_call", [{ to: a, data: sel }, "latest"]);
    if (r && r.length === 66 && BigInt(r) !== 0n) roles.push(`${name}=0x${r.slice(26)}`);
  }
  const proxy = (impl && BigInt(impl) !== 0n) || (admin && BigInt(admin) !== 0n) ? "EIP-1967 PROXY SLOTS SET" : "no proxy slots";
  const hash = (await import("node:crypto")).createHash("sha256").update(Buffer.from(code.slice(2), "hex")).digest("hex").slice(0, 16);
  console.log(`  ${a}  ${where}${external ? "  [external: Uniswap, Montra or WHYPE, not Latch code]" : ""}`);
  console.log(`      ${clone ? "EIP-1167 clone of 0x" + clone[1] : code.length / 2 - 1 + " bytes, sha256 " + hash}; ${proxy}${roles.length ? "; fixed roles: " + roles.join(", ") : ""}`);
}
