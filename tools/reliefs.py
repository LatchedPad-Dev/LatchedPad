"""Reliefs for the Latch home page: each plaque is a height surface built from shapes,
lit as a cast object in the site's colours and saved as an image."""
import math, sys
import numpy as np
from PIL import Image, ImageDraw
from scipy.ndimage import distance_transform_edt as edt, gaussian_filter as blur

S = 4                       # design units (400 x 500) -> pixels, rendered at 2x the output size
W, H = 400 * S, 500 * S
rng = np.random.default_rng(7)


def mask(draw_fn):
    im = Image.new("L", (W, H), 0)
    draw_fn(ImageDraw.Draw(im))
    return np.asarray(im) > 127


def P(x, y):
    return (x * S, y * S)


def line(d, pts, w):
    pts = [P(*p) for p in pts]
    d.line(pts, fill=255, width=int(w * S), joint="curve")
    r = w * S / 2
    for x, y in (pts[0], pts[-1]):
        d.ellipse((x - r, y - r, x + r, y + r), fill=255)


def circ(d, cx, cy, r, fill=255):
    d.ellipse((*P(cx - r, cy - r), *P(cx + r, cy + r)), fill=fill)


def arc_pts(cx, cy, r, a0, a1, n=80):
    return [(cx + r * math.cos(math.radians(a)), cy + r * math.sin(math.radians(a))) for a in np.linspace(a0, a1, n)]


def rrect(d, x0, y0, x1, y1, r, fill=255):
    d.rounded_rectangle((*P(x0, y0), *P(x1, y1)), radius=int(r * S), fill=fill)


def pillow(m, R, height):
    """rounded-edge profile: a quarter circle of radius R (design units) up to a flat top"""
    if not m.any():
        return np.zeros(m.shape)
    dist = edt(m) / S
    t = np.clip(dist / R, 0, 1)
    return height * np.sqrt(1 - (1 - t) ** 2)


def tube(h, polylines, r, base, k=1.0, cutout=None):
    im = Image.new("L", (W, H), 0); d = ImageDraw.Draw(im)
    for pts in polylines:
        d.line([P(*p) for p in pts], fill=255, width=2)
    dist = edt(np.asarray(im) < 128) / S
    prof = np.sqrt(np.clip(r * r - dist * dist, 0, None)) * k
    on = dist < r
    if cutout is not None:
        on &= cutout
    return np.maximum(h, np.where(on, base + prof, -1e9))


def mark(cx, cy, s):
    """the Latch hook (the site's mark, 20 x 26 units), as polylines centred on cx, cy"""
    f = lambda pts: [(cx + (x - 10) * s, cy + (y - 13) * s) for x, y in pts]
    head = arc_pts(10, 4.5, 3, -90, 90)
    stem_bowl = [(10, 7.5), (10, 17)] + arc_pts(4, 17, 6, 0, 270, 120)
    barb = [(4, 11), (1.5, 14.5)]
    return [f(head), f(stem_bowl), f(barb)]


def plaque_base():
    outer = mask(lambda d: rrect(d, 4, 4, 396, 496, 22))
    inner = mask(lambda d: rrect(d, 24, 24, 376, 476, 12))
    bead = mask(lambda d: rrect(d, 31, 31, 369, 469, 9)) & ~mask(lambda d: rrect(d, 34, 34, 366, 466, 7))
    h = pillow(outer, 7, 16) - pillow(inner, 3, 7)          # rim stands above a sunk field
    h = np.maximum(h, 9 + pillow(bead, 1.2, 2.2) * (bead))  # a fine bead line inside the rim
    sand = blur(rng.standard_normal((H, W)), 1.4) * 0.3 + blur(rng.standard_normal((H, W)), 9) * 1.2
    h = h + np.where(inner, sand * 0.35, 0)
    return outer, inner, h


def add(h, m, R, height, base=9.0):
    return np.maximum(h, np.where(m, base + pillow(m, R, height), -1e9))


def cut(h, m, R, depth):
    return h - pillow(m, R, depth)


