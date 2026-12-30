// LatchScan: vault v2 (pq/contracts/v2). Indexes the v2 factory's Deployed, LeafUsed and KeyRotated events and every
// vault v2's own events, and answers the same routes as vaults.mjs for v2 vaults (server.mjs asks v1 first):
//   /vault/<addr>             policy, state, signatures used, queued requests, hot key, freeze claims, event history
//   /vault/<addr>/feed.xml    Atom feed of the vault's events, so an owner request or a key change is seen in time
// A queued request (the owner wallet's, or a COMMITTED vault's) shows until it runs, is cancelled, or a veto or freeze
// voids it. Off until PQ2_FACTORY is set. Reads only.

const T = (type, name, indexed = false) => ({ type, name, indexed });
const ev = (name, inputs) => ({ type: "event", name, inputs });
const POLICY = { type: "tuple", name: "p", components: [T("uint8", "alg"), T("bytes16", "lmsI"), T("bytes32", "lmsRoot"), T("address", "owner"), T("uint32", "delay"), T("bool", "startLocked"), T("bool", "lockOnCanary"), T("bool", "committed"), T("uint128", "bounty"), T("bytes32[]", "freezeHashes")] };
const FACTORY_EVENTS = [
  ev("Deployed", [T("address", "vault", true), T("bytes32", "key", true), T("address", "owner", true), POLICY]),
  ev("LeafUsed", [T("bytes32", "key", true), T("address", "vault", true), T("uint32", "index")]),
  ev("KeyRotated", [T("address", "vault", true), T("bytes32", "key", true)]),
];
const VAULT_EVENTS = [
  ev("Received", [T("address", "from", true), T("uint256", "amount")]),
  ev("Requested", [T("uint256", "id", true), T("uint8", "kind"), T("bytes32", "actionHash"), T("uint64", "readyAt"), T("bool", "pq"), T("bytes", "payload")]),
  ev("Executed", [T("uint256", "id", true), T("uint8", "kind"), T("uint8", "signer"), T("uint32", "index")]),
  ev("Vetoed", [T("uint32", "index")]),
  ev("Frozen", [T("bytes32", "hash", true), T("address", "payee", true), T("uint256", "claim", true), T("uint256", "amount")]),
  ev("Unfrozen", []),
  ev("ClaimPaid", [T("uint256", "claim", true), T("address", "payee", true), T("uint256", "amount")]),
  ev("ClaimDisputed", [T("uint256", "claim", true)]),
  ev("BountyFunded", [T("address", "from", true), T("uint256", "amount")]),
  ev("FreezeHash", [T("bytes32", "hash", true), T("bool", "live")]),
  ev("Rotated", [T("uint8", "alg"), T("bytes16", "I"), T("bytes32", "root")]),
  ev("HotSet", [T("uint8", "alg"), T("bytes16", "I"), T("bytes32", "root"), T("uint128", "dailyHype"), T("uint16", "sellBps")]),
  ev("HotCleared", []),
  ev("Cancelled", [T("uint256", "id", true)]),
  ev("Sealed", []),
  ev("Locked", []),
  ev("LeafBurned", [T("bytes32", "key", true), T("uint32", "index")]),
];
const CANARY_EVENTS = [ev("Fired", [T("address", "by")])];
// LatchPQVaultV2's action kinds, in order (0 to 30)
export const KINDS2 = ["SEND_HYPE", "SEND_ERC20", "SEND_NFT", "EXIT", "LOCK_WITHDRAW", "LOCK", "LOCK_BORROW", "LOCK_LIST", "LEND_DEPOSIT", "LEND_WITHDRAW", "CLAIM_FEES", "LAUNCH", "HUB_SET_STEWARD", "HUB_MOVE_POOL_V3", "HUB_MOVE_POOL_V4", "ALLIANCE_PROPOSE", "ALLIANCE_SIGN", "ALLIANCE_CANCEL", "ALLIANCE_LEAVE", "BUY_CURVE", "SELL_CURVE", "SWAP_V3", "ROTATE", "SET_HOT", "CLEAR_HOT", "ADD_FREEZE", "REMOVE_FREEZE", "UNFREEZE", "ACK_FREEZE", "DISPUTE_FREEZE", "BOUNTY_WITHDRAW"];
const kindName = (k) => (Number(k) === 255 ? "VETO" : KINDS2[k] || `kind ${k}`);
const SIGNER = ["the owner wallet", "the 24 words", "the hot key"];
const W = (hex, i) => hex.slice(2 + 64 * i, 2 + 64 * (i + 1));
const A = (hex, i) => "0x" + W(hex, i).slice(24);
const U = (hex, i) => BigInt("0x" + (W(hex, i) || "0"));
const hype = (x) => `${Number(x) / 1e18} HYPE`;
/** Plain words for a queued request's payload, so a request the vault's holder did not make stands out. */
export function decodeAction2(kind, payload) {
  try {
    const p = String(payload || "0x");
    switch (KINDS2[kind]) {
      case "SEND_HYPE": return `send ${hype(U(p, 1))} to ${A(p, 0)}`;
      case "SEND_ERC20": return `send ${U(p, 2)} units of token ${A(p, 0)} to ${A(p, 1)}`;
      case "SEND_NFT": return `send NFT ${A(p, 0)} #${U(p, 1)} to ${A(p, 2)}`;
      case "EXIT": return `move everything to ${A(p, 0)}`;
      case "LOCK_WITHDRAW": return `withdraw lock #${U(p, 0)} to ${A(p, 1)}`;
      case "BUY_CURVE": return `buy ${U(p, 3)} units of coin ${A(p, 1)} on the v${U(p, 0)} curve, paying at most ${U(p, 4)}`;
      case "SELL_CURVE": return `sell ${U(p, 2)} units of coin ${A(p, 1)} on the v${U(p, 0)} curve`;
      case "SWAP_V3": return `swap ${U(p, 3)} units of ${A(p, 0)} for ${A(p, 1)} on Uniswap v3`;
      case "ROTATE": return "change the vault's signing key";
      case "SET_HOT": return `set a hot key that may spend ${hype(U(p, 3))} a day`;
      case "BOUNTY_WITHDRAW": return `withdraw ${hype(U(p, 1))} of the bounty escrow to ${A(p, 0)}`;
      default: return `${(p.length - 2) / 2} bytes of instructions`;
    }
  } catch { return "instructions that could not be read"; }
}
const LEAVES = 1024 * 1024, REREAD = 64n, MIN_RECEIVED = 10n ** 15n; // 0.001 HYPE
const lc = (a) => String(a).toLowerCase();
const json = (o) => JSON.stringify(o, (_, v) => (typeof v === "bigint" ? v.toString() : v));
const esc = (s) => String(s).replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]);

