// Compiles for Halmos: the vault with the live build's settings, and the proof contracts.
//   node build.mjs vault <node_modules> <work dir> [--live]   the vault (about 2 minutes); --live compares it with Elysium
//   node build.mjs proofs <node_modules> <work dir>           the proof contracts (seconds)
// The proofs load the vault's bytecode from the first step, so what they run is exactly what --live compared.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const [what, nm, work] = process.argv.slice(2);
const solc = createRequire(path.join(path.resolve(nm), "x.js"))("solc");
const pq = process.env.PQ_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(f, "utf8").replace(/\r\n/g, "\n");
const files = [];
const walk = (d) => { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) walk(p); else if (f.endsWith(".sol")) files.push(p); } };
walk(path.join(pq, what === "vault" ? "contracts" : "proofs"));
const rel = (f) => path.relative(pq, f).split(path.sep).join("/");
const only = process.env.ONLY; // for planted-bug builds: just this file and what it imports
const out = JSON.parse(solc.compile(JSON.stringify({
  language: "Solidity",
  sources: Object.fromEntries(files.filter((f) => !only || rel(f) === only).map((f) => [rel(f), { content: read(f) }])),
  settings: { optimizer: { enabled: true, runs: 200 }, viaIR: what === "vault", evmVersion: "cancun",
    outputSelection: { "*": { "*": ["abi", "metadata", "storageLayout", "evm.bytecode", "evm.deployedBytecode", "evm.methodIdentifiers"], "": ["ast"] } } },
}), { import: (p) => { const f = p.startsWith("@") ? path.join(nm, p) : path.join(pq, p); return fs.existsSync(f) ? { contents: read(f) } : { error: `not found: ${p}` }; } }));
const errs = (out.errors || []).filter((e) => e.severity === "error");
if (errs.length) { for (const e of errs) console.error(e.formattedMessage); process.exit(1); }
for (const [file, cs] of Object.entries(out.contracts)) for (const [name, c] of Object.entries(cs)) {
  if (what === "proofs" && !file.startsWith("proofs/")) continue;
  const d = path.join(work, "out", path.basename(file)); fs.mkdirSync(d, { recursive: true });
  const code = (b) => ({ object: "0x" + b.object, sourceMap: b.sourceMap, linkReferences: b.linkReferences, ...(b.immutableReferences ? { immutableReferences: b.immutableReferences } : {}) });
  fs.writeFileSync(path.join(d, `${name}.json`), JSON.stringify({
    abi: c.abi, bytecode: code(c.evm.bytecode), deployedBytecode: code(c.evm.deployedBytecode), methodIdentifiers: c.evm.methodIdentifiers,
    rawMetadata: c.metadata, metadata: JSON.parse(c.metadata), storageLayout: c.storageLayout, ast: out.sources[file].ast, id: out.sources[file].id }));
}
console.log(`${what}: ${files.length} files compiled with solc ${solc.version()}`);
if (process.argv.includes("--live")) {
  const rpc = async (method, params) => (await (await fetch("https://rpc.elysium.kinetiq.xyz", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()).result;
  for (const [file, name, at] of [["contracts/v2/LatchPQVaultV2.sol", "LatchPQVaultV2", "0xcdc70BE7961255AD357700547aE3FF854c3De089"], ["contracts/v2/LatchPQVaultFactoryV2.sol", "LatchPQVaultFactoryV2", "0x37167ebc315D13e760cc2B51B22dde76a7781ac5"]]) {
    const mine = Buffer.from(out.contracts[file][name].evm.deployedBytecode.object, "hex"), live = Buffer.from((await rpc("eth_getCode", [at, "latest"])).slice(2), "hex");
    const imm = Object.values(out.contracts[file][name].evm.deployedBytecode.immutableReferences).flat();
    for (const { start, length } of imm) { mine.fill(0, start, start + length); live.fill(0, start, start + length); }
    const meta = (b) => b.length - 2 - b.readUInt16BE(b.length - 2);
    const same = mine.length === live.length && mine.subarray(0, meta(mine)).equals(live.subarray(0, meta(live)));
    console.log(`${name}: ${same ? "same code as" : "DIFFERENT from"} ${at} (${mine.length} bytes, ${imm.length} constructor values set aside${mine.equals(live) ? ", source hash too" : ""})`);
    if (!same) process.exitCode = 1;
  }
}
