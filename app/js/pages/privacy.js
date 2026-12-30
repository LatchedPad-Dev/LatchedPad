// The privacy page: what latchedpad.com and the wallet keep private, from js/privacy.js (the wallet page shows its part).
import { chrome, esc } from "../ui.js";
import * as PV from "../privacy.js";

await chrome("privacy");
const fill = (id, lines) => { document.getElementById(id).innerHTML = lines.map((l) => `<li>${esc(l)}</li>`).join(""); };
fill("pv-reads", [PV.reads()]);
fill("pv-site", PV.site());
fill("pv-wallet", PV.wallet().map((l) => l.replace("Lock the wallet below", "Lock the wallet on its page")));
fill("pv-latcher", PV.latcher());
fill("pv-chain", PV.chain());
