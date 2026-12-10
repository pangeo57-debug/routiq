// "How it thinks": a night city seen from high above, a simplified picture of
// what the planner does. 1) road distances: a search spreads from both ends
// at once until the two fronts meet; 2) a population of candidate days;
// 3) the two best are crossed; 4) local moves (2-opt) shorten the child;
// 5) generations, until one route is left. The numbers come from this small
// city, not from a client's week.
import * as THREE from '/landing/three.module.min.js';

const root = document.getElementById('engine');
if (root) run(root);

function run(root) {
  const host = root.querySelector('.estage');
  const L = document.documentElement.lang === 'el' ? 'el' : 'en';
  const TX = {
    el: [
      ['01 · Δρόμοι', 'Η απόσταση ανάμεσα σε δύο σημεία βρίσκεται με αναζήτηση που απλώνεται ταυτόχρονα κι από τις δύο άκρες, μέχρι να συναντηθούν.'],
      ['02 · Πληθυσμός', 'Πολλές υποψήφιες μέρες μαζί, κάθε μία με άλλη σειρά επισκέψεων. Η καθεμία μετριέται σε km.'],
      ['03 · Διασταύρωση', 'Οι δύο καλύτερες ενώνονται: ένα κομμάτι από τη μία, η σειρά της άλλης για τα υπόλοιπα.'],
      ['04 · Τοπικές κινήσεις', 'Το «παιδί» διορθώνεται: αντιστρέφει κομμάτια, μετακινεί στάσεις, κρατά μόνο ό,τι κόβει δρόμο.'],
      ['05 · Γενιές', 'Ξανά και ξανά, ώσπου να μη βρίσκεται καλύτερο. Μένει μία διαδρομή.'],
    ],
    en: [
      ['01 · Roads', 'The distance between two places is found by a search that spreads from both ends at once, until the two fronts meet.'],
      ['02 · Population', 'Many candidate days at once, each with a different order of visits. Each one is measured in km.'],
      ['03 · Crossover', 'The two best are combined: a piece from one, the order of the other for the rest.'],
      ['04 · Local moves', 'The child is repaired: it reverses pieces, moves stops, keeps only what saves road.'],
      ['05 · Generations', 'Again and again, until nothing better is found. One route is left.'],
    ],
  }[L];
  const hudT = root.querySelector('[data-et]'), hudP = root.querySelector('[data-ep]');
  const hudKm = root.querySelector('[data-ekm]'), hudGen = root.querySelector('[data-egen]');
  const bar = [...root.querySelectorAll('.eprog i')];

  let renderer;
  try { renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'low-power' }); } catch (e) { return; }
  root.classList.add('is3d');
  const W = () => host.clientWidth, H = () => host.clientHeight;
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
  renderer.setSize(W(), H());
  renderer.setClearColor(0x05070f);
  host.appendChild(renderer.domElement);
  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0x05070f, 30, 70);
  const cam = new THREE.PerspectiveCamera(38, W() / H(), 0.1, 200);
  addEventListener('resize', () => { renderer.setSize(W(), H()); cam.aspect = W() / H(); cam.updateProjectionMatrix(); });

  // ---- the city: a grid of streets with traffic (weights), dark blocks with lit windows
  const N = 13, S = 2, OFF = (N - 1) * S / 2;
  const P = (i, j) => new THREE.Vector3(i * S - OFF, 0, j * S - OFF);
  const id = (i, j) => i * N + j;
  let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const edges = [], adj = Array.from({ length: N * N }, () => []);
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
    for (const [di, dj] of [[1, 0], [0, 1]]) {
      const a = i + di, b = j + dj; if (a >= N || b >= N) continue;
      const w = 1 + rnd() * 1.6 + ((i + j) % 5 === 0 ? 0 : 0.4); // some avenues are faster
      const e = { u: id(i, j), v: id(a, b), w, k: edges.length };
      edges.push(e); adj[e.u].push([e.v, w, e.k]); adj[e.v].push([e.u, w, e.k]);
    }
  }
  const pos = (n) => P(Math.floor(n / N), n % N);

  scene.add(new THREE.AmbientLight(0x6070a0, 0.6));
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(60, 60), new THREE.MeshBasicMaterial({ color: 0x070a16 }));
  ground.rotation.x = -Math.PI / 2; ground.position.y = -0.02; scene.add(ground);
  // dim street lines
  const baseM = new THREE.LineBasicMaterial({ color: 0x1b2a4a, transparent: true, opacity: 0.9 });
  const lp = []; edges.forEach((e) => { lp.push(pos(e.u), pos(e.v)); });
  scene.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(lp), baseM));
  // blocks: instanced, dark, windows as tiny emissive dots
  {
    const box = new THREE.BoxGeometry(1, 1, 1);
    const m = new THREE.MeshLambertMaterial({ color: 0x182447 });
    const count = (N - 1) * (N - 1) * 2;
    const inst = new THREE.InstancedMesh(box, m, count);
    const dummy = new THREE.Object3D(); let k = 0;
    const win = [];
    for (let i = 0; i < N - 1; i++) for (let j = 0; j < N - 1; j++) for (let q = 0; q < 2; q++) {
      const h = 0.3 + Math.pow(rnd(), 2) * (Math.hypot(i - 6, j - 6) < 3 ? 1.6 : 0.7);
      const c = P(i, j).add(new THREE.Vector3(S / 2 + (q ? 0.35 : -0.35), h / 2, S / 2));
      dummy.position.copy(c); dummy.scale.set(0.6, h, 1.3); dummy.updateMatrix(); inst.setMatrixAt(k++, dummy.matrix);
      for (let w = 0; w < h * 3; w++) if (rnd() < 0.5) win.push(c.x + (rnd() - 0.5) * 0.6, c.y - h / 2 + rnd() * h, c.z + (rnd() < 0.5 ? -0.66 : 0.66));
    }
    scene.add(inst);
    const wg = new THREE.BufferGeometry(); wg.setAttribute('position', new THREE.Float32BufferAttribute(win, 3));
    scene.add(new THREE.Points(wg, new THREE.PointsMaterial({ color: 0xffd28a, size: 0.07, transparent: true, opacity: 0.7 })));
  }

  // glowing edges: one quad per edge (core) + a wide soft one, additive
  const glowTex = (() => { const c = document.createElement('canvas'); c.width = 4; c.height = 64; const g = c.getContext('2d');
    const gr = g.createLinearGradient(0, 0, 0, 64); gr.addColorStop(0, 'rgba(255,255,255,0)'); gr.addColorStop(0.5, 'rgba(255,255,255,1)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = gr; g.fillRect(0, 0, 4, 64); return new THREE.CanvasTexture(c); })();
  function edgeQuad(a, b, width, y) {
    const d = b.clone().sub(a), len = d.length();
    const g = new THREE.PlaneGeometry(len, width); g.rotateX(-Math.PI / 2);
    const m = new THREE.MeshBasicMaterial({ map: glowTex, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, color: 0x000000 });
    const mesh = new THREE.Mesh(g, m);
    mesh.position.copy(a).add(b).multiplyScalar(0.5); mesh.position.y = y;
    mesh.rotation.y = -Math.atan2(d.z, d.x);
    return mesh;
  }
  // per edge: a "flood" layer (search) and a "route" layer (tours)
  const flood = edges.map((e) => { const m = edgeQuad(pos(e.u), pos(e.v), 0.55, 0.03); scene.add(m); return m; });
  const route = edges.map((e) => { const m = edgeQuad(pos(e.u), pos(e.v), 0.9, 0.06); scene.add(m); return m; });
  const fCol = edges.map(() => new THREE.Color(0, 0, 0)), rCol = edges.map(() => new THREE.Color(0, 0, 0));

  // stops: home + 10 clients, as light beacons
  const HOME = id(6, 6);
  const CL = [id(1, 2), id(2, 9), id(4, 11), id(9, 11), id(11, 8), id(10, 3), id(7, 1), id(3, 5), id(8, 6), id(5, 8)];
  const beaconTex = (() => { const c = document.createElement('canvas'); c.width = c.height = 64; const g = c.getContext('2d');
    const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32); gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.25, 'rgba(255,255,255,.8)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = gr; g.fillRect(0, 0, 64, 64); return new THREE.CanvasTexture(c); })();
  const beacon = (n, col, s) => { const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: beaconTex, color: col, blending: THREE.AdditiveBlending, depthWrite: false }));
    sp.position.copy(pos(n)); sp.position.y = 0.4; sp.scale.set(s, s, 1); scene.add(sp);
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 1.6, 6), new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.6 }));
    pole.position.copy(pos(n)); pole.position.y = 0.8; scene.add(pole); return sp; };
  const homeB = beacon(HOME, 0xff8a3d, 2.2);
  const clB = CL.map((n) => beacon(n, 0x53b0eb, 1.4));

  // ---- graph algorithms (real ones, on this small city)
  function dijkstra(src) {
    const d = new Float64Array(N * N).fill(Infinity), pe = new Int32Array(N * N).fill(-1), done = new Uint8Array(N * N);
    d[src] = 0;
    for (;;) { let u = -1, best = Infinity; for (let x = 0; x < N * N; x++) if (!done[x] && d[x] < best) { best = d[x]; u = x; }
      if (u < 0) break; done[u] = 1;
      for (const [v, w, k] of adj[u]) if (d[u] + w < d[v]) { d[v] = d[u] + w; pe[v] = k; } }
    return { d, pe };
  }
  const T = {}; [HOME, ...CL].forEach((s) => { T[s] = dijkstra(s); });
  const pathEdges = (a, b) => { const out = []; let x = b; const t = T[a]; while (x !== a) { const k = t.pe[x]; out.push(k); const e = edges[k]; x = e.u === x ? e.v : e.u; } return out; };
  const KM = 0.62; // one unit of weight shown as 0.62 km
  const D = (a, b) => T[a].d[b];
  const tourLen = (t) => { let s = D(HOME, t[0]); for (let i = 0; i < t.length - 1; i++) s += D(t[i], t[i + 1]); return s + D(t[t.length - 1], HOME); };
  const tourEdges = (t) => { const seq = [HOME, ...t, HOME], out = []; for (let i = 0; i < seq.length - 1; i++) out.push(...pathEdges(seq[i], seq[i + 1])); return out; };
  const shuffle = (a) => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const ox = (A, B, i, j) => { const mid = A.slice(i, j); const rest = B.filter((x) => !mid.includes(x)); return [...rest.slice(0, i), ...mid, ...rest.slice(i)]; };
  function twoOptStep(t) { // first improving reversal, or null
    for (let i = 0; i < t.length - 1; i++) for (let j = i + 1; j < t.length; j++) {
      const c = t.slice(0, i).concat(t.slice(i, j + 1).reverse(), t.slice(j + 1));
      if (tourLen(c) < tourLen(t) - 1e-9) return c;
    }
    return null;
  }

  // ---- the show: a timeline of phases, then it loops
  const HUES = [0x53b0eb, 0xb06bff, 0x2ee59d, 0xff5fa2, 0xffd166, 0x5ef0ff];
  let plan;
  function newPlan() {
    seed = 11 + Math.floor(Math.random() * 1000);
    const pop = Array.from({ length: 6 }, () => shuffle(CL)).sort((a, b) => tourLen(a) - tourLen(b));
    const [A, B] = pop;
    const i = 2 + Math.floor(rnd() * 3), j = i + 3;
    let child = ox(A, B, i, j);
    const fromA = new Set(); { const seq = [HOME, ...child, HOME]; for (let k = 0; k < seq.length - 1; k++) if (k >= i && k < j) pathEdges(seq[k], seq[k + 1]).forEach((e) => fromA.add(e)); }
    const steps = [child]; let c = child; for (let s = 0; s < 6; s++) { const n = twoOptStep(c); if (!n) break; steps.push(n); c = n; }
    // generations: a small real GA from the population plus the repaired child
    let P2 = [...pop, c].sort((a, b) => tourLen(a) - tourLen(b)).slice(0, 6); const gens = [P2[0]];
    for (let g = 0; g < 24; g++) {
      const a = P2[Math.floor(rnd() * 3)], b = P2[Math.floor(rnd() * P2.length)];
      const ii = Math.floor(rnd() * 7), jj = ii + 2 + Math.floor(rnd() * 3);
      let k = ox(a, b, ii, Math.min(jj, 10)); for (let s = 0; s < 20; s++) { const n = twoOptStep(k); if (!n) break; k = n; }
      P2 = [...P2, k].sort((x, y) => tourLen(x) - tourLen(y)).slice(0, 6); gens.push(P2[0]);
    }
    // the search demo: from the client far top-left to the far bottom-right
    const sA = CL[0], sB = CL[3];
    const mu = Math.min(...Array.from({ length: N * N }, (_, x) => T[sA].d[x] + T[sB].d[x]));
    plan = { pop, A, B, child, fromA, steps, gens, sA, sB, mu };
  }
  newPlan();

  const PH = [6500, 5500, 5000, 5000, 6500]; // ms per phase
  const TOTAL = PH.reduce((a, b) => a + b, 0) + 1500;
  const C = (h) => new THREE.Color(h);
  const WHITE = C(0xffffff), ORANGE = C(0xff8a3d), CYAN = C(0x53b0eb), MAG = C(0xff5fa2), RED = C(0xff3b3b);
  const fmt = (v) => (v * KM).toFixed(1).replace('.', L === 'el' ? ',' : '.') + ' km';

  let t0 = performance.now(), visible = false, lastPh = -1;
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; if (visible) t0 = performance.now() - (lastT || 0); }, { threshold: 0.25 }).observe(root);
  let lastT = 0;

  function setEdge(arr, col, k, c, a) { col[k].copy(c).multiplyScalar(a); arr[k].material.color.copy(col[k]); }
  function clearAll() { edges.forEach((e, k) => { setEdge(flood, fCol, k, WHITE, 0); setEdge(route, rCol, k, WHITE, 0); }); }

  function frame(now) {
    requestAnimationFrame(frame);
    if (!visible || document.hidden) return;
    let t = now - t0; if (t > TOTAL) { t0 = now; t = 0; newPlan(); }
    lastT = t;
    let ph = 0, acc = 0; while (ph < PH.length && t >= acc + PH[ph]) acc += PH[ph++];
    const q = ph < PH.length ? (t - acc) / PH[ph] : 1;
    if (ph !== lastPh) { const k = Math.min(ph, 4); hudT.textContent = TX[k][0]; hudP.textContent = TX[k][1]; bar.forEach((b, i) => b.classList.toggle('on', i <= k)); lastPh = ph; }
    clearAll();
    const pl = plan;
    // beacons breathe
    const br = 1 + 0.15 * Math.sin(now * 0.004);
    homeB.scale.set(2.2 * br, 2.2 * br, 1);

    if (ph === 0) {
      // two fronts spread from both ends; edges light as the front passes
      const front = Math.min(q / 0.7, 1) * pl.mu / 2 * 1.02;
      edges.forEach((e, k) => {
        const a = Math.min(T[pl.sA].d[e.u], T[pl.sA].d[e.v]), b = Math.min(T[pl.sB].d[e.u], T[pl.sB].d[e.v]);
        if (a <= front) setEdge(flood, fCol, k, CYAN, 0.25 + 0.75 * Math.max(0, 1 - (front - a) / 3));
        else if (b <= front) setEdge(flood, fCol, k, MAG, 0.25 + 0.75 * Math.max(0, 1 - (front - b) / 3));
      });
      if (q > 0.7) { const p = pathEdges(pl.sA, pl.sB), r = Math.min(1, (q - 0.7) / 0.2); p.slice(0, Math.ceil(p.length * r)).forEach((k) => setEdge(route, rCol, k, WHITE, 1)); }
      hudKm.textContent = q > 0.85 ? fmt(D(pl.sA, pl.sB)) : '…'; hudGen.textContent = '';
    } else if (ph === 1) {
      // candidate days light up together, each in its colour, drawn from home
      pl.pop.forEach((tour, i) => { const es = tourEdges(tour), r = Math.min(1, q * 1.6 - i * 0.08);
        es.slice(0, Math.max(0, Math.ceil(es.length * r))).forEach((k) => { const c = C(HUES[i]); rCol[k].add(c.multiplyScalar(0.35)); route[k].material.color.copy(rCol[k]); }); });
      hudKm.textContent = fmt(tourLen(pl.pop[pl.pop.length - 1])) + ' → ' + fmt(tourLen(pl.pop[0])); hudGen.textContent = '';
    } else if (ph === 2) {
      // the two best glow, the rest fade; then the child: A's piece in cyan, the rest in magenta
      if (q < 0.45) {
        tourEdges(pl.A).forEach((k) => setEdge(route, rCol, k, CYAN, 0.9));
        tourEdges(pl.B).forEach((k) => { rCol[k].add(MAG.clone().multiplyScalar(0.8)); route[k].material.color.copy(rCol[k]); });
        hudKm.textContent = fmt(tourLen(pl.A)) + ' + ' + fmt(tourLen(pl.B));
      } else {
        const es = tourEdges(pl.child), r = Math.min(1, (q - 0.45) / 0.45);
        es.slice(0, Math.ceil(es.length * r)).forEach((k) => setEdge(route, rCol, k, pl.fromA.has(k) ? CYAN : MAG, 1));
        hudKm.textContent = fmt(tourLen(pl.child));
      }
      hudGen.textContent = '';
    } else if (ph === 3) {
      // local moves: each step, the dropped streets flash red, the new tour in white
      const n = pl.steps.length, s = Math.min(n - 1, Math.floor(q * n)), cur = pl.steps[s], prev = pl.steps[Math.max(0, s - 1)];
      const local = (q * n) % 1;
      const ce = new Set(tourEdges(cur));
      if (s > 0 && local < 0.5) tourEdges(prev).forEach((k) => { if (!ce.has(k)) setEdge(route, rCol, k, RED, 1 - local * 2); });
      ce.forEach((k) => setEdge(route, rCol, k, WHITE, 0.85));
      hudKm.textContent = fmt(tourLen(cur)); hudGen.textContent = '';
    } else {
      // generations fast-forward, then the final route in orange
      const n = pl.gens.length, g = Math.min(n - 1, Math.floor(Math.min(1, q / 0.75) * n)), best = pl.gens[g];
      const fin = q > 0.78;
      tourEdges(best).forEach((k) => setEdge(route, rCol, k, fin ? ORANGE : WHITE, fin ? 1 : 0.8));
      if (!fin) pl.pop.slice(1, 4).forEach((tour, i) => tourEdges(tour).forEach((k) => { if (rCol[k].r + rCol[k].g + rCol[k].b < 0.1) setEdge(route, rCol, k, C(HUES[i + 1]), 0.12 * (1 - q)); }));
      hudKm.textContent = fmt(tourLen(best)); hudGen.textContent = (L === 'el' ? 'γενιά ' : 'generation ') + (g + 1);
      // a pulse running along the final route
      if (fin) { const es = tourEdges(best), at = Math.floor(((now * 0.012) % es.length)); for (let d = 0; d < 4; d++) { const k = es[(at + d) % es.length]; setEdge(route, rCol, k, WHITE, 1); } }
    }

    // camera: very high, slowly turning; dips a little in the middle of the show
    const a = now * 0.00005 + 0.6;
    const k = cam.aspect < 1 ? 1.5 : 1;
    const y = (32 - 6 * Math.sin(Math.min(1, t / TOTAL) * Math.PI)) * k, r = 18 * k;
    cam.position.set(Math.cos(a) * r, y, Math.sin(a) * r);
    cam.lookAt(0, 0, 0);
    renderer.render(scene, cam);
  }
  requestAnimationFrame(frame);
}
