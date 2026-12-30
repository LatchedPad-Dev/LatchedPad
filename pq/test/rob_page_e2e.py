"""rob.html (motion reduced, so it runs quickly without a graphics card) in a real browser against the live Elysium RPC (simulation only): every move on a desktop and a phone.
   python pq/test/rob_page_e2e.py <out dir> [base url]    (no base url: serves app/ itself; needs the site built)"""
import sys, time, threading, functools, http.server, pathlib
from concurrent.futures import ThreadPoolExecutor
from playwright.sync_api import sync_playwright
OUT = pathlib.Path(sys.argv[1]); BASE = sys.argv[2] if len(sys.argv) > 2 else None
LOCAL = not BASE
if LOCAL:
    class H(http.server.SimpleHTTPRequestHandler):
        extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, ".js": "text/javascript"}
        def log_message(self, *a): pass
    s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(H, directory=str(pathlib.Path(__file__).parents[2] / "app")))
    threading.Thread(target=s.serve_forever, daemon=True).start(); BASE = f"http://127.0.0.1:{s.server_port}"
WANT = [("send", "BadKind"), ("raise", "BadKind"), ("forge", "BadSignature"), ("big", "OverLimit"), ("pump", None), ("replay", "LeafSpent"), ("tamper", "BadSignature"), ("day", None),
        ("rekey", "BadKind"), ("ask", None), ("now", "NotReady"), ("watched", "IsFrozen"), ("alone", None)]
def run(name, w, h, mobile):
    bad = []
    with sync_playwright() as p:
        b = p.chromium.launch(args=["--use-angle=swiftshader", "--enable-webgl", "--ignore-gpu-blocklist"])
        g = b.new_context(viewport={"width": w, "height": h}, has_touch=mobile, is_mobile=mobile, reduced_motion="reduce").new_page()
        g.on("pageerror", lambda e: bad.append(f"page error: {e}"))
        # 429: the RPC was busy; the page asks again, and the moves below fail if that does not work
        g.on("response", lambda r: r.status >= 400 and r.status != 429 and "favicon" not in r.url and not (LOCAL and "/api/" in r.url) and bad.append(f"{r.status} {r.url}"))
        def until(js, ms):  # wait_for_function needs eval in the page, which the site's security policy refuses
            end = time.time() + ms / 1000
            while not g.evaluate(js):
                if time.time() > end: raise TimeoutError(f"{js}: {g.inner_text('#say')}")
                g.wait_for_timeout(100)
        shot = lambda n: g.screenshot(path=str(OUT / f"{name}-{n}.jpg"), type="jpeg", quality=75)
        g.goto(f"{BASE}/rob.html"); g.wait_for_timeout(500); shot("0-loading")
        until("/Go on/.test(document.getElementById('v').textContent)", 40000); g.wait_for_timeout(600); shot("1-ready")
        def move(i, err):
            if i == "rekey": g.click('[data-key="1"]')
            if i == "exit": g.click('[data-key="2"]')
            g.click(f'[data-move="{i}"]')
            if i in ("send",): g.wait_for_timeout(900); shot("2-trying")
            until("document.getElementById('say').dataset.k !== 'busy'", 30000)
            v = g.inner_text("#v"); got = g.locator("#v code")
            e = got.inner_text() if got.count() else None
            if e != err: bad.append(f"{i}: wanted {err}, got {e} ({v} {g.inner_text('#w')})")
            if i in ("send", "pump", "alone", "watched"): g.wait_for_timeout(500 if i == "send" else 1000); shot(f"3-{i}")
            print(name, i, "|", v.replace("\n", " "), "|", g.inner_text("#in"), g.inner_text("#out"), flush=True)
        for i, e in WANT: move(i, e)
        if g.inner_text("#in") != "0.00": bad.append(f"after everything went, the vault shows {g.inner_text('#in')}")
        g.evaluate("window.scrollTo(0, 0)"); g.click("#again"); until("/Go on/.test(document.getElementById('v').textContent)", 40000)
        move("exit", None); g.wait_for_timeout(900)
        if g.inner_text("#out") != "100.00": bad.append(f"the 24 words took {g.inner_text('#out')}")
        print(name, "post:", g.evaluate("decodeURIComponent(document.getElementById('post').href)")[:260].replace("\n", " "))
        over = g.evaluate("document.documentElement.scrollWidth - innerWidth")
        if over > 0: bad.append(f"sideways scroll: {over}px")
        g.screenshot(path=str(OUT / f"{name}-9-full.jpg"), type="jpeg", quality=70, full_page=True)
        b.close()
    return [f"{name}: {x}" for x in bad]
with ThreadPoolExecutor(2) as ex: bad = sum(ex.map(lambda a: run(*a), [("desk", 1440, 900, False), ("phone", 390, 844, True)]), [])
print("\n".join(bad) or "PASS"); sys.exit(bool(bad))
