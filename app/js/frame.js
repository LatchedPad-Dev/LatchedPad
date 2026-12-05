// The title plate: a hoist room that frames the headline, engraved in one ink.
// A riveted rail runs across the top. From it hang chains and latch hooks, each hook
// with its spring latch closed across the throat, holding padlocks, keys and coins; at
// either side a heavy hook block lowers a lock. On the floor: ratchet wheels, padlocks,
// coin stacks and keys, with one lock on a pedestal at the centre. Real geometry is lit,
// then every pixel is redrawn as hatch lines and contour strokes (the same pass as the
// lock plate). Static: it draws once per size and never animates.
import * as THREE from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { G, mesh, ratchet, key as keyShape, coin } from "./plate.js";

const VERT = `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
const FRAG = `
precision highp float;
uniform sampler2D tColor; uniform sampler2D tNormal; uniform sampler2D tDepth;
uniform vec2 res; uniform vec3 ink; uniform float pitch; uniform float near; uniform float far; uniform float px;
varying vec2 vUv;
float viewZ(vec2 uv){ return near + texture2D(tDepth, uv).x * (far - near); }
float hatch(vec2 p, float ang, float pt, float s){
  if (s < 0.03) return 0.0;
  float c = p.x * cos(ang) + p.y * sin(ang);
  c += sin(p.x * 0.011 + p.y * 0.007) * 1.4 * px;
  float f = abs(fract(c / pt) - 0.5) * 2.0;
  float hw = 1.0 - s * 0.6;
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
  edge = max(edge, smoothstep(0.10, 0.28, dz));
  float a = src.a;
  vec3 c = pow(max(src.rgb, 0.0), vec3(1.0 / 2.2));
  float tone = min(1.0, dot(c, vec3(0.299, 0.587, 0.114)));
  float d = a * (1.0 - tone);
  vec3 an = abs(nrm.xyz * 2.0 - 1.0);
  float ang = 0.62;
  if (an.y > 0.8) ang = 0.14; else if (an.x > 0.8) ang = 1.36;
  vec2 p = gl_FragCoord.xy;
  float k = hatch(p, ang, pitch, smoothstep(0.10, 0.80, d));
  k = max(k, hatch(p, ang + 1.15, pitch, smoothstep(0.50, 0.95, d)));
  k = max(k, hatch(p, ang - 0.6, pitch * 0.8, smoothstep(0.78, 1.0, d)));
  k = max(k, edge);
  gl_FragColor = vec4(ink * k, k);
}`;

const Y = new THREE.Vector3(0, 1, 0);
/** A rod from a to b. */
function rod(m, mat, parent, a, b, r) {
  const d = b.clone().sub(a), len = d.length();
  const c = mesh(new THREE.CylinderGeometry(r, r, len, 12), mat, parent, (a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
  c.quaternion.setFromUnitVectors(Y, d.normalize());
  return c;
}

/** A padlock, origin at the top of its shackle, body below. */
function padlock(m, s = 1) {
  const g = new THREE.Group();
  const R = 0.27 * s, t = 0.062 * s, leg = 0.2 * s;
  mesh(new THREE.TorusGeometry(R, t, 12, 36, Math.PI), m.light, g, 0, -R, 0);
  for (const x of [-R, R]) mesh(new THREE.CylinderGeometry(t, t, leg, 14), m.light, g, x, -R - leg / 2, 0);
  const bw = 0.8 * s, bh = 0.64 * s, by = -R - leg - bh / 2 + 0.02 * s;
  mesh(new RoundedBoxGeometry(bw, bh, 0.32 * s, 2, 0.07 * s), m.light, g, 0, by, 0);
  mesh(new RoundedBoxGeometry(bw * 0.86, 0.06 * s, 0.34 * s, 2, 0.02 * s), m.mid, g, 0, by + bh * 0.3, 0);
  mesh(new RoundedBoxGeometry(0.3 * s, 0.3 * s, 0.04 * s, 2, 0.04 * s), m.mid, g, 0, by - 0.04 * s, 0.17 * s);
  const hole = mesh(new THREE.CylinderGeometry(0.05 * s, 0.05 * s, 0.06 * s, 16), m.dark, g, 0, by - 0.02 * s, 0.19 * s);
  hole.rotation.x = Math.PI / 2;
  mesh(new THREE.BoxGeometry(0.04 * s, 0.11 * s, 0.06 * s), m.dark, g, 0, by - 0.1 * s, 0.19 * s);
  return g;
}
const PADLOCK_H = 0.27 + 0.2 + 0.64; // shackle top to body bottom, per unit of scale

/** A key hung by its bow, origin at the top of the bow. */
function hangingKey(m, s = 0.3) {
  const inner = keyShape(m);
  inner.rotation.z = -Math.PI / 2;
  inner.position.y = -2.0;
  const g = new THREE.Group(), wrap = new THREE.Group();
  wrap.add(inner);
  wrap.scale.setScalar(s);
  g.add(wrap);
  return g;
}

/**
 * A latch hook: eye, shank, a bowl that turns up to a point, and the spring latch
 * closed across the throat. Origin at the top of the eye. Returns { g, seat } where
 * seat is the bottom of the bowl, where a load hangs.
 */
function hook(m, s = 1) {
  const g = new THREE.Group();
  const eye = mesh(new THREE.TorusGeometry(0.15 * s, 0.05 * s, 12, 28), m.light, g, 0, -0.15 * s, 0);
  eye.rotation.y = Math.PI / 2;
  mesh(new THREE.CylinderGeometry(0.1 * s, 0.1 * s, 0.1 * s, 16), m.mid, g, 0, -0.33 * s, 0);
  mesh(new THREE.CylinderGeometry(0.075 * s, 0.09 * s, 0.62 * s, 16), m.light, g, 0, -0.69 * s, 0);
  const R = 0.32 * s, cx = R, cy = -1.0 * s;
  const pts = [new THREE.Vector3(0, -0.96 * s, 0)];
  for (let i = 0; i <= 24; i++) {
    const a = Math.PI + (i / 24) * (Math.PI + 0.75);
    pts.push(new THREE.Vector3(cx + Math.cos(a) * R, cy + Math.sin(a) * R, 0));
  }
  const bowl = new THREE.CatmullRomCurve3(pts);
  mesh(new THREE.TubeGeometry(bowl, 48, 0.085 * s, 12, false), m.light, g);
  // the point: a cone along the bowl's last tangent
  const tip = bowl.getPoint(1), tan = bowl.getTangent(1);
  const cone = mesh(new THREE.ConeGeometry(0.085 * s, 0.2 * s, 12), m.light, g, tip.x + tan.x * 0.1 * s, tip.y + tan.y * 0.1 * s, 0);
  cone.quaternion.setFromUnitVectors(Y, tan);
  // the latch: a spring blade from the shank across the throat to the point
  const a = new THREE.Vector3(0.02 * s, -0.62 * s, 0.03 * s), b = tip.clone().add(new THREE.Vector3(-0.02 * s, 0.06 * s, 0.03 * s));
  rod(m, m.mid, g, a, b, 0.022 * s);
  mesh(new THREE.CylinderGeometry(0.045 * s, 0.045 * s, 0.2 * s, 12), m.dark, g, a.x, a.y, a.z).rotation.x = Math.PI / 2;
  return { g, seat: new THREE.Vector3(cx, cy - R + 0.02 * s, 0) };
}

/** A hook block: side plates over a ratchet sheave, with a heavy hook below. */
function hookBlock(m, s = 1) {
  const g = new THREE.Group();
  for (const z of [-0.22, 0.22]) mesh(new RoundedBoxGeometry(1.0 * s, 1.25 * s, 0.1 * s, 2, 0.05 * s), m.light, g, 0, -0.75 * s, z * s);
  const w = ratchet(m, 0.42 * s, 18);
  w.scale.set(1, 1, 0.6);
  w.position.set(0, -0.65 * s, 0.24 * s);
  g.add(w);
  for (const [x, y] of [[-0.36, -0.25], [0.36, -0.25], [-0.36, -1.22], [0.36, -1.22]]) {
    const b = mesh(new THREE.CylinderGeometry(0.06 * s, 0.06 * s, 0.6 * s, 10), m.mid, g, x * s, y * s, 0);
    b.rotation.x = Math.PI / 2;
  }
  mesh(new RoundedBoxGeometry(0.5 * s, 0.22 * s, 0.4 * s, 2, 0.04 * s), m.mid, g, 0, -1.47 * s, 0);
  const h = hook(m, 1.5 * s);
  h.g.position.y = -1.5 * s;
  g.add(h.g);
  return { g, seat: h.seat.clone().multiplyScalar(1).add(new THREE.Vector3(0, -1.5 * s, 0)) };
}

function coinStack(m, n, r = 0.34) {
  const g = new THREE.Group();
  for (let i = 0; i < n; i++) mesh(new THREE.CylinderGeometry(r, r, 0.1, 36), i % 2 ? m.mid : m.light, g, Math.sin(i * 2.1) * 0.04, 0.05 + i * 0.105, Math.cos(i * 1.7) * 0.04);
  return g;
}

/** Chain links from (0,0,0) down; returns the group and the y of its last link. */
function chainLinks(m, parent, links) {
  for (let i = 0; i < links; i++) {
    const t = mesh(new THREE.TorusGeometry(0.15, 0.04, 10, 24), i % 2 ? m.mid : m.light, parent, 0, -0.14 - i * 0.22, 0);
    t.scale.set(0.78, 1, 1);
    t.rotation.y = i % 2 ? Math.PI / 2 : 0.25;
  }
  return -0.14 - links * 0.22 - 0.04;
}

/** Hang a load (0 coin, 1 padlock, 2 key, 3 nothing) at point p, e.g. a hook's seat. */
function load(m, parent, p, what, rnd) {
  if (what === 0) { const c = coin(m, 0.3); c.position.set(p.x, p.y - 0.3, p.z); c.rotation.y = 0.35; parent.add(c); }
  else if (what === 1) { const l = padlock(m, 0.62 + rnd() * 0.16); l.position.set(p.x, p.y + 0.06, p.z); l.rotation.y = 0.25; parent.add(l); }
  else if (what === 2) { const k = hangingKey(m, 0.27); k.position.set(p.x, p.y + 0.04, p.z); k.rotation.y = -0.35; parent.add(k); }
}

/** A chain from the rail ending in a latch hook that carries a load. */
function hookChain(m, links, what, s, rnd) {
  const g = new THREE.Group();
  const y = chainLinks(m, g, links);
  const h = hook(m, s);
  h.g.position.y = y;
  g.add(h.g);
  load(m, g, h.seat.clone().add(new THREE.Vector3(0, y, 0)), what, rnd);
  return g;
}

export function mountFrame(host, { ink = "#DDE3F1" } = {}) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: false, alpha: true, powerPreference: "high-performance" });
  } catch { host.classList.add("no-webgl"); return; }
  const dpr = Math.max(1.5, Math.min(devicePixelRatio, 2));
  renderer.setPixelRatio(dpr);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.setClearColor(0x000000, 0);
  host.prepend(renderer.domElement);
  renderer.domElement.style.cssText = "display:block;width:100%;height:100%";
  renderer.domElement.setAttribute("aria-hidden", "true");

  const m = { light: G(0.93), mid: G(0.6), dark: G(0.1) };
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff, 0xbbbbbb, 0.7));
  const sun = new THREE.DirectionalLight(0xffffff, 3.3);
  sun.position.set(-7, 10, 9);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.bias = -0.0008;
  sun.shadow.normalBias = 0.02;
  Object.assign(sun.shadow.camera, { left: -16, right: 16, top: 12, bottom: -12, near: 1, far: 60 });
  scene.add(sun);

  const VH = 10;
  const camera = new THREE.OrthographicCamera(-8, 8, 5, -5, 1, 60);
  let content = new THREE.Group();
  scene.add(content);
  const tilt = (o, ry, rx = 0.2) => o.rotation.set(rx, ry, 0);

  function build(hw) {
    scene.remove(content);
    content.traverse((o) => o.geometry?.dispose?.());
    content = new THREE.Group();
    scene.add(content);
    const wide = hw > 4.4;
    const top = 4.92, floor = -4.72;
    let seed = 29;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

    // the rail: a riveted beam across the top, with a trolley over each hanging line
    const rail = new THREE.Group();
    mesh(new THREE.BoxGeometry(hw * 2 + 2, 0.16, 0.9), m.light, rail, 0, top + 0.42, 0);
    mesh(new THREE.BoxGeometry(hw * 2 + 2, 0.5, 0.14), m.mid, rail, 0, top + 0.17, 0);
    mesh(new THREE.BoxGeometry(hw * 2 + 2, 0.14, 0.9), m.light, rail, 0, top - 0.06, 0);
    for (let x = -hw - 1; x <= hw + 1; x += 0.62) mesh(new THREE.SphereGeometry(0.045, 8, 6), m.dark, rail, x, top + 0.17, 0.08);
    rail.rotation.x = 0.18;
    content.add(rail);
    const trolley = (x, z = 0) => {
      const t = new THREE.Group();
      mesh(new RoundedBoxGeometry(0.5, 0.26, 0.5, 2, 0.04), m.light, t, 0, top - 0.26, z);
      for (const dx of [-0.16, 0.16]) { const w = mesh(new THREE.CylinderGeometry(0.09, 0.09, 0.6, 16), m.mid, t, x * 0 + dx, top - 0.1, z); w.rotation.x = Math.PI / 2; }
      t.position.x = x;
      content.add(t);
      return new THREE.Vector3(x, top - 0.4, z);
    };

    if (wide) {
      for (const side of [-1, 1]) {
        // a heavy hook block lowering a great padlock, on two falls of chain
        const x0 = side * (hw - 1.55);
        const yb = 0.9;
        for (const dx of [-0.32, 0.32]) {
          const a = trolley(x0 + dx * 1.6);
          const g = new THREE.Group();
          const n = Math.round((a.y - yb) / 0.22);
          chainLinks(m, g, n);
          g.position.copy(a);
          g.rotation.z = -dx * 0.12;
          content.add(g);
        }
        const hb = hookBlock(m, 1.05);
        hb.g.position.set(x0, yb, 0.2);
        hb.g.rotation.y = side * -0.28;
        content.add(hb.g);
        const seat = hb.seat.clone().applyEuler(hb.g.rotation).add(hb.g.position);
        const big = padlock(m, 1.45);
        big.position.set(seat.x, seat.y + 0.1, seat.z + 0.1);
        big.rotation.y = side * -0.2;
        content.add(big);
        // a ratchet wheel standing behind, like a winch drum
        const w = ratchet(m, 1.35, 32);
        w.scale.set(1, 1, 0.5);
        w.position.set(side * (hw - 3.2), floor + 1.2, -4);
        w.rotation.set(0.05, side * -0.5, 0);
        content.add(w);
        // further lines of hooks beside it
        for (const [dx, links, what, s] of [[2.85, 4, 2, 0.9], [3.75, 7, 0, 0.8], [0.35, 9, 3, 0.75]]) {
          const p = trolley(side * (hw - dx), -0.6);
          const hc = hookChain(m, links, what, s, rnd);
          hc.position.copy(p);
          hc.rotation.y = rnd() * 0.8 - 0.4;
          content.add(hc);
        }
      }
    }
    // across the middle: short lines, so the headline has its air
    const xs = wide ? [-0.46, -0.3, -0.15, 0, 0.15, 0.3, 0.46] : [-0.78, -0.42, 0, 0.42, 0.78];
    xs.forEach((f, i) => {
      const p = trolley(f * hw, -1.2);
      const centre = Math.abs(f) < 0.36;
      // on a narrow plate every line stays short, clear of the headline
      const links = !wide ? i % 2 : centre ? 1 + (i % 2) : 3 + Math.floor(rnd() * 3);
      const hc = hookChain(m, links, [1, 0, 2, 3, 0, 1, 2][i % 7], !wide ? 0.52 : centre ? 0.62 : 0.72, rnd);
      hc.position.copy(p);
      hc.rotation.y = rnd() * 0.8 - 0.4;
      content.add(hc);
    });

    // the floor: a back row of ratchet wheels, padlocks and coin stacks
    const span = hw * (wide ? 0.58 : 0.8);
    for (let x = -span, i = 0; x <= span + 0.01; x += 1.3, i++) {
      if (Math.abs(x) < 1.0) continue;
      if (i % 3 === 1) {
        const p = padlock(m, 1.0);
        p.position.set(x, floor + PADLOCK_H * 1.0 + 0.05, -0.8);
        tilt(p, i % 2 ? 0.3 : -0.3, 0.12);
        content.add(p);
      } else if (i % 3 === 0) {
        const w = ratchet(m, 0.62, 20);
        w.scale.set(1, 1, 0.6);
        w.position.set(x, floor + 0.66, -1.4);
        w.rotation.set(0.08, i % 2 ? 0.6 : -0.5, 0);
        content.add(w);
      } else {
        const st = coinStack(m, 4 + Math.floor(rnd() * 6), 0.36);
        st.position.set(x, floor - 0.2, -1.1);
        st.rotation.x = 0.2;
        content.add(st);
      }
    }
    // and a front row: one lock on a pedestal at the centre, keys, coins and open hooks
    const fr = wide ? [-0.56, -0.42, -0.28, -0.14, 0, 0.14, 0.28, 0.42, 0.56] : [-0.6, 0, 0.6];
    fr.forEach((f, i) => {
      const x = f * hw;
      if (f === 0) {
        const ph = 0.34;
        mesh(new THREE.CylinderGeometry(0.85, 0.85, ph, 56), m.light, content, x, floor + ph / 2, 1.2).rotation.x = 0.2;
        const p = padlock(m, 1.3);
        p.position.set(x, floor + ph + PADLOCK_H * 1.3 + 0.02, 1.35);
        tilt(p, 0.32, 0.12);
        content.add(p);
        const w = ratchet(m, 1.05, 26);
        w.scale.set(1, 1, 0.45);
        w.position.set(x, floor + ph + 0.95, 0.4);
        w.rotation.set(0.1, 0.3, 0);
        content.add(w);
      } else if (i % 3 === 0) {
        const k = keyShape(m);
        k.scale.setScalar(0.42);
        k.position.set(x, floor + 0.12, 2);
        k.rotation.set(-0.9, 0, i % 2 ? 0.25 : -0.2);
        content.add(k);
      } else if (i % 3 === 1) {
        const st = coinStack(m, 3 + Math.floor(rnd() * 5), 0.3);
        st.position.set(x, floor, 2);
        st.rotation.x = 0.2;
        content.add(st);
        const c = coin(m, 0.34);
        c.position.set(x + 0.55, floor + 0.34, 2.2);
        c.rotation.set(0.1, 0.9, 0.2);
        content.add(c);
      } else {
        const h = hook(m, 0.7);
        h.g.position.set(x, floor + 0.9, 2);
        h.g.rotation.set(0.2, i % 2 ? -0.5 : 0.5, i % 2 ? 0.35 : -0.35);
        content.add(h.g);
      }
    });
  }

  const rtColor = new THREE.WebGLRenderTarget(4, 4, { depthTexture: new THREE.DepthTexture(4, 4) });
  const rtNormal = new THREE.WebGLRenderTarget(4, 4);
  const normalMat = new THREE.MeshNormalMaterial();
  const inkC = new THREE.Color(ink);
  const post = new THREE.ShaderMaterial({
    vertexShader: VERT, fragmentShader: FRAG, transparent: true, depthTest: false,
    uniforms: {
      tColor: { value: rtColor.texture }, tNormal: { value: rtNormal.texture }, tDepth: { value: rtColor.depthTexture },
      res: { value: new THREE.Vector2(4, 4) },
      ink: { value: new THREE.Vector3(...inkC.clone().convertLinearToSRGB().toArray()) },
      pitch: { value: 3.0 * dpr }, near: { value: 1 }, far: { value: 60 }, px: { value: dpr * 0.62 },
    },
  });
  const postScene = new THREE.Scene();
  postScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), post));
  const postCam = new THREE.Camera();

  function draw() {
    renderer.setRenderTarget(rtColor); renderer.clear(); renderer.render(scene, camera);
    scene.overrideMaterial = normalMat;
    renderer.setRenderTarget(rtNormal); renderer.clear(); renderer.render(scene, camera);
    scene.overrideMaterial = null;
    renderer.setRenderTarget(null); renderer.clear(); renderer.render(postScene, postCam);
  }

  let lastHw = -1, raf = 0;
  const resize = () => {
    const w = host.clientWidth, h = host.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    const bw = Math.round(w * dpr), bh = Math.round(h * dpr);
    rtColor.setSize(bw, bh); rtNormal.setSize(bw, bh);
    post.uniforms.res.value.set(bw, bh);
    const hw = (VH / 2) * (w / h);
    camera.left = -hw; camera.right = hw; camera.top = VH / 2; camera.bottom = -VH / 2;
    camera.position.set(0, 0, 30); camera.lookAt(0, 0, 0); camera.updateProjectionMatrix();
    if (Math.abs(hw - lastHw) > 0.05) { build(hw); lastHw = hw; }
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => { draw(); host.classList.add("is-drawn"); });
  };
  new ResizeObserver(resize).observe(host);
  resize();
}
