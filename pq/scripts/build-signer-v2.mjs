// Builds the vault v2 signers as single HTML files with every script inlined, and records their sha256 in the release
// manifest. The v1 signer (build-signer.mjs) is untouched.
// Run from pq/: node scripts/build-signer-v2.mjs  ->  dist/latch-vault-signer-v2.html, dist/latch-hot-signer.html
import fs from "node:fs";
import crypto from "node:crypto";
import { build } from "esbuild";

const here = (p) => new URL(`../${p}`, import.meta.url);
const path = (p) => here(p).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const mpath = here("dist/manifest.json");
fs.mkdirSync(here("dist"), { recursive: true });
const manifest = fs.existsSync(mpath) ? JSON.parse(fs.readFileSync(mpath, "utf8")) : {};
for (const [name, js, html, file] of [
  ["signerV2", "signer/signer-v2.js", "signer/signer-v2.html", "latch-vault-signer-v2.html"],
  ["hotSigner", "signer/hot.js", "signer/hot.html", "latch-hot-signer.html"],
]) {
  const out = await build({ entryPoints: [path(js)], bundle: true, write: false, format: "esm", minify: true, target: "es2022", platform: "browser", legalComments: "none" });
  const code = out.outputFiles[0].text.replace(/<\/script/gi, "<\/script");
  const page = fs.readFileSync(here(html), "utf8").replace("/*BUNDLE*/", () => code);
  fs.writeFileSync(here(`dist/${file}`), page);
  const sha = crypto.createHash("sha256").update(page).digest("hex");
  manifest[name] = { file, sha256: sha, bytes: Buffer.byteLength(page) };
  console.log(`dist/${file}  ${Buffer.byteLength(page)} bytes  sha256 ${sha}`);
}
fs.writeFileSync(mpath, JSON.stringify(manifest, null, 2) + "\n");
