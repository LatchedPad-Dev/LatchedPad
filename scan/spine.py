"""LatchScan findings, kept on the Tree of Life spine (o7spine_v1, unchanged).

Every ten minutes the detectors read the markets index (market.db, read only) and file what they can verify:
  bundle    three or more wallets bought a new Elysium coin inside its first two seconds
  sniper    a wallet that bought inside the first two seconds of three or more new Elysium coins this week
  dump      one sell that took 40% or more off an Elysium coin's price
  collapse  a coin on any chain that fell 90% or more from its high of the last seven days
A finding is filed once: in a hash-chained ledger (every finding, kept), and in its chain's spine memory, under the exact key
chain|subject|address|kind, with its kind, severity and chain as fields and, as its route, the walk of the checks that
verified it (Netzach observes the chain, Hod computes the measure, Geburah judges it, Chesed gathers the wallets).
Measured on this entry format: one memory recalls 128 findings at 98.4% exact (fields 100%) and falls off past that, so each
chain's memory is sharded by key hash, 128 entries a shard, and the spine's metabolism (decay unless recalled, keep the
heaviest) holds every shard at that size whatever its age. A recall reads the vectors; the ledger supplies the evidence.
Serves 127.0.0.1:18702 under /api/s.  Env: DATA (./data), MARKET_DB, PORT, SHARDS (16)"""
import hashlib, json, os, re, sqlite3, sys, threading, time
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import o7spine_v1 as S

DATA = os.environ.get("DATA", os.path.join(os.path.dirname(os.path.abspath(__file__)), "data"))
MDB = os.environ.get("MARKET_DB", os.path.join(DATA, "market.db"))
DIR = os.path.join(DATA, "spine"); os.makedirs(DIR, exist_ok=True)
LEDGER = os.path.join(DIR, "ledger.jsonl")
PORT = int(os.environ.get("PORT", 18702))
SHARDS = int(os.environ.get("SHARDS", 16))
PER_SHARD = 128
THRESHOLD = 0.2
CHAINS = ["elysium", "solana", "ethereum", "robinhood"]
# the checks behind each kind, as walks from Malkuth: 18 Malkuth-Netzach (observe), 16 Netzach-Hod (compute),
# 12 Hod-Geburah (judge), 8 Geburah-Chesed (gather the wallets), 10 Netzach-Chesed, 20 Malkuth-Hod
ROUTES = {"bundle": [18, 16, 12, 8], "sniper": [18, 10, 8], "dump": [18, 16, 12], "collapse": [20, 12]}
lock = threading.Lock()


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


# ── memories ────────────────────────────────────────────────────────────────
def shard_of(key):
    return int(hashlib.sha256(("ls-shard:" + key).encode()).hexdigest(), 16) % SHARDS


def path(chain, i):
    return os.path.join(DIR, "%s-%02d.json" % (chain, i))


def load(chain, i):
    m = S.SpineMemory("%s-%02d" % (chain, i), max_entries=PER_SHARD)
    p = path(chain, i)
    if os.path.exists(p):
        d = json.load(open(p))
        m.head, m.index = d["head"], d["index"]
        for e in m.index:
            m._file(e)  # the vectors are rebuilt from the index, as consolidate does
    return m


MEM = {c: [load(c, i) for i in range(SHARDS)] for c in CHAINS}


def save(m):
    chain, i = m.name.rsplit("-", 1)
    tmp = path(chain, int(i)) + ".tmp"
    json.dump({"head": m.head, "index": m.index}, open(tmp, "w"))
    os.replace(tmp, path(chain, int(i)))


ledger_head, ledger_keys = "0" * 64, {}
if os.path.exists(LEDGER):
    for line in open(LEDGER):
        e = json.loads(line)
        ledger_keys[e["key"]] = e
        ledger_head = e["h"]


def file_finding(chain, subject, addr, kind, severity, evidence, ts):
    """file one verified finding, once"""
    global ledger_head
    key = "%s|%s|%s|%s" % (chain, subject, addr, kind)
    if key in ledger_keys:
        return False
    rec = {"key": key, "chain": chain, "subject": subject, "addr": addr, "kind": kind, "severity": severity,
           "evidence": evidence, "ts": ts, "route": ROUTES[kind], "prev": ledger_head}
    rec["h"] = hashlib.sha256((ledger_head + json.dumps({k: rec[k] for k in sorted(rec) if k not in ("h", "prev")}, sort_keys=True)).encode()).hexdigest()
    with open(LEDGER, "a") as f:
        f.write(json.dumps(rec) + "\n")
    ledger_head, ledger_keys[key] = rec["h"], rec
    m = MEM[chain][shard_of(key)]
    m.write(key, ROUTES[kind], {"kind": kind, "severity": severity, "chain": chain, "status": "verified"}, source="latchscan")
    save(m)
    return True


