'use strict';
/**
 * The three in-app test sets (Athens 35, Athens 40, Volos 40), the normal run
 * (two rounds), fixed seeds. Compares with test/bench-demo-baseline.json and
 * fails when a set places fewer appointments or gets more than 2% more cost
 * (km + 0.5·waiting min). Each set is judged by its best seed, as the app keeps
 * the best of its parallel copies: the phases stop on time budgets, so even
 * one seed can end differently on a busier machine (Volos 40, seed 1, measured
 * 174.7 km / 34′ and 182.7 km / 98′ on two runs). About 5 minutes; not part
 * of `npm test`.
 *
 *   npm run bench:demo            compare with the baseline
 *   npm run bench:demo -- --save  write the current numbers as the baseline
 *
 * Distances: the sets carry positions, no road table, so km are straight
 * line × 1.4 — the same rule on both sides of a comparison.
 */
const fs = require('fs'), path = require('path');
const H = require('./harness');
const FILE = path.join(__dirname, 'bench-demo-baseline.json');
const SETS = ['athens-35h', 'athens-40', 'volos-40'], SEEDS = [1, 2];

(async () => {
  const now = {};
  for (const set of SETS) for (const seed of SEEDS) {
    const d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'demo-sets', set + '.json'), 'utf8'));
    const app = H.loadApp({ seed });
    app.setState({ students: d.students, settings: d.settings, coords: d.coords, schedule: {}, jobs: [] });
    const S = app.Scheduler, t0 = Date.now();
    let out = await S.optimizeWeek({ students: d.students, settings: d.settings, coords: d.coords, warm: null, seed });
    const again = await S.optimizeWeek({ students: d.students, settings: d.settings, coords: d.coords, warm: out.schedule, skipPhase1: true, seed });
    if (again && S.isBetterStart(again.schedule, out.schedule, d.settings)) out = again;
    const m = S.measureWeek(out.schedule, d.settings);
    const r = { placed: m.stops, km: +m.km.toFixed(1), idle: Math.round(m.idle), cost: +(m.km + 0.5 * m.idle).toFixed(1), sec: Math.round((Date.now() - t0) / 1000) };
    now[set + '#' + seed] = r;
    console.log(set, 'seed', seed, JSON.stringify(r));
  }
  const best = {};
  for (const [k, r] of Object.entries(now)) {
    const set = k.split('#')[0], b = best[set];
    if (!b || r.placed > b.placed || (r.placed === b.placed && r.cost < b.cost)) best[set] = r;
  }
  if (process.argv.includes('--save')) { fs.writeFileSync(FILE, JSON.stringify(best, null, 1) + '\n'); console.log('baseline saved'); return; }
  if (!fs.existsSync(FILE)) { console.log('no baseline: run with --save'); return; }
  const base = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  let bad = 0;
  for (const k of Object.keys(best)) {
    const a = base[k], b = best[k]; if (!a) continue;
    const worse = b.placed < a.placed || b.cost > a.cost * 1.02;
    if (worse) bad++;
    console.log((worse ? 'WORSE ' : 'ok    ') + k, `placed ${a.placed}→${b.placed}, cost ${a.cost}→${b.cost} (${((b.cost / a.cost - 1) * 100).toFixed(1)}%)`);
  }
  if (bad) { console.log(`# ${bad} worse`); process.exitCode = 1; } else console.log('# none worse');
})();
