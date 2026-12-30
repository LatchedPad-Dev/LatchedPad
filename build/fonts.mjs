// Self-hosted fonts (PLAN-PRIVACY P1): copies the woff2 files the pages use from the @fontsource packages (pinned by
// package-lock.json, SIL Open Font License) into dist/fonts, and writes dist/fonts.css. The pages then load no font
// from Google, so no outside server sees who opens them. Run from app/: node ../build/fonts.mjs
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
// [package, weights, styles]: the same families and weights the pages asked Google for
const FONTS = [
  ["@fontsource/instrument-serif", [400], ["normal", "italic"]],
  ["@fontsource/inter", [400, 500, 600], ["normal"]],
  ["@fontsource/ibm-plex-mono", [400, 500], ["normal"]],
  ["@fontsource/barlow-condensed", [200, 300], ["normal"]],
];
const SUBSETS = ["latin-ext", "latin"]; // latin last, as Google orders them
const out = "dist/fonts";
fs.mkdirSync(out, { recursive: true });
let css = "/* self-hosted from @fontsource (SIL Open Font License) */\n";
for (const [pkg, weights, styles] of FONTS) {
  const dir = path.dirname(require.resolve(`${pkg}/package.json`));
  for (const w of weights) for (const st of styles) {
    const f = path.join(dir, `${w}${st === "italic" ? "-italic" : ""}.css`);
    if (!fs.existsSync(f)) throw new Error(`missing ${f}`);
    // one @font-face per subset, each headed /* <font>-<subset>-<weight>-<style> */ with its unicode-range
    const blocks = fs.readFileSync(f, "utf8").split(/(?=\/\* )/).filter((b) => b.includes("@font-face"));
    for (const sub of SUBSETS) {
      const b = blocks.find((x) => new RegExp(`^/\\* [a-z-]+?-${sub}-${w}-${st} \\*/`).test(x));
      if (!b || !/unicode-range/.test(b)) throw new Error(`no ${sub} ${w} ${st} in ${f}`);
      // keep the woff2 source only, copied beside fonts.css
      const block = b.replace(/src:\s*url\(\.\/files\/([^)]+\.woff2)\)\s*format\('woff2'\)\s*,\s*url\([^)]+\)\s*format\('woff'\)/, (_, file) => {
        fs.copyFileSync(path.join(dir, "files", file), path.join(out, file));
        return `src: url(fonts/${file}) format('woff2')`;
      });
      if (/url\(\.\/files/.test(block)) throw new Error(`unexpected src in ${f}`);
      css += block.trim() + "\n";
    }
  }
}
fs.writeFileSync("dist/fonts.css", css);
console.log(`fonts: ${fs.readdirSync(out).length} files, dist/fonts.css`);
