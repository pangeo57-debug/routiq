'use strict';
/**
 * Quality benchmark — `npm run bench`.
 *
 * The test suite says whether the scheduler is CORRECT. This says how GOOD it
 * is. Run it before and after a change: these numbers are what tell you whether
 * the change was an improvement or noise. Four separate ideas were discarded
 * this way after measuring as noise, and one real bug was found by it.
 *
 * Two halves:
 *
 *  1. Solomon's 1987 VRPTW instances, scored against their published
 *     best-known solutions. An absolute, external yardstick — but read the
 *     caveat printed with the results: we are not solving quite the same
 *     problem, and the numbers must not be quoted as if we were.
 *
 *  2. Our own scenarios, scored against an optimum this file computes exactly
 *     (Held-Karp). Closer to how the app is really used, and the only half
 *     where the day assignment is held fixed so ordering alone is judged.
 *
 * `npm run bench -- --against <git-ref>` runs both builds on identical inputs
 * and prints the difference. Without that, comparing two versions means eyeing
 * two separate runs, and this project has been fooled by that more than once.
 */

const { execSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const fixtures = require('./harness');
const { loadApp, student, settings } = fixtures;
const { auditSchedule } = require('./invariants');
const Solomon = require('./solomon');

const SEED = 12345;          // every run is reproducible
const REFINE_MS = 4000;      // refineWeek's share in the benchmark
// The three-instance default keeps `npm run bench` usable as a quick check.
// `--all` runs Solomon's complete 56-instance set, and `--class C1` (or R2,
// RC1, …) one family. Three instances is enough to catch a regression; it is
// not enough to claim a number, because the classes differ on purpose —
// C is clustered, R uniform, RC mixed, series 1 has a short horizon and many
// routes, series 2 a long horizon and few.
const QUICK = ['C101', 'R101', 'RC101'];
const ALL = [
  ...Array.from({ length: 9 }, (_, i) => 'C10' + (i + 1)),
  ...Array.from({ length: 8 }, (_, i) => 'C20' + (i + 1)),
  ...Array.from({ length: 12 }, (_, i) => 'R1' + String(i + 1).padStart(2, '0')),
  ...Array.from({ length: 11 }, (_, i) => 'R2' + String(i + 1).padStart(2, '0')),
  ...Array.from({ length: 8 }, (_, i) => 'RC10' + (i + 1)),
  ...Array.from({ length: 8 }, (_, i) => 'RC20' + (i + 1)),
];
const classOf = (name) => name.replace(/[0-9]+$/, '') + (Number(name.match(/[0-9]+$/)[0]) >= 200 ? '' : '');
function chosenInstances(argv) {
  if (argv.includes('--all')) return ALL;
  const oi = argv.indexOf('--only');
  if (oi >= 0 && argv[oi + 1]) return argv[oi + 1].toUpperCase().split(',');
  const ci = argv.indexOf('--class');
  if (ci >= 0 && argv[ci + 1]) {
    const want = argv[ci + 1].toUpperCase();
    const hit = ALL.filter(n => n.startsWith(want));
    if (!hit.length) throw new Error(`no instances match --class ${want}`);
    return hit;
  }
  return QUICK;
}

// ---------------------------------------------------------------------------

// --literature: the Solomon problem as the literature states it, so the
// distances can be set beside published ones.
//   - edges truncated to one decimal, for distance AND time: the convention
//     of the exact methods (Kohl et al. 1999 and after) and of the best-known
//     costs in test/data/*.sol;
//   - every time x10, so each one is a whole number of the app's minutes and
//     nothing is rounded;
//   - the vehicle leaves the depot at 0 and is back by the depot's due time;
//   - waiting is free: the app's prices for idle time and for a late first
//     stop are set to zero;
//   - every route is re-checked against the raw instance by code that is not
//     the app's, and a result is reported VALID only if that check passes.
//     Capacity is not modelled by the app; a route over it makes the result
//     invalid, it is not quietly ignored.
// Objective: total distance, number of vehicles free — the objective of the
// best-known costs we compare to. Routes are shown for information.
const LITERATURE = process.argv.includes('--literature');

// --timescale K: app minutes per instance time unit (10 = no rounding at all).
function timeScale() {
  const i = process.argv.indexOf('--timescale');
  if (i >= 0) return Number(process.argv[i + 1]) || 1;
  return LITERATURE ? 10 : 1;
}

// --idle N: price waiting at N km per minute (the app's is 0.5; Solomon's is 0).
function idleOverride(app) {
  if (LITERATURE) { app.Scheduler.IDLE_KM_PER_MIN = 0; app.Scheduler.GAP_PENALTY_PER_MIN = 0; }
  const i = process.argv.indexOf('--idle');
  if (i >= 0 && process.argv[i + 1] != null) app.Scheduler.IDLE_KM_PER_MIN = Number(process.argv[i + 1]);
}

async function runPipeline(app, sts, cfg, coords, budgets) {
  const S = app.Scheduler;
  const t0 = Date.now();
  // --app: the app's own pipeline (Scheduler.optimizeWeek, full budgets),
  // and with --rounds 2 a second round from the best, as the app does.
  if (process.argv.includes('--app') && S.optimizeWeek) {
    const input = { students: sts, settings: cfg, coords, attempts: budgets.attempts, warm: null };
    let out = await S.optimizeWeek(input);
    if (process.argv.includes('--rounds') && Number(process.argv[process.argv.indexOf('--rounds') + 1]) >= 2) {
      const again = await S.optimizeWeek({ ...input, warm: out.schedule, skipPhase1: true });
      if (S.isBetterStart(again.schedule, out.schedule, cfg)) out = again;
    }
    return { schedule: out.schedule, ms: Date.now() - t0 };
  }
  const r = await S.runMultiAttempt(sts, cfg, coords, budgets.attempts, false);
  await S.alnsOptimize(r.schedule, sts, cfg, coords, budgets.alns);
  S.greedyRepair(r.schedule, sts, cfg, r);
  await S.guardedPass(r.schedule, cfg, (sch) => S.lnsRepair(sch, sts, cfg, budgets.lns));
  S.enforceConstraints(r.schedule, sts, cfg);
  S.collapseForceMergeFragments(r.schedule, sts, cfg);
  S.tidyDays(r.schedule, sts, cfg);
  S.compactDays(r.schedule, sts, cfg);
  // Keep in step with runAndNotify. This file has drifted from it before, and
  // a benchmark of a pipeline the user never runs measures nothing.
  if (S.fillGaps) {
    const f = S.fillGaps(r.schedule, sts, cfg);
    if (f.moved.length) S.compactDays(r.schedule, sts, cfg);
  }
  if (S.relocateForTime) S.relocateForTime(r.schedule, sts, cfg);
  if (S.refineWeek) await S.refineWeek(r.schedule, sts, cfg, REFINE_MS);
  return { schedule: r.schedule, ms: Date.now() - t0 };
}

/** Exact shortest tour depot -> stops -> depot. Held-Karp, not a heuristic. */
function optimalTour(points, home, d) {
  const n = points.length;
  if (n === 0) return 0;
  if (n === 1) return d(home, points[0]) * 2;
  if (n > 12) return null;
  const size = 1 << n;
  const dp = Array.from({ length: size }, () => new Float64Array(n).fill(Infinity));
  for (let i = 0; i < n; i++) dp[1 << i][i] = d(home, points[i]);
  for (let mask = 1; mask < size; mask++)
    for (let last = 0; last < n; last++) {
      if (!(mask & (1 << last)) || dp[mask][last] === Infinity) continue;
      for (let next = 0; next < n; next++) {
        if (mask & (1 << next)) continue;
        const m2 = mask | (1 << next), cand = dp[mask][last] + d(points[last], points[next]);
        if (cand < dp[m2][next]) dp[m2][next] = cand;
      }
    }
  let best = Infinity;
  for (let last = 0; last < n; last++) best = Math.min(best, dp[size - 1][last] + d(points[last], home));
  return best;
}

// ---------------------------------------------------------------------------

async function solomonRun(name, maxRoutes, budgets) {
  const inst = Solomon.parseInstance(name);
  const best = Solomon.parseSolution(name);

  // Self-check the wiring before trusting any number from it: re-scoring the
  // published solution must reproduce the published cost exactly.
  let check = 0;
  for (const route of best.routes) {
    let prev = 1;
    for (const c of route) { check += Solomon.dist(inst, prev, c + 1); prev = c + 1; }
    check += Solomon.dist(inst, prev, 1);
  }
  if (Math.abs(check - best.cost) > 0.05) {
    throw new Error(`${name}: re-scored the published solution as ${check.toFixed(1)}, ` +
      `file says ${best.cost} — the distance convention is wrong, every number below would be meaningless`);
  }

  // The independent checker must accept the published solution, or it is
  // checking the wrong rules.
  if (LITERATURE) {
    const v = Solomon.verifyRoutes(inst, best.routes.map(r => r.map(c => c + 1)), 'trunc1');
    if (!v.valid) throw new Error(`${name}: the checker rejects the published solution: ${v.errors[0]}`);
  }

  const { sts, cfg, coords, days, matrix } = Solomon.toRoutePal(inst, fixtures, maxRoutes, timeScale(),
    { depot: LITERATURE });
  const app = loadApp({ seed: SEED });
  idleOverride(app);
  app.setState({ students: sts, settings: cfg, coords,
    travelMatrixPeak: matrix, travelMatrixOffPeak: null, travelMatrix: null });

  const { schedule, ms } = await runPipeline(app, sts, cfg, coords,
    budgets || { attempts: 2, alns: 20000, lns: 8000 });

  const scored = Solomon.scheduleCost(inst, schedule, days);
  const toMin = (x) => { const [h, m] = x.split(':').map(Number); return h * 60 + m; };
  const routes = days.map(d => (schedule[d] || []).slice().sort((a, b) => toMin(a.start) - toMin(b.start))
    .map(x => ({ node: Number(x.studentId.slice(1)), start: x.start, end: x.end }))).filter(r => r.length);
  // --dump DIR: keep the routes (stops in visit order, with start times) for
  // checking against the instance by code that is not the app's.
  { const di = process.argv.indexOf('--dump');
    if (di >= 0 && process.argv[di + 1])
      fs.writeFileSync(path.join(process.argv[di + 1], name + '.routes.json'), JSON.stringify(routes, null, 1)); }
  const visits = routes.map(r => r.map(x => x.node));
  return { name, served: app.Scheduler.countTotal(schedule), total: inst.n - 1,
    ...scored, bestCost: best.cost, bestRoutes: best.routes.length,
    check: Solomon.verifyRoutes(inst, visits, 'trunc1'),
    exact: Solomon.verifyRoutes(inst, visits, 'exact'),
    violations: auditSchedule(app.Scheduler, schedule, sts, cfg).length, ms };
}

async function ownRun() {
  const sts = Array.from({ length: 22 }, (_, i) => student('s' + i, {
    lessonsPerWeek: (i % 3) + 1, lessonDuration: [60, 90, 120][i % 3],
    days: [1, 2, 3, 4, 5].filter(d => (i + d) % 4 !== 0),
    window: { start: `${15 + (i % 4)}:00`, end: '22:00' },
  }));
  const cfg = settings({ workDays: [1, 2, 3, 4, 5] });
  const coords = { home: { lat: 38.246, lon: 21.734 } };
  sts.forEach((s, i) => { coords[s.id] = (i % 6 === 0)
    ? { lat: 38.246 + 0.09 + ((i * 13) % 20) / 1000, lon: 21.734 + 0.10 + ((i * 7) % 20) / 1000 }
    : { lat: 38.246 + ((i * 13) % 30) / 2000, lon: 21.734 + ((i * 7) % 30) / 2000 }; });

  const app = loadApp({ seed: SEED });
  idleOverride(app);
  app.setState({ students: sts, settings: cfg, coords,
    travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });
  const { schedule, ms } = await runPipeline(app, sts, cfg, coords,
    { attempts: 3, alns: 15000, lns: 6000 });

  const S = app.Scheduler;
  const d = (a, b) => S.haversineKm(a, b) * 1.4;
  let km = 0, opt = 0, idle = 0, exact = 0;
  for (const day of cfg.workDays) {
    const sl = (schedule[day] || []).slice().sort((a, b) => S.toMin(a.start) - S.toMin(b.start));
    if (!sl.length) continue;
    km += S.dayKm(sl, day, cfg);
    idle += S.dayIdle(sl, day, cfg);
    const o = optimalTour(sl.map(s => coords[s.studentId]).filter(Boolean), coords.home, d);
    if (o != null) { opt += o; exact++; }
  }
  return { served: S.countTotal(schedule), want: sts.reduce((a, s) => a + s.lessonsPerWeek, 0),
    km, opt, idle, exact, violations: auditSchedule(S, schedule, sts, cfg).length, ms };
}

async function collect(names, budgets) {
  const solomon = [];
  for (const name of names) {
    process.stderr.write(`  ${name} ...\r`);
    solomon.push(await solomonRun(name, 25, budgets));
  }
  process.stderr.write('           \r');
  // Our own scenario is not a Solomon problem; it has no place in a
  // literature run, and with waiting free it would not be the app's anyway.
  return { solomon, own: LITERATURE ? null : await ownRun() };
}

// ---------------------------------------------------------------------------

function reportLiterature(res) {
  console.log('\nSolomon VRPTW, literature convention (--literature)\n');
  console.log('  edges truncated to 0.1 for distance and time, times x10 (no rounding),');
  console.log('  depot departure at 0 and return by its due time, waiting free,');
  console.log('  objective = total distance, vehicles free. Checked against the raw');
  console.log('  instance by code that is not the app\'s.\n');
  console.log('  instance  served    check    routes    distance           gap     exact dist');
  console.log('  ' + '-'.repeat(78));
  let invalid = 0;
  for (const r of res.solomon) {
    const c = r.check;
    if (!c.valid) invalid++;
    const why = c.valid ? 'VALID' : `INVALID`;
    console.log('  ' + r.name.padEnd(10) + `${r.served}/${r.total}`.padEnd(10) + why.padEnd(9) +
      `${c.routes} (${r.bestRoutes})`.padEnd(10) +
      `${c.distance.toFixed(1)} vs ${r.bestCost}`.padEnd(19) +
      `${c.distance >= r.bestCost ? '+' : ''}${(((c.distance / r.bestCost) - 1) * 100).toFixed(2)}%`.padStart(7) +
      `${r.exact.distance.toFixed(2)}`.padStart(14));
    if (!c.valid) {
      console.log(`            late ${c.late}, over capacity ${c.overCapacity}, missing ${c.missing}`);
      c.errors.slice(0, 5).forEach(e => console.log('              ' + e));
    }
  }
  console.log('  ' + '-'.repeat(78));
  console.log('  routes: ours (best-known solution\'s). "exact dist" = the same routes');
  console.log('  measured with full-precision distances, for comparison with heuristic');
  console.log('  papers; those papers minimise vehicles first, so compare it only at');
  console.log('  the same number of routes.');
  const valid = res.solomon.filter(r => r.check.valid);
  if (valid.length) {
    const gaps = valid.map(r => (r.check.distance / r.bestCost - 1) * 100);
    console.log(`\n  valid ${valid.length}/${res.solomon.length}, mean gap over the valid ones ` +
      `+${(gaps.reduce((a, b) => a + b, 0) / gaps.length).toFixed(2)}%`);
  }
  if (invalid) console.log(`\n  INVALID RESULTS: ${invalid} — their distances are not comparable\n`);
  return invalid;
}

function report(res) {
  if (LITERATURE) return reportLiterature(res);
  console.log('\nAgainst published best-known solutions (Solomon 1987)\n');
  console.log('  instance   served      routes        distance      vs best   bad');
  console.log('  ' + '-'.repeat(70));
  for (const r of res.solomon) {
    console.log('  ' + r.name.padEnd(10) +
      `${r.served}/${r.total}`.padEnd(11) +
      `${r.routes} vs ${r.bestRoutes}`.padEnd(13) +
      `${r.cost.toFixed(1)} vs ${r.bestCost}`.padEnd(15) +
      `+${(((r.cost / r.bestCost) - 1) * 100).toFixed(0)}%`.padStart(7) +
      `${r.violations}`.padStart(6));
  }
  const over = res.solomon.reduce((a, r) => a + r.overCapacity, 0);
  console.log('  ' + '-'.repeat(70));

  // With the whole set, per-instance rows are unreadable and, worse,
  // cherry-pickable. The class averages are the honest summary: the six
  // families differ by design, and a method can be good at one and poor at
  // another. Gap is averaged per instance, not computed from summed distance,
  // so a long instance cannot drown out a short one.
  if (res.solomon.length > 6) {
    const fam = (n) => n.replace(/[0-9]+$/, '') + (Number(n.match(/[0-9]+$/)[0]) >= 200 ? '2' : '1');
    const groups = {};
    for (const r of res.solomon) (groups[fam(r.name)] = groups[fam(r.name)] || []).push(r);
    console.log('\n  By class (gap averaged per instance)\n');
    console.log('  class    n   served     mean gap   median   worst    routes vs best');
    console.log('  ' + '-'.repeat(70));
    const all = [];
    for (const k of Object.keys(groups).sort()) {
      const g = groups[k];
      const gaps = g.map(r => ((r.cost / r.bestCost) - 1) * 100).sort((x, y) => x - y);
      all.push(...gaps);
      const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
      const med = gaps[Math.floor(gaps.length / 2)];
      const servedPct = g.reduce((a, r) => a + r.served / r.total, 0) / g.length * 100;
      const rt = g.reduce((a, r) => a + r.routes, 0), rb = g.reduce((a, r) => a + r.bestRoutes, 0);
      console.log('  ' + k.padEnd(8) + String(g.length).padEnd(4) +
        `${servedPct.toFixed(1)}%`.padEnd(11) +
        `+${mean.toFixed(1)}%`.padEnd(11) + `+${med.toFixed(1)}%`.padEnd(9) +
        `+${gaps[gaps.length - 1].toFixed(1)}%`.padEnd(9) + `${rt} vs ${rb}`);
    }
    all.sort((x, y) => x - y);
    const mean = all.reduce((a, b) => a + b, 0) / all.length;
    console.log('  ' + '-'.repeat(70));
    console.log('  ' + 'ALL'.padEnd(8) + String(all.length).padEnd(4) + ''.padEnd(11) +
      `+${mean.toFixed(1)}%`.padEnd(11) + `+${all[Math.floor(all.length / 2)].toFixed(1)}%`.padEnd(9) +
      `+${all[all.length - 1].toFixed(1)}%`);
    if (res.wide) {
      console.log(`\n  Reduced search budget for the sweep (ALNS ${res.budgets.alns / 1000}s, ` +
        `LNS ${res.budgets.lns / 1000}s vs 20s/8s for the three-instance run).`);
      console.log('  These numbers are a handicapped run and must not be compared');
      console.log('  against figures produced at the full budget.');
    }
  }
  console.log('\n  Read this honestly. Solomon\'s objective is to minimise the number of');
  console.log('  vehicles first and distance second, and to respect a load capacity.');
  console.log('  RoutePal minimises neither vehicle count nor load — it has no concept');
  console.log('  of either — so it spreads work over more routes and the distance gap');
  console.log('  above is partly a different objective, not only worse routing.');
  console.log(`  Routes that would exceed the capacity we ignore: ${over}.`);

  const o = res.own;
  console.log('\nOur own scenario (day assignment held fixed, ordering judged alone)\n');
  console.log(`  lessons placed        ${o.served}/${o.want}`);
  console.log(`  driving               ${o.km.toFixed(1)} km`);
  console.log(`  detour vs exact       x${(o.km / o.opt).toFixed(3)}   (1.000 = the visit order could not be bettered)`);
  console.log(`  waiting               ${o.idle} min`);
  console.log(`  violations            ${o.violations}`);
  console.log(`  days measured exactly ${o.exact}\n`);

  const bad = res.solomon.reduce((a, r) => a + r.violations, 0) + o.violations;
  if (bad) console.log(`  CONSTRAINT VIOLATIONS: ${bad} — this must be zero\n`);
  return bad;
}

function compare(a, b) {
  console.log('\nThis build vs the reference, identical inputs and seed\n');
  console.log('  instance    distance                    served');
  console.log('  ' + '-'.repeat(58));
  a.solomon.forEach((x, i) => {
    const y = b.solomon[i];
    const d = ((x.cost / y.cost) - 1) * 100;
    console.log('  ' + x.name.padEnd(11) +
      `${y.cost.toFixed(1)} -> ${x.cost.toFixed(1)}`.padEnd(22) +
      `${d <= 0 ? '' : '+'}${d.toFixed(1)}%`.padEnd(9) +
      `${y.served} -> ${x.served}`);
  });
  console.log('  ' + '-'.repeat(58));
  if (a.own && b.own)
  console.log(`  ours        ${b.own.km.toFixed(1)} -> ${a.own.km.toFixed(1)} km` +
    `        ${b.own.served} -> ${a.own.served} lessons\n`);
}

(async () => {
  const idx = process.argv.indexOf('--against');
  const asJson = process.argv.includes('--json');
  const names = chosenInstances(process.argv);
  // A sweep of all 56 at the full per-instance budget takes the best part of
  // an hour. Scale the search down so a whole-set run is something you will
  // actually do — and say so in the output, because a smaller budget is a
  // real handicap and the numbers must not be compared across budgets.
  const wide = names.length > 6;
  const budgets = wide ? { attempts: 2, alns: 6000, lns: 2500 }
                       : { attempts: 2, alns: 20000, lns: 8000 };
  const res = await collect(names, budgets);
  res.budgets = budgets;
  res.wide = wide;

  // In --json mode this process is a sub-run feeding the comparison above it:
  // anything but JSON on stdout and the parent cannot read the result.
  if (asJson) { process.stdout.write(JSON.stringify(res)); return; }
  const bad = report(res);

  if (idx > -1 && process.argv[idx + 1]) {
    const ref = process.argv[idx + 1];
    // The whole tree of that commit: a page split into files needs its files.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `routiq-${ref.replace(/[^\w]/g, '_')}-`));
    execSync(`git archive ${ref} | tar -x -C ${dir}`, { maxBuffer: 64 * 1024 * 1024 });
    const tmp = path.join(dir, 'routiq.html');
    console.log(`Re-running against ${ref} …\n`);
    const sameSet = process.argv.slice(2)
      .filter(x => x !== '--against' && x !== ref).join(' ');
    const out = execSync(`ROUTIQ_APP_FILE=${tmp} node ${__filename} --json ${sameSet}`,
      { maxBuffer: 16 * 1024 * 1024, timeout: 60 * 60 * 1000 }).toString();
    compare(res, JSON.parse(out));
  }
  process.exit(bad ? 1 : 0);
})();
