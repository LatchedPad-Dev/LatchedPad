// Verifies LatchToken (implementation) and LatchPad on the Elysium explorer (Blockscout, Etherscan-style API).
// Sends the exact standard-JSON input the contracts were compiled from; constructor arguments are read
// back from each contract's creation transaction. Publishes source code only; nothing is signed.
import fs from "node:fs";
import path from "node:path";
import solc from "solc";
import { createPublicClient, http } from "viem";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const nm = path.join(root, "node_modules");
const API = "https://elysium.kinetiq.xyz/api";
const pub = createPublicClient({ transport: http("https://rpc.elysium.kinetiq.xyz") });
const ALL = [
  { name: "LatchToken", file: "contracts/LatchToken.sol", address: "0x19B37c8d078a0553b7794c221CF3Cf8939998f83", tx: "0x6eabcc04d4cadc831ff2095e323f177d565434b119fcb5278ba9f9da8750b770" },
  { name: "LatchPad", file: "contracts/LatchPad.sol", address: "0x587Fdf18E66eC6249270217a8d887bd4c83D38F9", tx: "0xfea6559fea7ad4d80b25a4b9efdd7a59afe3d0920b5e735e2e3222fb2b124234" },
  { name: "LatchTokenSnowball", file: "contracts/LatchTokenSnowball.sol", address: "0x8b05D4F5c7D00906FD0673dC85C8C548d0741bCf", tx: "0x0c13185e4dd253d0faf15ff578eae4d2b4d5db6715164081e31031574c3c63d0", snow: true },
  { name: "LatchPadSnowball", file: "contracts/LatchPadSnowball.sol", address: "0xe509b40f366593E8B94c1273BF5A496E5337f9AA", tx: "0x6c530587dc82895959cedb55ff989cb1800df6dba5845a65556ba5473decfcc0", snow: true },
];
// the pairing pad and its token implementation, read from deploy-pair.mjs's record once it has run
const pairRec = path.join(root, "deployments/99901-pair.json");
if (fs.existsSync(pairRec)) {
  const d = JSON.parse(fs.readFileSync(pairRec, "utf8"));
  if (d.txs) ALL.push(
    { name: "LatchTokenPair", file: "contracts/LatchTokenPair.sol", address: d.tokenImplementation, tx: d.txs.impl, set: "pair" },
    { name: "LatchPadPair", file: "contracts/LatchPadPair.sol", address: d.pad, tx: d.txs.pad, set: "pair" });
}
const bbRec = path.join(root, "deployments/99901-buyback.json");
if (fs.existsSync(bbRec)) { const d = JSON.parse(fs.readFileSync(bbRec, "utf8")); ALL.push({ name: "LatchBuyback", file: "contracts/LatchBuyback.sol", address: d.buyback, tx: d.tx, set: "buyback" }); }
const hubRec = path.join(root, "deployments/99901-hub.json");
if (fs.existsSync(hubRec)) {
  const d = JSON.parse(fs.readFileSync(hubRec, "utf8"));
  ALL.push(
    { name: "LatchHub", file: "contracts/LatchHub.sol", address: d.hub, tx: d.txs.hub, set: "hub" },
    { name: "LatchLocks", file: "contracts/LatchLocks.sol", address: d.locks, tx: d.txs.locks, set: "hub" },
    { name: "LatchLend", file: "contracts/LatchLend.sol", address: d.lend, tx: d.txs.lend, set: "hub" },
    { name: "LatchAlliances", file: "contracts/LatchAlliances.sol", address: d.alliances, tx: d.txs.alliances, set: "hub" });
}
const v3Rec = path.join(root, "deployments/99901-v3.json");
if (fs.existsSync(v3Rec)) {
  const d = JSON.parse(fs.readFileSync(v3Rec, "utf8"));
  for (const [n, a] of Object.entries(d.rules)) ALL.push({ name: n, file: "contracts/LatchRules.sol", address: a, tx: d.txs[n], set: "v3" });
  ALL.push({ name: "LatchTokenV3", file: "contracts/LatchTokenV3.sol", address: d.tokenImplementation, tx: d.txs.LatchTokenV3, set: "v3" },
    { name: "LatchPadV3", file: "contracts/LatchPadV3.sol", address: d.pad, tx: d.txs.LatchPadV3, set: "v3" });
  if (d.zap) ALL.push({ name: "LatchZap", file: "contracts/LatchZap.sol", address: d.zap, tx: d.txs.LatchZap, set: "v3" });
}
// the second v3 launcher (pool at launch): a new pad and zap; it reuses the rules and token implementation above
const v3bRec = path.join(root, "deployments/99901-v3b.json");
if (fs.existsSync(v3bRec)) {
  const d = JSON.parse(fs.readFileSync(v3bRec, "utf8"));
  ALL.push({ name: "LatchPadV3", file: "contracts/LatchPadV3.sol", address: d.pad, tx: d.txs.LatchPadV3, set: "v3b" },
    { name: "LatchZap", file: "contracts/LatchZap.sol", address: d.zap, tx: d.txs.LatchZap, set: "v3b" });
}
// node scripts/verify.mjs            v1 contracts
// node scripts/verify.mjs snowball   the Snowball pad and its token implementation
// node scripts/verify.mjs pair       the pairing pad and its token implementation
const SET = process.argv.includes("snowball") ? "snowball" : process.argv.includes("pair") ? "pair" : process.argv.includes("buyback") ? "buyback" : process.argv.includes("hub") ? "hub" : process.argv.includes("v3b") ? "v3b" : process.argv.includes("v3") ? "v3" : "v1";
const TARGETS = ALL.filter((t) => (t.set || (t.snow ? "snowball" : "v1")) === SET);

