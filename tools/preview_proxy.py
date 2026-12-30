# Local preview of app/: serves the files and forwards /api/* to latchedpad.com, so pages read live LatchScan data.
import http.server, urllib.request, os, sys
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "app")
class H(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **k): super().__init__(*a, directory=ROOT, **k)
    def do_GET(self):
        if self.path.startswith("/api/"):
            try:
                with urllib.request.urlopen(urllib.request.Request("https://latchedpad.com" + self.path, headers={"User-Agent": "latch-preview"}), timeout=20) as r:
                    body = r.read(); self.send_response(r.status); self.send_header("Content-Type", r.headers.get("Content-Type", "application/json"))
            except urllib.error.HTTPError as e:
                body = e.read(); self.send_response(e.code); self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body); return
        p = self.path.split("?")[0]
        if "." not in os.path.basename(p) and p != "/" and os.path.exists(os.path.join(ROOT, p.lstrip("/") + ".html")):
            self.path = p + ".html" + (self.path[len(p):])
        return super().do_GET()
http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1]) if len(sys.argv) > 1 else 8790), H).serve_forever()
