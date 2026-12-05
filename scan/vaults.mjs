// LatchScan: post-quantum vaults. Indexes the vault factory's Deployed and LeafUsed events and every vault's own events,
// and serves:
//   /vaults                       every vault, newest first
//   /vault/<addr>                 policy, state, leaves used, pending owner requests, event history
//   /vault/<addr>/feed.xml        Atom feed of the vault's events, for alerts in any feed reader. Nothing about
//                                 the subscriber is stored.
// Off until PQ_FACTORY is set (no factory is deployed yet). Needs only a viem public client and node:sqlite.

const T = (type, name, indexed = false) => ({ type, name, indexed });
const ev = (name, inputs) => ({ type: "event", name, inputs });
const POLICY = { type: "tuple", name: "p", components: [T("bytes16", "lmsI"), T("bytes32", "lmsRoot"), T("address", "owner"), T("uint32", "delay"), T("bytes32", "freezeHead"), T("bool", "startLocked"), T("bool", "lockOnCanary")] };
const FACTORY_EVENTS = [
  ev("Deployed", [T("address", "vault", true), T("bytes32", "key", true), T("address", "owner", true), POLICY]),
  ev("LeafUsed", [T("bytes32", "key", true), T("address", "vault", true), T("uint32", "q")]),
];
const VAULT_EVENTS = [
  ev("Received", [T("address", "from", true), T("uint256", "amount")]),
  ev("Requested", [T("uint256", "id", true), T("uint8", "kind"), T("bytes32", "actionHash"), T("uint64", "readyAt"), T("bytes", "payload")]),
  ev("Executed", [T("uint256", "id", true), T("uint8", "kind"), T("bool", "pq"), T("uint32", "q")]),
  ev("Vetoed", [T("uint32", "q")]),
  ev("Frozen", [T("bytes32", "preimage")]),
  ev("Sealed", []),
  ev("Cancelled", [T("uint256", "id", true)]),
  ev("Locked", []),
  ev("LeafBurned", [T("uint32", "q")]),
];
const CANARY_EVENTS = [ev("Fired", [T("address", "by")])];
export const KINDS = ["SEND_HYPE", "SEND_ERC20", "SEND_NFT", "EXIT", "LOCK_WITHDRAW", "LOCK", "LOCK_BORROW", "LOCK_LIST", "LEND_DEPOSIT", "LEND_WITHDRAW", "CLAIM_FEES", "LAUNCH_V4", "HUB_SET_STEWARD", "HUB_MOVE_POOL_V3", "HUB_MOVE_POOL_V4", "ALLIANCE_PROPOSE", "ALLIANCE_SIGN", "ALLIANCE_CANCEL", "ALLIANCE_LEAVE"];
const kindName = (k) => KINDS[k] || `kind ${k}`;
const W = (hex, i) => hex.slice(2 + 64 * i, 2 + 64 * (i + 1));
const A = (hex, i) => "0x" + W(hex, i).slice(24);
const U = (hex, i) => BigInt("0x" + (W(hex, i) || "0"));
const hype = (x) => `${Number(x) / 1e18} HYPE`;
/** Plain words for an owner request's payload, so a request the owner did not make stands out. */
export function decodeAction(kind, payload) {
  try {
    const p = String(payload || "0x");
    switch (KINDS[kind]) {
      case "SEND_HYPE": return `send ${hype(U(p, 0))} to ${A(p, 0)}`;
      case "SEND_ERC20": return `send ${U(p, 2)} units of token ${A(p, 0)} to ${A(p, 1)}`;
      case "SEND_NFT": return `send NFT ${A(p, 0)} #${U(p, 1)} to ${A(p, 2)}`;
      case "EXIT": return `move everything to ${A(p, 0)}`;
      case "LOCK_WITHDRAW": return `withdraw lock #${U(p, 0)} to ${A(p, 1)}`;
      default: return `${(p.length - 2) / 2} bytes of instructions`;
    }
  } catch { return "instructions that could not be read"; }
}
const LEAVES = 1024, REREAD = 64n, MIN_RECEIVED = 10n ** 15n; // 0.001 HYPE
const lc = (a) => String(a).toLowerCase();
const json = (o) => JSON.stringify(o, (_, v) => (typeof v === "bigint" ? v.toString() : v));
const esc = (s) => String(s).replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]);

