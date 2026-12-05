// Builds the offline signer as one HTML file with every script inlined, and writes its sha256 to the release manifest.
// Run from pq/: node scripts/build-signer.mjs   ->   dist/latch-vault-signer.html, dist/manifest.json
import fs from "node:fs";
import crypto from "node:crypto";
import { build } from "esbuild";

const here = (p) => new URL(`../${p}`, import.meta.url);
const out = await build({
  entryPoints: [here("signer/signer.js").pathname.replace(/^\/([A-Za-z]:)/, "$1")],
  bundle: true, write: false, format: "esm", minify: true, target: "es2022", platform: "browser", legalComments: "none",
});
const js = out.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
const html = fs.readFileSync(here("signer/signer.html"), "utf8").replace("/*BUNDLE*/", () => js);
fs.mkdirSync(here("dist"), { recursive: true });
fs.writeFileSync(here("dist/latch-vault-signer.html"), html);
const sha = crypto.createHash("sha256").update(html).digest("hex");
const mpath = here("dist/manifest.json");
const manifest = fs.existsSync(mpath) ? JSON.parse(fs.readFileSync(mpath, "utf8")) : {};
manifest.signer = { file: "latch-vault-signer.html", sha256: sha, bytes: Buffer.byteLength(html) };
fs.writeFileSync(mpath, JSON.stringify(manifest, null, 2) + "\n");
console.log(`dist/latch-vault-signer.html  ${Buffer.byteLength(html)} bytes  sha256 ${sha}`);