def recall(key):
    chain = key.split("|", 1)[0]
    if chain not in MEM:
        return None
    m = MEM[chain][shard_of(key)]
    r = m.recall(key, threshold=THRESHOLD)
    if r:
        m.mark_recalled(key)
    return r


def findings_for(chain, subject, addr):
    """what the spine recalls for a coin or wallet, with the ledger's evidence beside it"""
    out = []
    for kind in ROUTES:
        key = "%s|%s|%s|%s" % (chain, subject, addr, kind)
        r = recall(key)
        led = ledger_keys.get(key)
        if r is None and led is None:
            continue
        out.append({"kind": kind, "recalled": bool(r), "fields": r["fields"] if r else None, "route": r["route"] if r else None,
                    "walk": r["word"] if r else None, "nodes": S.nodes_of(r["word"]) if r else None,
                    "confidence": r["confidence"] if r else None, "vector": r["vector"] if r else None,
                    "severity": led["severity"] if led else (r["fields"]["severity"] if r else None),
                    "evidence": led["evidence"] if led else None, "ts": led["ts"] if led else None, "hash": led["h"] if led else None})
    return out


# ── detectors ───────────────────────────────────────────────────────────────
def mdb():
    c = sqlite3.connect("file:%s?mode=ro" % MDB, uri=True, timeout=30)
    c.row_factory = sqlite3.Row
    return c


def hexb(b):
    return "0x" + bytes(b).hex() if b else None


def detect():
    t0, n = time.time(), 0
    db = mdb()
    now = int(time.time())
    lo = db.execute("SELECT MIN(block) b FROM swaps").fetchone()["b"]
    if lo is None:
        return 0
    # Elysium launches we saw from their first swap (not the window's edge): who bought in the first two seconds
    firsts = db.execute("""SELECT s.pid, MIN(s.block) b0, p.id, p.base, t.supply FROM swaps s JOIN pools p ON p.pid=s.pid
        LEFT JOIN tokens t ON t.chain='elysium' AND t.addr=p.base GROUP BY s.pid HAVING b0 > ?""", (lo + 3000,)).fetchall()
    early = {}  # wallet -> set of coins bought in the first two seconds
    for f in firsts:
        rows = db.execute("SELECT trader, base, ts, block FROM swaps WHERE pid=? AND block BETWEEN ? AND ? AND buy=1 AND trader IS NOT NULL",
                          (f["pid"], f["b0"], f["b0"] + 20)).fetchall()
        wallets = {}
        for r in rows:
            wallets[hexb(r["trader"])] = wallets.get(hexb(r["trader"]), 0) + r["base"]
            early.setdefault(hexb(r["trader"]), set()).add(f["base"])
        if len(wallets) >= 3:
            share = sum(wallets.values()) / f["supply"] if f["supply"] else 0
            sev = "high" if share >= 0.2 else "medium" if share >= 0.05 else "low"
            with lock:
                n += file_finding("elysium", "coin", f["base"], "bundle", sev, {"wallets": len(wallets), "supplyShare": round(share, 4),
                                  "block": f["b0"], "pool": f["id"], "top": sorted(wallets, key=lambda w: -wallets[w])[:5]}, rows[0]["ts"])
    for w, coins in early.items():
        if len(coins) >= 3:
            with lock:
                n += file_finding("elysium", "wallet", w, "sniper", "high" if len(coins) >= 10 else "medium" if len(coins) >= 5 else "low",
                                  {"coins": len(coins), "sample": sorted(coins)[:8]}, now)
    # one sell that took 40% or more off the price
    rows = db.execute("""SELECT s.pid, s.block, s.logi, s.ts, s.trader, s.usd, s.price, p.base, p.id,
        (SELECT price FROM swaps s2 WHERE s2.pid=s.pid AND (s2.block<s.block OR (s2.block=s.block AND s2.logi<s.logi)) ORDER BY s2.block DESC, s2.logi DESC LIMIT 1) before
        FROM swaps s JOIN pools p ON p.pid=s.pid WHERE s.buy=0 AND s.usd>=500 AND s.ts>=?""", (now - 7 * 86400,)).fetchall()
    for r in rows:
        if r["before"] and r["price"] <= r["before"] * 0.6:
            drop = 1 - r["price"] / r["before"]
            with lock:
                n += file_finding("elysium", "coin", r["base"], "dump", "high" if drop >= 0.7 else "medium",
                                  {"drop": round(drop, 4), "usd": round(r["usd"], 2), "wallet": hexb(r["trader"]), "block": r["block"], "pool": r["id"]}, r["ts"])
    # a fall of 90% or more from the seven-day high, on any chain (hourly candles; the coin must have traded $5,000 at its high)
    rows = db.execute("""SELECT p.chain, p.base, p.id, p.price_usd, p.price, p.src, MAX(c.h) hi, SUM(c.vu) vol FROM pools p JOIN candles c ON c.pid=p.pid AND c.tf=3600 AND c.t>=?
        WHERE p.vol24>0 GROUP BY p.pid HAVING vol>=5000""", (now - 7 * 86400,)).fetchall()
    for r in rows:
        cur = r["price"] if r["src"] == "chain" else r["price_usd"]
        if r["hi"] and cur and cur <= r["hi"] * 0.1:
            with lock:
                n += file_finding(r["chain"], "coin", r["base"], "collapse", "high", {"fromHigh": round(1 - cur / r["hi"], 4), "pool": r["id"], "high": r["hi"], "now": cur}, now)
    db.close()
    log("detect: %d new findings in %.1fs (ledger %d)" % (n, time.time() - t0, len(ledger_keys)))
    return n


