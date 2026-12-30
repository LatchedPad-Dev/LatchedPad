// Latch's picture language: the lock, drawn as a patent plate in one ink.
// Real geometry is lit, then every pixel is redrawn as hatch lines and contour
// strokes. Reference numerals are projected from the 3D parts each frame, so the
// leader lines stay on the part while the mechanism moves.
import * as THREE from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";

export const G = (v) => new THREE.MeshStandardMaterial({ color: new THREE.Color(v, v, v), roughness: 0.9, metalness: 0 });

export function mesh(geo, mat, parent, x = 0, y = 0, z = 0) {
  const m = new THREE.Mesh(geo, mat);
  m.position.set(x, y, z);
  m.castShadow = true;
  m.receiveShadow = true;
  parent.add(m);
  return m;
}
export const extrude = (shape, depth, bevel = 0.025) =>
  new THREE.ExtrudeGeometry(shape, { depth, bevelEnabled: bevel > 0, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 2, curveSegments: 24 });

export function circlePath(cx, cy, r, P = THREE.Path) {
  const p = new P();
  p.absarc(cx, cy, r, 0, Math.PI * 2, true);
  return p;
}

/** Ratchet wheel: sawtooth rim, lightening holes, hub. Lies in xy, faces +z. */
export function ratchet(m, R, teeth) {
  const g = new THREE.Group();
  const s = new THREE.Shape();
  const root = R * 0.86, step = (Math.PI * 2) / teeth;
  for (let i = 0; i < teeth; i++) {
    const a = i * step;
    const p0 = [Math.cos(a) * root, Math.sin(a) * root];
    const p1 = [Math.cos(a + step * 0.92) * R, Math.sin(a + step * 0.92) * R];
    if (i === 0) s.moveTo(...p0); else s.lineTo(...p0);
    s.lineTo(...p1);
    s.lineTo(Math.cos(a + step) * root, Math.sin(a + step) * root);
  }
  for (let i = 0; i < 5; i++) {
    const a = (i / 5) * Math.PI * 2 + 0.3;
    s.holes.push(circlePath(Math.cos(a) * R * 0.52, Math.sin(a) * R * 0.52, R * 0.17));
  }
  s.holes.push(circlePath(0, 0, R * 0.1));
  mesh(extrude(s, 0.2, 0.02), m.light, g);
  // engraved ring of ticks on the face
  const tick = new THREE.BoxGeometry(0.02, 0.09, 0.02);
  for (let i = 0; i < teeth * 2; i++) {
    const a = (i / (teeth * 2)) * Math.PI * 2;
    const t = mesh(tick, m.dark, g, Math.cos(a) * R * 0.76, Math.sin(a) * R * 0.76, 0.24);
    t.rotation.z = a - Math.PI / 2;
  }
  const hub = mesh(new THREE.CylinderGeometry(R * 0.2, R * 0.22, 0.42, 40), m.mid, g, 0, 0, 0.1);
  hub.rotation.x = Math.PI / 2;
  const nut = mesh(new THREE.CylinderGeometry(R * 0.1, R * 0.1, 0.5, 6), m.light, g, 0, 0, 0.15);
  nut.rotation.x = Math.PI / 2;
  return g;
}

/** The pawl: a lever that rides the teeth. Origin at its pivot; points along -x. */
function pawl(m, L) {
  const g = new THREE.Group();
  const s = new THREE.Shape();
  s.moveTo(0.22, 0.2);
  s.quadraticCurveTo(0.34, 0, 0.22, -0.2);
  s.lineTo(-L * 0.7, -0.13);
  s.lineTo(-L, -0.32); // the nose that drops into a tooth
  s.lineTo(-L * 0.93, 0.05);
  s.lineTo(-L * 0.6, 0.14);
  s.closePath();
  s.holes.push(circlePath(0, 0, 0.08));
  mesh(extrude(s, 0.14, 0.02), m.light, g, 0, 0, 0.32);
  const pin = mesh(new THREE.CylinderGeometry(0.1, 0.1, 0.62, 24), m.mid, g, 0, 0, 0.2);
  pin.rotation.x = Math.PI / 2;
  return g;
}

