// The stage: the latch in section. A pin-tumbler lock whose seven pins are the seven rules,
// and whose bolt is a hook holding the coin. Drawn in one ink on paper, cut faces hatched.
// mountLock(canvas, { ink, red, green, onSelect }) -> { setMode, demo, show, select }
const W = 1000, H = 720;
const SHEAR = 360;                    // top of the plug: the shear line
const PX = (i) => 215 + i * 78;      // chamber centres
const BORE = 30, TOP = 168, KEYTOP = 430;
const KEYPIN = [64, 46, 72, 54, 80, 40, 58];   // key pin lengths: the bitting this lock wants
const DRIVER = 52;
const LABEL = ["max", "cap", "open", "hrs", "days", "lock", "lot"];

const ease = (t) => (t < 0 ? 0 : t > 1 ? 1 : t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);

export function mountLock(canvas, opts = {}) {
  const ink = opts.ink || "#1B25A6", red = opts.red || "#D9472B", green = opts.green || "#2E8F57";
  const ctx = canvas.getContext("2d");
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let s = 1, ox = 0, oy = 0, dpr = 1;
  // what is on stage
  const st = {
    mode: "demo", carried: [1, 1, 1, 1, 1, 1, 1], bad: -1, selected: -1,
    key: 0, open: 0, drop: 0, shake: 0, verdict: "idle", label: "",
  };
  let anim = null, raf = 0, visible = true, cycleT = 0;

  function size() {
    const r = canvas.getBoundingClientRect();
    dpr = Math.min(2, devicePixelRatio || 1);
    canvas.width = Math.max(1, Math.round(r.width * dpr)); canvas.height = Math.max(1, Math.round(r.height * dpr));
    const VX = -90;                                  // room on the left for the key's bow
    s = Math.min(r.width / (W - VX), r.height / H) * 0.96;
    ox = (r.width - (W - VX) * s) / 2 - VX * s; oy = (r.height - H * s) / 2;
    draw();
  }

  // ── drawing helpers ─────────────────────────────────────────────
  const A = (a) => { ctx.globalAlpha = a; };
  function hatch(path, step = 7, ang = 1, alpha = 0.55) {
    ctx.save(); path(); ctx.clip();
    ctx.beginPath();
    for (let x = -H; x < W + H; x += step) { ctx.moveTo(x, 0); ctx.lineTo(x + ang * H, H); }
    ctx.lineWidth = 0.9 / s * dpr / dpr; A(alpha); ctx.stroke(); A(1); ctx.restore();
  }
  const gap = (d) => Math.max(d, 4.5 / s);
  function rr(x, y, w, h, r) { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); }
  function line(w = 1.5) { ctx.lineWidth = w / s; ctx.stroke(); }

  // the key's top edge under the chamber i, given which pin (if any) is mis-cut
  const cutTop = (i, bad) => SHEAR + KEYPIN[i] + (i === bad ? (i % 2 ? -22 : 24) : 0);
  function keyEdge(x, bad) {
    // the blade's top at design-x x (key fully home). Peaks between cuts, valleys under pins.
    if (x > PX(6) + 40) return KEYTOP + 6;
    let y = KEYTOP - 34;
    for (let i = 0; i < 7; i++) {
      const d = Math.abs(x - PX(i));
      if (d < 26) y = Math.max(y, cutTop(i, bad) + Math.max(0, d - 8) * 1.15 - 0);
    }
    return Math.min(y, KEYTOP + 40);
  }

  function draw() {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(s * dpr, 0, 0, s * dpr, ox * dpr, oy * dpr);
    ctx.strokeStyle = ink; ctx.fillStyle = ink; ctx.lineJoin = "round"; ctx.lineCap = "round";
    const shx = st.shake ? Math.sin(st.shake * 40) * 3 * (1 - st.shake) : 0;
    const dim = (i) => (st.selected >= 0 && i !== st.selected ? 0.28 : 1);

    // shell: the cut face of the housing, hatched
    const shell = () => { ctx.beginPath(); ctx.roundRect(110, 140, 640, 420, 26); ctx.rect(128, SHEAR, 604, 168); for (let i = 0; i < 7; i++) ctx.rect(PX(i) - BORE / 2, TOP, BORE, SHEAR - TOP); };
    ctx.save(); ctx.beginPath(); ctx.roundRect(110, 140, 640, 420, 26); ctx.clip();
    ctx.fillStyle = "#fff"; ctx.fillRect(110, 140, 640, 420); ctx.restore();
    ctx.save(); ctx.beginPath(); ctx.roundRect(110, 140, 640, 420, 26); ctx.rect(128, SHEAR - 2, 604, 172);
    for (let i = 0; i < 7; i++) ctx.rect(PX(i) - BORE / 2, TOP, BORE, SHEAR - TOP + 2);
    ctx.clip("evenodd");
    ctx.beginPath(); for (let x = -H; x < W + H; x += gap(7)) { ctx.moveTo(x, 0); ctx.lineTo(x + H, H); }
    ctx.lineWidth = 1 / s; A(0.34); ctx.stroke(); A(1); ctx.restore();
    rr(110, 140, 640, 420, 26); line(1.8);
    rr(118, 148, 624, 404, 20); A(0.35); line(1); A(1);

    // plug: hatched the other way, lighter; keyway left open
    ctx.save(); ctx.beginPath(); ctx.rect(128, SHEAR, 604, 168); ctx.rect(128, KEYTOP - 40, 590, 96);
    for (let i = 0; i < 7; i++) ctx.rect(PX(i) - BORE / 2, SHEAR, BORE, KEYTOP - 40 - SHEAR + 1);
    ctx.clip("evenodd");
    ctx.beginPath(); for (let x = -H; x < W + H; x += gap(9)) { ctx.moveTo(x + H, 0); ctx.lineTo(x, H); }
    ctx.lineWidth = 0.9 / s; A(0.3); ctx.stroke(); A(1); ctx.restore();
    ctx.beginPath(); ctx.rect(128, SHEAR, 604, 168); line(1.5);
    // the shear line, called out
    ctx.save(); ctx.setLineDash([6 / s, 6 / s]); ctx.beginPath(); ctx.moveTo(92, SHEAR); ctx.lineTo(770, SHEAR); A(0.55); line(1); ctx.restore(); A(1);
    if (s >= 0.6) { ctx.font = `500 12px "IBM Plex Mono", monospace`; A(0.7); ctx.textAlign = "right"; ctx.fillText("shear line", 100, SHEAR - 8); A(1); }

    // chambers, springs and pins
    for (let i = 0; i < 7; i++) {
      const x = PX(i), on = st.carried[i];
      A(dim(i));
      ctx.beginPath(); ctx.rect(x - BORE / 2, TOP, BORE, KEYTOP - 40 - TOP); line(1.3);
      // where the key pin's tip sits right now
      let tip = KEYTOP + 30;                          // resting: pins drop into the keyway
      const u = x + (1 - st.key) * 640;               // the point of the key under this chamber
      if (on && u <= PX(6) + 64) tip = Math.min(KEYTOP + 30, keyEdge(u, st.bad));
      const kpTop = tip - KEYPIN[i];
      const drTop = on ? kpTop - DRIVER : SHEAR - 60;
      const wrong = i === st.bad && st.key > 0.98;
      // spring from the chamber top to the driver
      const sp0 = TOP + 4, sp1 = on ? drTop - 2 : SHEAR - 64;
      ctx.beginPath(); const n = 9;
      for (let k = 0; k <= n * 2; k++) { const y = sp0 + (sp1 - sp0) * (k / (n * 2)); const xx = x + (k % 2 ? 9 : -9) * (k === 0 || k === n * 2 ? 0 : 1); k ? ctx.lineTo(xx, y) : ctx.moveTo(xx, y); }
      line(1.1);
      if (on) {
        ctx.strokeStyle = wrong ? red : ink; ctx.fillStyle = wrong ? red : ink;
        // driver pin
        rr(x - 11, drTop, 22, DRIVER, 3); ctx.save(); ctx.fillStyle = "#fff"; ctx.fill(); ctx.restore(); line(1.5);
        ctx.beginPath(); ctx.moveTo(x + 6, drTop + 5); ctx.lineTo(x + 6, drTop + DRIVER - 5); A(dim(i) * 0.5); line(1); A(dim(i));
        // key pin, chisel tip
        ctx.beginPath(); ctx.moveTo(x - 11, kpTop + 3); ctx.lineTo(x + 11, kpTop + 3); ctx.lineTo(x + 11, tip - 10); ctx.lineTo(x + 2, tip); ctx.lineTo(x - 2, tip); ctx.lineTo(x - 11, tip - 10); ctx.closePath();
        ctx.save(); ctx.fillStyle = "#fff"; ctx.fill(); ctx.restore(); line(1.5);
        ctx.beginPath(); ctx.moveTo(x + 6, kpTop + 8); ctx.lineTo(x + 6, tip - 14); A(dim(i) * 0.5); line(1); A(dim(i));
        if (wrong) { // mark where it straddles the line
          ctx.beginPath(); ctx.moveTo(x - 20, SHEAR - 10); ctx.lineTo(x - 30, SHEAR - 20); ctx.moveTo(x + 20, SHEAR - 10); ctx.lineTo(x + 30, SHEAR - 20); line(1.6);
        }
        ctx.strokeStyle = ink; ctx.fillStyle = ink;
      } else {
        // an empty chamber: this coin leaves the rule out
        ctx.save(); ctx.setLineDash([3 / s, 5 / s]); ctx.beginPath(); ctx.moveTo(x, SHEAR - 50); ctx.lineTo(x, KEYTOP - 46); A(dim(i) * 0.45); line(1); ctx.restore();
      }
      // numerals above the shell
      A(dim(i) * (on ? 1 : 0.4));
      ctx.textAlign = "center"; ctx.font = `500 13px "IBM Plex Mono", monospace`;
      ctx.font = `500 ${Math.max(13, 11 / s)}px "IBM Plex Mono", monospace`; ctx.fillStyle = wrong ? red : ink; ctx.fillText(String(i + 1), x, s < 0.6 ? 118 : 104); if (s >= 0.6) { ctx.font = `400 11px "IBM Plex Mono", monospace`; ctx.fillText(LABEL[i], x, 122); }
      if (i === st.selected) { ctx.beginPath(); ctx.moveTo(x - 16, 130); ctx.lineTo(x + 16, 130); line(1.6); }
      ctx.fillStyle = ink; A(1);
    }

    // the key: bow outside on the left, blade in the keyway
    const kx = -(1 - st.key) * 640 + shx;
    ctx.save(); ctx.translate(kx, 0);
    const blade = () => { ctx.beginPath(); ctx.moveTo(40, KEYTOP - 10); ctx.lineTo(128, KEYTOP - 10);
      for (let x = 128; x <= PX(6) + 40; x += 3) ctx.lineTo(x, keyEdge(x, st.bad));
      ctx.lineTo(PX(6) + 64, KEYTOP + 14); ctx.lineTo(PX(6) + 52, KEYTOP + 42); ctx.lineTo(40, KEYTOP + 42); ctx.closePath(); };
    blade(); ctx.save(); ctx.clip(); ctx.fillStyle = "#fff"; ctx.fillRect(-100, 0, W + 200, H);
    ctx.beginPath(); for (let y = KEYTOP - 60; y < KEYTOP + 60; y += gap(6)) { ctx.moveTo(-100, y); ctx.lineTo(W, y); } A(0.2); ctx.lineWidth = 0.8 / s; ctx.stroke(); A(1); ctx.restore();
    blade(); line(1.6);
    // bow
    ctx.beginPath(); ctx.ellipse(-12, KEYTOP + 16, 56, 62, 0, 0, Math.PI * 2); ctx.save(); ctx.fillStyle = "#fff"; ctx.fill(); ctx.restore(); line(1.8);
    ctx.beginPath(); ctx.ellipse(-12, KEYTOP + 16, 44, 50, 0, 0, Math.PI * 2); A(0.4); line(1); A(1);
    ctx.beginPath(); ctx.arc(-30, KEYTOP + 16, 11, 0, Math.PI * 2); line(1.4);
    ctx.font = `italic 400 22px "Bodoni Moda", serif`; ctx.textAlign = "center"; ctx.fillText("L", 6, KEYTOP + 24);
    ctx.restore();

    // tailpiece: the plug turns a cam that throws the hook's gate
    const turn = st.open;
    ctx.beginPath(); ctx.rect(732, KEYTOP - 8, 58, 28); line(1.4);
    ctx.save(); ctx.translate(808, KEYTOP + 6); ctx.rotate(-turn * 1.2);
    ctx.beginPath(); ctx.arc(0, 0, 22, 0, Math.PI * 2); ctx.save(); ctx.fillStyle = "#fff"; ctx.fill(); ctx.restore(); line(1.6);
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(0, -40); line(2.2); ctx.beginPath(); ctx.arc(0, -40, 5, 0, Math.PI * 2); line(1.4);
    ctx.beginPath(); ctx.arc(0, 0, 4, 0, Math.PI * 2); ctx.fill(); ctx.restore();

    // the hook, hung from a rail; its gate opens when the plug turns
    const hx = 880, hy = 200;
    ctx.beginPath(); ctx.moveTo(800, 150); ctx.lineTo(960, 150); line(2); ctx.beginPath(); ctx.moveTo(800, 158); ctx.lineTo(960, 158); A(0.5); line(1); A(1);
    for (let x = 812; x < 960; x += 24) { ctx.beginPath(); ctx.arc(x, 154, 2.2, 0, Math.PI * 2); ctx.fill(); }
    ctx.save(); ctx.translate(hx, hy); ctx.rotate(turn * 0.22 + shx * 0.004);
    ctx.beginPath(); ctx.ellipse(0, -18, 12, 18, 0, 0, Math.PI * 2); line(1.8);           // eye
    ctx.beginPath(); ctx.moveTo(-9, 0); ctx.lineTo(-9, 170); ctx.moveTo(9, 0); ctx.lineTo(9, 170); line(1.8); // shank
    ctx.beginPath(); ctx.arc(-38, 170, 47, 0, Math.PI); line(1.8);                     // bowl outer
    ctx.beginPath(); ctx.arc(-38, 170, 29, 0, Math.PI); line(1.8);
    ctx.beginPath(); ctx.moveTo(-85, 170); ctx.lineTo(-90, 128); ctx.lineTo(-67, 170); line(1.8); // tip
    ctx.save(); ctx.beginPath(); ctx.rect(-9, 0, 18, 170); ctx.clip(); ctx.beginPath(); for (let y = 0; y < 180; y += gap(6)) { ctx.moveTo(-9, y); ctx.lineTo(9, y + 18); } A(0.35); ctx.lineWidth = 0.9 / s; ctx.stroke(); A(1); ctx.restore();
    // the spring gate, from the shank to the tip; it swings in when the cam throws
    ctx.save(); ctx.translate(-9, 96); ctx.rotate(-turn * 1.05);
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(-74, 34); line(st.verdict === "refuse" ? 2.4 : 2); ctx.restore();
    // the coin in the bowl, or falling through
    const cy = 190 + ease(st.drop) * 340, cx = -38 - st.drop * 40;
    A(1 - Math.max(0, st.drop - 0.75) * 4);
    ctx.save(); ctx.translate(cx, cy);
    ctx.beginPath(); ctx.arc(0, 0, 24, 0, Math.PI * 2); ctx.save(); ctx.fillStyle = "#fff"; ctx.fill(); ctx.restore(); line(1.6);
    ctx.beginPath(); ctx.arc(0, 0, 18, 0, Math.PI * 2); A(0.5); line(1); A(1 - Math.max(0, st.drop - 0.75) * 4);
    for (let a = 0; a < 24; a++) { const t = (a / 24) * Math.PI * 2; ctx.beginPath(); ctx.moveTo(Math.cos(t) * 21, Math.sin(t) * 21); ctx.lineTo(Math.cos(t) * 24, Math.sin(t) * 24); line(0.8); }
    ctx.font = `italic 500 18px "Bodoni Moda", serif`; ctx.textAlign = "center"; ctx.fillText("L", 0, 6);
    ctx.restore(); A(1);
    ctx.restore();

    // the verdict, written under the lock
    if (st.verdict !== "idle") {
      ctx.font = `500 ${Math.max(13, 10 / s)}px "IBM Plex Mono", monospace`; ctx.textAlign = "left";
      ctx.fillStyle = st.verdict === "refuse" ? red : green;
      ctx.fillText(st.label, 128, 600);
      ctx.fillStyle = ink;
    }
    // link from cam to gate, drawn last as a fine rod
    ctx.beginPath(); ctx.moveTo(808 + Math.sin(turn * 1.2) * -40, KEYTOP + 6 - Math.cos(turn * 1.2) * 40); ctx.lineTo(hx - 9, hy + 96); A(0.6); line(1.1); A(1);
  }

  // ── motion ──────────────────────────────────────────────────────
  function tween(to, ms, done) {
    const from = { ...st }, t0 = performance.now();
    anim = { step(now) { const t = Math.min(1, (now - t0) / ms), e = ease(t); for (const k in to) st[k] = from[k] + (to[k] - from[k]) * e; if (t >= 1) { anim = null; done && done(); } } };
    kick();
  }
  function kick() { if (!raf) raf = requestAnimationFrame(loop); }
  function loop(now) {
    raf = 0;
    if (anim) anim.step(now);
    draw();
    if (anim && visible) kick();
  }
  const seq = (steps) => { const go = (i) => { if (i < steps.length) steps[i](() => go(i + 1)); }; go(0); };

  // play one transfer: key in, pins set, then pass (hook opens, coin drops) or refuse (shake)
  function play(carried, bad, label, after) {
    st.carried = carried; st.bad = bad; st.verdict = "idle"; st.drop = 0; st.open = 0; st.key = 0; st.shake = 0;
    if (reduce) { st.key = 1; st.open = bad < 0 ? 1 : 0; st.verdict = bad < 0 ? "pass" : "refuse"; st.label = label; draw(); after && setTimeout(after, 2600); return; }
    seq([
      (n) => tween({ key: 1 }, 900, n),
      (n) => setTimeout(n, 180),
      (n) => { st.verdict = bad < 0 ? "pass" : "refuse"; st.label = label; n(); },
      (n) => bad < 0 ? tween({ open: 1 }, 520, n) : tween({ shake: 1 }, 620, () => { st.shake = 0; n(); }),
      (n) => bad < 0 ? tween({ drop: 1 }, 900, n) : setTimeout(n, 700),
      (n) => setTimeout(n, 500),
      (n) => tween({ key: 0, open: 0 }, 700, n),
      (n) => { st.drop = 0; st.verdict = "idle"; draw(); after && setTimeout(after, 380); },
    ]);
  }

  let demoFeed = null, token = 0;
  function demo(feed) {
    demoFeed = feed; st.mode = "demo"; st.selected = -1; const my = ++token;
    const next = () => { if (my !== token || st.mode !== "demo") return; const t = demoFeed(); play(t.carried, t.bad, t.label, next); };
    next();
  }
  // a settled picture: the key home, the pins as checked, the hook as decided
  function show({ carried = [1, 1, 1, 1, 1, 1, 1], bad = -1, label = "", selected = -1 } = {}) {
    token++; st.mode = "show"; st.selected = selected;
    const changed = st.bad !== bad || st.carried.join() !== carried.join();
    st.carried = carried; st.bad = bad; st.label = label; st.verdict = bad < 0 ? "pass" : "refuse"; st.drop = 0;
    if (reduce || st.key > 0.99 && !changed) { st.key = 1; st.open = bad < 0 ? 1 : 0; anim = null; draw(); return; }
    tween({ key: 1, open: bad < 0 ? 1 : 0, shake: 0 }, 600, () => { if (bad >= 0 && !reduce) tween({ shake: 1 }, 500, () => { st.shake = 0; draw(); }); });
  }
  const select = (i) => { st.selected = i; draw(); };

  // clicking a pin reads it
  canvas.addEventListener("click", (e) => {
    const r = canvas.getBoundingClientRect();
    const x = (e.clientX - r.left - ox) / s, y = (e.clientY - r.top - oy) / s;
    if (y < 80 || y > 560) return;
    for (let i = 0; i < 7; i++) if (Math.abs(x - PX(i)) < 36) { opts.onSelect && opts.onSelect(i); return; }
  });
  canvas.addEventListener("pointermove", (e) => {
    const r = canvas.getBoundingClientRect();
    const x = (e.clientX - r.left - ox) / s, y = (e.clientY - r.top - oy) / s;
    canvas.style.cursor = y > 80 && y < 560 && [0, 1, 2, 3, 4, 5, 6].some((i) => Math.abs(x - PX(i)) < 36) ? "pointer" : "";
  });
  new ResizeObserver(size).observe(canvas);
  new IntersectionObserver(([en]) => { visible = en.isIntersecting; if (visible) kick(); }).observe(canvas);
  document.fonts?.ready.then(draw);
  size();
  return { demo, show, select };
}
