// After the mainnet vault deploy: writes the factory and implementation into the signer (DEPLOYED) and the site
// (PQVAULT_LIVE, with their code hashes), rebuilds the signer, records everything in dist/manifest.json, and sets
// the site's SIGNER hash to the new build. Edits files only; it sends nothing to any chain.
//   node scripts/apply-pq.mjs deployments/99901-pq.json
// Rehearsal deployments (chain 31337) are refused: the site reaches those through its test link instead.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { getAddress } from "viem";

const stop = (m) => { console.error(`STOP: ${m} No file was changed.`); process.exit(1); };
const file = process.argv[2];
if (!file || !fs.existsSync(file)) stop("give the deployment record, e.g. deployments/99901-pq.json.");
const d = JSON.parse(fs.readFileSync(file, "utf8"));
if (d.chainId !== 99901) stop(`chain ${d.chainId} is not Elysium mainnet; use the rehearsal's test link for the site.`);
const hex = (h) => /^0x[0-9a-f]{64}$/i.test(h || "");
if (!hex(d.factoryHash) || !hex(d.implHash)) stop("the record has no code hashes.");
const factory = getAddress(d.factory), implementation = getAddress(d.implementation);

const here = (p) => new URL(`../${p}`, import.meta.url);
const signerPath = here("signer/signer.js"), configPath = here("../app/js/config.js");
let signer = fs.readFileSync(signerPath, "utf8"), config = fs.readFileSync(configPath, "utf8");
const S0 = /const DEPLOYED = \{ 99901: [^,]*?, 99801: null \};/, C0 = /const PQVAULT_LIVE = [^\n]*\n/, H0 = /(export const SIGNER = \{ file: "latch-vault-signer\.html", sha256: ")[0-9a-f]{64}(" \};)/;
if (!S0.test(signer)) stop("signer.js has no DEPLOYED line to set.");
if (!C0.test(config) || !H0.test(config)) stop("config.js has no PQVAULT_LIVE or SIGNER line to set.");
signer = signer.replace(S0, `const DEPLOYED = { 99901: { factory: "${factory}", implementation: "${implementation}" }, 99801: null };`);
fs.writeFileSync(signerPath, signer);

execFileSync(process.execPath, [new URL("./build-signer.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")], { stdio: "inherit" });
const mpath = here("dist/manifest.json"), manifest = JSON.parse(fs.readFileSync(mpath, "utf8"));
manifest.vaults = { ...(manifest.vaults || {}), 99901: { factory, implementation, canary: getAddress(d.canary), factoryHash: d.factoryHash, implHash: d.implHash, factoryBlock: d.factoryBlock } };
fs.writeFileSync(mpath, JSON.stringify(manifest, null, 2) + "\n");

config = config.replace(C0, `const PQVAULT_LIVE = { factory: "${factory}", implementation: "${implementation}", factoryHash: "${d.factoryHash}", implHash: "${d.implHash}" };\n`)
  .replace(H0, `$1${manifest.signer.sha256}$2`);
fs.writeFileSync(configPath, config);
console.log(`set: signer DEPLOYED[99901], site PQVAULT_LIVE (factory ${factory}, implementation ${implementation}), SIGNER sha256 ${manifest.signer.sha256}`);
console.log("next: run the pq tests, then publish the site with deploy.sh (it checks the signer against the manifest).");
