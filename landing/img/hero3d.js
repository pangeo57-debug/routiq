// The hero's small 3D town: streets, houses, five stops and a car that drives
// the day's route. Loaded only after the page, only with WebGL, and never when
// the person asked for less motion or to save data: then the flat map stays.
import * as THREE from '/landing/three.module.min.js';

const host = document.querySelector('.map');
if (host) start(host);

function start(host) {
  let renderer;
  try { renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power' }); }
  catch (e) { return; }
  const W = () => host.clientWidth, H = () => host.clientHeight;
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
  renderer.setSize(W(), H());
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.domElement.className = 'town';
  renderer.domElement.setAttribute('aria-hidden', 'true');

  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(32, W() / H(), 0.1, 200);

  scene.add(new THREE.HemisphereLight(0xfff6ea, 0xc9b79c, 1.6));
  const sun = new THREE.DirectionalLight(0xffffff, 1.9);
  sun.position.set(8, 16, 6);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  Object.assign(sun.shadow.camera, { left: -12, right: 12, top: 12, bottom: -12, near: 1, far: 40 });
  scene.add(sun);

  const mat = (c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.9 });
  // ground and streets every 2 units
  const ground = new THREE.Mesh(new THREE.BoxGeometry(19, 0.4, 19), mat(0xe8dcc8));
  ground.position.y = -0.2; ground.receiveShadow = true; scene.add(ground);
  const roadM = mat(0xfbf6ef);
  for (let i = -8; i <= 8; i += 2) {
    const a = new THREE.Mesh(new THREE.BoxGeometry(18.4, 0.02, 0.5), roadM); a.position.set(0, 0.01, i); a.receiveShadow = true; scene.add(a);
    const b = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.02, 18.4), roadM); b.position.set(i, 0.011, 0); b.receiveShadow = true; scene.add(b);
  }
  // houses in the blocks (fixed seed: the same town every visit)
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const wall = [0xf3e9da, 0xe9d8bf, 0xf6efe4, 0xdcc6a6].map(mat);
  const roof = [0xc8643c, 0xa9532f, 0x8c6a4f].map(mat);
  const tree = mat(0x6f9a6a);
  for (let x = -7; x <= 7; x += 2) for (let z = -7; z <= 7; z += 2) {
    const r = rnd();
    if (r < 0.12) { // a little park
      for (let k = 0; k < 3; k++) {
        const t = new THREE.Mesh(new THREE.SphereGeometry(0.28 + rnd() * 0.12, 10, 8), tree);
        t.position.set(x + (rnd() - 0.5) * 0.9, 0.35, z + (rnd() - 0.5) * 0.9); t.castShadow = true; scene.add(t);
      }
      continue;
    }
    const n = r < 0.55 ? 1 : 2;
    for (let k = 0; k < n; k++) {
      const w = n === 1 ? 0.9 + rnd() * 0.3 : 0.6, d = 0.8 + rnd() * 0.3, h = 0.35 + rnd() * (Math.abs(x) + Math.abs(z) < 6 ? 0.7 : 0.5);
      const ox = n === 1 ? 0 : (k ? 0.38 : -0.38);
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), wall[(rnd() * wall.length) | 0]);
      m.position.set(x + ox, h / 2, z); m.castShadow = m.receiveShadow = true; scene.add(m);
      if (h < 0.8) { // a pitched roof on the low houses
        const p = new THREE.Mesh(new THREE.ConeGeometry(Math.max(w, d) * 0.72, 0.35, 4), roof[(rnd() * roof.length) | 0]);
        p.rotation.y = Math.PI / 4; p.position.set(x + ox, h + 0.17, z); p.castShadow = true; scene.add(p);
      }
    }
  }

  // the day: home → 1..5 → home, along the streets
  const stops = [[0, 0], [6, -6], [8, -2], [4, 2], [0, 6], [-4, 2], [0, 0]];
  const pts = [];
  for (let i = 0; i < stops.length - 1; i++) {
    const [x0, z0] = stops[i], [x1, z1] = stops[i + 1];
    pts.push([x0, z0], [x1, z0]);
    if (i === stops.length - 2) pts.push([x1, z1]);
  }
  const path = new THREE.CurvePath();
  for (let i = 0; i < pts.length - 1; i++) {
    const a = new THREE.Vector3(pts[i][0], 0.08, pts[i][1]), b = new THREE.Vector3(pts[i + 1][0], 0.08, pts[i + 1][1]);
    if (a.distanceTo(b) > 0.01) path.add(new THREE.LineCurve3(a, b));
  }
  const tube = new THREE.TubeGeometry(path, 600, 0.11, 8, false);
  const route = new THREE.Mesh(tube, new THREE.MeshStandardMaterial({ color: 0xd2522b, emissive: 0x6a1d08, roughness: 0.5 }));
  scene.add(route);
  const idx = tube.index.count;

  const label = (txt, bg) => {
    const c = document.createElement('canvas'); c.width = c.height = 128;
    const g = c.getContext('2d'); g.fillStyle = bg; g.beginPath(); g.arc(64, 64, 58, 0, 7); g.fill();
    g.fillStyle = '#fff'; g.font = 'bold 68px system-ui,sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(txt, 64, 68);
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), depthTest: false }));
    s.scale.set(1.3, 1.3, 1); return s;
  };
  const pins = [];
  stops.slice(1, 6).forEach(([x, z], i) => {
    const col = i === 2 ? '#1f6f5c' : '#d2522b';
    const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 1.2, 8), mat(0x2a1d14));
    stem.position.set(x + 0.45, 0.6, z + 0.45); stem.castShadow = true;
    const s = label(String(i + 1), col); s.position.set(x + 0.45, 1.55, z + 0.45);
    const g = new THREE.Group(); g.add(stem, s); g.userData.y = 0; g.scale.setScalar(0.001);
    scene.add(g); pins.push(g);
  });
  const home = new THREE.Group();
  const hb = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.6, 0.8), mat(0x2a1d14)); hb.position.y = 0.3; hb.castShadow = true;
  const hr = new THREE.Mesh(new THREE.ConeGeometry(0.66, 0.45, 4), mat(0x2a1d14)); hr.rotation.y = Math.PI / 4; hr.position.y = 0.82; hr.castShadow = true;
  home.add(hb, hr); home.position.set(0.7, 0, 0.7); scene.add(home);

  // the car
  const car = new THREE.Group();
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.22, 0.34), mat(0x1f6f5c)); body.position.y = 0.2; body.castShadow = true;
  const top = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.16, 0.3), mat(0xf6efe4)); top.position.set(-0.04, 0.38, 0);
  car.add(body, top); scene.add(car);

  // segment lengths, to know when the car reaches each stop
  const total = path.getLength();
  const stopAt = [];
  for (let s = 1; s < 6; s++) {
    let d = 0;
    for (let i = 0; i < s; i++) d += Math.abs(stops[i + 1][0] - stops[i][0]) + Math.abs(stops[i + 1][1] - stops[i][1]);
    stopAt.push(d / total);
  }

  const rows = [...document.querySelectorAll('.side .stop')];
  host.appendChild(renderer.domElement);
  host.classList.add('is3d');

  let t0 = performance.now(), visible = true, raf = 0, lastStop = -1;
  const DRIVE = 14000, PAUSE = 2500;
  const io = new IntersectionObserver(([e]) => { visible = e.isIntersecting; if (visible && !raf) raf = requestAnimationFrame(frame); });
  io.observe(host);
  addEventListener('resize', () => { renderer.setSize(W(), H()); cam.aspect = W() / H(); cam.updateProjectionMatrix(); });
  let tx = 0, ty = 0;
  host.parentElement.addEventListener('pointermove', (e) => { const r = host.getBoundingClientRect(); tx = (e.clientX - r.left) / r.width - 0.5; ty = (e.clientY - r.top) / r.height - 0.5; });
  let mx = 0, my = 0;

  function frame(now) {
    raf = 0; if (!visible || document.hidden) return;
    const cyc = (now - t0) % (DRIVE + PAUSE);
    const p = Math.min(1, cyc / DRIVE);
    const e = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2; // ease in-out
    route.geometry.setDrawRange(0, Math.floor(idx * e / 6) * 6);
    const pos = path.getPointAt(Math.min(e, 0.9999)), ahead = path.getPointAt(Math.min(e + 0.002, 1));
    car.position.copy(pos); car.position.y = 0;
    if (ahead.distanceTo(pos) > 1e-4) car.rotation.y = Math.atan2(-(ahead.z - pos.z), ahead.x - pos.x);
    let cur = -1;
    pins.forEach((g, i) => {
      const on = e >= stopAt[i] - 0.02;
      const target = on ? 1 : 0.001;
      g.scale.setScalar(g.scale.x + (target - g.scale.x) * 0.15);
      if (on) cur = i;
    });
    if (cur !== lastStop) { rows.forEach((r, i) => r.classList.toggle('on', i === cur + 1)); lastStop = cur; }
    // camera: slow orbit, a touch of parallax with the pointer
    mx += (tx - mx) * 0.05; my += (ty - my) * 0.05;
    const a = now * 0.00006 + 0.7 + mx * 0.4;
    cam.position.set(Math.cos(a) * 21, 19 - my * 3, Math.sin(a) * 21);
    cam.lookAt(3, 0, -1);
    renderer.render(scene, cam);
    raf = requestAnimationFrame(frame);
  }
  raf = requestAnimationFrame(frame);
}