/** A coil spring between two points. */
function spring(m, parent, a, b, turns = 9, r = 0.11) {
  const dir = new THREE.Vector3().subVectors(b, a);
  const len = dir.length();
  const pts = [];
  for (let i = 0; i <= turns * 16; i++) {
    const t = i / (turns * 16);
    const ang = t * turns * Math.PI * 2;
    pts.push(new THREE.Vector3(Math.cos(ang) * r, t * len, Math.sin(ang) * r));
  }
  const geo = new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), turns * 24, 0.022, 6, false);
  const s = mesh(geo, m.light, parent);
  s.position.copy(a);
  s.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
  return s;
}

/** The bolt: a bar with a bevelled head, sliding along x. */
function bolt(m) {
  const g = new THREE.Group();
  const s = new THREE.Shape();
  s.moveTo(-1.5, -0.32);
  s.lineTo(0.75, -0.32);
  s.lineTo(1.15, 0.32);
  s.lineTo(-1.5, 0.32);
  s.closePath();
  s.holes.push(circlePath(-1.05, 0, 0.09));
  mesh(extrude(s, 0.34, 0.03), m.light, g, 0, 0, 0.05);
  // the stump that the tumblers' gates catch
  mesh(new RoundedBoxGeometry(0.18, 0.4, 0.16, 2, 0.03), m.mid, g, -0.4, 0.42, 0.24);
  for (let i = 0; i < 6; i++) mesh(new THREE.BoxGeometry(0.02, 0.5, 0.02), m.dark, g, -0.9 + i * 0.22, 0, 0.44);
  return g;
}

/** A tumbler lever with a gate. Origin at its pivot. */
function tumbler(m, gateX) {
  const s = new THREE.Shape();
  s.moveTo(0, -0.14);
  s.lineTo(1.7, -0.22);
  s.lineTo(1.7, 0.36);
  s.lineTo(gateX + 0.14, 0.36);
  s.lineTo(gateX + 0.14, 0.12); // the gate
  s.lineTo(gateX - 0.14, 0.12);
  s.lineTo(gateX - 0.14, 0.36);
  s.lineTo(0.2, 0.22);
  s.quadraticCurveTo(-0.22, 0.12, 0, -0.14);
  s.holes.push(circlePath(0.02, 0.03, 0.07));
  const g = new THREE.Group();
  mesh(extrude(s, 0.06, 0.012), m.light, g);
  return g;
}

/** A skeleton key, lying flat. */
export function key(m) {
  const g = new THREE.Group();
  const bow = mesh(new THREE.TorusGeometry(0.42, 0.09, 14, 48), m.light, g, -1.6, 0, 0);
  bow.scale.set(1, 0.82, 1);
  mesh(new THREE.TorusGeometry(0.14, 0.05, 10, 24), m.mid, g, -1.6, 0, 0.02);
  const shaft = mesh(new THREE.CylinderGeometry(0.075, 0.075, 2.3, 20), m.light, g, -0.02, 0, 0);
  shaft.rotation.z = Math.PI / 2;
  for (const x of [-0.9, -0.82]) {
    const r = mesh(new THREE.CylinderGeometry(0.12, 0.12, 0.05, 24), m.mid, g, x, 0, 0);
    r.rotation.z = Math.PI / 2;
  }
  mesh(new RoundedBoxGeometry(0.16, 0.42, 0.1, 2, 0.02), m.light, g, 0.94, -0.26, 0);
  mesh(new RoundedBoxGeometry(0.12, 0.26, 0.1, 2, 0.02), m.light, g, 0.74, -0.2, 0);
  mesh(new RoundedBoxGeometry(0.1, 0.18, 0.1, 2, 0.02), m.light, g, 1.08, -0.15, 0);
  return g;
}

export function coin(m, r = 0.32) {
  const g = new THREE.Group();
  const c = mesh(new THREE.CylinderGeometry(r, r, r * 0.22, 48), m.light, g);
  c.rotation.x = Math.PI / 2;
  mesh(new THREE.TorusGeometry(r * 0.76, r * 0.05, 8, 40), m.mid, g, 0, 0, r * 0.11);
  const n = 28;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const t = mesh(new THREE.BoxGeometry(0.012, 0.05, r * 0.24), m.dark, g, Math.cos(a) * r, Math.sin(a) * r, 0);
    t.rotation.z = a - Math.PI / 2;
  }
  return g;
}

