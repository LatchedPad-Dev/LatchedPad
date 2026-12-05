// The hero: a lattice of ink cubes. At the top they spell LATCH; as the page scrolls they
// fly into seven wireframe chambers, one per rule, in the order the contract checks them,
// and cube tokens travel through. A chamber lifts its block as it inspects a token; a refused
// token turns vermilion and drops out. Demonstration only: it never shows live data.
import * as THREE from "three";

const INK = new THREE.Color("#1F30C2"), RED = new THREE.Color("#D2412A"), PAPER = "#F5F3EC";
export const ORDER = ["open", "lock", "hrs", "days", "max", "lot", "cap"]; // contract order
const ease = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

function letterCells(word, small) {
  const c = document.createElement("canvas"), W = small ? 72 : 120, H = small ? 20 : 32;
  c.width = W; c.height = H;
  const g = c.getContext("2d");
  g.fillStyle = "#000"; g.font = `900 ${H * 0.98}px Arial Black, Arial, sans-serif`; g.textAlign = "center"; g.textBaseline = "middle";
  g.fillText(word, W / 2, H / 2 + 1);
  const d = g.getImageData(0, 0, W, H).data, out = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (d[(y * W + x) * 4 + 3] > 130) out.push([x - W / 2, H / 2 - y]);
  return out;
}

