// The page's 3D: a small town built from code (no models, no third parties).
// 1) the hero: the town rises from the ground, then a car drives the day's route;
// 2) the story: a sticky scene driven by scrolling — the town opens, the
//    hand-made tangle appears, then it unlocks into the planned route.
// Loaded only after the page, only with WebGL, never when the person asked for
// less motion or to save data: then the flat pictures stay.
import * as THREE from '/landing/three.module.min.js';

const STOPS = [[0, 0], [6, -6], [8, -2], [4, 2], [0, 6], [-4, 2], [0, 0]];
const MESSY = [[0, 0], [0, 6], [6, -6], [-4, 2], [8, -2], [4, 2], [0, 0]];
const ease = (p) => (p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2);
const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));

function mat(c, extra) { return new THREE.MeshStandardMaterial({ color: c, roughness: 0.9, ...extra }); }

function manhattan(stops, y) {
  const pts = [];
  for (let i = 0; i < stops.length - 1; i++) {
    const [x0, z0] = stops[i], [x1, z1] = stops[i + 1];
    pts.push([x0, z0], [x1, z0]);
  }
  pts.push(stops[stops.length - 1]);
  const path = new THREE.CurvePath();
  for (let i = 0; i < pts.length - 1; i++) {
    const a = new THREE.Vector3(pts[i][0], y, pts[i][1]), b = new THREE.Vector3(pts[i + 1][0], y, pts[i + 1][1]);
    if (a.distanceTo(b) > 0.01) path.add(new THREE.LineCurve3(a, b));
  }
  return path;
}

function label(txt, bg) {
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const g = c.getContext('2d'); g.fillStyle = bg; g.beginPath(); g.arc(64, 64, 58, 0, 7); g.fill();
  g.strokeStyle = '#fff'; g.lineWidth = 8; g.stroke();
  g.fillStyle = '#fff'; g.font = 'bold 66px system-ui,sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(txt, 64, 68);
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), depthTest: false }));
  s.scale.set(1.3, 1.3, 1); return s;
}

