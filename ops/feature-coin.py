"""Gives a launched coin its drawing on the site: python ops/feature-coin.py cat 0x...  (cat, inu, owl or turtle)
Writes the address into coins/<name>.json, copies the drawing into app/img/coins and adds the coin to
app/meta/featured.json. Then: bash deploy.sh and bash release/sign-release.sh. Run it only after the coin is live and its
address is confirmed."""
import json, re, shutil, sys
from pathlib import Path
R = Path(__file__).resolve().parent.parent
key, addr = sys.argv[1:3]
order = ["cat", "inu", "owl", "turtle"]
assert key in order, "cat, inu, owl or turtle"
assert re.fullmatch(r"0x[0-9a-fA-F]{40}", addr), "not an address"
c = R / f"coins/{key}.json"
coin = json.loads(c.read_text(encoding="utf-8"))
coin["address"] = addr
c.write_text(json.dumps(coin, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
entry = {"address": addr, "img": f"img/coins/{key}.webp", **coin["site"]}
f = R / "app/meta/featured.json"
coins = [x for x in json.loads(f.read_text(encoding="utf-8"))["coins"] if x["img"] != entry["img"]] + [entry]
coins.sort(key=lambda x: order.index(Path(x["img"]).stem))
(R / "app/img/coins").mkdir(parents=True, exist_ok=True)
shutil.copy(R / f"coins/art/{key}.webp", R / f"app/img/coins/{key}.webp")
f.write_text(json.dumps({"coins": coins}, indent=1) + "\n", encoding="utf-8")
print("featured:", ", ".join(Path(x["img"]).stem for x in coins))