# ---------------------------------------------------------------- the three plaques
def written_once():
    outer, inner, h = plaque_base()
    tab = mask(lambda d: (d.rectangle((*P(92, 150), *P(308, 330)), fill=255), d.rounded_rectangle((*P(92, 300), *P(308, 430)), radius=10 * S, fill=255),
                          d.ellipse((*P(92, 42), *P(308, 258)), fill=255)))
    h = add(h, tab, 10, 13)
    tabin = mask(lambda d: (d.rectangle((*P(106, 150), *P(294, 330)), fill=255), d.rounded_rectangle((*P(106, 300), *P(294, 416)), radius=6 * S, fill=255),
                            d.ellipse((*P(106, 56), *P(294, 244)), fill=255)))
    h = cut(h, tabin, 2.5, 4)
    h = tube(h, mark(200, 136, 2.7), 2.6, 17)
    lens = [150, 128, 160, 112, 140, 84]
    for i, L in enumerate(lens):
        y = 214 + i * 30
        h = tube(h, [[(126, y), (126 + L, y)]], 3.4, 15.5)
        for k in range(int(L / 24)):            # each rule line reads as a row of marks
            x = 126 + 12 + k * 24 + (i * 7) % 11
            notch = mask(lambda d, x=x, y=y: line(d, [(x, y - 2.6), (x, y + 2.6)], 1.6))
            h = cut(h, notch, 0.8, 1.6)
    y_end = 214 + 5 * 30
    x_end = 126 + lens[-1] + 4
    tip = (x_end, y_end)                          # the stylus rests where the last line ends
    shaft = mask(lambda d: d.polygon([P(*tip), P(x_end + 12, y_end - 20), P(352, 232), P(366, 246),
                                      P(x_end + 22, y_end - 8)], fill=255))
    h = add(h, shaft, 8, 14, base=17)
    ring = mask(lambda d: d.polygon([P(x_end + 30, y_end - 38), P(x_end + 44, y_end - 52),
                                     P(x_end + 56, y_end - 38), P(x_end + 42, y_end - 24)], fill=255))
    h = add(h, ring, 3, 17, base=17)
    chips = mask(lambda d: [circ(d, x_end - 6 + dx, y_end + 12 + dy, r) for dx, dy, r in
                            ((0, 0, 2.2), (9, 5, 1.6), (-8, 7, 1.4), (16, -2, 1.2))])
    h = add(h, chips, 1.2, 2.5, base=14)
    return outer, inner, h


def checked_every_time():
    outer, inner, h = plaque_base()
    posts = mask(lambda d: (rrect(d, 70, 108, 104, 420, 6), rrect(d, 296, 108, 330, 420, 6)))
    h = add(h, posts, 16, 15)
    caps = mask(lambda d: (rrect(d, 62, 92, 112, 116, 5), rrect(d, 288, 92, 338, 116, 5),
                           circ(d, 87, 78, 13), circ(d, 313, 78, 13)))
    h = add(h, caps, 5, 16)
    beam = mask(lambda d: rrect(d, 96, 122, 304, 144, 6))
    h = add(h, beam, 10, 12)
    h = tube(h, mark(212, 228, 7.6), 4.4, 16, k=1.1)
    h = tube(h, [[(212, 144), (212, 158)]], 3.4, 16)
    ground = mask(lambda d: rrect(d, 40, 424, 360, 438, 6))
    h = add(h, ground, 4, 7)
    # the coin the latch holds: it sits in the hook's bowl
    bx, by = 212 + (4 - 10) * 7.6, 228 + (17 - 13) * 7.6
    def coin(h, cx, cy, r, base, top):
        disc = mask(lambda d: circ(d, cx, cy, r))
        h = add(h, disc, r * 0.22, top, base=base)
        hole = mask(lambda d: circ(d, cx, cy, r * 0.74))
        h = cut(h, hole, r * 0.08, top * 0.32)
        dot = mask(lambda d: circ(d, cx, cy, r * 0.22))
        return add(h, dot, r * 0.12, top * 0.85, base=base)
    h = coin(h, bx, by, 27, 15, 13)
    for i, x in enumerate((128, 172, 254)):       # the coins that pass, along the ground line
        h = coin(h, x, 407, 15, 10, 9)
    arrow = mask(lambda d: (line(d, [(124, 452), (276, 452)], 2.4), line(d, [(266, 445), (277, 452), (266, 459)], 2.4)))
    h = cut(h, arrow, 1.1, 2.4)
    return outer, inner, h


