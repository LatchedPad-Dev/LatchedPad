# Which fonts the pages load: "self" (dist/fonts.css, PLAN-PRIVACY P1) or "google" (fonts.googleapis.com).
# latchedpad.com's nginx policy allows only Google's fonts until the operator runs ~/latch-privacy.sh; then switch to self.
#   python build/font-links.py self|google
import glob, re, sys
mode = sys.argv[1]
GOOGLE = ('<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>\n'
          '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&family=Inter:wght@400;500;600&family=IBM+Plex+Mono:wght@400;500&family=Barlow+Condensed:wght@200;300&display=swap">')
SELF = '<link rel="stylesheet" href="dist/fonts.css">'
n = 0
for f in sorted(glob.glob("app/*.html")):
    t = open(f, "rb").read().decode("utf-8")
    nl = "\r\n" if "\r\n" in t else "\n"
    g = GOOGLE.replace("\n", nl)
    u = t.replace(SELF, g) if mode == "google" else t.replace(g, SELF)
    if u != t: n += 1; open(f, "wb").write(u.encode("utf-8"))
print(f"{mode}: {n} pages changed")