// Builds the town into a scene. Returns what the animations move.
function town(scene) {
  scene.add(new THREE.HemisphereLight(0xfff6ea, 0xc9b79c, 1.6));
  const sun = new THREE.DirectionalLight(0xffffff, 1.9);
  sun.position.set(8, 16, 6); sun.castShadow = true; sun.shadow.mapSize.set(1024, 1024);
  Object.assign(sun.shadow.camera, { left: -12, right: 12, top: 12, bottom: -12, near: 1, far: 40 });
  scene.add(sun);

  const ground = new THREE.Mesh(new THREE.BoxGeometry(19, 0.4, 19), mat(0xe8dcc8));
  ground.position.y = -0.2; ground.receiveShadow = true; scene.add(ground);
  const roadM = mat(0xfbf6ef);
  for (let i = -8; i <= 8; i += 2) {
    const a = new THREE.Mesh(new THREE.BoxGeometry(18.4, 0.02, 0.5), roadM); a.position.set(0, 0.01, i); a.receiveShadow = true; scene.add(a);
    const b = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.02, 18.4), roadM); b.position.set(i, 0.011, 0); b.receiveShadow = true; scene.add(b);
  }
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const wall = [0xf3e9da, 0xe9d8bf, 0xf6efe4, 0xdcc6a6].map((c) => mat(c));
  const roof = [0xc8643c, 0xa9532f, 0x8c6a4f].map((c) => mat(c));
  const tree = mat(0x6f9a6a);
  const rising = []; // groups that grow out of the ground, with a delay by distance
  for (let x = -7; x <= 7; x += 2) for (let z = -7; z <= 7; z += 2) {
    const g = new THREE.Group(); g.position.set(x, 0, z);
    const r = rnd();
    if (r < 0.12) {
      for (let k = 0; k < 3; k++) {
        const t = new THREE.Mesh(new THREE.SphereGeometry(0.28 + rnd() * 0.12, 10, 8), tree);
        t.position.set((rnd() - 0.5) * 0.9, 0.35, (rnd() - 0.5) * 0.9); t.castShadow = true; g.add(t);
      }
    } else {
      const n = r < 0.55 ? 1 : 2;
      for (let k = 0; k < n; k++) {
        const w = n === 1 ? 0.9 + rnd() * 0.3 : 0.6, d = 0.8 + rnd() * 0.3, h = 0.35 + rnd() * (Math.abs(x) + Math.abs(z) < 6 ? 0.7 : 0.5);
        const ox = n === 1 ? 0 : (k ? 0.38 : -0.38);
        const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), wall[(rnd() * wall.length) | 0]);
        m.position.set(ox, h / 2, 0); m.castShadow = m.receiveShadow = true; g.add(m);
        if (h < 0.8) {
          const p = new THREE.Mesh(new THREE.ConeGeometry(Math.max(w, d) * 0.72, 0.35, 4), roof[(rnd() * roof.length) | 0]);
          p.rotation.y = Math.PI / 4; p.position.set(ox, h + 0.17, 0); p.castShadow = true; g.add(p);
        }
      }
    }
    g.userData.delay = Math.hypot(x, z) / 10; g.scale.y = 0.001;
    scene.add(g); rising.push(g);
  }

  const mkRoute = (stops, color, y, r) => {
    const path = manhattan(stops, y);
    const geo = new THREE.TubeGeometry(path, 600, r, 8, false);
    const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color, roughness: 0.5, transparent: true }));
    geo.setDrawRange(0, 0); scene.add(m);
    return { path, mesh: m, n: geo.index.count, len: path.getLength() };
  };
  const good = mkRoute(STOPS, 0xd2522b, 0.09, 0.11);
  good.mesh.material.emissive = new THREE.Color(0x6a1d08);
  const bad = mkRoute(MESSY, 0x5a4a3e, 0.06, 0.1);

  const pins = [];
  STOPS.slice(1, 6).forEach(([x, z], i) => {
    const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 1.2, 8), mat(0x2a1d14));
    stem.position.set(x + 0.45, 0.6, z + 0.45); stem.castShadow = true;
    const s = label(String(i + 1), i === 2 ? '#1f6f5c' : '#d2522b'); s.position.set(x + 0.45, 1.55, z + 0.45);
    const g = new THREE.Group(); g.add(stem, s); g.scale.setScalar(0.001); scene.add(g); pins.push(g);
  });
  const home = new THREE.Group();
  const hb = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.6, 0.8), mat(0x2a1d14)); hb.position.y = 0.3; hb.castShadow = true;
  const hr = new THREE.Mesh(new THREE.ConeGeometry(0.66, 0.45, 4), mat(0x2a1d14)); hr.rotation.y = Math.PI / 4; hr.position.y = 0.82; hr.castShadow = true;
  home.add(hb, hr); home.position.set(0.7, 0, 0.7); scene.add(home);

  const car = new THREE.Group();
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.22, 0.34), mat(0x1f6f5c)); body.position.y = 0.2; body.castShadow = true;
  const top = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.16, 0.3), mat(0xf6efe4)); top.position.set(-0.04, 0.38, 0);
  car.add(body, top); car.visible = false; scene.add(car);

  // where along the good route each stop is (0..1)
  const stopAt = [];
  for (let s = 1; s < 6; s++) {
    let d = 0;
    for (let i = 0; i < s; i++) d += Math.abs(STOPS[i + 1][0] - STOPS[i][0]) + Math.abs(STOPS[i + 1][1] - STOPS[i][1]);
    stopAt.push(d / good.len);
  }

  return {
    grow(p) { // p 0..1: the town rises, nearest blocks first
      for (const g of rising) { const q = clamp((p - g.userData.delay * 0.6) / 0.4); const e = 1 - Math.pow(1 - q, 3); g.scale.y = Math.max(0.001, e * (1 + 0.15 * Math.sin(q * Math.PI))); }
    },
    draw(r, p) { r.mesh.geometry.setDrawRange(0, Math.floor(r.n * clamp(p) / 6) * 6); },
    good, bad, pins, car, stopAt,
    drive(p) {
      const pos = good.path.getPointAt(Math.min(p, 0.9999)), ahead = good.path.getPointAt(Math.min(p + 0.002, 1));
      car.position.copy(pos); car.position.y = 0;
      if (ahead.distanceTo(pos) > 1e-4) car.rotation.y = Math.atan2(-(ahead.z - pos.z), ahead.x - pos.x);
    },
    popPins(on) { pins.forEach((g, i) => { const t = on(i) ? 1 : 0.001; g.scale.setScalar(g.scale.x + (t - g.scale.x) * 0.18); }); },
  };
}

function stage(host, cls) {
  let renderer;
  try { renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power' }); }
  catch (e) { return null; }
  const W = () => host.clientWidth, H = () => host.clientHeight;
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
  renderer.setSize(W(), H());
  renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.domElement.className = cls; renderer.domElement.setAttribute('aria-hidden', 'true');
  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(32, W() / H(), 0.1, 200);
  host.appendChild(renderer.domElement);
  addEventListener('resize', () => { renderer.setSize(W(), H()); cam.aspect = W() / H(); cam.updateProjectionMatrix(); });
  let visible = false;
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; }).observe(host);
  return { renderer, scene, cam, isVisible: () => visible && !document.hidden };
}

