// Compile contracts/ with solc-js (no native binaries) into build/<Name>.json {abi, bytecode}.
import fs from "node:fs";
import path from "node:path";
import solc from "solc";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const nm = process.env.NODE_MODULES || path.join(root, "node_modules");
const files = [];
(function walk(d) {
  for (const f of fs.readdirSync(d)) {
    const p = path.join(d, f);
    if (fs.statSync(p).isDirectory()) walk(p);
    else if (f.endsWith(".sol")) files.push(p);
  }
})(path.join(root, "contracts"));

const sources = Object.fromEntries(files.map((f) => [path.relative(root, f), { content: fs.readFileSync(f, "utf8") }]));
const input = {
  language: "Solidity",
  sources,
  settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: "cancun", outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } } },
};
const findImports = (p) => {
  const f = p.startsWith("@") ? path.join(nm, p) : path.join(root, p);
  return fs.existsSync(f) ? { contents: fs.readFileSync(f, "utf8") } : { error: `not found: ${p}` };
};
const out = JSON.parse(solc.compile(JSON.stringify(input), { import: findImports }));
const errs = (out.errors || []).filter((e) => e.severity === "error");
for (const e of out.errors || []) if (e.severity !== "error" && !/SPDX|pragma/.test(e.message)) console.warn(e.formattedMessage.split("\n")[0]);
if (errs.length) { for (const e of errs) console.error(e.formattedMessage); process.exit(1); }

fs.mkdirSync(path.join(root, "build"), { recursive: true });
for (const [file, cs] of Object.entries(out.contracts)) {
  if (!file.startsWith("contracts")) continue;
  for (const [name, c] of Object.entries(cs)) {
    const size = c.evm.deployedBytecode.object.length / 2;
    fs.writeFileSync(path.join(root, "build", `${name}.json`), JSON.stringify({ abi: c.abi, bytecode: "0x" + c.evm.bytecode.object }));
    console.log(`${name.padEnd(12)} ${size} bytes${size > 24576 ? "  OVER 24KB LIMIT" : ""}`);
  }
}