def kept_by_the_coin():
    outer, inner, h = plaque_base()
    cx, cy = 200, 250
    for k in range(36):                                # a twisted cord round the coin
        a = k * 10
        h = tube(h, [arc_pts(cx, cy, 152, a, a + 8.5, 8)], 5.2, 9, k=0.9)
    disc = mask(lambda d: circ(d, cx, cy, 136))
    h = add(h, disc, 26, 15)
    milled = mask(lambda d: [line(d, arc_pts(cx, cy, 131, a, a + 1.6, 3), 5.5) for a in np.arange(0, 360, 4)])
    h = cut(h, milled & disc, 0.8, 1.4)
    field = mask(lambda d: circ(d, cx, cy, 110))
    h = cut(h, field, 4, 5)
    band = mask(lambda d: circ(d, cx, cy, 104)) & ~mask(lambda d: circ(d, cx, cy, 80))
    for k, a in enumerate(np.arange(-90, 270, 7.5)):   # the coin's rules, written round its face
        w = (3.2, 5.4, 2.4, 4.6, 6.2)[k % 5]
        h = tube(h, [arc_pts(cx, cy, 92, a, a + w, 6)], 3.2, 17.5)
    h = tube(h, mark(cx + 3, cy, 5.4), 4.0, 17.5, k=1.1)
    h = tube(h, [arc_pts(cx, cy - 150, 34, 180, 360, 60)], 8, 9, cutout=~mask(lambda d: circ(d, cx, cy, 158)))
    return outer, inner, h


# ---------------------------------------------------------------- shading
# Colours come from the site's own tokens (app/css/latch.tw.css), converted from oklch to sRGB.
PAPER = (0.957, 0.951, 0.925)     # --background
PAPER2 = (0.922, 0.912, 0.875)    # --paper-2
FIELD = (0.984, 0.981, 0.966)     # --field
INK = (0.115, 0.178, 0.713)       # --ink
INK_DARK = (0.042, 0.060, 0.418)  # --ink, darker
FG = (0.065, 0.069, 0.080)        # --foreground

PALETTES = {
    # the plaque cast in the site's blue: raised work polished lighter, paper-coloured light on the edges
    "ink": dict(metal=(0.30, 0.40, 0.90), worn=(0.11, 0.17, 0.66), shine=PAPER, recess=(0.02, 0.03, 0.20),
                tint=(0, 0, 0), weather=0.10, matte=False),
    # a cream paper relief with the blue settled in its hollows, as ink sits in an intaglio plate
    "paper": dict(metal=FIELD, worn=PAPER2, shine=(1, 1, 1), recess=INK, tint=(0, 0, 0), weather=0.0, matte=True),
    # the first version: cast bronze with patina
    "bronze": dict(metal=(0.86, 0.58, 0.30), worn=(0.50, 0.33, 0.17), shine=(1.00, 0.88, 0.64), recess=(0.07, 0.055, 0.035),
                   tint=(0.18, 0.30, 0.25), weather=0.16, matte=False),
}