// every source the compiler sees, imports included, keyed as the compiler keyed them
const sources = {};
const resolve = (p) => (p.startsWith("@") ? path.join(nm, p) : path.join(root, p));
(function collect(key) {
  if (sources[key]) return;
  const text = fs.readFileSync(resolve(key), "utf8");
  sources[key] = { content: text };
  for (const m of text.matchAll(/import\s+(?:[^"']*from\s+)?["']([^"']+)["']/g)) {
    let dep = m[1];
    if (dep.startsWith(".")) dep = path.posix.normalize(path.posix.join(path.posix.dirname(key), dep));
    collect(dep);
  }
})("contracts/LatchToken.sol");
const walkAll = (key) => (function walk(key) { if (!sources[key]) { const text = fs.readFileSync(resolve(key), "utf8"); sources[key] = { content: text }; for (const m of text.matchAll(/import\s+(?:[^"']*from\s+)?["']([^"']+)["']/g)) { let dep = m[1]; if (dep.startsWith(".")) dep = path.posix.normalize(path.posix.join(path.posix.dirname(key), dep)); walk(dep); } } })(key);
for (const t of TARGETS) walkAll(t.file);
for (const f of fs.readdirSync(path.join(root, "contracts")).filter((f) => f.endsWith(".sol"))) walkAll(`contracts/${f}`);
const settings = { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: "cancun", outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } } };
const input = { language: "Solidity", sources, settings };

// sanity: this input must reproduce the deployed bytecode
const out = JSON.parse(solc.compile(JSON.stringify(input), { import: (p) => ({ error: `missing ${p}` }) }));
const errs = (out.errors || []).filter((e) => e.severity === "error");
if (errs.length) { console.error(errs.map((e) => e.formattedMessage).join("\n")); process.exit(1); }
const version = "v" + solc.version().replace(".Emscripten.clang", "");
console.log("compiler", version, "· sources", Object.keys(sources).length);

for (const t of TARGETS) {
  const c = out.contracts[t.file][t.name];
  const creation = "0x" + c.evm.bytecode.object;
  const tx = await pub.getTransaction({ hash: t.tx });
  if (!tx.input.startsWith(creation)) { console.error(`${t.name}: compiled bytecode doesn't match the deploy transaction; not submitting.`); continue; }
  const args = tx.input.slice(creation.length);
  const body = new URLSearchParams({ module: "contract", action: "verifysourcecode", codeformat: "solidity-standard-json-input", contractaddress: t.address, contractname: `${t.file}:${t.name}`, compilerversion: version, sourceCode: JSON.stringify(input), constructorArguements: args });
  const already = await fetch(`${API}?module=contract&action=getsourcecode&address=${t.address}`).then((x) => x.json()).catch(() => null);
  if (already?.result?.[0]?.ContractName) { console.log(`${t.name}: already verified as ${already.result[0].ContractName}`); continue; }
  let r = "";
  for (let attempt = 1; attempt <= 8; attempt++) {
    r = await fetch(API, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body }).then((x) => x.text()).catch((e) => String(e));
    if (!/too busy|timeout|429|Too Many/i.test(r)) break;
    console.log(`${t.name}: explorer busy, retrying (${attempt}/8)`); await new Promise((z) => setTimeout(z, 20000));
  }
  console.log(`${t.name} submit:`, r.slice(0, 300));
  let guid = null; try { guid = JSON.parse(r).result; } catch {}
  if (!guid || /error|fail/i.test(String(guid)) && !/^[0-9a-f-]{20,}$/i.test(String(guid))) continue;
  for (let i = 0; i < 20; i++) {
    await new Promise((s) => setTimeout(s, 5000));
    const s = await fetch(`${API}?module=contract&action=checkverifystatus&guid=${encodeURIComponent(guid)}`).then((x) => x.text());
    console.log(`${t.name} status:`, s.slice(0, 200));
    if (!/pending|queue|too busy|timeout/i.test(s)) break;
  }
}