def metabolise():
    """the spine's own metabolism on every shard: decay unless recalled, keep the heaviest 128, rebuild"""
    with lock:
        for c in CHAINS:
            for m in MEM[c]:
                if m.index:
                    m.consolidate(keep=PER_SHARD)
                    save(m)


def selftest(k=64):
    """recall a sample of the findings the vectors hold and count the exact ones"""
    import random
    held = [e for c in CHAINS for m in MEM[c] for e in m.index]
    if not held:
        return None
    ok = 0
    sample = random.sample(held, min(k, len(held)))
    for e in sample:
        r = MEM[e["key"].split("|")[0]][shard_of(e["key"])].recall(e["key"], threshold=-1)
        ok += bool(r) and r["word"] == e["word"] and r["fields"].get("kind") == e["fields"]["kind"] and r["fields"].get("severity") == e["fields"]["severity"]
    return {"sampled": len(sample), "exact": round(ok / len(sample), 4)}


# ── http ────────────────────────────────────────────────────────────────────
class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("cache-control", "public, max-age=30")
        self.send_header("x-content-type-options", "nosniff")
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        u = urlparse(self.path)
        p = u.path[len("/api/s"):] if u.path.startswith("/api/s") else u.path
        parts = [x for x in p.split("/") if x]
        try:
            if parts == ["status"]:
                held = {c: sum(len(m.index) for m in MEM[c]) for c in CHAINS}
                kinds = {}
                for e in ledger_keys.values():
                    kinds[e["kind"]] = kinds.get(e["kind"], 0) + 1
                size = sum(os.path.getsize(os.path.join(DIR, f)) for f in os.listdir(DIR))
                return self.send(200, {"ledger": len(ledger_keys), "kinds": kinds, "head": ledger_head, "held": held, "shards": SHARDS, "perShard": PER_SHARD,
                                       "vectorsBytes": len(CHAINS) * SHARDS * 10 * S.D * 8, "diskBytes": size, "selftest": STATE.get("selftest"), "detected": STATE.get("detected")})
            if len(parts) == 3 and parts[0] in ("coin", "wallet") and parts[1] in CHAINS:
                addr = parts[2] if parts[1] == "solana" else parts[2].lower()
                if not re.fullmatch(r"[0-9A-Za-z]{32,66}", addr):
                    return self.send(400, {"error": "bad address"})
                with lock:
                    return self.send(200, findings_for(parts[1], parts[0], addr))
            if parts == ["recent"]:
                q = parse_qs(u.query)
                kind = (q.get("kind") or [None])[0]
                rows = [e for e in ledger_keys.values() if not kind or e["kind"] == kind]
                rows.sort(key=lambda e: -e["ts"])
                return self.send(200, [{k: e[k] for k in ("chain", "subject", "addr", "kind", "severity", "evidence", "ts", "h")} for e in rows[:100]])
            return self.send(404, {"error": "not found"})
        except Exception as e:  # noqa
            log("http", self.path, e)
            return self.send(500, {"error": "server error"})


STATE = {}


def loop():
    last_meta = time.time()
    while True:
        try:
            STATE["detected"] = int(time.time())
            detect()
            if time.time() - last_meta > 3600:
                metabolise(); last_meta = time.time()
            with lock:
                STATE["selftest"] = selftest()
        except Exception as e:  # noqa
            log("loop", e)
        time.sleep(600)


if __name__ == "__main__":
    threading.Thread(target=loop, daemon=True).start()
    log("LatchScan spine on 127.0.0.1:%d, %d shards x %d per chain" % (PORT, SHARDS, PER_SHARD))
    ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