export function mountVoxel(host, { labels, onStage, copy } = {}) {
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const small = innerWidth < 720;
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(2, devicePixelRatio || 1));
  renderer.setClearColor(PAPER, 1);
  host.appendChild(renderer.domElement);
  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(PAPER, 14, 30);
  const cam = new THREE.PerspectiveCamera(32, 1, 0.1, 100);
  scene.add(new THREE.HemisphereLight("#ffffff", "#9aa0c8", 1.25));
  const sun = new THREE.DirectionalLight("#ffffff", 1.6); sun.position.set(4, 7, 6); scene.add(sun);

  // ── the cubes ──
  const cells = letterCells("LATCH", small);
  const S = small ? 0.068 : 0.06;             // spacing of the wordmark grid
  const CH = 7, PIN = 27, TOK = small ? 6 : 10, TOKC = 8, DUST = small ? 90 : 220;
  const roles = CH * PIN + TOK * TOKC;
  const N = Math.max(cells.length, roles) + DUST;
  const geo = new THREE.BoxGeometry(1, 1, 1);
  const mat = new THREE.MeshLambertMaterial({ color: "#ffffff" });
  const mesh = new THREE.InstancedMesh(geo, mat, N);
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  scene.add(mesh);

  const jit = new Float32Array(N * 2), A = new Float32Array(N * 3), B = new Float32Array(N * 3), sA = new Float32Array(N), sB = new Float32Array(N), delay = new Float32Array(N);
  const rnd = (a, b) => a + Math.random() * (b - a);
  // stage A: the wordmark (spare cubes become dust around it)
  for (let i = 0; i < N; i++) {
    if (i < cells.length) { jit[i * 2] = rnd(-0.2, 0.2); jit[i * 2 + 1] = rnd(0.78, 0.92); A[i * 3 + 2] = rnd(-0.06, 0.06); }
    else { // loose cubes keep off the headline: the right-hand side on wide screens, above the copy on phones
      A[i * 3] = small ? rnd(-6, 6) : rnd(1.2, 11); A[i * 3 + 1] = small ? rnd(2.6, 7) : rnd(-5, 6.5); A[i * 3 + 2] = rnd(-10, -2); sA[i] = i < N - DUST ? 0 : rnd(0.03, 0.07); }
    delay[i] = Math.random() * 0.35;
  }
  // stage B: seven chambers with a 3×3×3 pin block each, tokens queued on the left, dust behind
  const GAP = small ? 1.05 : 1.32, X0 = -((CH - 1) * GAP) / 2;
  const cx = (k) => X0 + k * GAP;
  for (let i = 0; i < N; i++) {
    if (i < CH * PIN) {
      const k = Math.floor(i / PIN), j = i % PIN, a = j % 3, b = Math.floor(j / 3) % 3, c = Math.floor(j / 9);
      B[i * 3] = cx(k) + (a - 1) * 0.17; B[i * 3 + 1] = 0.55 + (c - 1) * 0.17; B[i * 3 + 2] = (b - 1) * 0.17; sB[i] = 0.14;
    } else if (i < roles) {
      B[i * 3] = -9; B[i * 3 + 1] = -0.45; B[i * 3 + 2] = 0; sB[i] = 0.12;   // tokens: placed by the loop
    } else if (i < N - DUST) { B[i * 3] = A[i * 3] * 0.6; B[i * 3 + 1] = -3.2; B[i * 3 + 2] = A[i * 3 + 2]; sB[i] = 0; }   // spare letter cubes sink away
    else { B[i * 3] = rnd(-10, 10); B[i * 3 + 1] = rnd(-4, 5); B[i * 3 + 2] = rnd(-12, -3); sB[i] = rnd(0.03, 0.06); }
  }
  // chamber frames
  const frames = new THREE.Group(); scene.add(frames);
  const edge = new THREE.EdgesGeometry(new THREE.BoxGeometry(0.9, 1.5, 0.9));
  const lmat = new THREE.LineBasicMaterial({ color: INK, transparent: true, opacity: 0 });
  for (let k = 0; k < CH; k++) { const l = new THREE.LineSegments(edge, lmat); l.position.set(cx(k), 0.1, 0); frames.add(l); }
  const rail = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(-7, -0.58, 0), new THREE.Vector3(7, -0.58, 0)]), lmat);
  frames.add(rail);

  const col = new THREE.Color();
  for (let i = 0; i < N; i++) mesh.setColorAt(i, INK);

  // ── the token stream (stage B) ──
  const tokens = Array.from({ length: TOK }, (_, t) => ({ x: -7 - t * 1.6, fail: -1, drop: 0, done: false }));
  const pick = (tk) => { tk.fail = Math.random() < 0.3 ? Math.floor(Math.random() * CH) : -1; tk.drop = 0; };
  tokens.forEach(pick);
  const lift = new Float32Array(CH), red = new Float32Array(CH);
  let tally = { pass: 0, refuse: 0 };

  // ── layout ──
  let p = 0, target = 0, mx = 0, my = 0, aspect = 1.5;
  const GW = small ? 72 : 120, GH = small ? 20 : 32;
  // Fit the wordmark between the top of the hero and the top of the headline, whatever the
  // screen's shape, so it never sits on the copy. (At the top of the page the camera looks
  // straight ahead at y = 0.9 from zA, so screen fractions map linearly to world heights.)
  function placeWord(w, h) {
    const asp = Math.min(1.6, Math.max(0.5, w / h)), zA = 9.6 / Math.min(1.25, asp);
    const hh = zA * Math.tan((16 * Math.PI) / 180), hw = hh * (w / h);
    const copyTop = copy ? copy.offsetTop / h : 0.5;
    const f0 = 0.05, f1 = Math.max(f0 + 0.12, copyTop - 0.06);
    const S = Math.min(small ? 0.075 : 0.066, (2 * hw * 0.9) / GW, (2 * hh * (f1 - f0)) / GH);
    const cy = 0.9 + hh * (1 - (f0 + f1));
    for (let i = 0; i < cells.length; i++) {
      const [x, y] = cells[i];
      A[i * 3] = x * S + jit[i * 2] * S * 0.2; A[i * 3 + 1] = y * S + cy; sA[i] = S * jit[i * 2 + 1];
    }
  }
  function size() {
    const w = host.clientWidth, h = host.clientHeight;
    renderer.setSize(w, h, false); cam.aspect = w / h; cam.updateProjectionMatrix();
    aspect = Math.min(1.6, Math.max(0.5, w / h));
    placeWord(w, h);
  }
  new ResizeObserver(size).observe(host); size();
  addEventListener("pointermove", (e) => { mx = e.clientX / innerWidth - 0.5; my = e.clientY / innerHeight - 0.5; }, { passive: true });

  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), v = new THREE.Vector3(), sc = new THREE.Vector3(), e3 = new THREE.Euler();
  const proj = new THREE.Vector3();
  let last = performance.now(), visible = true, raf = 0, stage = -1;

  function frame(now) {
    raf = 0;
    const dt = Math.min(0.05, (now - last) / 1000); last = now;
    p += (target - p) * (reduce ? 1 : Math.min(1, dt * 5));
    const tm = now / 1000;
    const inB = p > 0.92;

    // tokens advance only once the chambers have formed
    if (inB && !reduce) {
      for (const tk of tokens) {
        if (tk.drop > 0) { tk.drop += dt * 1.4; if (tk.drop > 1.6) { tk.x = -7.5; pick(tk); } continue; }
        tk.x += dt * 1.25;
        for (let k = 0; k < CH; k++) {
          const d = Math.abs(tk.x - cx(k));
          if (d < 0.35) lift[k] = Math.max(lift[k], 1 - d / 0.35);
          if (k === tk.fail && tk.x >= cx(k) - 0.05) { tk.drop = 0.001; red[k] = 1; tally.refuse++; }
        }
        if (tk.x > 7) { tally.pass++; tk.x = -7.5; pick(tk); }
      }
    }
    for (let k = 0; k < CH; k++) { lift[k] *= 1 - Math.min(1, dt * 3.5); red[k] *= 1 - Math.min(1, dt * 1.2); }

    for (let i = 0; i < N; i++) {
      const t = ease((p - delay[i]) / (1 - 0.35));
      let bx = B[i * 3], by = B[i * 3 + 1], bz = B[i * 3 + 2];
      let c = INK, s = sA[i] + (sB[i] - sA[i]) * t, spin = (1 - t) * 0;
      if (i < CH * PIN) { const k = Math.floor(i / PIN); by += lift[k] * 0.32; if (red[k] > 0.05) { col.copy(INK).lerp(RED, red[k]); c = col; } }
      else if (i < roles) {
        const tk = tokens[Math.floor((i - CH * PIN) / TOKC)], j = (i - CH * PIN) % TOKC;
        bx = tk.x + ((j & 1) - 0.5) * 0.13; by = -0.36 + (((j >> 1) & 1) - 0.5) * 0.13; bz = (((j >> 2) & 1) - 0.5) * 0.13;
        if (tk.drop > 0) { by -= tk.drop * tk.drop * 2.4; bz += tk.drop * 0.8; c = RED; s *= Math.max(0, 1 - tk.drop / 1.6); }
        if (!inB) s *= Math.max(0, (t - 0.6) / 0.4);
      } else { by += Math.sin(tm * 0.4 + i) * 0.08; }
      const ax = A[i * 3], ay = A[i * 3 + 1] + (i < cells.length ? 0 : Math.sin(tm * 0.3 + i) * 0.1), az = A[i * 3 + 2];
      // mid-flight: an arc out towards the viewer, with a tumble
      const arc = Math.sin(t * Math.PI) * 1.4;
      v.set(ax + (bx - ax) * t, ay + (by - ay) * t, az + (bz - az) * t + arc * ((i % 5) / 5));
      e3.set(Math.sin(t * Math.PI) * (i % 7) * 0.4, Math.sin(t * Math.PI) * (i % 3) * 0.6, 0); q.setFromEuler(e3);
      sc.setScalar(Math.max(0.0001, s));
      m4.compose(v, q, sc); mesh.setMatrixAt(i, m4);
      mesh.setColorAt(i, c);
    }
    mesh.instanceMatrix.needsUpdate = true; mesh.instanceColor.needsUpdate = true;
    lmat.opacity = Math.max(0, (p - 0.55) / 0.45) * 0.9;

    const zA = 9.6 / Math.min(1.25, aspect), zB = (CH * GAP + 1.6) / (2 * Math.tan((16 * Math.PI) / 180) * aspect);
    cam.position.z = zA + (Math.max(zA, zB) - zA) * ease(p);
    cam.position.x = mx * 0.6; cam.position.y = 0.6 - my * 0.4 + (1 - p) * 0.3;
    cam.lookAt(0, (1 - p) * 0.9, 0);
    renderer.render(scene, cam);

    // labels follow their chambers
    if (labels) {
      const w = host.clientWidth, h = host.clientHeight, o = Math.max(0, (p - 0.7) / 0.3);
      labels.style.opacity = String(o);
      for (let k = 0; k < CH; k++) {
        proj.set(cx(k), -1.0, 0).project(cam);
        const el = labels.children[k]; if (!el) continue;
        el.style.transform = `translate(${((proj.x + 1) / 2) * w}px, ${((1 - proj.y) / 2) * h}px) translateX(-50%)`;
        el.classList.toggle("red", red[k] > 0.3); el.classList.toggle("lift", lift[k] > 0.3);
      }
    }
    const st = p < 0.5 ? 0 : 1;
    if (st !== stage) { stage = st; onStage && onStage(st); }
    if (visible && (!reduce || Math.abs(target - p) > 0.001)) raf = requestAnimationFrame(frame);
  }
  const kick = () => { if (!raf) { last = performance.now(); raf = requestAnimationFrame(frame); } };
  new IntersectionObserver(([en]) => { visible = en.isIntersecting; if (visible) kick(); }).observe(host);
  kick();
  return {
    progress(x) { target = Math.max(0, Math.min(1, x)); kick(); },
    tally: () => tally,
  };
}