export function initVaults2({ db, pub, factory, canary = null, start = 0n, step = 20_000n, siteBase = "https://latchedpad.com/scan" }) {
  db.exec(`
CREATE TABLE IF NOT EXISTS vaults2(addr TEXT PRIMARY KEY, key TEXT, owner TEXT, alg INTEGER, lmsI TEXT, lmsRoot TEXT, delay INTEGER, startLocked INTEGER, lockOnCanary INTEGER, committed INTEGER, bounty TEXT, freezeHashes TEXT, block INTEGER, ts INTEGER, tx TEXT);
CREATE TABLE IF NOT EXISTS vault2_events(tx TEXT, logi INTEGER, vault TEXT, block INTEGER, ts INTEGER, name TEXT, args TEXT, PRIMARY KEY(tx, logi));
CREATE INDEX IF NOT EXISTS vault2_events_v ON vault2_events(vault, block, logi);
CREATE TABLE IF NOT EXISTS pq2_meta(k TEXT PRIMARY KEY, v TEXT);`);
  const getM = (k) => db.prepare("SELECT v FROM pq2_meta WHERE k=?").get(k)?.v;
  const setM = (k, v) => db.prepare("INSERT INTO pq2_meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, String(v));
  const insVault = db.prepare("INSERT OR IGNORE INTO vaults2 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const insEv = db.prepare("INSERT OR IGNORE INTO vault2_events VALUES(?,?,?,?,?,?,?)");
  const ts = new Map();
  const blockTs = async (n) => { if (!ts.has(n)) ts.set(n, Number((await pub.getBlock({ blockNumber: BigInt(n) })).timestamp)); return ts.get(n); };

  let busy = false;
  async function sync() {
    if (busy) return;
    busy = true;
    try {
      const head = await pub.getBlockNumber({ cacheTime: 0 });
      const done = BigInt(getM("block") || String(BigInt(start) - 1n));
      let from = done + 1n - REREAD > BigInt(start) ? done + 1n - REREAD : BigInt(start);
      while (from <= head) {
        const to = from + step - 1n > head ? head : from + step - 1n;
        const flogs = await pub.getLogs({ address: factory, events: FACTORY_EVENTS, fromBlock: from, toBlock: to, strict: true });
        for (const l of flogs.filter((l) => l.eventName === "Deployed")) {
          const p = l.args.p;
          insVault.run(lc(l.args.vault), l.args.key, lc(l.args.owner), Number(p.alg), p.lmsI, p.lmsRoot, Number(p.delay), p.startLocked ? 1 : 0, p.lockOnCanary ? 1 : 0, p.committed ? 1 : 0, p.bounty.toString(), json(p.freezeHashes), Number(l.blockNumber), await blockTs(Number(l.blockNumber)), l.transactionHash);
        }
        const addrs = db.prepare("SELECT addr FROM vaults2").all().map((r) => r.addr);
        const vlogs = [];
        for (let i = 0; i < addrs.length; i += 80) vlogs.push(...(await pub.getLogs({ address: addrs.slice(i, i + 80), events: VAULT_EVENTS, fromBlock: from, toBlock: to, strict: true })));
        const clogs = canary ? await pub.getLogs({ address: canary, events: CANARY_EVENTS, fromBlock: from, toBlock: to, strict: true }) : [];
        db.exec("BEGIN");
        try {
          for (const l of flogs.filter((l) => l.eventName !== "Deployed")) insEv.run(l.transactionHash, l.logIndex, lc(l.args.vault), Number(l.blockNumber), await blockTs(Number(l.blockNumber)), l.eventName, json(l.args));
          for (const l of vlogs) if (!(l.eventName === "Received" && BigInt(l.args.amount) < MIN_RECEIVED)) insEv.run(l.transactionHash, l.logIndex, lc(l.address), Number(l.blockNumber), await blockTs(Number(l.blockNumber)), l.eventName, json(l.args || {}));
          for (const l of clogs) { setM("canaryFired", Number(l.blockNumber)); setM("canaryBy", lc(l.args.by)); }
          setM("block", to);
          db.exec("COMMIT");
        } catch (e) { db.exec("ROLLBACK"); throw e; }
        from = to + 1n;
      }
    } catch (e) { console.error("vaults v2 sync:", e.shortMessage || e.message); }
    finally { busy = false; }
  }

  function state(v) {
    const evs = db.prepare("SELECT * FROM vault2_events WHERE vault=? ORDER BY block, logi").all(v.addr).map((e) => ({ ...e, args: JSON.parse(e.args) }));
    let locked = !!v.startLocked, sealed = false, frozen = false, received = 0n, key = v.key, hot = null;
    const pending = new Map(), claims = new Map();
    for (const e of evs) {
      const a = e.args;
      if (e.name === "Received") received += BigInt(a.amount);
      else if (e.name === "Requested") pending.set(String(a.id), { id: Number(a.id), kind: kindName(a.kind), by: a.pq ? "the 24 words (queued)" : "the owner wallet", action: decodeAction2(Number(a.kind), a.payload), readyAt: Number(a.readyAt), actionHash: a.actionHash, payload: a.payload, block: e.block, tx: e.tx });
      else if (e.name === "Executed" && Number(a.id) !== 0) pending.delete(String(a.id));
      else if (e.name === "Cancelled") pending.delete(String(a.id));
      else if (e.name === "Vetoed") { pending.clear(); locked = true; }
      else if (e.name === "Frozen") { pending.clear(); frozen = true; claims.set(String(a.claim), { claim: Number(a.claim), payee: a.payee, amount: a.amount, state: "open" }); }
      else if (e.name === "Unfrozen") frozen = false;
      else if (e.name === "ClaimPaid") claims.set(String(a.claim), { ...(claims.get(String(a.claim)) || { claim: Number(a.claim) }), payee: a.payee, amount: a.amount, state: "paid" });
      else if (e.name === "ClaimDisputed") { const c = claims.get(String(a.claim)); if (c) c.state = "disputed"; }
      else if (e.name === "KeyRotated") key = a.key;
      else if (e.name === "HotSet") hot = { alg: Number(a.alg), I: a.I, root: a.root, dailyHype: a.dailyHype, sellBps: Number(a.sellBps), since: e.ts };
      else if (e.name === "HotCleared") hot = null;
      if (e.name === "Locked") locked = true;
      if (e.name === "Sealed") sealed = true;
    }
    const canaryFired = getM("canaryFired") ? Number(getM("canaryFired")) : null;
    const ownerActive = !locked && !sealed && !frozen && !(v.lockOnCanary && canaryFired);
    // the factory's counter is per key, shared by every vault on that key: next = max(index) + 1
    const qs = db.prepare("SELECT args FROM vault2_events WHERE name='LeafUsed'").all().map((r) => JSON.parse(r.args)).filter((a) => a.key === key).map((a) => Number(a.index));
    const nextLeaf = qs.length ? Math.max(...qs) + 1 : 0;
    const sameKey = db.prepare("SELECT addr FROM vaults2 WHERE key=? AND addr<>?").all(key, v.addr).map((r) => r.addr);
    const freezeHashes = JSON.parse(v.freezeHashes || "[]");
    return {
      version: 2, vault: v.addr, mode: v.startLocked ? "LOCKED" : "GUARDED", committed: !!v.committed, owner: v.startLocked ? null : v.owner, delayHours: v.delay / 3600,
      alg: v.alg, lmsI: v.lmsI, lmsRoot: v.lmsRoot, key, keyAtBirth: v.key, rotated: key !== v.key, lockOnCanary: !!v.lockOnCanary,
      freezeHead: freezeHashes.length ? freezeHashes[0] : "0x" + "00".repeat(32), freezeCodes: freezeHashes.length, bountyHype: v.bounty,
      deployed: { block: v.block, ts: v.ts, tx: v.tx },
      locked, sealed, frozen, ownerActive, canaryFired, hot,
      leavesUsed: nextLeaf, leavesLeft: LEAVES - nextLeaf, leavesTotal: LEAVES, sharesKeyWith: sameKey, receivedHype: received.toString(),
      pending: [...pending.values()], claims: [...claims.values()],
      events: evs.map((e) => ({ name: e.name, block: e.block, ts: e.ts, tx: e.tx, logi: e.logi, args: e.args.kind !== undefined ? { ...e.args, kindName: kindName(e.args.kind), ...(e.name === "Requested" ? { action: decodeAction2(Number(e.args.kind), e.args.payload) } : {}) } : e.args })),
    };
  }
  const describe = (e) => {
    const a = e.args;
    switch (e.name) {
      case "Requested": return [`Queued #${a.id}: ${kindName(a.kind)}`, `${a.pq ? "The 24 words queued" : "The owner wallet asked to run"} ${kindName(a.kind)}: ${decodeAction2(Number(a.kind), a.payload)}. It can run after ${new Date(Number(a.readyAt) * 1000).toISOString()}. If you did not ask for this, veto it with your 24 words or freeze the vault before then.`];
      case "Executed": return [Number(a.id) ? `Queued #${a.id} ran: ${kindName(a.kind)}` : `Signed by ${SIGNER[a.signer] || "a key"}: ${kindName(a.kind)}`, ""];
      case "Vetoed": return [`Vetoed with the 24 words (signature ${a.index})`, "Every queued request was cancelled and the owner wallet is locked out."];
      case "Frozen": return [`Frozen by watcher ${a.payee} (claim ${a.claim})`, "Every queued request was cancelled. The owner wallet and the hot key are stopped until the 24 words unfreeze the vault."];
      case "Unfrozen": return ["Unfrozen with the 24 words", ""];
      case "ClaimPaid": return [`Freeze claim ${a.claim} paid: ${hype(a.amount)} to ${a.payee}`, ""];
      case "ClaimDisputed": return [`Freeze claim ${a.claim} disputed`, "Its bounty went back to the escrow."];
      case "BountyFunded": return [`Bounty escrow funded: ${hype(a.amount)}`, ""];
      case "FreezeHash": return [a.live ? "Freeze code added" : "Freeze code removed", ""];
      case "Rotated": case "KeyRotated": return ["Signing key changed", "The vault now signs with a new hash-based key. If you did not do this, act now."];
      case "HotSet": return [`Hot key set: up to ${hype(a.dailyHype)} a day, ${Number(a.sellBps) / 100}% of each token a day`, "If you did not do this, clear the hot key with your 24 words."];
      case "HotCleared": return ["Hot key cleared", ""];
      case "Cancelled": return [`Queued #${a.id} cancelled`, ""];
      case "Sealed": return ["Owner wallet sealed", "The owner gave up its role. Only the hash-based keys can move funds now."];
      case "Locked": return ["Owner wallet locked out", ""];
      case "Received": return [`Received ${hype(a.amount)}`, ""];
      case "LeafBurned": return [`Signature ${a.index} retired unused`, "A signature that did not run was retired, so it can never be used again."];
      case "LeafUsed": return [`Signature ${a.index} used`, ""];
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
<title>Latch vault v2 ${esc(v.addr)}</title>
<id>urn:latch:vault2:${esc(v.addr)}</id>
<link href="${esc(link)}"/>
<updated>${updated}</updated>
${items.map((e) => { const [t, d] = describe(e); return `<entry><title>${esc(t)}</title><id>urn:latch:vault2:${esc(v.addr)}:${esc(e.tx)}:${e.logi}</id><link href="${esc(link)}"/><updated>${new Date(e.ts * 1000).toISOString()}</updated><summary>${esc(d || t)} Transaction ${esc(e.tx)}.</summary></entry>`; }).join("\n")}
</feed>
`;
  }

  const list = () => db.prepare("SELECT addr, startLocked, committed, owner, block, ts FROM vaults2 ORDER BY block DESC").all().map((v) => ({ version: 2, vault: v.addr, mode: v.startLocked ? "LOCKED" : "GUARDED", committed: !!v.committed, owner: v.startLocked ? null : v.owner, block: v.block, ts: v.ts }));
  function route(p) {
    if (p === "/vaults") return list();
    const m = p.match(/^\/vault\/(0x[0-9a-fA-F]{40})(\/feed\.xml)?$/);
    if (!m) return undefined;
    const v = db.prepare("SELECT * FROM vaults2 WHERE addr=?").get(lc(m[1]));
    if (!v) return undefined;
    return m[2] ? { raw: feed(v), type: "application/atom+xml; charset=utf-8" } : state(v);
  }
  return { sync, route, state, feed, list };
}
