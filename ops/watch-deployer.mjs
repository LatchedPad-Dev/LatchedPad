// Deploy-key watcher. The deploy key is treasury on the Latch pads and LatchLocks and distributor on LatchBuyback,
// so any transaction from it that the runner did not write to its tx log raises an alert.
// It reads the key's pending nonce twice a second; each new nonce must have a matching {from, nonce} line in TXLOG
// (the runner writes the line before it broadcasts). A nonce with no line is an alert, sent as soon as the
// transaction reaches the RPC, usually before or within a few blocks of inclusion (Elysium makes about ten a second).
//   node ops/watch-deployer.mjs
// Env: RPC, DEPLOYER, TXLOG (the runner's log), POLL_MS (500), ALERT_WEBHOOK (POSTs {text, content}: Slack and
// Discord), ALERT_NTFY (an ntfy.sh topic URL), STATE_FILE (default ./watch-deployer.json)
import fs from "node:fs";
import { createPublicClient, http, formatEther } from "viem";

const RPC = process.env.RPC || "https://rpc.elysium.kinetiq.xyz";
const DEPLOYER = (process.env.DEPLOYER || "0xA37a48C9e395760ffA1d142576d927A4949Acf1f").toLowerCase();
const TXLOG = process.env.TXLOG || "/srv/latch/runner-txlog.jsonl";
const POLL_MS = Number(process.env.POLL_MS || 500);
const STATE = process.env.STATE_FILE || new URL("./watch-deployer.json", import.meta.url).pathname;
const pub = createPublicClient({ transport: http(RPC, { retryCount: 2, retryDelay: 500, timeout: 10_000 }) });
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function alert(text) {
  log("ALERT", text);
  const sends = [];
  if (process.env.ALERT_WEBHOOK) sends.push(fetch(process.env.ALERT_WEBHOOK, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, content: text }) }));
  if (process.env.ALERT_NTFY) sends.push(fetch(process.env.ALERT_NTFY, { method: "POST", headers: { Title: "Latch deploy key", Priority: "urgent" }, body: text }));
  for (const r of await Promise.allSettled(sends)) if (r.status === "rejected") log("alert delivery failed:", r.reason?.message);
}

/** The nonces the runner logged for the deploy key. */
function logged() {
  const out = new Set();
  let txt = "";
  try { txt = fs.readFileSync(TXLOG, "utf8"); } catch { return out; }
  for (const line of txt.split("\n")) { try { const j = JSON.parse(line); if (String(j.from).toLowerCase() === DEPLOYER) out.add(Number(j.nonce)); } catch {} }
  return out;
}

/** Best effort: the hash of the deploy key's transaction with this nonce, from the newest blocks. */
async function findTx(nonce, head) {
  for (let b = head; b > head - 60n && b >= 0n; b--) {
    const blk = await pub.getBlock({ blockNumber: b, includeTransactions: true }).catch(() => null);
    const tx = blk?.transactions.find((t) => t.from.toLowerCase() === DEPLOYER && t.nonce === nonce);
    if (tx) return { hash: tx.hash, to: tx.to, value: tx.value, block: b };
  }
  return null;
}

let seen = (() => { try { return JSON.parse(fs.readFileSync(STATE, "utf8")).nonce; } catch { return null; } })();
log(`watching ${DEPLOYER} on ${RPC} · tx log ${TXLOG}`);
let errs = 0;
for (;;) {
  try {
    const n = await pub.getTransactionCount({ address: DEPLOYER, blockTag: "pending" });
    errs = 0;
    if (seen === null) { seen = n; log(`starting at nonce ${n}`); }
    if (n < seen) { await alert(`deploy key nonce went back from ${seen} to ${n} (RPC switched or reorg?)`); seen = n; }
    if (n > seen) {
      const ok = logged(), head = await pub.getBlockNumber().catch(() => 0n);
      for (let k = seen; k < n; k++) {
        if (ok.has(k)) { log(`nonce ${k}: in the runner's log`); continue; }
        await alert(`UNLOGGED transaction from the Latch deploy key ${DEPLOYER}, nonce ${k}, seen at block ${head}`);
        findTx(k, head).then((tx) => tx && alert(`deploy key nonce ${k}: ${tx.hash} to ${tx.to}, ${formatEther(tx.value)} HYPE, block ${tx.block}`)).catch(() => {});
      }
      seen = n;
    }
    fs.writeFileSync(STATE, JSON.stringify({ nonce: seen, at: Date.now() }));
  } catch (e) {
    if (++errs === 20) await alert(`deploy-key watcher can't read the chain (${e.shortMessage || e.message}); it keeps trying`);
    await sleep(Math.min(10_000, 500 * errs));
  }
  await sleep(POLL_MS);
}