/** Build the whole lock. Returns moving parts and anchors for the numerals. */
function buildLock(m) {
  const root = new THREE.Group();
  const anchors = {};
  const W = 7.4, H = 5.2;
  // 10: the case: back plate, raised rim, screws
  mesh(new RoundedBoxGeometry(W, H, 0.24, 3, 0.06), m.light, root, 0, 0, -0.12);
  const rim = 0.22;
  for (const [x, y, w, h] of [[0, H / 2 - rim / 2, W, rim], [0, -H / 2 + rim / 2, W, rim], [-W / 2 + rim / 2, 0, rim, H], [W / 2 - rim / 2, 0.85, rim, H - 1.7]])
    mesh(new RoundedBoxGeometry(w, h, 0.42, 2, 0.04), m.mid, root, x, y, 0.1);
  for (const [x, y] of [[-W / 2 + 0.5, H / 2 - 0.5], [W / 2 - 0.5, H / 2 - 0.5], [-W / 2 + 0.5, -H / 2 + 0.5], [W / 2 - 0.62, -H / 2 + 0.5]]) {
    const sc = mesh(new THREE.CylinderGeometry(0.17, 0.17, 0.1, 28), m.light, root, x, y, 0.06);
    sc.rotation.x = Math.PI / 2;
    const slot = mesh(new THREE.BoxGeometry(0.3, 0.04, 0.04), m.dark, root, x, y, 0.12);
    slot.rotation.z = x * 0.7;
  }
  anchors[10] = new THREE.Vector3(-W / 2 + 0.12, -H / 2 + 1.4, 0.5);

  // 12: ratchet wheel, 14: pawl, 16: spring
  const wheel = ratchet(m, 1.35, 20);
  wheel.position.set(-1.75, 0.55, 0.02);
  root.add(wheel);
  anchors[12] = new THREE.Vector3(-1.75 - 1.1, 0.55 + 0.75, 0.3);
  const pw = pawl(m, 1.55);
  pw.position.set(0.15, 1.95, 0);
  root.add(pw);
  anchors[14] = new THREE.Vector3(-0.5, 1.92, 0.45);
  const post = mesh(new THREE.CylinderGeometry(0.1, 0.12, 0.6, 20), m.mid, root, -0.95, H / 2 - 0.42, 0.2);
  post.rotation.x = Math.PI / 2;
  spring(m, root, new THREE.Vector3(-0.95, H / 2 - 0.45, 0.38), new THREE.Vector3(-0.9, 2.04, 0.38), 7, 0.09);
  anchors[16] = new THREE.Vector3(-0.92, 2.2, 0.45);

  // 18: the bolt, in its guides, throwing out through the right edge
  const bt = bolt(m);
  bt.position.set(2.15, -1.45, 0);
  root.add(bt);
  for (const x of [0.75, 2.55]) mesh(new RoundedBoxGeometry(0.34, 0.95, 0.5, 2, 0.04), m.mid, root, x, -1.45, 0.3);
  anchors[18] = new THREE.Vector3(3.2, -1.45, 0.4);

  // 20: three tumblers on one pin
  const tumblers = [];
  [0.95, 0.55, 1.25].forEach((gx, i) => {
    const t = tumbler(m, gx);
    t.position.set(1.15, -0.62 + i * 0.03, 0.42 + i * 0.08);
    root.add(t);
    tumblers.push(t);
  });
  const tpin = mesh(new THREE.CylinderGeometry(0.07, 0.07, 0.8, 16), m.mid, root, 1.17, -0.59, 0.4);
  tpin.rotation.x = Math.PI / 2;
  anchors[20] = new THREE.Vector3(2.7, -0.3, 0.6);

  // 22: the coin in its cradle above the tumblers: the transfer
  const cradle = mesh(new RoundedBoxGeometry(1.2, 0.18, 0.5, 2, 0.04), m.mid, root, 1.9, 1.05, 0.22);
  cradle.rotation.z = -0.05;
  const cn = coin(m, 0.4);
  cn.position.set(1.95, 1.55, 0.35);
  cn.rotation.set(0, 0.5, 0);
  root.add(cn);
  anchors[22] = new THREE.Vector3(2.3, 1.85, 0.4);

  // 24: the key, lying in front of the case
  const k = key(m);
  k.position.set(-0.6, -3.35, 0.5);
  k.rotation.set(0.1, 0, 0.12);
  root.add(k);
  anchors[24] = new THREE.Vector3(-2.3, -3.3, 0.6);

  // the keyhole in the case, below the wheel
  const kh = new THREE.Shape();
  kh.absarc(0, 0.12, 0.13, Math.PI * 0.85, Math.PI * 0.15, true);
  kh.lineTo(0.08, -0.3);
  kh.lineTo(-0.08, -0.3);
  kh.closePath();
  mesh(extrude(kh, 0.04, 0.01), m.dark, root, -1.75, -1.55, 0.02);
  const esc = mesh(new THREE.TorusGeometry(0.4, 0.05, 10, 40), m.mid, root, -1.75, -1.6, 0.05);
  esc.scale.set(0.8, 1, 1);

  return { root, wheel, pawl: pw, bolt: bt, tumblers, coin: cn, key: k, anchors };
}