export function initVaults({ db, pub, factory, canary = null, start = 0n, step = 20_000n, siteBase = "https://latchedpad.com/scan" }) {
  db.exec(`
CREATE TABLE IF NOT EXISTS vaults(addr TEXT PRIMARY KEY, key TEXT, owner TEXT, lmsI TEXT, lmsRoot TEXT, delay INTEGER, freezeHead TEXT, startLocked INTEGER, lockOnCanary INTEGER, block INTEGER, ts INTEGER, tx TEXT);
CREATE TABLE IF NOT EXISTS vault_events(tx TEXT, logi INTEGER, vault TEXT, block INTEGER, ts INTEGER, name TEXT, args TEXT, PRIMARY KEY(tx, logi));
CREATE INDEX IF NOT EXISTS vault_events_v ON vault_events(vault, block, logi);
CREATE TABLE IF NOT EXISTS pq_meta(k TEXT PRIMARY KEY, v TEXT);`);
  const getM = (k) => db.prepare("SELECT v FROM pq_meta WHERE k=?").get(k)?.v;
  const setM = (k, v) => db.prepare("INSERT INTO pq_meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, String(v));
  const insVault = db.prepare("INSERT OR IGNORE INTO vaults VALUES(?,?,?,?,?,?,?,?,?,?,?,?)");
  const insEv = db.prepare("INSERT OR IGNORE INTO vault_events VALUES(?,?,?,?,?,?,?)");
  const ts = new Map();
  const blockTs = async (n) => { if (!ts.has(n)) ts.set(n, Number((await pub.getBlock({ blockNumber: BigInt(n) })).timestamp)); return ts.get(n); };

  let busy = false;
  async function sync() {
    if (busy) return;
    busy = true;
    try {
      const head = await pub.getBlockNumber({ cacheTime: 0 });
      const done = BigInt(getM("block") || String(BigInt(start) - 1n));
      // re-read the last REREAD blocks every pass; inserts are idempotent on (tx, log index), so a log moved by a reorg
      // into a range already read is still picked up
      let from = done + 1n - REREAD > BigInt(start) ? done + 1n - REREAD : BigInt(start);
      while (from <= head) {
        const to = from + step - 1n > head ? head : from + step - 1n;
        const flogs = await pub.getLogs({ address: factory, events: FACTORY_EVENTS, fromBlock: from, toBlock: to, strict: true });
        // vaults deployed in this range are included in the same pass, so their first events are not missed
        for (const l of flogs.filter((l) => l.eventName === "Deployed")) {
          const p = l.args.p;
          insVault.run(lc(l.args.vault), l.args.key, lc(l.args.owner), p.lmsI, p.lmsRoot, Number(p.delay), p.freezeHead, p.startLocked ? 1 : 0, p.lockOnCanary ? 1 : 0, Number(l.blockNumber), await blockTs(Number(l.blockNumber)), l.transactionHash);
        }
        const addrs = db.prepare("SELECT addr FROM vaults").all().map((r) => r.addr);
        const vlogs = [];
        for (let i = 0; i < addrs.length; i += 80) vlogs.push(...(await pub.getLogs({ address: addrs.slice(i, i + 80), events: VAULT_EVENTS, fromBlock: from, toBlock: to, strict: true })));
        const clogs = canary ? await pub.getLogs({ address: canary, events: CANARY_EVENTS, fromBlock: from, toBlock: to, strict: true }) : [];
        db.exec("BEGIN");
        try {
          for (const l of flogs.filter((l) => l.eventName === "LeafUsed")) insEv.run(l.transactionHash, l.logIndex, lc(l.args.vault), Number(l.blockNumber), await blockTs(Number(l.blockNumber)), "LeafUsed", json({ q: l.args.q }));
          for (const l of vlogs) if (!(l.eventName === "Received" && BigInt(l.args.amount) < MIN_RECEIVED)) insEv.run(l.transactionHash, l.logIndex, lc(l.address), Number(l.blockNumber), await blockTs(Number(l.blockNumber)), l.eventName, json(l.args || {}));
          for (const l of clogs) { setM("canaryFired", Number(l.blockNumber)); setM("canaryBy", lc(l.args.by)); }
          setM("block", to);
          db.exec("COMMIT");
        } catch (e) { db.exec("ROLLBACK"); throw e; }
        from = to + 1n;
      }
    } catch (e) { console.error("vaults sync:", e.shortMessage || e.message); }
    finally { busy = false; }
  }

  function state(v) {
    const evs = db.prepare("SELECT * FROM vault_events WHERE vault=? ORDER BY block, logi").all(v.addr).map((e) => ({ ...e, args: JSON.parse(e.args) }));
    let locked = !!v.startLocked, sealed = false, received = 0n;
    const pending = new Map();
    for (const e of evs) {
      const a = e.args;
      if (e.name === "Received") received += BigInt(a.amount);
      else if (e.name === "Requested") pending.set(String(a.id), { id: Number(a.id), kind: kindName(a.kind), action: decodeAction(Number(a.kind), a.payload), readyAt: Number(a.readyAt), actionHash: a.actionHash, payload: a.payload, block: e.block, tx: e.tx });
      else if (e.name === "Executed" && !a.pq) pending.delete(String(a.id));
      else if (e.name === "Cancelled") pending.delete(String(a.id));
      else if (e.name === "Frozen" || e.name === "Vetoed") pending.clear();
      if (e.name === "Vetoed" || e.name === "Locked") locked = true;
      if (e.name === "Sealed") sealed = true;
    }
    const canaryFired = getM("canaryFired") ? Number(getM("canaryFired")) : null;
    const ownerActive = !locked && !(v.lockOnCanary && canaryFired);
    // the factory's counter is per key, shared by every vault on that key, and only moves forward: next = max(q) + 1
    const sameKey = db.prepare("SELECT addr FROM vaults WHERE key=?").all(v.key).map((r) => r.addr);
    const qs = db.prepare(`SELECT args FROM vault_events WHERE name='LeafUsed' AND vault IN (${sameKey.map(() => "?").join(",")})`).all(...sameKey).map((r) => Number(JSON.parse(r.args).q));
    const nextLeaf = qs.length ? Math.max(...qs) + 1 : 0;
    return {
      vault: v.addr, mode: v.startLocked ? "LOCKED" : "GUARDED", owner: v.startLocked ? null : v.owner, delayHours: v.delay / 3600,
      lmsI: v.lmsI, lmsRoot: v.lmsRoot, key: v.key, freezeHead: v.freezeHead, lockOnCanary: !!v.lockOnCanary,
      deployed: { block: v.block, ts: v.ts, tx: v.tx },
      locked, sealed, ownerActive, canaryFired,
      leavesUsed: nextLeaf, leavesLeft: LEAVES - nextLeaf, sharesKeyWith: sameKey.filter((a) => a !== v.addr), receivedHype: received.toString(),
      pending: [...pending.values()],
      events: evs.map((e) => ({ name: e.name, block: e.block, ts: e.ts, tx: e.tx, logi: e.logi, args: e.args.kind !== undefined ? { ...e.args, kindName: kindName(e.args.kind), ...(e.name === "Requested" ? { action: decodeAction(Number(e.args.kind), e.args.payload) } : {}) } : e.args })),
    };
  }
  const describe = (e) => {
    const a = e.args;
    switch (e.name) {
      case "Requested": return [`Owner request #${a.id}: ${kindName(a.kind)}`, `The owner wallet asked to run ${kindName(a.kind)}: ${decodeAction(Number(a.kind), a.payload)}. It can run after ${new Date(Number(a.readyAt) * 1000).toISOString()}. If you did not ask for this, veto it with your 24 words before then.`];
      case "Executed": return [a.pq ? `Signed with the 24 words: ${kindName(a.kind)} (leaf ${a.q})` : `Owner request #${a.id} ran: ${kindName(a.kind)}`, ""];
      case "Vetoed": return [`Vetoed with the 24 words (leaf ${a.q})`, "Every pending owner request was cancelled and the owner wallet is locked out."];
      case "Frozen": return ["Freeze code used", "Every pending owner request was cancelled."];
      case "Cancelled": return [`Owner request #${a.id} cancelled`, ""];
      case "Sealed": return ["Owner wallet sealed", "The owner gave up its role. Only the 24 words can move funds now."];
      case "Locked": return ["Owner wallet locked out", ""];
      case "Received": return [`Received ${Number(BigInt(a.amount)) / 1e18} HYPE`, ""];
      case "LeafBurned": return [`Leaf ${a.q} retired unused`, "A signature that did not run was retired, so its leaf can never be used again."];
      case "LeafUsed": return [`Leaf ${a.q} used`, ""];
      default: return [e.name, ""];
    }
  };
  function feed(v) {
    const s = state(v);
    const recent = s.events.filter((e) => e.name !== "LeafUsed").slice(-100);
    const live = new Set(s.pending.map((p) => p.tx + ":" + p.id));
    const old = s.events.filter((e) => e.name === "Requested" && live.has(e.tx + ":" + e.args.id) && !recent.includes(e));
    const items = [...old, ...recent].reverse();
    const link = `${siteBase}/vault/${v.addr}`;
    const updated = new Date(((items[0]?.ts) || v.ts) * 1000).toISOString();
    return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
<title>Latch vault ${esc(v.addr)}</title>
<id>urn:latch:vault:${esc(v.addr)}</id>
<link href="${esc(link)}"/>
<updated>${updated}</updated>
${items.map((e) => { const [t, d] = describe(e); return `<entry><title>${esc(t)}</title><id>urn:latch:vault:${esc(v.addr)}:${esc(e.tx)}:${e.logi}</id><link href="${esc(link)}"/><updated>${new Date(e.ts * 1000).toISOString()}</updated><summary>${esc(d || t)} Transaction ${esc(e.tx)}.</summary></entry>`; }).join("\n")}
</feed>
`;
  }

  function route(p) {
    if (p === "/vaults") return db.prepare("SELECT addr, startLocked, owner, block, ts FROM vaults ORDER BY block DESC").all().map((v) => ({ vault: v.addr, mode: v.startLocked ? "LOCKED" : "GUARDED", owner: v.startLocked ? null : v.owner, block: v.block, ts: v.ts }));
    const m = p.match(/^\/vault\/(0x[0-9a-fA-F]{40})(\/feed\.xml)?$/);
    if (!m) return undefined;
    const v = db.prepare("SELECT * FROM vaults WHERE addr=?").get(lc(m[1]));
    if (!v) return [404, { error: "not a vault from the Latch vault factory" }];
    return m[2] ? { raw: feed(v), type: "application/atom+xml; charset=utf-8" } : state(v);
  }
  return { sync, route, state, feed };
}