// ---- 1) hero
const heroHost = document.querySelector('.map');
if (heroHost) {
  const st = stage(heroHost, 'town');
  if (st) {
    const T = town(st.scene);
    T.car.visible = true;
    heroHost.classList.add('is3d');
    const rows = [...document.querySelectorAll('.side .stop')];
    let tx = 0, ty = 0, mx = 0, my = 0, last = -1;
    heroHost.parentElement.addEventListener('pointermove', (e) => { const r = heroHost.getBoundingClientRect(); tx = (e.clientX - r.left) / r.width - 0.5; ty = (e.clientY - r.top) / r.height - 0.5; });
    const t0 = performance.now(), BUILD = 1800, DRIVE = 14000, PAUSE = 2500;
    const frame = (now) => {
      requestAnimationFrame(frame);
      if (!st.isVisible()) return;
      const t = now - t0;
      T.grow(clamp(t / BUILD));
      const cyc = Math.max(0, t - BUILD) % (DRIVE + PAUSE);
      const e = ease(clamp(cyc / DRIVE));
      T.draw(T.good, e); T.drive(e);
      let cur = -1; T.popPins((i) => { const on = e >= T.stopAt[i] - 0.02; if (on) cur = i; return on; });
      if (cur !== last) { rows.forEach((r, i) => r.classList.toggle('on', i === cur + 1)); last = cur; }
      mx += (tx - mx) * 0.05; my += (ty - my) * 0.05;
      const intro = 1 - ease(clamp(t / 2600)); // starts close and high, settles
      const a = now * 0.00006 + 0.7 + mx * 0.4 + intro * 0.9;
      const r = (21 - intro * 6) * (st.cam.aspect < 1 ? 1.15 : 1);
      st.cam.position.set(Math.cos(a) * r, 19 + intro * 8 - my * 3, Math.sin(a) * r);
      st.cam.lookAt(3, 0, -1);
      st.renderer.render(st.scene, st.cam);
    };
    requestAnimationFrame(frame);
  }
}

// ---- 2) the story, driven by scrolling
const story = document.getElementById('story');
if (story) {
  const host = story.querySelector('.stage');
  story.classList.add('is3d'); // the stage needs its size before the canvas is made
  const st = stage(host, 'town');
  if (!st) story.classList.remove('is3d');
  if (st) {
    const T = town(st.scene);
    const steps = [...story.querySelectorAll('.beat')];
    const kmEl = story.querySelector('[data-km]');
    const fmt = (v) => v.toFixed(1).replace('.', document.documentElement.lang === 'el' ? ',' : '.');
    let cur = 0, target = 0, lastBeat = -1;
    const progress = () => {
      const r = story.getBoundingClientRect();
      return clamp(-r.top / Math.max(1, r.height - innerHeight));
    };
    const frame = (now) => {
      requestAnimationFrame(frame);
      target = progress();
      cur += (target - cur) * 0.12;
      if (!st.isVisible()) return;
      const p = cur;
      // 0–0.3: the town opens · 0.3–0.6: the hand-made tangle · 0.6–1: unlocked, the planned route
      T.grow(clamp(p / 0.28));
      const bp = clamp((p - 0.3) / 0.25), gp = clamp((p - 0.62) / 0.24);
      T.draw(T.bad, bp);
      T.bad.mesh.material.opacity = 1 - 0.8 * gp;
      T.draw(T.good, gp);
      T.popPins((i) => p > 0.3 && (gp > 0 ? gp >= T.stopAt[i] - 0.02 : true));
      const km = p < 0.3 ? 0 : gp > 0 ? 133.3 - (133.3 - 116.6) * ease(gp) : 133.3 * ease(bp);
      if (kmEl) kmEl.textContent = fmt(km);
      const beat = p < 0.3 ? 0 : p < 0.6 ? 1 : 2;
      if (beat !== lastBeat) { steps.forEach((s, i) => s.classList.toggle('on', i === beat)); story.dataset.beat = beat; lastBeat = beat; }
      // camera: starts low over the streets, lifts up and turns as the plan unlocks
      const a = 0.4 + p * 1.6 + now * 0.00003;
      const k = st.cam.aspect < 1 ? 1.6 : 1, r = (26 - p * 6) * k, y = (7 + p * 16) * k;
      st.cam.position.set(Math.cos(a) * r, y, Math.sin(a) * r);
      st.cam.lookAt(2, 0, 0);
      st.renderer.render(st.scene, st.cam);
    };
    requestAnimationFrame(frame);
  }
}