def smooth(x, a, b):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def render(outer, h, name, pal="ink"):
    P_ = {k: (np.array(v) if isinstance(v, tuple) else v) for k, v in PALETTES[pal].items()}
    hs = blur(h, 0.45)                                     # keep edges crisp
    hx, hy = np.gradient(hs)
    hx, hy = hx * S * 0.9, hy * S * 0.9
    n = np.dstack([-hx, -hy, np.ones_like(h)])
    n /= np.linalg.norm(n, axis=2, keepdims=True)
    V = np.array([0, 0, 1.0])
    R = 2 * n[..., 2:3] * n - V                            # reflected view direction
    Lw = np.array([-0.55, -0.70, 0.45]); Lw /= np.linalg.norm(Lw)   # a window, upper left
    Lf = np.array([0.6, 0.35, 0.72]); Lf /= np.linalg.norm(Lf)      # a weak fill, lower right
    Lt = np.array([-0.15, -0.35, 0.92]); Lt /= np.linalg.norm(Lt)  # a broad light overhead
    rw = np.clip(R @ Lw, 0, 1)
    diff = np.clip(n @ Lw, 0, 1)
    ao_t = np.clip((blur(h, 2.2) - h) / 1.4, 0, 1)         # tight shadow lines at every edge
    ao_b = np.clip((blur(h, 12) - h) / 5.0, 0, 1)          # broad shade in the hollows
    crest = np.clip((h - blur(h, 2.2)) / 1.0, 0, 1)        # edges catch the light
    rub = np.clip(smooth(h, 9.5, 15.5)[..., None] + 0.6 * crest[..., None], 0, 1)
    albedo = P_["worn"] * (1 - rub) + P_["metal"] * rub
    if P_["matte"]:
        # paper: soft light, no mirror shine; edges facing the light go bright, the far sides grey
        lam = np.clip(n @ Lt, 0, 1) * 0.55 + diff * 0.62
        col = albedo * (0.30 + lam[..., None] * 0.80) + P_["shine"] * 0.25 * crest[..., None]
        a = np.clip(ao_t * 0.75 + ao_b * 0.75, 0, 0.85)[..., None]
    else:
        env = 0.16 + 1.0 * rw ** 2.4 + 0.55 * np.clip(R @ Lt, 0, 1) ** 10 + 0.18 * np.clip(R @ Lf, 0, 1) ** 6 + 0.22 * np.clip(-R[..., 1], 0, 1) ** 3
        spec = rw ** 90 + 0.35 * rw ** 18
        col = albedo * (env[..., None] * 0.85 + 0.22 * diff[..., None]) + P_["shine"] * (0.95 * spec[..., None] + 0.45 * crest[..., None] * env[..., None])
        a = np.clip(ao_t * 0.9 + ao_b * 1.0, 0, 0.94)[..., None]
    pat = P_["recess"] + P_["tint"] * 0.45 * np.clip(ao_b * 1.6 - 0.35, 0, 1)[..., None] ** 2
    col = col * (1 - a) + pat * a
    if P_["weather"]:
        low = 1 - rub                                       # the field weathers: darker, mottled
        mott = blur(rng.standard_normal(h.shape), 22) * 9 + blur(rng.standard_normal(h.shape), 5) * 1.5
        col = col * (1 - low * np.clip(P_["weather"] + 0.20 * mott, 0, 0.45)[..., None]) + P_["tint"] * 0.12 * low * np.clip(mott, 0, 1)[..., None]
    col = col + blur(rng.standard_normal(h.shape), 0.8)[..., None] * 0.012
    col = np.clip(col, 0, 1) ** (1 / 1.05)
    alpha = blur(outer.astype(float), 0.7)
    img = Image.fromarray(np.dstack([col * 255, alpha * 255]).astype(np.uint8), "RGBA")
    img = img.resize((W // 2, H // 2), Image.LANCZOS)
    from PIL import ImageFilter
    rgb = img.convert("RGB").filter(ImageFilter.UnsharpMask(radius=1.2, percent=60, threshold=2))
    img = Image.merge("RGBA", (*rgb.split(), img.getchannel("A")))
    img.save(name + ".png")
    img.save(name + ".webp", quality=78, method=6)
    print(name, img.size)


if __name__ == "__main__":
    # python reliefs.py <outdir> [ink|paper|bronze] [written checked kept]
    out, args = sys.argv[1], sys.argv[2:]
    pals = [a for a in args if a in PALETTES] or ["ink"]
    which = [a for a in args if a not in PALETTES] or ["written", "checked", "kept"]
    fns = {"written": written_once, "checked": checked_every_time, "kept": kept_by_the_coin}
    for k in which:
        o, _, h = fns[k]()
        for pal in pals:
            render(o, h, f"{out}/relief-{k}" + ("" if len(pals) == 1 else f"-{pal}"), pal)