const VERT = `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
const FRAG = `
precision highp float;
uniform sampler2D tColor; uniform sampler2D tNormal; uniform sampler2D tDepth;
uniform vec2 res; uniform vec3 ink; uniform float pitch; uniform float near; uniform float far; uniform float px;
varying vec2 vUv;
float viewZ(vec2 uv){
  float z = texture2D(tDepth, uv).x * 2.0 - 1.0;
  return (2.0 * near * far) / (far + near - z * (far - near));
}
float hatch(vec2 p, float ang, float pt, float s){
  if (s < 0.03) return 0.0;
  float c = p.x * cos(ang) + p.y * sin(ang);
  c += sin(p.x * 0.011 + p.y * 0.007) * 1.4 * px;
  float f = abs(fract(c / pt) - 0.5) * 2.0;
  float hw = 1.0 - s * 0.72;
  float aa = 2.0 / pt;
  return smoothstep(hw - aa, hw + aa, f);
}
void main(){
  vec4 src = texture2D(tColor, vUv);
  vec4 nrm = texture2D(tNormal, vUv);
  vec2 o = vec2(px) / res;
  float z0 = viewZ(vUv);
  float dz = 0.0, dn = 0.0, da = 0.0;
  for (int i = 0; i < 4; i++) {
    vec2 dir = i == 0 ? vec2(1.,0.) : i == 1 ? vec2(-1.,0.) : i == 2 ? vec2(0.,1.) : vec2(0.,-1.);
    vec2 u = vUv + dir * o;
    vec4 n2 = texture2D(tNormal, u);
    dz = max(dz, abs(viewZ(u) - z0) * min(nrm.a, n2.a));
    dn = max(dn, length(nrm.xyz - n2.xyz) * min(nrm.a, n2.a));
    da = max(da, abs(n2.a - nrm.a));
  }
  float edge = max(smoothstep(0.22, 0.5, dn), step(0.5, da));
  edge = max(edge, smoothstep(0.010, 0.026, dz / z0));
  float a = src.a;
  vec3 c = pow(max(src.rgb, 0.0), vec3(1.0 / 2.2));
  float tone = min(1.0, dot(c, vec3(0.299, 0.587, 0.114)));
  float d = a * (1.0 - tone);
  vec3 an = abs(nrm.xyz * 2.0 - 1.0);
  float ang = 0.62;
  if (an.z > 0.8) ang = 0.62; else if (an.y > 0.7) ang = 0.14; else if (an.x > 0.7) ang = 1.36;
  vec2 p = gl_FragCoord.xy;
  float k = hatch(p, ang, pitch, smoothstep(0.10, 0.80, d));
  k = max(k, hatch(p, ang + 1.15, pitch, smoothstep(0.50, 0.95, d)));
  k = max(k, hatch(p, ang - 0.6, pitch * 0.8, smoothstep(0.78, 1.0, d)));
  k = max(k, edge);
  gl_FragColor = vec4(ink * k, k);
}`;

/**
 * Mount the lock plate in `host`. `numerals` is an <svg> overlay that gets one
 * leader line + number per anchor. Returns { pulse(kind) } to drive the
 * mechanism from the page ("pass" advances the wheel, "refuse" throws the bolt).
 * With `keyed`, "try" puts the key in the keyhole, where it works at the lock until "pass" (it turns, and the coin
 * lifts out of its cradle), "refuse" (it jams and is thrown back, in the `no` ink) or "rest"; empty(true) leaves the cradle bare.
 */
export function mountLockPlate(host, numerals, { ink = "#17130e", no = null, keyed = false, dist: D = 21, onReady } = {}) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: false, alpha: true, powerPreference: "high-performance" });
  } catch {
    host.classList.add("no-webgl");
    return { pulse() {}, empty() {} };
  }
  const dpr = Math.min(devicePixelRatio, 2);
  renderer.setPixelRatio(dpr);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.setClearColor(0x000000, 0);
  host.prepend(renderer.domElement);
  renderer.domElement.style.cssText = "display:block;width:100%;height:100%";
  renderer.domElement.setAttribute("aria-hidden", "true");

  const m = { light: G(0.93), mid: G(0.62), dark: G(0.12) };
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff, 0xbbbbbb, 0.75));
  const sun = new THREE.DirectionalLight(0xffffff, 3.2);
  sun.position.set(-8, 10, 12);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.bias = -0.0008;
  sun.shadow.normalBias = 0.02;
  Object.assign(sun.shadow.camera, { left: -8, right: 8, top: 7, bottom: -7, near: 1, far: 50 });
  scene.add(sun);

  const lock = buildLock(m);
  const holder = new THREE.Group();
  holder.add(lock.root);
  holder.rotation.set(-0.34, 0.44, 0.07);
  holder.position.y = 0.35;
  scene.add(holder);

  const camera = new THREE.PerspectiveCamera(26, 1, 1, 80);

  const rtColor = new THREE.WebGLRenderTarget(4, 4, { depthTexture: new THREE.DepthTexture(4, 4) });
  const rtNormal = new THREE.WebGLRenderTarget(4, 4);
  const normalMat = new THREE.MeshNormalMaterial();
  const inkC = new THREE.Color(ink);
  const post = new THREE.ShaderMaterial({
    vertexShader: VERT,
    fragmentShader: FRAG,
    transparent: true,
    depthTest: false,
    uniforms: {
      tColor: { value: rtColor.texture },
      tNormal: { value: rtNormal.texture },
      tDepth: { value: rtColor.depthTexture },
      res: { value: new THREE.Vector2(4, 4) },
      ink: { value: new THREE.Vector3(...inkC.clone().convertLinearToSRGB().toArray()) },
      pitch: { value: 4.4 * dpr },
      near: { value: 1 },
      far: { value: 80 },
      px: { value: dpr },
    },
  });
  const postScene = new THREE.Scene();
  postScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), post));
  const postCam = new THREE.Camera();

  // numerals overlay
  const NS = "http://www.w3.org/2000/svg";
  const labels = {};
  // where each numeral sits relative to its anchor, in px
  const OFF = { 10: [-58, 34], 12: [-70, -46], 14: [-20, -78], 16: [40, -74], 18: [74, 22], 20: [80, -20], 22: [62, -52], 24: [-70, 30] };
  for (const n of Object.keys(lock.anchors)) {
    const g = document.createElementNS(NS, "g");
    g.setAttribute("class", "numeral");
    g.dataset.part = n;
    const line = document.createElementNS(NS, "path");
    const text = document.createElementNS(NS, "text");
    text.textContent = n;
    g.append(line, text);
    numerals.append(g);
    labels[n] = { g, line, text };
  }
  const v = new THREE.Vector3();
  function placeNumerals(w, h) {
    numerals.setAttribute("viewBox", `0 0 ${w} ${h}`);
    holder.updateMatrixWorld(true);
    const s = Math.min(1, w / 620);
    for (const [n, a] of Object.entries(lock.anchors)) {
      v.copy(a);
      lock.root.localToWorld(v);
      v.project(camera);
      const x = (v.x * 0.5 + 0.5) * w, y = (-v.y * 0.5 + 0.5) * h;
      const [ox, oy] = OFF[n];
      const lx = x + ox * s, ly = y + oy * s;
      // a gentle curve, the way a draughtsman draws leaders
      const mx = (x + lx) / 2 + oy * 0.12 * s, my = (y + ly) / 2 - ox * 0.12 * s;
      labels[n].line.setAttribute("d", `M${x.toFixed(1)},${y.toFixed(1)} Q${mx.toFixed(1)},${my.toFixed(1)} ${lx.toFixed(1)},${ly.toFixed(1)}`);
      labels[n].text.setAttribute("x", (lx + (ox < 0 ? -4 : 4)).toFixed(1));
      labels[n].text.setAttribute("y", (ly + 5).toFixed(1));
      labels[n].text.setAttribute("text-anchor", ox < 0 ? "end" : "start");
    }
  }

  let W = 0, H = 0;
  function draw() {
    renderer.setRenderTarget(rtColor);
    renderer.clear();
    renderer.render(scene, camera);
    scene.overrideMaterial = normalMat;
    renderer.setRenderTarget(rtNormal);
    renderer.clear();
    renderer.render(scene, camera);
    scene.overrideMaterial = null;
    renderer.setRenderTarget(null);
    renderer.clear();
    renderer.render(postScene, postCam);
    placeNumerals(W, H);
  }

  let dirty = true;
  const resize = () => {
    const w = host.clientWidth, h = host.clientHeight;
    if (!w || !h) return;
    W = w; H = h;
    renderer.setSize(w, h, false);
    const bw = Math.round(w * dpr), bh = Math.round(h * dpr);
    rtColor.setSize(bw, bh);
    rtNormal.setSize(bw, bh);
    post.uniforms.res.value.set(bw, bh);
    const aspect = w / h;
    camera.aspect = aspect;
    const dist = D * Math.max(1, 1.12 / aspect);
    camera.position.set(0.4, 0.6, dist);
    camera.lookAt(0.2, -0.1, 0);
    camera.updateProjectionMatrix();
    dirty = true;
  };
  const ro = new ResizeObserver(resize);
  ro.observe(host);
  resize();

  // ── motion: the wheel steps one tooth per passed transfer; the bolt throws on a refusal
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const TOOTH = (Math.PI * 2) / 20;
  let wheelTarget = 0, wheelAngle = 0, pawlLift = 0, boltOut = 0, boltTarget = 0, boltHold = 0, tumble = 0;
  // the key: rest pose, and the pose in the keyhole (its shaft along the lock's own depth)
  const K = lock.key, rest = { p: K.position.clone(), q: K.quaternion.clone() };
  const inQ = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, Math.PI / 2, 0)), turnQ = new THREE.Quaternion(), X = new THREE.Vector3(1, 0, 0);
  const inP = new THREE.Vector3(-1.75, -1.43, 1.15), offP = new THREE.Vector3(-1.75, -1.43, 2.6), tmpP = new THREE.Vector3();
  const coinAt = lock.coin.position.clone(), INK = inkC.clone().convertLinearToSRGB(), NO = no ? new THREE.Color(no).convertLinearToSRGB() : INK;
  let keyT = 0, keyGoal = 0, turn = 0, turnGoal = 0, red = 0, lift = 0, liftGoal = 0, bare = false, busy = false, clock = 0;
  function pulse(kind) {
    if (reduce && keyed) { // no motion: the ink alone answers
      const c = kind === "refuse" ? NO : INK;
      post.uniforms.ink.value.set(c.r, c.g, c.b); dirty = true;
      return;
    }
    if (kind === "try") { keyGoal = 1; busy = true; red = 0; boltTarget = 0; boltHold = 0; return; }
    if (kind === "rest") { keyGoal = 0; turnGoal = 0; busy = false; return; }
    if (kind === "pass") {
      wheelTarget -= TOOTH * (keyed ? 5 : 1); tumble = 1;
      if (keyed) { busy = false; turnGoal = 1.5; liftGoal = 1; setTimeout(() => { keyGoal = 0; turnGoal = 0; if (!bare) liftGoal = 0; }, 1500); }
    } else {
      boltTarget = 1; boltHold = keyed ? 1.3 : 0.9;
      if (keyed) { busy = false; red = 1.6; turnGoal = 0; keyGoal = 0; }
    }
  }
  function empty(on) { bare = on; liftGoal = on ? 1 : 0; if (reduce) { lock.coin.visible = !on; dirty = true; } }
  function moveKey(dt) {
    clock += dt;
    keyT += (keyGoal - keyT) * Math.min(1, dt * (keyGoal ? 5 : 7));
    turn += (turnGoal - turn) * Math.min(1, dt * 8);
    lift += (liftGoal - lift) * Math.min(1, dt * 3.5);
    red = Math.max(0, red - dt);
    const a = Math.min(1, keyT / 0.6), b = Math.max(0, (keyT - 0.6) / 0.4); // first to the keyhole, then in
    tmpP.copy(offP).lerp(inP, b);
    K.position.copy(rest.p).lerp(tmpP, a);
    K.quaternion.copy(rest.q).slerp(inQ, a).multiply(turnQ.setFromAxisAngle(X, turn + (busy && keyT > 0.9 ? Math.sin(clock * 9) * 0.16 : 0)));
    lock.coin.position.set(coinAt.x, coinAt.y + lift * 1.6, coinAt.z + lift * 1.4);
    const size = 1 - Math.max(0, lift - 0.45) / 0.5;
    lock.coin.visible = size > 0.08;
    lock.coin.scale.setScalar(Math.max(0.08, size));
    const c = INK.clone().lerp(NO, Math.min(1, red * 2));
    post.uniforms.ink.value.set(c.r, c.g, c.b);
  }

  let visible = true;
  const io = new IntersectionObserver(([e]) => { visible = e.isIntersecting; if (visible) dirty = true; });
  io.observe(host);
  let last = 0, raf = 0, readyFired = false;
  const frame = (now) => {
    raf = requestAnimationFrame(frame);
    if (!visible) return;
    if (!reduce) {
      if (now - last < 33) return;
      const dt = Math.min(0.1, (now - (last || now)) / 1000);
      last = now;
      const before = wheelAngle + boltOut + pawlLift + tumble;
      // wheel eases to its next tooth; the pawl lifts while it moves, then drops
      const dw = wheelTarget - wheelAngle;
      wheelAngle += dw * Math.min(1, dt * 9);
      pawlLift = Math.min(0.16, Math.abs(dw) * 2.4);
      // bolt throws out fast, holds, then draws back
      if (boltHold > 0) { boltHold -= dt; if (boltHold <= 0) boltTarget = 0; }
      boltOut += (boltTarget - boltOut) * Math.min(1, dt * (boltTarget ? 14 : 4));
      tumble = Math.max(0, tumble - dt * 2.2);
      lock.wheel.rotation.z = wheelAngle;
      lock.pawl.rotation.z = pawlLift;
      lock.bolt.position.x = 2.15 + boltOut * 1.05;
      lock.tumblers.forEach((t, i) => (t.rotation.z = Math.sin(Math.min(1, tumble * 1.3 + i * 0.05) * Math.PI) * 0.12 * (tumble > 0 ? 1 : 0)));
      lock.coin.rotation.y = 0.5 + wheelAngle * 0.6;
      if (keyed) {
        const was = keyT + turn + lift + red;
        moveKey(dt);
        if (busy || Math.abs(keyT + turn + lift + red - was) > 1e-4) dirty = true;
      }
      if (Math.abs(wheelAngle + boltOut + pawlLift + tumble - before) > 1e-4) dirty = true;
    }
    if (dirty) {
      draw();
      dirty = false;
      if (!readyFired) { readyFired = true; onReady?.(); }
    }
  };
  raf = requestAnimationFrame(frame);
  document.fonts?.ready.then(() => (dirty = true));

  return { pulse, empty, destroy() { cancelAnimationFrame(raf); ro.disconnect(); io.disconnect(); renderer.dispose(); } };
}
