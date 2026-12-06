// Recompute a preflight report from its config, so what gets signed is what the checks say, whatever was sent in.
//   node preflight.mjs body "<reviewer note>" < report.json > body.json     the body to sign (sign-preflight.sh)
//   node preflight.mjs check < report.json                                 print the recomputed checks
// Runs next to a copy of app/js/preflight.js and app/js/sim/engine.js (sign-preflight.sh puts them there).
import fs from "node:fs";
import { report, canon } from "./js/preflight.js";

const [cmd, note = ""] = process.argv.slice(2);
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const cfg = input.config || input;
if (!cfg || typeof cfg !== "object" || cfg.v !== 1 || !Array.isArray(cfg.stages)) { console.error("not a preflight report or config (v1)"); process.exit(2); }
const r = await report(cfg);
if (input.configHash && input.configHash !== r.configHash) console.error(`note: the submitted config hash ${input.configHash} differs; the recomputed one is ${r.configHash}`);
if (input.checks && canon(input.checks) !== canon(r.checks)) console.error("note: the submitted checks differ from the recomputed ones; the recomputed ones are used");

if (cmd === "check") {
  for (const c of r.checks) console.log(`${c.status.padEnd(4)}  ${c.title}\n      ${c.detail}`);
  console.log(`config ${r.configHash}`);
} else if (cmd === "body") {
  if (note.length > 2000) { console.error("note too long (2,000 characters at most)"); process.exit(2); }
  console.log(JSON.stringify({ ...r, review: { by: "LatchedPad", at: new Date().toISOString().slice(0, 19) + "Z", note } }, null, 1));
} else { console.error("usage: body \"<note>\" | check   (report or config JSON on stdin)"); process.exit(2); }
