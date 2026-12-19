'use strict';
/**
 * Scheduler correctness. Every test here maps to a bug that actually shipped —
 * a regression suite, not a specification exercise.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { loadApp, student, settings, cityCoords, slot } = require('./harness');
const { auditSchedule, totalPlaced } = require('./invariants');

/**
 * Assert a list of problems is empty. Values crossing the vm boundary carry the
 * sandbox's own Array prototype, so deepStrictEqual against a plain [] fails on
 * identity alone — copy into a native array first.
 */
function assertClean(issues, msg) {
  assert.deepStrictEqual(Array.from(issues || []), [], msg);
}

/**
 * Run the same phase order runAndNotify uses, so tests cover the real
 * pipeline.
 *
 * Keep this in step with runAndNotify. It had already drifted once: guardedPass
 * and compactDays were added to the app and not here, so every invariant test
 * was checking a schedule the user never actually sees — and compactDays is
 * precisely the phase that rewrites lesson times.
 */
async function runPipeline(app, students, cfg, coords, { budget = 800, refine = 600 } = {}) {
  const S = app.Scheduler;
  app.setState({ coords, students, settings: cfg,
    travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });
  const r = await S.runMultiAttempt(students, cfg, coords, 2, false);
  await S.alnsOptimize(r.schedule, students, cfg, coords, budget);
  S.greedyRepair(r.schedule, students, cfg, r);
  await S.guardedPass(r.schedule, cfg, (sch) => S.lnsRepair(sch, students, cfg, budget));
  S.enforceConstraints(r.schedule, students, cfg);
  S.collapseForceMergeFragments(r.schedule, students, cfg);
  S.tidyDays(r.schedule, students, cfg);
  S.compactDays(r.schedule, students, cfg);
  // These two were missing, so every invariant test below audited a schedule
  // the user never sees. fillGaps and relocateForTime both move lessons
  // between days, which is exactly the kind of step an audit exists to check.
  const f = S.fillGaps(r.schedule, students, cfg);
  if (f.moved.length) S.compactDays(r.schedule, students, cfg);
  S.relocateForTime(r.schedule, students, cfg);
  if (S.refineWeek) await S.refineWeek(r.schedule, students, cfg, refine);
  if (S.flexFit) await S.flexFit(r.schedule, students, cfg, refine);
  return r.schedule;
}

describe('blocked times (how a split working day is expressed)', () => {
  test('a block at the start of the day does not kill the whole day', () => {
    const app = loadApp();
    const st = student('s1', { days: [1], window: { start: '09:00', end: '21:00' } });
    const cfg = settings({
      workDays: [1], dayHours: { 1: { start: '09:00', end: '21:00' } },
      blockedSlots: [{ day: 1, start: '09:00', end: '13:00' }],
    });
    app.setState({ coords: { home: { lat: 38.2466, lon: 21.7346 } }, students: [st], settings: cfg });

    const found = app.Scheduler.findSlotFixed(st, 1, [], cfg, 60);
    assert.ok(found, 'should find a slot after the block, 8 hours are free');
    assert.ok(app.Scheduler.toMin(found.start) >= app.Scheduler.toMin('13:00'),
      `expected a slot at/after 13:00, got ${found.start}`);
  });

  test('optimizer does not relocate lessons into a blocked break', async () => {
    const app = loadApp();
    const sts = [student('a', { days: [1], window: { start: '09:00', end: '21:00' } }),
                 student('b', { days: [1], window: { start: '09:00', end: '21:00' } })];
    const cfg = settings({
      workDays: [1], dayHours: { 1: { start: '09:00', end: '21:00' } },
      blockedSlots: [{ day: 1, start: '09:30', end: '11:00' }],
    });
    const coords = cityCoords(sts);
    app.setState({ coords, students: sts, settings: cfg,
      travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });

    const sched = { 1: [slot('a', '14:00', '15:00'), slot('b', '15:10', '16:10')] };
    await app.Scheduler.alnsOptimize(sched, sts, cfg, coords, 600);

    assertClean(auditSchedule(app.Scheduler, sched, sts, cfg));
  });

  test('the initial search itself respects blocked breaks, without the safety net', async () => {
    // enforceConstraints repairs blocked-time violations, which would mask a
    // regression in the placement search. Check the search's own output before
    // any repair pass runs.
    const app = loadApp();
    const sts = Array.from({ length: 8 }, (_, i) => student('s' + i, { days: [1] }));
    const cfg = settings({
      workDays: [1], dayHours: { 1: { start: '09:00', end: '21:00' } },
      blockedSlots: [{ day: 1, start: '09:00', end: '12:00' },
                     { day: 1, start: '15:00', end: '16:00' }],
    });
    sts.forEach(s => { s.availability = { 1: { on: true, start: '09:00', end: '21:00' } }; });
    const coords = cityCoords(sts);
    app.setState({ coords, students: sts, settings: cfg,
      travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });

    const r = await app.Scheduler.runMultiAttempt(sts, cfg, coords, 2, false);

    const inBlock = (r.schedule[1] || []).filter(s =>
      app.Scheduler.isBlocked(app.Scheduler.toMin(s.start), app.Scheduler.toMin(s.end), 1, cfg));
    assertClean(inBlock.map(s => `${s.studentId} ${s.start}-${s.end}`),
      'placement search must not put lessons inside blocked time');
    assert.ok((r.schedule[1] || []).length > 0,
      'and it must still place lessons in the free hours around the blocks');
  });

  test('full pipeline respects blocked breaks', async () => {
    const app = loadApp();
    const sts = Array.from({ length: 10 }, (_, i) => student('s' + i, { lessonsPerWeek: 1 }));
    const cfg = settings({
      blockedSlots: [{ day: 1, start: '17:00', end: '18:00' },
                     { day: 3, start: '19:00', end: '20:00' }],
    });
    const sched = await runPipeline(app, sts, cfg, cityCoords(sts));
    assertClean(auditSchedule(app.Scheduler, sched, sts, cfg));
  });
});

describe('the constraints hold without the scheduler simply giving up', () => {
  // Respecting every rule is trivial if you place nothing. These two cases have
  // a capacity that can be worked out by hand, so they check BOTH halves at
  // once: no violations, and the free space actually used.

  test('a day chopped into one-hour gaps is filled exactly to its capacity', async () => {
    const app = loadApp();
    // Monday: free only 20:00-21:00                       -> 1 lesson
    // Tuesday: free 15-16, 17-18, 19-20, 21-22            -> 4 lessons
    const cfg = settings({
      workDays: [1, 2],
      blockedSlots: [
        { day: 1, start: '15:00', end: '20:00' }, { day: 1, start: '21:00', end: '22:00' },
        { day: 2, start: '16:00', end: '17:00' }, { day: 2, start: '18:00', end: '19:00' },
        { day: 2, start: '20:00', end: '21:00' },
      ],
    });
    const sts = Array.from({ length: 12 }, (_, i) =>
      student('s' + i, { lessonsPerWeek: 1, lessonDuration: 60, days: [1, 2] }));

    const sched = await runPipeline(app, sts, cfg, cityCoords(sts));

    assertClean(auditSchedule(app.Scheduler, sched, sts, cfg));
    assert.equal(totalPlaced(sched, cfg.workDays), 5,
      'five one-hour gaps exist and all five should be used');
  });

  // Four hours hold two two-hour lessons only if the drive between them costs
  // nothing. It does not — so with the working hours taken literally the answer
  // is ONE per day. The original version of this test asserted four, and passed
  // only because the scheduler quietly allowed a 15-minute overrun; it was
  // documenting the defect the user later reported as "it breaks the limits I
  // set". The tolerance is now the user's to grant, so both answers are tested.
  test('two-hour lessons fill a four-hour day as far as the drive allows', async () => {
    const app = loadApp();
    const cfg = settings({
      workDays: [1, 2],
      dayHours: { 1: { start: '16:00', end: '20:00' }, 2: { start: '16:00', end: '20:00' } },
    });
    const sts = Array.from({ length: 10 }, (_, i) => student('s' + i, {
      lessonsPerWeek: 1, lessonDuration: 120, days: [1, 2],
      window: { start: '16:00', end: '20:00' },
    }));

    const sched = await runPipeline(app, sts, cfg, cityCoords(sts));

    assertClean(auditSchedule(app.Scheduler, sched, sts, cfg));
    assert.equal(totalPlaced(sched, cfg.workDays), 2,
      'one two-hour lesson per four-hour day, since the second would overrun');

    // Grant the quarter of an hour and the second lesson fits again.
    const loose = loadApp();
    const cfgLoose = Object.assign({}, cfg, { endFlexMin: 15 });
    const schedLoose = await runPipeline(loose, sts, cfgLoose, cityCoords(sts));
    assertClean(auditSchedule(loose.Scheduler, schedLoose, sts, cfgLoose));
    assert.equal(totalPlaced(schedLoose, cfgLoose.workDays), 4,
      'with the tolerance the user asked for, both fit');
  });

  test('six days, 60 students, pairs and two-hour blocks: still no violation', async () => {
    const app = loadApp();
    const sts = Array.from({ length: 60 }, (_, i) => student('s' + i, {
      lessonsPerWeek: (i % 3) + 1, lessonDuration: [60, 90, 120][i % 3],
      days: [1, 2, 3, 4, 5, 6].filter(d => (i + d) % 3 !== 0),
    }));
    sts[0].pairedWith = 's1'; sts[1].pairedWith = 's0';
    for (const i of [7, 19, 31, 43]) {
      sts[i].forceMerge = true; sts[i].mergeMode = 'always'; sts[i].lessonsPerWeek = 2;
    }
    const cfg = settings({
      workDays: [1, 2, 3, 4, 5, 6],
      dayHours: Object.fromEntries([1, 2, 3, 4, 5, 6].map(d => [d, { start: '15:00', end: '22:00' }])),
      blockedSlots: [{ day: 1, start: '18:00', end: '19:00' },
                     { day: 4, start: '16:00', end: '17:30' },
                     { day: 6, start: '15:00', end: '18:00' }],
    });

    const sched = await runPipeline(app, sts, cfg, cityCoords(sts), { budget: 1200 });

    assertClean(auditSchedule(app.Scheduler, sched, sts, cfg));
    assert.ok(totalPlaced(sched, cfg.workDays) > 15, 'and it should still fill the week');
  });
});

describe('core invariants under load', () => {
  test('20 students, mixed durations, pair + double lesson', async () => {
    const app = loadApp();
    const sts = Array.from({ length: 20 }, (_, i) =>
      student('s' + i, { lessonDuration: [60, 60, 90][i % 3], lessonsPerWeek: (i % 2) + 1 }));
    sts[0].pairedWith = 's1'; sts[1].pairedWith = 's0';
    sts[4].forceMerge = true; sts[4].mergeMode = 'always'; sts[4].lessonsPerWeek = 2;

    const cfg = settings();
    const sched = await runPipeline(app, sts, cfg, cityCoords(sts), { budget: 1200 });

    assertClean(auditSchedule(app.Scheduler, sched, sts, cfg));
    assert.ok(totalPlaced(sched, cfg.workDays) > 0, 'should place at least some lessons');
  });

  test('optimization reduces distance without dropping any placements', async () => {
    // The optimizer runs AFTER the placement search and must only ever improve
    // the route — a common failure mode in destroy/repair is quietly failing to
    // reinsert something it removed, trading placements for a shorter drive.
    // Placement count is the primary objective; distance only breaks ties.
    const app = loadApp();
    const sts = Array.from({ length: 18 }, (_, i) =>
      student('s' + i, { lessonDuration: [60, 60, 90][i % 3], lessonsPerWeek: (i % 2) + 1 }));
    const cfg = settings();
    const coords = cityCoords(sts);
    app.setState({ coords, students: sts, settings: cfg,
      travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });
    const S = app.Scheduler;

    const totalKm = (sch) => {
      let km = 0;
      for (const d of cfg.workDays) {
        const sl = (sch[d] || []).slice().sort((a, b) => S.toMin(a.start) - S.toMin(b.start));
        let prev = coords.home, prevId = null;
        for (const s of sl) {
          const c = coords[s.studentId] || prev;
          if (prevId !== s.studentId) km += S.haversineKm(prev, c) * 1.4;
          prev = c; prevId = s.studentId;
        }
        if (sl.length) km += S.haversineKm(prev, coords.home) * 1.4;
      }
      return km;
    };

    const r = await S.runMultiAttempt(sts, cfg, coords, 3, false);
    const placedBefore = S.countTotal(r.schedule);
    const kmBefore = totalKm(r.schedule);

    await S.alnsOptimize(r.schedule, sts, cfg, coords, 2000);

    assert.ok(S.countTotal(r.schedule) >= placedBefore,
      `optimizer dropped placements: ${placedBefore} -> ${S.countTotal(r.schedule)}`);
    assert.ok(totalKm(r.schedule) <= kmBefore + 1e-6,
      `optimizer increased distance: ${kmBefore.toFixed(1)} -> ${totalKm(r.schedule).toFixed(1)}`);
    assertClean(auditSchedule(S, r.schedule, sts, cfg));
  });

  test('students with narrow windows are never placed outside them', async () => {
    const app = loadApp();
    const sts = [
      student('early', { window: { start: '15:00', end: '16:30' } }),
      student('late', { window: { start: '20:00', end: '22:00' } }),
      student('mid', { window: { start: '17:00', end: '19:00' } }),
    ];
    const cfg = settings();
    const sched = await runPipeline(app, sts, cfg, cityCoords(sts));
    assertClean(auditSchedule(app.Scheduler, sched, sts, cfg));
  });

  test('a student available on only one day is respected', async () => {
    const app = loadApp();
    const sts = [student('only-fri', { days: [5] }), student('any')];
    const cfg = settings();
    const sched = await runPipeline(app, sts, cfg, cityCoords(sts));
    assertClean(auditSchedule(app.Scheduler, sched, sts, cfg));
    for (const d of [1, 2, 3, 4]) {
      assert.ok(!(sched[d] || []).some(s => s.studentId === 'only-fri'),
        `only-fri must not appear on day ${d}`);
    }
  });

  test('overbooked day drops lessons rather than producing an invalid schedule', async () => {
    const app = loadApp();
    // 10 one-hour lessons into a single 3-hour day: most cannot fit.
    const sts = Array.from({ length: 10 }, (_, i) =>
      student('s' + i, { days: [1], window: { start: '17:00', end: '20:00' } }));
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '17:00', end: '20:00' } } });
    const sched = await runPipeline(app, sts, cfg, cityCoords(sts));
    assertClean(auditSchedule(app.Scheduler, sched, sts, cfg),
      'an incomplete schedule is fine; an invalid one is not');
  });
});

describe('merged blocks (δίωρο)', () => {
  test('a forceMerge student gets one contiguous block, no gap', async () => {
    const app = loadApp();
    const sts = [student('merged', { forceMerge: true, mergeMode: 'always', lessonsPerWeek: 2 })];
    const cfg = settings();
    const sched = await runPipeline(app, sts, cfg, cityCoords(sts));

    const all = cfg.workDays.flatMap(d => (sched[d] || []).map(s => ({ d, s })));
    const mine = all.filter(x => x.s.studentId === 'merged');
    assert.strictEqual(mine.length, 1, 'should be a single block, not fragments');
    const b = mine[0].s;
    assert.strictEqual(app.Scheduler.toMin(b.end) - app.Scheduler.toMin(b.start), 120,
      `expected a contiguous 120min block, got ${b.start}-${b.end}`);
  });

  test('collapseForceMergeFragments does not create an overlap', () => {
    const app = loadApp();
    const sts = [student('F', { forceMerge: true, lessonsPerWeek: 2 }), student('X')];
    const cfg = settings({ workDays: [1] });
    app.setState({ coords: cityCoords(sts), students: sts, settings: cfg,
      travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });

    // Fragments with another student's lesson sitting between them.
    const sched = { 1: [
      slot('F', '15:00', '16:00'),
      slot('X', '16:15', '17:15'),
      slot('F', '17:30', '18:30'),
    ] };
    app.Scheduler.collapseForceMergeFragments(sched, sts, cfg);
    const errs = auditSchedule(app.Scheduler, sched, sts, cfg)
      .filter(e => /overlap|two lessons same day/.test(e));
    assertClean(errs, 'collapsing must not swallow another lesson');
  });
});

describe('groups and pairs', () => {
  test('both members of a pair must be free, not just the one it is filed under', async () => {
    const app = loadApp();
    const a = student('A');
    const b = student('B', { window: { start: '20:00', end: '22:00' } }); // much narrower
    a.pairedWith = 'B'; b.pairedWith = 'A';
    const cfg = settings();
    const sched = await runPipeline(app, [a, b], cfg, cityCoords([a, b]));
    assertClean(auditSchedule(app.Scheduler, sched, [a, b], cfg));
  });

  test('paired students are never scheduled separately', async () => {
    const app = loadApp();
    const a = student('A'), b = student('B');
    a.pairedWith = 'B'; b.pairedWith = 'A';
    const cfg = settings();
    const sched = await runPipeline(app, [a, b], cfg, cityCoords([a, b]));

    const solo = cfg.workDays.flatMap(d => sched[d] || [])
      .filter(s => (s.studentId === 'A' || s.studentId === 'B') && !s.isGroup && !s.pairedStudentId);
    assert.strictEqual(solo.length, 0, 'a paired student should not get a solo slot');
  });
});

describe('verifySchedule (the app\'s own safety net)', () => {
  const setup = () => {
    const app = loadApp();
    const cfg = settings({ workDays: [1] });
    const sts = [student('A', { days: [1] }), student('B', { days: [1] })];
    app.setState({ coords: cityCoords(sts), students: sts, settings: cfg,
      travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });
    return { app, cfg, sts };
  };

  test('catches a lesson inside a blocked time', () => {
    const { app, sts } = setup();
    const cfg = settings({ workDays: [1], blockedSlots: [{ day: 1, start: '16:00', end: '17:00' }] });
    app.setState({ settings: cfg });
    const sched = { 1: [slot('A', '16:00', '17:00')] };
    assert.ok(Array.from(app.Scheduler.verifySchedule(sched, sts, cfg)).length > 0);
  });

  test('catches an impossible travel time', () => {
    const { app, cfg, sts } = setup();
    app.setState({ coords: { home: { lat: 38.24, lon: 21.73 },
      A: { lat: 38.24, lon: 21.73 }, B: { lat: 38.60, lon: 22.10 } } });
    const sched = { 1: [slot('A', '15:00', '16:00'), slot('B', '16:01', '17:01')] };
    assert.ok(Array.from(app.Scheduler.verifySchedule(sched, sts, cfg)).some(m => /μετακίνησ/.test(m)));
  });

  test('does not cry wolf on a valid schedule', () => {
    const { app, cfg, sts } = setup();
    const sched = { 1: [slot('A', '15:00', '16:00'), slot('B', '16:30', '17:30')] };
    assertClean(app.Scheduler.verifySchedule(sched, sts, cfg));
  });

  test('does not flag a legitimate merged block as a double booking', () => {
    const { app, cfg } = setup();
    const sts = [student('A', { days: [1], lessonsPerWeek: 2, forceMerge: true })];
    app.setState({ students: sts });
    const sched = { 1: [slot('A', '15:00', '17:00', { duration: 120, mergedCount: 2, merged: true })] };
    assertClean(app.Scheduler.verifySchedule(sched, sts, cfg));
  });
});

describe('distance maths', () => {
  test('haversine matches a known real-world distance', () => {
    const app = loadApp();
    // Patras centre → Rio, ~7.1km great-circle.
    const km = app.Scheduler.haversineKm({ lat: 38.2466, lon: 21.7346 }, { lat: 38.2937, lon: 21.7897 });
    assert.ok(km > 6.8 && km < 7.4, `expected ~7.1km, got ${km.toFixed(2)}`);
  });

  test('identical points are zero, never NaN', () => {
    const app = loadApp();
    const p = { lat: 38.25, lon: 21.74 };
    assert.strictEqual(app.Scheduler.haversineKm(p, p), 0);
  });

  test('a real road matrix is preferred over straight-line estimates', () => {
    const app = loadApp();
    app.setState({
      coords: { home: { lat: 38.24, lon: 21.73 }, s1: { lat: 38.25, lon: 21.74 } },
      settings: settings(),
      travelMatrixPeak: {
        coordIds: ['home', 's1'],
        durations: [[0, 900], [900, 0]],   // 15 min by road
        distances: [[0, 8000], [8000, 0]], // 8 km by road
      },
    });
    assert.strictEqual(app.Scheduler.travelEstMin('home', 'H', 's1', 'a', 1), 15);
    assert.strictEqual(app.Scheduler.travelEstKm('home', 'H', 's1', 'a', 1), 8);
  });

  test('falls back to a straight-line estimate when no matrix exists', () => {
    const app = loadApp();
    app.setState({
      coords: { home: { lat: 38.24, lon: 21.73 }, s1: { lat: 38.30, lon: 21.80 } },
      settings: settings(), travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null,
    });
    assert.ok(app.Scheduler.travelEstMin('home', 'H', 's1', 'a', 1) > 0);
  });
});

describe('day compaction', () => {
  test('a hole left by a repair pass is closed to travel + margin', () => {
    const app = loadApp();
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '15:00', end: '22:00' } } });
    const sts = [1, 2].map(i => student('s' + i,
      { days: [1], lessonsPerWeek: 1, lessonDuration: 60 }));
    app.setState({
      students: sts, settings: cfg,
      coords: { s1: { lat: 38.246, lon: 21.734 }, s2: { lat: 38.252, lon: 21.741 } },
    });
    const sch = { 1: [
      { studentId: 's1', address: sts[0].address, start: '15:00', end: '16:00' },
      { studentId: 's2', address: sts[1].address, start: '19:30', end: '20:30' },
    ]};

    app.Scheduler.compactDays(sch, sts, cfg);

    const drive = app.Scheduler.travelEstMin('s1', sts[0].address, 's2', sts[1].address, 1);
    const margin = cfg.travelMargin ?? 2;
    const gap = app.Scheduler.toMin(sch[1][1].start) - app.Scheduler.toMin(sch[1][0].end);
    assert.equal(gap, drive + margin,
      `expected the second lesson ${drive + margin} min after the first, got ${gap}`);
    // The lesson keeps its length — compaction moves, it does not trim.
    assert.equal(app.Scheduler.toMin(sch[1][1].end) - app.Scheduler.toMin(sch[1][1].start), 60);
  });

  test('compaction never pulls a lesson before the student is free', () => {
    const app = loadApp();
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '15:00', end: '22:00' } } });
    const sts = [
      student('s1', { days: [1], lessonsPerWeek: 1, lessonDuration: 60 }),
      // Only free from 19:00 — the hole in front of them is not removable.
      student('s2', { days: [1], window: { start: '19:00', end: '22:00' }, lessonsPerWeek: 1, lessonDuration: 60 }),
    ];
    app.setState({ students: sts, settings: cfg,
      coords: { s1: { lat: 38.246, lon: 21.734 }, s2: { lat: 38.252, lon: 21.741 } } });
    const sch = { 1: [
      { studentId: 's1', address: sts[0].address, start: '15:00', end: '16:00' },
      { studentId: 's2', address: sts[1].address, start: '19:30', end: '20:30' },
    ]};

    app.Scheduler.compactDays(sch, sts, cfg);
    assert.equal(sch[1][1].start, '19:00', 'should stop at the availability edge, not before it');
  });

  test('compaction respects a break the user reserved', () => {
    const app = loadApp();
    const cfg = settings({
      workDays: [1],
      dayHours: { 1: { start: '15:00', end: '22:00' } },
      blockedSlots: [{ day: 1, start: '16:00', end: '17:00' }],
    });
    const sts = [1, 2].map(i => student('s' + i,
      { days: [1], lessonsPerWeek: 1, lessonDuration: 60 }));
    app.setState({ students: sts, settings: cfg,
      coords: { s1: { lat: 38.246, lon: 21.734 }, s2: { lat: 38.252, lon: 21.741 } } });
    const sch = { 1: [
      { studentId: 's1', address: sts[0].address, start: '15:00', end: '16:00' },
      { studentId: 's2', address: sts[1].address, start: '20:00', end: '21:00' },
    ]};

    app.Scheduler.compactDays(sch, sts, cfg);
    assert.equal(sch[1][1].start, '17:00', 'should land after the break, never inside it');
    assert.ok(!app.Scheduler.isBlocked(
      app.Scheduler.toMin(sch[1][1].start), app.Scheduler.toMin(sch[1][1].end), 1, cfg));
  });

  test('two lessons for the same student stay one continuous block', () => {
    const app = loadApp();
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '15:00', end: '22:00' } } });
    const st = student('s1', { days: [1], lessonsPerWeek: 2, lessonDuration: 60 });
    st.forceMerge = true;
    app.setState({ students: [st], settings: cfg, coords: { s1: { lat: 38.246, lon: 21.734 } } });
    const sch = { 1: [
      { studentId: 's1', address: st.address, start: '15:00', end: '16:00' },
      { studentId: 's1', address: st.address, start: '16:20', end: '17:20' },
    ]};

    app.Scheduler.compactDays(sch, [st], cfg);
    assert.equal(sch[1][1].start, '16:00', 'a δίωρο gets no travel time and no margin');
    assert.equal(sch[1][1].end, '17:00');
  });

  test('compaction never moves a lesson later', () => {
    const app = loadApp();
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '15:00', end: '22:00' } } });
    const sts = [1, 2].map(i => student('s' + i,
      { days: [1], lessonsPerWeek: 1, lessonDuration: 60 }));
    app.setState({ students: sts, settings: cfg,
      coords: { s1: { lat: 38.246, lon: 21.734 }, s2: { lat: 38.252, lon: 21.741 } } });
    // Already tighter than travel time allows — a bad input, but compaction is
    // not the pass that fixes it and must not make it worse by shuffling times.
    const sch = { 1: [
      { studentId: 's1', address: sts[0].address, start: '15:00', end: '16:00' },
      { studentId: 's2', address: sts[1].address, start: '16:01', end: '17:01' },
    ]};
    const before = JSON.stringify(sch);
    app.Scheduler.compactDays(sch, sts, cfg);
    assert.equal(JSON.stringify(sch), before);
  });
});

describe('a pass that makes things worse is rejected', () => {
  // Three stops in a line out from home. A two-stop round trip is the same
  // length in either direction, so order only starts to matter at three —
  // visiting the middle one second (s2, s1, s3) is a measurable detour.
  const scenario = (app) => {
    const sts = [1, 2, 3].map(i => student('s' + i, { days: [1], lessonsPerWeek: 1, lessonDuration: 60 }));
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '15:00', end: '22:00' } } });
    app.setState({ students: sts, settings: cfg,
      coords: { home: { lat: 38.240, lon: 21.730 },
                s1: { lat: 38.250, lon: 21.730 },
                s2: { lat: 38.260, lon: 21.730 },
                s3: { lat: 38.270, lon: 21.730 } } });
    const inOrder = { 1: sts.map((st, i) => ({
      studentId: st.id, address: st.address,
      start: `1${5 + i}:00`, end: `1${6 + i}:00`,
    })) };
    return { sts, cfg, inOrder };
  };
  // Swap WHO is visited first, keeping the clock times — a schedule is always
  // read in time order, so reordering the array alone changes nothing.
  const swapFirstTwo = (copy) => {
    const a = copy[1];
    [a[0].studentId, a[1].studentId] = [a[1].studentId, a[0].studentId];
    [a[0].address, a[1].address] = [a[1].address, a[0].address];
  };

  test('a pass that costs kilometres for nothing is thrown away', async () => {
    const app = loadApp();
    const { cfg, inOrder: sch } = scenario(app);
    const before = JSON.stringify(sch);

    // A pass that detours through the middle stop — same lessons, longer drive.
    const g = await app.Scheduler.guardedPass(sch, cfg, swapFirstTwo);

    assert.equal(g.kept, false, 'same placements for more km is not an improvement');
    assert.equal(JSON.stringify(sch), before, 'the schedule must be left untouched');
  });

  test('a pass that places one more lesson is kept even if it costs kilometres', async () => {
    const app = loadApp();
    const { sts, cfg } = scenario(app);
    const sch = { 1: [{ studentId: 's1', address: sts[0].address, start: '15:00', end: '16:00' }] };

    const g = await app.Scheduler.guardedPass(sch, cfg, (copy) => {
      copy[1].push({ studentId: 's3', address: sts[2].address, start: '16:10', end: '17:10' });
    });

    assert.equal(g.kept, true, 'reaching one more person justifies the drive');
    assert.equal(sch[1].length, 2);
    assert.ok(g.after.km > g.before.km, 'and it did cost km, so this is the real case');
  });

  test('a pass is judged on a copy, so a rejected one leaves nothing behind', async () => {
    const app = loadApp();
    const { cfg, inOrder: sch } = scenario(app);
    await app.Scheduler.guardedPass(sch, cfg, (copy) => {
      swapFirstTwo(copy);
      copy[1][0].end = '99:99';          // vandalise the copy
      copy[2] = [];                     // and add a day that should not survive
    });
    assert.equal(sch[1][0].studentId, 's1');
    assert.equal(sch[1][0].end, '16:00');
    assert.ok(!sch[2], 'a rejected pass must not leak a new day into the schedule');
  });

  test('dropping a lesson is never accepted, however short the week becomes', async () => {
    const app = loadApp();
    const { cfg, inOrder: sch } = scenario(app);
    const g = await app.Scheduler.guardedPass(sch, cfg, (copy) => { copy[1] = []; });
    assert.equal(g.kept, false);
    assert.equal(sch[1].length, 3);
  });

  test('scoreOf counts a group block as everyone in it', () => {
    const app = loadApp();
    const { sts, cfg } = scenario(app);
    const solo = { 1: [{ studentId: 's1', address: sts[0].address, start: '15:00', end: '16:00' }] };
    const group = { 1: [{ studentId: 's1', address: sts[0].address, start: '15:00', end: '16:00',
                          isGroup: true, groupMemberCount: 3 }] };
    assert.equal(app.Scheduler.scoreOf(solo, cfg).placed, 1);
    assert.equal(app.Scheduler.scoreOf(group, cfg).placed, 3,
      'otherwise a group of three could be traded away for a shorter drive');
  });
});

describe('reruns never make the schedule worse', () => {
  const worseThan = (app, a, b) => !app.App._isBetterSchedule(a, b) && app.App._isBetterSchedule(b, a);

  test('more lessons placed beats fewer kilometres', () => {
    const app = loadApp();
    assert.ok(app.App._isBetterSchedule({ placed: 20, km: 300 }, { placed: 19, km: 100 }),
      'a shorter week that teaches fewer people is not an improvement');
  });

  test('with the same placements, fewer kilometres wins', () => {
    const app = loadApp();
    assert.ok(app.App._isBetterSchedule({ placed: 20, km: 140 }, { placed: 20, km: 170 }));
    assert.ok(worseThan(app, { placed: 20, km: 170 }, { placed: 20, km: 140 }),
      '170 km must be recognised as worse than 140 km, not merely "not better"');
  });

  test('a rounding-sized difference is not an improvement', () => {
    const app = loadApp();
    assert.ok(!app.App._isBetterSchedule({ placed: 20, km: 139.95 }, { placed: 20, km: 140 }),
      'swapping schedules over 50 metres is churn, not progress');
  });

  test('counts every lesson across every day', () => {
    const app = loadApp();
    assert.equal(app.App._countPlaced({ 1: [1, 2], 3: [1], 5: [] }), 3);
    assert.equal(app.App._countPlaced({}), 0);
    assert.equal(app.App._countPlaced(null), 0);
  });

  test('a schedule referencing a deleted student is not a valid floor', () => {
    const app = loadApp();
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '15:00', end: '22:00' } } });
    const sts = [student('s1', { days: [1], lessonsPerWeek: 1, lessonDuration: 60 })];
    app.setState({ students: sts, settings: cfg, coords: { s1: { lat: 38.246, lon: 21.734 } } });
    // s2 was deleted since this schedule was built.
    assert.ok(!app.App._scheduleStillValid({ 1: [
      { studentId: 's1', address: sts[0].address, start: '15:00', end: '16:00' },
      { studentId: 's2', address: 'gone', start: '16:10', end: '17:10' },
    ]}), 'a stale schedule must not pin a rerun');
  });

  test('a schedule that breaks the current settings is not a valid floor', () => {
    const app = loadApp();
    // The user has since reserved 15:00-17:00, so the old schedule is illegal.
    const cfg = settings({
      workDays: [1], dayHours: { 1: { start: '15:00', end: '22:00' } },
      blockedSlots: [{ day: 1, start: '15:00', end: '17:00' }],
    });
    const sts = [student('s1', { days: [1], lessonsPerWeek: 1, lessonDuration: 60 })];
    app.setState({ students: sts, settings: cfg, coords: { s1: { lat: 38.246, lon: 21.734 } } });
    assert.ok(!app.App._scheduleStillValid({ 1: [
      { studentId: 's1', address: sts[0].address, start: '15:00', end: '16:00' },
    ]}), 'a schedule violating the new settings must not be restored over a fresh one');
  });

  test('a still-legal schedule is a valid floor', () => {
    const app = loadApp();
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '15:00', end: '22:00' } } });
    const sts = [student('s1', { days: [1], lessonsPerWeek: 1, lessonDuration: 60 })];
    app.setState({ students: sts, settings: cfg, coords: { s1: { lat: 38.246, lon: 21.734 } } });
    assert.ok(app.App._scheduleStillValid({ 1: [
      { studentId: 's1', address: sts[0].address, start: '15:00', end: '16:00' },
    ]}));
  });

  test('repeated reruns never report a worse week', async () => {
    // The actual complaint: 140 km, then 170, then 115, then 165. Reruns are
    // randomized searches, so without a floor the result is a lottery. This
    // walks the real phases several times and asserts the sequence only ever
    // improves. Removing either the warm start or the floor makes it fail.
    const app = loadApp();
    const sts = Array.from({ length: 12 }, (_, i) => student('s' + i, { lessonsPerWeek: (i % 2) + 1 }));
    const cfg = settings();
    const coords = cityCoords(sts);
    app.setState({ students: sts, settings: cfg, coords,
      travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });
    const S = app.Scheduler, A = app.App;

    let best = null, bestScore = null;
    const seen = [];
    for (let i = 0; i < 4; i++) {
      const prev = best ? JSON.parse(JSON.stringify(best)) : null;
      const usable = prev && A._scheduleStillValid(prev);

      const r = await S.runMultiAttempt(sts, cfg, coords, 2, false);
      let sched = r.schedule;
      if (usable && !A._isBetterSchedule(
            { placed: A._countPlaced(sched), km: A._estimateTotalKm(sched) },
            { placed: A._countPlaced(prev),  km: A._estimateTotalKm(prev) })) {
        sched = JSON.parse(JSON.stringify(prev));   // warm start
      }
      await S.alnsOptimize(sched, sts, cfg, coords, 400);
      S.enforceConstraints(sched, sts, cfg);
      S.compactDays(sched, sts, cfg);

      let score = { placed: A._countPlaced(sched), km: A._estimateTotalKm(sched) };
      if (usable) {
        const was = { placed: A._countPlaced(prev), km: A._estimateTotalKm(prev) };
        if (A._isBetterSchedule(was, score)) { sched = prev; score = was; }  // floor
      }
      if (bestScore) {
        assert.ok(!A._isBetterSchedule(bestScore, score),
          `run ${i + 1} came back worse: ${JSON.stringify(bestScore)} -> ${JSON.stringify(score)} (${seen.join(' -> ')})`);
      }
      best = sched; bestScore = score;
      seen.push(`${score.placed}/${score.km.toFixed(1)}km`);
    }
  });

  test('an empty schedule is never a floor', () => {
    const app = loadApp();
    app.setState({ students: [], settings: settings() });
    assert.ok(!app.App._scheduleStillValid({}));
    assert.ok(!app.App._scheduleStillValid(null));
  });
});

describe('swapping two lessons by hand', () => {
  function twoLessons(app, { gapStart = '17:00', cfgOv = {}, stOv = [{}, {}] } = {}) {
    const sts = [1, 2].map(i => student('s' + i,
      Object.assign({ days: [1], lessonsPerWeek: 1, lessonDuration: 60 }, stOv[i - 1])));
    const cfg = settings(Object.assign(
      { workDays: [1], dayHours: { 1: { start: '15:00', end: '22:00' } } }, cfgOv));
    app.setState({ students: sts, settings: cfg,
      coords: { home: { lat: 38.240, lon: 21.730 },
                s1: { lat: 38.246, lon: 21.734 }, s2: { lat: 38.252, lon: 21.741 } } });
    app.state.schedule = { 1: [
      { studentId: 's1', studentName: 's1', address: 'addr-s1', start: '15:00', end: '16:00', duration: 60 },
      { studentId: 's2', studentName: 's2', address: 'addr-s2',
        start: gapStart, end: `${Number(gapStart.slice(0, 2)) + 1}:00`, duration: 60 },
    ]};
    return { sts, cfg };
  }
  const order = (app) => app.state.schedule[1]
    .slice().sort((a, b) => app.Scheduler.toMin(a.start) - app.Scheduler.toMin(b.start))
    .map(s => `${s.studentId}@${s.start}`).join(' ');

  test('two lessons on the same day actually trade places', () => {
    const app = loadApp();
    twoLessons(app);
    // Both free all afternoon, an hour of slack between them: nothing stands
    // in the way. This was refused every single time — the overlap check took
    // only one of the two off the board, so each looked like it collided with
    // the other sitting at the time it was moving into.
    app.App._performSlotSwap(1, 0, 1, 1);
    assert.ok(order(app).startsWith('s2@15:00'), `the swap must go through, got ${order(app)}`);
    assert.ok(order(app).includes('s1@'), 's1 keeps its lesson, at a recomputed time');
  });

  test('a swap is judged only on the problems it introduces', () => {
    const app = loadApp();
    const { cfg } = twoLessons(app);
    // Pre-existing dent in the schedule, nothing to do with this swap.
    app.state.schedule[1].push({ studentId: 's1', studentName: 's1', address: 'addr-s1',
      start: '20:00', end: '21:00', duration: 60 });
    app.App._performSlotSwap(1, 0, 1, 1);
    assert.ok(order(app).startsWith('s2@15:00'),
      'an already-imperfect schedule must not freeze every further edit');
  });

  test('lessons of different lengths swap, each keeping its own duration', () => {
    const app = loadApp();
    // The point of recomputing the day rather than copying start times: a
    // 90-minute lesson moved to where a 60-minute one was runs into the next
    // one, and simply swapping the clock times would either refuse it or cut
    // somebody's lesson short.
    const { sts, cfg } = twoLessons(app, { stOv: [{}, { lessonDuration: 90 }] });
    const s2slot = app.state.schedule[1].find(s => s.studentId === 's2');
    s2slot.duration = 90; s2slot.end = '18:30';

    app.App._performSlotSwap(1, 0, 1, 1);

    const S = app.Scheduler;
    const a = app.state.schedule[1].find(s => s.studentId === 's1');
    const b = app.state.schedule[1].find(s => s.studentId === 's2');
    assert.equal(S.toMin(a.end) - S.toMin(a.start), 60, 's1 stays a 60-minute lesson');
    assert.equal(S.toMin(b.end) - S.toMin(b.start), 90, 's2 stays a 90-minute lesson');
    assert.ok(S.toMin(b.start) < S.toMin(a.start), 's2 now comes first');
    assertClean(auditSchedule(S, app.state.schedule, sts, cfg));
  });

  test('a swap near a reserved break lands after it, not inside it', () => {
    const app = loadApp();
    const { sts, cfg } = twoLessons(app,
      { cfgOv: { blockedSlots: [{ day: 1, start: '17:00', end: '18:00' }] } });
    app.App._performSlotSwap(1, 0, 1, 1);
    // Recomputing the day means the break is worked around rather than the
    // swap being refused — but nothing may end up inside it.
    for (const sl of app.state.schedule[1]) {
      assert.ok(!app.Scheduler.isBlocked(
        app.Scheduler.toMin(sl.start), app.Scheduler.toMin(sl.end), 1, cfg),
        `${sl.studentId} ended up inside the break at ${sl.start}`);
    }
    assertClean(auditSchedule(app.Scheduler, app.state.schedule, sts, cfg));
  });

  test('a swap nobody has room for is refused', () => {
    const app = loadApp();
    // s1 is free only until 16:30, so it cannot take the later position no
    // matter how the day is re-timed.
    const { sts, cfg } = twoLessons(app, { stOv: [{ window: { start: '15:00', end: '16:30' } }, {}] });
    const before = order(app);
    app.App._performSlotSwap(1, 0, 1, 1);
    assert.equal(order(app), before, 'nothing may move when the swap cannot be made legal');
    assertClean(auditSchedule(app.Scheduler, app.state.schedule, sts, cfg));
  });

  test('the swap leaves the schedule valid, checked independently', () => {
    const app = loadApp();
    const { sts, cfg } = twoLessons(app);
    app.App._performSlotSwap(1, 0, 1, 1);
    assertClean(auditSchedule(app.Scheduler, app.state.schedule, sts, cfg));
  });
});

describe('editing the schedule by hand', () => {
  // The swap bug lived here: a manual-edit path with no test at all, broken in
  // every case, found only because a user hit it. These are the rest of that
  // family — moving a lesson to another day, and adding or removing a break.
  function threeInARow(app, { cfgOv = {}, stOv = {} } = {}) {
    const sts = [1, 2, 3].map(i => student('s' + i,
      Object.assign({ days: [1, 2], lessonsPerWeek: 1, lessonDuration: 60 }, stOv)));
    const cfg = settings(Object.assign({ workDays: [1, 2],
      dayHours: { 1: { start: '15:00', end: '22:00' }, 2: { start: '15:00', end: '22:00' } } }, cfgOv));
    app.setState({ students: sts, settings: cfg,
      coords: { home: { lat: 38.240, lon: 21.730 }, s1: { lat: 38.246, lon: 21.734 },
                s2: { lat: 38.252, lon: 21.741 }, s3: { lat: 38.258, lon: 21.748 } } });
    app.state.schedule = { 1: [
      { studentId: 's1', studentName: 's1', address: 'addr-s1', start: '15:00', end: '16:00', duration: 60 },
      { studentId: 's2', studentName: 's2', address: 'addr-s2', start: '16:10', end: '17:10', duration: 60 },
      { studentId: 's3', studentName: 's3', address: 'addr-s3', start: '17:20', end: '18:20', duration: 60 },
    ], 2: [] };
    return { sts, cfg };
  }
  const layout = (app, d) => (app.state.schedule[d] || []).slice()
    .sort((a, b) => app.Scheduler.toMin(a.start) - app.Scheduler.toMin(b.start))
    .map(s => `${s.studentId}@${s.start}`).join(' ');

  test('a lesson moved to another day lands on a valid time there', () => {
    const app = loadApp();
    const { sts, cfg } = threeInARow(app);
    app.App._performSlotMoveToDay(1, app.state.schedule[1][1], 2);
    assert.equal(layout(app, 2), 's2@15:00', 'it should be placed, not dropped');
    assert.ok(!layout(app, 1).includes('s2'), 'and removed from the day it left');
    assertClean(auditSchedule(app.Scheduler, app.state.schedule, sts, cfg));
  });

  test('a move to a day the student is not available on is refused', () => {
    const app = loadApp();
    const { sts, cfg } = threeInARow(app, { cfgOv: { workDays: [1, 2, 3],
      dayHours: { 1: { start: '15:00', end: '22:00' }, 2: { start: '15:00', end: '22:00' },
                  3: { start: '15:00', end: '22:00' } } } });
    app.state.schedule[3] = [];
    const before = layout(app, 1);
    app.App._performSlotMoveToDay(1, app.state.schedule[1][0], 3);   // nobody is free on day 3
    assert.equal(layout(app, 1), before, 'the lesson must stay where it was');
    assert.equal(layout(app, 3), '', 'and must not appear on a day nobody is free');
    assertClean(auditSchedule(app.Scheduler, app.state.schedule, sts, cfg));
  });

  test('adding a break pushes the rest of the day later, and is honoured', () => {
    const app = loadApp();
    const { sts, cfg } = threeInARow(app);
    app.App.addBreakAfter(1, '16:00', 30);

    assert.equal(app.state.settings.blockedSlots.length, 1);
    assert.equal(app.state.settings.blockedSlots[0].start, '16:00');
    assert.equal(app.state.settings.blockedSlots[0].end, '16:30');
    // s2 was at 16:10, inside the new break — it has to move past it, plus the
    // drive from s1.
    const s2 = app.state.schedule[1].find(s => s.studentId === 's2');
    assert.ok(app.Scheduler.toMin(s2.start) >= app.Scheduler.toMin('16:30'),
      `s2 should start after the break, got ${s2.start}`);
    assertClean(auditSchedule(app.Scheduler, app.state.schedule, sts, cfg));
  });

  test('a break nobody has room for is refused without leaving a trace', () => {
    const app = loadApp();
    const { sts, cfg } = threeInARow(app, { stOv: { window: { start: '15:00', end: '18:30' } } });
    const before = layout(app, 1);
    app.App.addBreakAfter(1, '16:00', 180);   // would push s3 past everyone's window
    assert.equal(layout(app, 1), before, 'nothing may move when the break is refused');
    assert.equal(app.state.settings.blockedSlots.length, 0,
      'and a refused break must not be saved anyway');
    assertClean(auditSchedule(app.Scheduler, app.state.schedule, sts, cfg));
  });

  test('removing a break gives the time straight back', () => {
    const app = loadApp();
    const { sts, cfg } = threeInARow(app);
    app.App.addBreakAfter(1, '16:00', 30);
    const pushed = app.Scheduler.toMin(app.state.schedule[1].find(s => s.studentId === 's3').start);

    app.App.removeBreak(0);

    assert.equal(app.state.settings.blockedSlots.length, 0);
    const back = app.Scheduler.toMin(app.state.schedule[1].find(s => s.studentId === 's3').start);
    assert.ok(back < pushed, `s3 should move back earlier, ${pushed} -> ${back}`);
    assertClean(auditSchedule(app.Scheduler, app.state.schedule, sts, cfg));
  });
});

describe('untangling a day that bounces between areas', () => {
  // Two clusters ~10km apart. Availability windows dictate the time order, and
  // time order dictates the driving order, so a day can legally end up going
  // Rio, Patra, Rio, Patra.
  function twoClusters(app, order) {
    const sts = order.map((cluster, i) => student('s' + i, {
      days: [1], lessonsPerWeek: 1, lessonDuration: 60,
      window: { start: '15:00', end: '21:00' },
    }));
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '15:00', end: '21:00' } } });
    const coords = { home: { lat: 38.246, lon: 21.734 } };
    sts.forEach((s, i) => {
      coords[s.id] = order[i] === 'A'
        ? { lat: 38.246 + i / 2000, lon: 21.734 }
        : { lat: 38.336 + i / 2000, lon: 21.790 };
    });
    app.setState({ students: sts, settings: cfg, coords });
    // Lay the day out legally first. Stops 10km apart cannot be back to back
    // on the hour, and a starting schedule with impossible travel makes the
    // whole comparison meaningless.
    const raw = sts.map((s, i) => ({
      studentId: s.id, studentName: s.id, address: 'addr-' + s.id,
      start: `${15 + i}:00`, end: `${16 + i}:00`, duration: 60,
    }));
    app.state.schedule = { 1: app.Scheduler.relayoutDay(raw, 1, sts, cfg) || raw };
    return { sts, cfg };
  }

  test('a Rio-Patra-Rio-Patra day is untangled', () => {
    const app = loadApp();
    const { sts, cfg } = twoClusters(app, ['A', 'B', 'A', 'B']);
    const S = app.Scheduler;
    const before = S.dayKm(app.state.schedule[1], 1, cfg);

    const res = S.tidyDays(app.state.schedule, sts, cfg);

    const after = S.dayKm(app.state.schedule[1], 1, cfg);
    assert.ok(res.moves > 0, 'it should find something to fix');
    assert.ok(after < before - 1, `expected a real saving, ${before.toFixed(1)} -> ${after.toFixed(1)}`);
    // The two areas should now be visited in two runs, not four.
    const seq = app.state.schedule[1].slice()
      .sort((a, b) => S.toMin(a.start) - S.toMin(b.start))
      .map(s => app.state.coords[s.studentId].lat > 38.3 ? 'B' : 'A').join('');
    assert.ok(/^A+B+$|^B+A+$/.test(seq), `expected the areas grouped, got ${seq}`);
    assertClean(auditSchedule(S, app.state.schedule, sts, cfg));
  });

  test('an already-sensible day is left alone', () => {
    const app = loadApp();
    const { sts, cfg } = twoClusters(app, ['A', 'A', 'B', 'B']);
    const S = app.Scheduler;
    const before = JSON.stringify(app.state.schedule[1]);
    const res = S.tidyDays(app.state.schedule, sts, cfg);
    assert.equal(res.moves, 0, 'nothing to gain, so nothing should move');
    assert.equal(JSON.stringify(app.state.schedule[1]), before);
  });

  test('untangling never breaks a constraint', () => {
    const app = loadApp();
    const { sts, cfg } = twoClusters(app, ['A', 'B', 'A', 'B']);
    // The middle student is only free late, so the obvious untangling is illegal.
    sts[1].availability[1] = { on: true, start: '18:00', end: '21:00' };
    app.Scheduler.tidyDays(app.state.schedule, sts, cfg);
    assertClean(auditSchedule(app.Scheduler, app.state.schedule, sts, cfg));
  });

  test('dayDetour scores a straight run at 1.0 and a zig-zag above it', () => {
    const app = loadApp();
    const { cfg } = twoClusters(app, ['A', 'A', 'B', 'B']);
    const straight = app.Scheduler.dayDetour(app.state.schedule[1], 1, cfg);
    const { cfg: cfg2 } = twoClusters(app, ['A', 'B', 'A', 'B']);
    const zigzag = app.Scheduler.dayDetour(app.state.schedule[1], 1, cfg2);
    assert.ok(straight.ratio < 1.05, `a sensible day should score ~1.0, got ${straight.ratio}`);
    assert.ok(zigzag.ratio > 1.3, `a bouncing day should score well above 1, got ${zigzag.ratio}`);
  });
});

describe('dead time in the middle of a day', () => {
  // The complaint: "it still leaves huge gaps sometimes." compactDays pulls
  // lessons earlier but never reorders, so a hole stays open whenever the NEXT
  // student is not free earlier — even when someone later in the day is free
  // all afternoon and could simply move up.
  function holeInTheAfternoon(app) {
    const mk = (id, s, e) => student(id,
      { days: [1], lessonsPerWeek: 1, lessonDuration: 60, window: { start: s, end: e } });
    const sts = [mk('A', '15:00', '16:00'), mk('B', '20:00', '22:00'), mk('C', '15:00', '22:00')];
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '15:00', end: '22:00' } } });
    app.setState({ students: sts, settings: cfg, coords: { home: { lat: 38.240, lon: 21.730 },
      A: { lat: 38.246, lon: 21.734 }, B: { lat: 38.252, lon: 21.741 }, C: { lat: 38.249, lon: 21.737 } } });
    app.state.schedule = { 1: [
      { studentId: 'A', studentName: 'A', address: 'addr-A', start: '15:00', end: '16:00', duration: 60 },
      { studentId: 'B', studentName: 'B', address: 'addr-B', start: '20:00', end: '21:00', duration: 60 },
      { studentId: 'C', studentName: 'C', address: 'addr-C', start: '21:05', end: '22:05', duration: 60 },
    ]};
    return { sts, cfg };
  }

  test('a flexible lesson is moved up to fill a four-hour hole', () => {
    const app = loadApp();
    const { sts, cfg } = holeInTheAfternoon(app);
    const S = app.Scheduler;

    S.compactDays(app.state.schedule, sts, cfg);
    const beforeIdle = S.dayIdle(app.state.schedule[1], 1, cfg);
    assert.ok(beforeIdle > 200, `the hole should be there to start with, got ${beforeIdle}`);

    S.tidyDays(app.state.schedule, sts, cfg);

    const afterIdle = S.dayIdle(app.state.schedule[1], 1, cfg);
    assert.ok(afterIdle < beforeIdle - 45,
      `expected the hole to shrink, ${beforeIdle} -> ${afterIdle}`);
    // C is free all afternoon and should now come second, not last.
    const seq = app.state.schedule[1].slice()
      .sort((a, b) => S.toMin(a.start) - S.toMin(b.start)).map(s => s.studentId).join('');
    assert.equal(seq, 'ACB');
    assertClean(auditSchedule(S, app.state.schedule, sts, cfg));
  });

  test('waiting that nobody can avoid is left alone, not faked away', () => {
    const app = loadApp();
    // Only two students, and B genuinely cannot come before 20:00. There is no
    // arrangement without a wait, and the pass must not invent one.
    const mk = (id, s, e) => student(id,
      { days: [1], lessonsPerWeek: 1, lessonDuration: 60, window: { start: s, end: e } });
    const sts = [mk('A', '15:00', '16:00'), mk('B', '20:00', '22:00')];
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '15:00', end: '22:00' } } });
    app.setState({ students: sts, settings: cfg, coords: { home: { lat: 38.240, lon: 21.730 },
      A: { lat: 38.246, lon: 21.734 }, B: { lat: 38.252, lon: 21.741 } } });
    app.state.schedule = { 1: [
      { studentId: 'A', studentName: 'A', address: 'addr-A', start: '15:00', end: '16:00', duration: 60 },
      { studentId: 'B', studentName: 'B', address: 'addr-B', start: '20:00', end: '21:00', duration: 60 },
    ]};
    app.Scheduler.tidyDays(app.state.schedule, sts, cfg);
    assertClean(auditSchedule(app.Scheduler, app.state.schedule, sts, cfg));
    assert.equal(app.state.schedule[1].find(s => s.studentId === 'B').start, '20:00',
      'B cannot be moved earlier and must not be');
  });

  test('an hour of waiting outweighs a couple of kilometres', () => {
    const app = loadApp();
    const { cfg } = holeInTheAfternoon(app);
    const S = app.Scheduler;
    const slots = app.state.schedule[1];
    // Same stops, so the same driving — the cost must still separate them.
    assert.ok(S.dayCost(slots, 1, cfg) > S.dayKm(slots, 1, cfg),
      'waiting has to cost something, or a four-hour hole looks free');
    // At five km an hour a detour of a few kilometres was allowed to buy back
    // only a few minutes of gap, which was too forgiving. Measured over 35
    // paired weeks, waiting falls by a quarter up to about fifteen km an hour
    // for under 2% more driving, and beyond that nothing further is gained
    // while the kilometres keep rising — the remaining gaps are forced by
    // somebody's availability, which no price can close. So: clearly more than
    // a few kilometres, and not unbounded.
    const oneHourOfWaiting = 60 * S.IDLE_KM_PER_MIN;
    assert.ok(oneHourOfWaiting >= 10,
      `an hour of waiting must outweigh a few kilometres, got ${oneHourOfWaiting}`);
    assert.ok(oneHourOfWaiting <= 40,
      `a price this high buys no shorter gaps, only more driving, got ${oneHourOfWaiting}`);
  });
});

describe('traffic by time of day, not just by day', () => {
  // The app fetches BOTH a peak and an off-peak matrix from HERE on every run
  // and used off-peak only on Saturdays, so a 21:00 Tuesday lesson was charged
  // rush-hour traffic. Wrong with data already in hand.
  //
  // Synthetic matrices here: peak legs take 60 minutes, off-peak 10. Real
  // traffic differences are nothing like that large — the exaggeration just
  // makes which matrix was used unmistakable.
  function withMatrices(app) {
    const ids = ['home', 's1', 's2'];
    const mat = (secs) => ({
      coordIds: ids,
      durations: ids.map(() => ids.map(() => secs)),
      distances: ids.map(() => ids.map(() => secs * 10)),
    });
    app.setState({
      travelMatrixPeak: mat(3600),      // 60 min
      travelMatrixOffPeak: mat(600),    // 10 min
      settings: settings(), coords: {},
    });
  }
  const drive = (app, day, atMin) =>
    app.Scheduler.travelEstMin('s1', 'a1', 's2', 'a2', day, atMin);

  test('a rush-hour journey uses the peak matrix', () => {
    const app = loadApp(); withMatrices(app);
    assert.equal(drive(app, 2, 17 * 60), 60, 'Tuesday 17:00 is rush hour');
  });

  test('an evening journey on a weekday no longer pays rush-hour traffic', () => {
    const app = loadApp(); withMatrices(app);
    assert.equal(drive(app, 2, 21 * 60), 10,
      'a 21:00 Tuesday lesson was charged peak traffic before this');
  });

  test('an early-afternoon journey does not pay rush-hour traffic either', () => {
    const app = loadApp(); withMatrices(app);
    assert.equal(drive(app, 2, 15 * 60), 10);
  });

  test('Saturday stays off-peak all day', () => {
    const app = loadApp(); withMatrices(app);
    assert.equal(drive(app, 6, 17 * 60), 10, 'Saturday afternoon is not a commute');
  });

  test('a caller with no time still gets the old behaviour', () => {
    const app = loadApp(); withMatrices(app);
    // Guessing a time for a caller that does not know one would be worse than
    // the conservative answer.
    assert.equal(drive(app, 2, undefined), 60);
  });

  test('with only one matrix available nothing changes', () => {
    const app = loadApp();
    const ids = ['home', 's1', 's2'];
    app.setState({
      travelMatrixPeak: { coordIds: ids,
        durations: ids.map(() => ids.map(() => 1800)), distances: null },
      travelMatrixOffPeak: null, settings: settings(), coords: {},
    });
    assert.equal(drive(app, 2, 21 * 60), 30, 'OSRM has no traffic data at all');
  });

  test('the day cost reflects when each leg is actually driven', () => {
    const app = loadApp(); withMatrices(app);
    const S = app.Scheduler, cfg = app.state.settings;
    const mk = (start) => [
      { studentId: 's1', address: 'a1', start, end: `${Number(start.slice(0,2))+1}:00`, duration: 60 },
      { studentId: 's2', address: 'a2', start: `${Number(start.slice(0,2))+2}:00`,
        end: `${Number(start.slice(0,2))+3}:00`, duration: 60 },
    ];
    const rushHour = S.dayKm(mk('17:00'), 2, cfg);
    const evening  = S.dayKm(mk('20:00'), 2, cfg);
    assert.ok(evening < rushHour,
      `a later day should cost less to drive, got ${evening} vs ${rushHour}`);
  });
});

describe('explaining why a gap is there', () => {
  // The gaps that survive are forced by when people are free — measured:
  // adding dead time to the optimizer's objective changed the result by exactly
  // zero minutes across 10 paired scenarios. So the useful thing is not to keep
  // optimising, it is to name the constraint the user could negotiate.
  function dayWith(app, nextWindow, blocked) {
    const sts = [
      student('A', { days: [1], lessonsPerWeek: 1, lessonDuration: 60 }),
      student('B', { days: [1], lessonsPerWeek: 1, lessonDuration: 60,
        window: nextWindow || { start: '15:00', end: '22:00' } }),
    ];
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '15:00', end: '22:00' } },
      blockedSlots: blocked || [] });
    app.setState({ students: sts, settings: cfg, coords: { home: { lat: 38.240, lon: 21.730 },
      A: { lat: 38.246, lon: 21.734 }, B: { lat: 38.252, lon: 21.741 } } });
    return { sts, cfg,
      prev: { studentId: 'A', address: 'addr-A', start: '15:00', end: '16:00' } };
  }
  const at = (start) => ({ studentId: 'B', address: 'addr-B', start,
    end: `${Number(start.slice(0,2)) + 1}:00` });

  test('a gap caused by the next student names them and their window', () => {
    const app = loadApp();
    const { sts, cfg, prev } = dayWith(app, { start: '19:00', end: '22:00' });
    const why = app.Scheduler.explainGap(prev, at('19:00'), 1, sts, cfg);
    assert.ok(why, 'a three-hour wait deserves an explanation');
    assert.equal(why.kind, 'availability');
    assert.equal(why.name, 'B');
    assert.equal(why.from, '19:00');
    assert.ok(why.wasted > 150, `should report the wasted time, got ${why.wasted}`);
  });

  test('a gap caused by a reserved break says so instead', () => {
    const app = loadApp();
    const { sts, cfg, prev } = dayWith(app, null, [{ day: 1, start: '16:00', end: '18:00' }]);
    const why = app.Scheduler.explainGap(prev, at('18:00'), 1, sts, cfg);
    assert.ok(why);
    assert.equal(why.kind, 'break');
    assert.equal(why.end, '18:00');
  });

  test('a normal handover is not explained as a problem', () => {
    const app = loadApp();
    const { sts, cfg, prev } = dayWith(app);
    // Straight after the drive and the margin — nothing to explain.
    const drive = app.Scheduler.travelEstMin('A', 'addr-A', 'B', 'addr-B', 1, 16 * 60);
    const start = app.Scheduler.toTime(16 * 60 + drive + (cfg.travelMargin ?? 2));
    assert.equal(app.Scheduler.explainGap(prev, { studentId: 'B', address: 'addr-B',
      start, end: '18:00' }, 1, sts, cfg), null);
  });

  test('a couple of minutes is not reported as a gap', () => {
    const app = loadApp();
    const S = app.Scheduler;
    const { sts, cfg, prev } = dayWith(app);
    const drive = S.travelEstMin('A', 'addr-A', 'B', 'addr-B', 1, 16 * 60);
    const couldStart = 16 * 60 + drive + (cfg.travelMargin ?? 2);
    // B is free from two minutes after the earliest possible handover. That is
    // a real constraint, but reporting "B is not free before 16:07" under every
    // lesson would be noise, not information.
    sts[1].availability[1] = { on: true, start: S.toTime(couldStart + 2), end: '22:00' };
    app.setState({ students: sts });
    const next = { studentId: 'B', address: 'addr-B',
      start: S.toTime(couldStart + 2), end: S.toTime(couldStart + 62) };
    assert.equal(S.explainGap(prev, next, 1, sts, cfg), null);

    // Half an hour later, though, is worth explaining.
    sts[1].availability[1] = { on: true, start: S.toTime(couldStart + 30), end: '22:00' };
    const later = { studentId: 'B', address: 'addr-B',
      start: S.toTime(couldStart + 30), end: S.toTime(couldStart + 90) };
    assert.ok(S.explainGap(prev, later, 1, sts, cfg), 'a 30-minute wait should be explained');
  });

  test('the explanation checks every member of a paired block', () => {
    const app = loadApp();
    const { sts, cfg, prev } = dayWith(app);
    // The block is filed under B, but C is the one who cannot come earlier.
    sts.push(student('C', { days: [1], lessonsPerWeek: 1,
      window: { start: '20:00', end: '22:00' } }));
    app.setState({ students: sts });
    const why = app.Scheduler.explainGap(prev,
      { ...at('20:00'), pairedStudentId: 'C' }, 1, sts, cfg);
    assert.equal(why.kind, 'availability');
    assert.equal(why.name, 'C', 'blaming the wrong person would send the user to argue with B');
  });
});

describe('travel time from the lesson before', () => {
  // Found by the benchmark, not by this suite: our own fixtures never had
  // travel times large enough relative to the gaps between lessons, so an
  // unreachable placement always happened to look reachable.
  function twoFarApart(app, blockedSlots) {
    const sts = [
      student('near', { days: [1], lessonsPerWeek: 1, lessonDuration: 60 }),
      student('far',  { days: [1], lessonsPerWeek: 1, lessonDuration: 60 }),
    ];
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '08:00', end: '20:00' } },
      blockedSlots: blockedSlots || [], avgCitySpeedKmh: 40 });
    app.setState({ students: sts, settings: cfg, coords: {
      home: { lat: 38.246, lon: 21.734 },
      near: { lat: 38.250, lon: 21.740 },
      far:  { lat: 38.700, lon: 22.200 },   // ~an hour away
    }});
    return { sts, cfg };
  }

  test('a slot is not offered when there is no time to drive to it', () => {
    const app = loadApp();
    const { sts, cfg } = twoFarApart(app);
    const S = app.Scheduler;
    const existing = [{ studentId: 'near', studentName: 'near', address: 'addr-near',
      start: '08:00', end: '09:00', duration: 60 }];

    const slot = S.findSlotFixed(sts[1], 1, existing, cfg, 60);

    assert.ok(slot, 'the day is long enough, a slot should exist');
    const drive = S.travelEstMin('near', 'addr-near', 'far', 'addr-far', 1);
    assert.ok(drive > 30, `the fixture must actually be far away, got ${drive} min`);
    assert.ok(S.toMin(slot.start) >= S.toMin('09:00') + drive,
      `offered ${slot.start} after a lesson ending 09:00 with a ${drive} min drive`);
  });

  test('a candidate taken from the end of a break still respects the drive', () => {
    const app = loadApp();
    // The break's end is a candidate start time in its own right. That is the
    // path that used to skip the check on what comes before it entirely.
    const { sts, cfg } = twoFarApart(app, [{ day: 1, start: '09:00', end: '10:00' }]);
    const S = app.Scheduler;
    const existing = [{ studentId: 'near', studentName: 'near', address: 'addr-near',
      start: '08:00', end: '09:00', duration: 60 }];

    const slot = S.findSlotFixed(sts[1], 1, existing, cfg, 60);

    const drive = S.travelEstMin('near', 'addr-near', 'far', 'addr-far', 1);
    assert.ok(S.toMin(slot.start) >= S.toMin('09:00') + drive,
      `offered ${slot.start}: the break ends at 10:00 but the drive takes ${drive} min`);
  });

  test('a candidate at the start of the window respects the drive too', () => {
    const app = loadApp();
    const { sts, cfg } = twoFarApart(app);
    const S = app.Scheduler;
    // 'far' is only free from 09:05 — the window start is the natural candidate,
    // and it is five minutes after a lesson an hour's drive away.
    sts[1].availability[1] = { on: true, start: '09:05', end: '20:00' };
    const existing = [{ studentId: 'near', studentName: 'near', address: 'addr-near',
      start: '08:00', end: '09:00', duration: 60 }];

    const slot = S.findSlotFixed(sts[1], 1, existing, cfg, 60);

    const drive = S.travelEstMin('near', 'addr-near', 'far', 'addr-far', 1);
    assert.ok(!slot || S.toMin(slot.start) >= S.toMin('09:00') + drive,
      `offered ${slot && slot.start}, which is unreachable`);
  });

  test('a lesson far in the past does not push the next one later', () => {
    const app = loadApp();
    const { sts, cfg } = twoFarApart(app);
    const S = app.Scheduler;
    // The fix must not over-correct: a morning lesson has no bearing on an
    // evening one beyond the drive itself.
    const existing = [{ studentId: 'near', studentName: 'near', address: 'addr-near',
      start: '08:00', end: '09:00', duration: 60 }];
    sts[1].availability[1] = { on: true, start: '18:00', end: '20:00' };
    const slot = S.findSlotFixed(sts[1], 1, existing, cfg, 60);
    assert.ok(slot, 'an evening slot must still be offered');
    assert.equal(slot.start, '18:00', 'and at the earliest the student is free');
  });
});

describe('a student free in two stretches of one day', () => {
  // Being busy 17:00-18:30 leaves BOTH 15:00-17:00 and 18:30-22:00 usable.
  // Availability used to survive as a single window — the largest — so the
  // earlier stretch was simply thrown away.
  function twoStretches(app, n, gap) {
    const cfg = settings({ workDays: [1, 2],
      dayHours: { 1: { start: '15:00', end: '22:00' }, 2: { start: '15:00', end: '22:00' } } });
    app.setState({ settings: cfg, coords: { home: { lat: 38.24, lon: 21.73 } } });
    const sts = Array.from({ length: n }, (_, i) => {
      const st = student('s' + i, { days: [1, 2], lessonsPerWeek: 1, lessonDuration: 60 });
      st.availabilityExceptions = [1, 2].map(d => ({ day: d, ...gap }));
      st.availability = app.App.computeAvailabilityFromExceptions(st.availabilityExceptions);
      return st;
    });
    sts.forEach((s, i) => { app.state.coords[s.id] = { lat: 38.24 + i / 900, lon: 21.73 + i / 900 }; });
    app.setState({ students: sts });
    return { sts, cfg };
  }

  test('both stretches are kept, with the larger still named by start/end', () => {
    const app = loadApp();
    const { sts } = twoStretches(app, 1, { start: '17:00', end: '18:30' });
    const av = sts[0].availability[1];
    assert.deepStrictEqual(Array.from(av.windows.map(w => Array.from(w))),
      [[15 * 60, 17 * 60], [18 * 60 + 30, 22 * 60]]);
    // start/end keep their old meaning so anything not reading windows still
    // sees a real, legal window rather than one spanning the busy hour.
    assert.equal(av.start, '18:30');
    assert.equal(av.end, '22:00');
  });

  test('the scheduler offers slots in the earlier stretch too', () => {
    const app = loadApp();
    const { sts, cfg } = twoStretches(app, 1, { start: '17:00', end: '18:30' });
    const S = app.Scheduler;
    const slot = S.findSlotFixed(sts[0], 1, [], cfg, 60);
    assert.ok(slot, 'a slot should be found');
    assert.equal(slot.start, '15:00', 'the earliest usable moment is in the first stretch');
  });

  test('nothing is ever placed inside the stated gap', async () => {
    const app = loadApp({ seed: 3 });
    const { sts, cfg } = twoStretches(app, 8, { start: '17:00', end: '18:30' });
    const S = app.Scheduler;
    const sched = await runPipeline(app, sts, cfg, app.state.coords);

    assertClean(auditSchedule(S, sched, sts, cfg));
    for (const d of cfg.workDays) {
      for (const sl of (sched[d] || [])) {
        assert.ok(S.toMin(sl.end) <= S.toMin('17:00') || S.toMin(sl.start) >= S.toMin('18:30'),
          `${sl.studentId} sits at ${sl.start}-${sl.end}, inside the hours they said they cannot do`);
      }
    }
  });

  test('an end-of-day overrun never eats into a stated gap', () => {
    const app = loadApp();
    const { sts } = twoStretches(app, 1, { start: '17:00', end: '18:30' });
    const S = app.Scheduler;
    // The tolerance is off by default now, so neither of these may overrun.
    assert.equal(S.fitsAvailability(sts[0], 1, S.toMin('16:10'), S.toMin('17:10')), false);
    assert.equal(S.fitsAvailability(sts[0], 1, S.toMin('21:10'), S.toMin('22:10')), false);

    // Turn it on and it applies to the END OF THE DAY only. Running ten
    // minutes into an hour someone said they are busy is not a rounding error,
    // whatever the setting says.
    app.state.settings.endFlexMin = 15;
    assert.equal(S.fitsAvailability(sts[0], 1, S.toMin('16:10'), S.toMin('17:10')), false,
      'the middle-of-day gap is never negotiable');
    assert.equal(S.fitsAvailability(sts[0], 1, S.toMin('21:10'), S.toMin('22:10')), true);
  });

  test('both stretches actually get used when the day is busy', async () => {
    const app = loadApp({ seed: 3 });
    const { sts, cfg } = twoStretches(app, 8, { start: '17:00', end: '18:30' });
    const sched = await runPipeline(app, sts, cfg, app.state.coords);
    const early = cfg.workDays.flatMap(d => (sched[d] || []))
      .filter(sl => app.Scheduler.toMin(sl.start) < app.Scheduler.toMin('17:00'));
    assert.ok(early.length > 0,
      'the stretch before the gap must be used, not written off as it used to be');
  });
});

describe('a teacher working a split shift', () => {
  test('two intervals become outer hours plus a break in the gap', () => {
    const app = loadApp();
    app.setState({ settings: settings({ workDays: [1], dayHours: { 1: { start: '15:00', end: '22:00' } } }) });
    app.App.setDayIntervals(1, [{ start: '09:00', end: '13:00' }, { start: '17:00', end: '21:00' }]);

    assert.deepStrictEqual(Object.assign({}, app.state.settings.dayHours[1]),
      { start: '09:00', end: '21:00' });
    const auto = app.state.settings.blockedSlots.filter(b => b.auto === 'hours');
    assert.equal(auto.length, 1);
    assert.equal(auto[0].start, '13:00');
    assert.equal(auto[0].end, '17:00');
  });

  test('re-editing the hours does not disturb a break the user added', () => {
    const app = loadApp();
    app.setState({ settings: settings({ workDays: [1], dayHours: { 1: { start: '09:00', end: '21:00' } } }) });
    app.state.settings.blockedSlots = [{ day: 1, start: '20:00', end: '20:30', reason: 'mine' }];
    app.App.setDayIntervals(1, [{ start: '09:00', end: '13:00' }, { start: '17:00', end: '21:00' }]);
    app.App.setDayIntervals(1, [{ start: '10:00', end: '12:00' }, { start: '18:00', end: '21:00' }]);

    const mine = app.state.settings.blockedSlots.filter(b => b.reason === 'mine');
    assert.equal(mine.length, 1, 'the hand-added break must survive');
    assert.equal(app.state.settings.blockedSlots.filter(b => b.auto === 'hours').length, 1,
      'and the previous auto break must be replaced, not stacked');
  });

  test('overlapping intervals collapse into one', () => {
    const app = loadApp();
    app.setState({ settings: settings({ workDays: [1] }) });
    app.App.setDayIntervals(1, [{ start: '09:00', end: '14:00' }, { start: '13:00', end: '18:00' }]);
    assert.equal(app.state.settings.blockedSlots.filter(b => b.auto === 'hours').length, 0);
    assert.deepStrictEqual(Object.assign({}, app.state.settings.dayHours[1]),
      { start: '09:00', end: '18:00' });
  });

  test('the split reads back exactly as it was entered', () => {
    const app = loadApp();
    app.setState({ settings: settings({ workDays: [1] }) });
    const given = [{ start: '09:00', end: '13:00' }, { start: '17:00', end: '21:00' }];
    app.App.setDayIntervals(1, given);
    assert.deepStrictEqual(Array.from(app.App.dayIntervals(1)).map(x => Object.assign({}, x)), given);
  });

  test('no lesson lands in the middle of a split shift', async () => {
    const app = loadApp({ seed: 5 });
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '09:00', end: '21:00' } } });
    app.setState({ settings: cfg, coords: { home: { lat: 38.24, lon: 21.73 } }, students: [] });
    app.App.setDayIntervals(1, [{ start: '09:00', end: '13:00' }, { start: '17:00', end: '21:00' }]);

    const sts = Array.from({ length: 10 }, (_, i) =>
      student('s' + i, { days: [1], lessonsPerWeek: 1, lessonDuration: 60,
        window: { start: '09:00', end: '21:00' } }));
    sts.forEach((s, i) => { app.state.coords[s.id] = { lat: 38.24 + i / 900, lon: 21.73 + i / 900 }; });
    app.setState({ students: sts });

    const sched = await runPipeline(app, sts, cfg, app.state.coords);

    assertClean(auditSchedule(app.Scheduler, sched, sts, cfg));
    const S = app.Scheduler;
    for (const sl of (sched[1] || [])) {
      assert.ok(S.toMin(sl.end) <= S.toMin('13:00') || S.toMin(sl.start) >= S.toMin('17:00'),
        `${sl.studentId} at ${sl.start}-${sl.end} falls in the middle of the split shift`);
    }
    assert.ok((sched[1] || []).length > 0, 'and the day must still be used');
  });
});

describe('suggesting two clients who could share a session', () => {
  // The one lever that actually creates capacity. Everything else moves work
  // around a fixed amount of time; two people in one session buys an hour back.
  function pool(app, extra) {
    const cfg = settings({ workDays: [1, 2, 3] });
    const mk = (id, subject, dur, win) => {
      const st = student(id, { days: [1, 2, 3], lessonsPerWeek: 1, lessonDuration: dur, window: win });
      st.subject = subject;
      return st;
    };
    const sts = [
      mk('A', 'Μαθηματικά', 60, { start: '15:00', end: '19:00' }),
      mk('B', 'Μαθηματικά', 60, { start: '17:00', end: '22:00' }),   // overlaps A
      mk('C', 'Φυσική', 60, { start: '15:00', end: '22:00' }),        // different subject
      mk('D', 'Μαθηματικά', 90, { start: '15:00', end: '22:00' }),    // different length
      mk('E', 'Μαθηματικά', 60, { start: '15:00', end: '22:00' }),    // far away
      mk('F', 'Μαθηματικά', 60, { start: '08:00', end: '09:00' }),    // no overlap with anyone
      // K matches E on everything except where they live. Without K, nothing
      // in this pool could pair with E at all and the distance rule would go
      // untested — which is exactly what the first version of these tests did.
      mk('K', 'Μαθηματικά', 60, { start: '15:00', end: '22:00' }),
    ].concat(extra || []);
    const coords = { home: { lat: 38.240, lon: 21.730 },
      A: { lat: 38.245, lon: 21.735 }, B: { lat: 38.246, lon: 21.736 },
      C: { lat: 38.247, lon: 21.737 }, D: { lat: 38.248, lon: 21.738 },
      E: { lat: 38.900, lon: 22.500 }, F: { lat: 38.245, lon: 21.735 },
      K: { lat: 38.244, lon: 21.734 } };
    app.setState({ students: sts, settings: cfg, coords });
    return { sts, cfg, coords };
  }

  test('proposes the pair that can actually work', () => {
    const app = loadApp();
    const { sts, cfg, coords } = pool(app);
    const pairs = app.Scheduler.suggestPairs(sts, cfg, coords, []);
    assert.ok(pairs.some(p => [p.a.id, p.b.id].sort().join() === 'A,B'),
      'A and B overlap, match and live next door');
    assert.deepStrictEqual(Array.from(pairs[0].days), [1, 2, 3]);
  });

  test('never proposes a pair that would not make sense', () => {
    const app = loadApp();
    const { sts, cfg, coords } = pool(app);
    const involved = new Set(app.Scheduler.suggestPairs(sts, cfg, coords, []).flatMap(p => [p.a.id, p.b.id]));
    assert.ok(!involved.has('C'), 'different subject');
    assert.ok(!involved.has('D'), 'different lesson length');
    assert.ok(!involved.has('E'),
      'E and K match on subject, length and hours; only the 70km between them rules it out');
    assert.ok(!involved.has('F'), 'no free time in common');
  });

  test('an already-paired client is left alone', () => {
    const app = loadApp();
    const { sts, cfg, coords } = pool(app);
    sts.find(s => s.id === 'A').pairedWith = 'C';
    const involved = new Set(app.Scheduler.suggestPairs(sts, cfg, coords, []).flatMap(p => [p.a.id, p.b.id]));
    assert.ok(!involved.has('A'), 'someone already paired must not be proposed again');
  });

  test('nobody is proposed twice, so the whole list can be accepted at once', () => {
    const app = loadApp();
    const extra = ['G', 'H', 'I'].map(id => {
      const st = student(id, { days: [1, 2, 3], lessonsPerWeek: 1, lessonDuration: 60 });
      st.subject = 'Μαθηματικά';
      return st;
    });
    const { sts, cfg, coords } = pool(app, extra);
    extra.forEach((s, i) => { coords[s.id] = { lat: 38.245 + i / 5000, lon: 21.735 }; });
    const pairs = app.Scheduler.suggestPairs(sts, cfg, coords, []);
    const ids = pairs.flatMap(p => [p.a.id, p.b.id]);
    assert.equal(new Set(ids).size, ids.length, 'a client appears in at most one proposal');
  });

  test('clients who cannot be placed are proposed first', () => {
    const app = loadApp();
    const extra = ['G', 'H'].map(id => {
      const st = student(id, { days: [1, 2, 3], lessonsPerWeek: 1, lessonDuration: 60 });
      st.subject = 'Μαθηματικά';
      return st;
    });
    const { sts, cfg, coords } = pool(app, extra);
    extra.forEach((s, i) => { coords[s.id] = { lat: 38.2451 + i / 8000, lon: 21.7351 }; });
    const pairs = app.Scheduler.suggestPairs(sts, cfg, coords, ['G', 'H']);
    assert.ok(pairs.length >= 1);
    assert.equal(pairs[0].helps, 2, 'the pair that rescues two unplaced clients should lead');
  });

  test('a created pair is scheduled only where BOTH are free', async () => {
    const app = loadApp({ seed: 11 });
    const { sts, cfg, coords } = pool(app);
    // A is free 15:00-19:00, B from 17:00. Their shared time is 17:00-19:00 and
    // the session must land inside it — pairing must not widen either window.
    sts.find(s => s.id === 'A').pairedWith = 'B';
    sts.find(s => s.id === 'B').pairedWith = 'A';
    const sched = await runPipeline(app, sts, cfg, coords);

    assertClean(auditSchedule(app.Scheduler, sched, sts, cfg));
    const S = app.Scheduler;
    const shared = cfg.workDays.flatMap(d => (sched[d] || []))
      .filter(sl => sl.isGroup || sl.pairedStudentId);
    assert.ok(shared.length > 0, 'the pair should get a session');
    for (const sl of shared) {
      assert.ok(S.toMin(sl.start) >= S.toMin('17:00') && S.toMin(sl.end) <= S.toMin('19:00') + 15,
        `shared session at ${sl.start}-${sl.end} falls outside the hours both are free`);
    }
  });

  test('pairing frees up enough room to place more clients', async () => {
    const app = loadApp({ seed: 4 });
    // One short day, six clients wanting an hour each: only some fit.
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '15:00', end: '18:00' } } });
    const sts = Array.from({ length: 6 }, (_, i) => {
      const st = student('p' + i, { days: [1], lessonsPerWeek: 1, lessonDuration: 60,
        window: { start: '15:00', end: '18:00' } });
      st.subject = 'Μαθηματικά';
      return st;
    });
    const coords = { home: { lat: 38.240, lon: 21.730 } };
    sts.forEach((s, i) => { coords[s.id] = { lat: 38.2450 + i / 20000, lon: 21.7350 }; });
    app.setState({ students: sts, settings: cfg, coords });
    const before = app.Scheduler.countTotal(await runPipeline(app, sts, cfg, coords));

    const pairs = app.Scheduler.suggestPairs(sts, cfg, coords, []);
    assert.ok(pairs.length > 0, 'clients this similar and this close should pair');
    for (const p of pairs) {
      sts.find(s => s.id === p.a.id).pairedWith = p.b.id;
      sts.find(s => s.id === p.b.id).pairedWith = p.a.id;
    }
    const after = app.Scheduler.countTotal(await runPipeline(app, sts, cfg, coords));

    assert.ok(after > before,
      `pairing should fit more people into the same three hours, got ${before} -> ${after}`);
  });
});

describe('planning one date, for work that does not repeat', () => {
  // A plumber has five jobs tomorrow and nothing the week after. Until now the
  // app could not hold that at all: the whole model is a template of weekdays.
  // The design point is that this adds no second scheduler — one day's jobs
  // become one-session clients on one weekday and the existing pipeline runs.
  const MONDAY = '2026-09-28';

  function jobs(app, extra) {
    const cfg = settings({ workDays: [1, 2, 3, 4, 5],
      dayHours: Object.fromEntries([1,2,3,4,5].map(d => [d, { start: '08:00', end: '18:00' }])) });
    const list = [
      { id: 'j1', name: 'Leak', address: 'a1', durationMin: 60, date: MONDAY },
      { id: 'j2', name: 'Boiler', address: 'a2', durationMin: 45, durationMax: 120, date: MONDAY },
      { id: 'j3', name: 'Tap', address: 'a3', durationMin: 30, date: MONDAY,
        window: { start: '14:00', end: '18:00' } },
      { id: 'j4', name: 'Radiator', address: 'a4', durationMin: 90, date: MONDAY },
      { id: 'j5', name: 'Another day', address: 'a5', durationMin: 60, date: '2026-09-29' },
    ].concat(extra || []);
    const coords = { home: { lat: 38.240, lon: 21.730 } };
    list.forEach((j, i) => { coords[j.id] = { lat: 38.240 + i / 300, lon: 21.730 + i / 400 }; });
    app.setState({ jobs: list, settings: cfg, coords, students: [], schedule: {},
      travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });
    return { list, cfg, coords };
  }

  test('only the chosen date is planned', async () => {
    const app = loadApp({ seed: 2 });
    const { list, cfg, coords } = jobs(app);
    const plan = await app.Scheduler.planDay(list, cfg, coords, MONDAY);
    assert.equal(plan.stops.length, 4);
    assert.ok(!plan.stops.some(x => x.job.id === 'j5'), 'a job dated another day must not appear');
    assert.deepStrictEqual(Array.from(plan.unplanned), []);
  });

  test('a job with a range is booked for the longer estimate', async () => {
    const app = loadApp({ seed: 2 });
    const { list, cfg, coords } = jobs(app);
    const S = app.Scheduler;
    const plan = await S.planDay(list, cfg, coords, MONDAY);
    const boiler = plan.stops.find(x => x.job.id === 'j2');
    // Running over costs the next customer their slot; finishing early costs
    // nobody anything.
    assert.equal(S.toMin(boiler.end) - S.toMin(boiler.start), 120);
  });

  test('a customer time window is honoured', async () => {
    const app = loadApp({ seed: 2 });
    const { list, cfg, coords } = jobs(app);
    const S = app.Scheduler;
    const plan = await S.planDay(list, cfg, coords, MONDAY);
    const tap = plan.stops.find(x => x.job.id === 'j3');
    assert.ok(S.toMin(tap.start) >= S.toMin('14:00'), `booked at ${tap.start}, before the window opens`);
    assert.ok(S.toMin(tap.end) <= S.toMin('18:00') + 15);
  });

  test('the day obeys working hours, travel and breaks', async () => {
    const app = loadApp({ seed: 2 });
    const cfgOv = { workDays: [1], dayHours: { 1: { start: '08:00', end: '18:00' } },
      blockedSlots: [{ day: 1, start: '12:00', end: '13:00' }] };
    const { list, cfg, coords } = jobs(app);
    Object.assign(cfg, cfgOv);
    const S = app.Scheduler;
    const plan = await S.planDay(list, cfg, coords, MONDAY);
    assert.equal(plan.issues.length, 0, `the verifier found: ${Array.from(plan.issues).join(' | ')}`);
    for (const x of plan.stops) {
      assert.ok(!S.isBlocked(S.toMin(x.start), S.toMin(x.end), 1, cfg),
        `${x.job.name} at ${x.start} lands in the reserved break`);
      assert.ok(S.toMin(x.start) >= S.toMin('08:00') && S.toMin(x.end) <= S.toMin('18:00') + 15);
    }
    // And enough time to drive between them.
    for (let i = 1; i < plan.stops.length; i++) {
      const a = plan.stops[i - 1], b = plan.stops[i];
      const need = S.travelEstMin(a.job.id, a.address, b.job.id, b.address, 1) + (cfg.travelMargin ?? 2);
      assert.ok(S.toMin(b.start) >= S.toMin(a.end) + need,
        `${a.job.name} → ${b.job.name}: ${S.toMin(b.start) - S.toMin(a.end)} min for a ${need} min drive`);
    }
  });

  test('what does not fit is reported, not dropped quietly', async () => {
    const app = loadApp({ seed: 2 });
    // Six two-hour jobs will not fit in a ten-hour day once travel is counted.
    const many = Array.from({ length: 6 }, (_, i) => ({
      id: 'x' + i, name: 'Job ' + i, address: 'ax' + i, durationMin: 120, date: MONDAY }));
    const { cfg, coords } = jobs(app, many);
    const plan = await app.Scheduler.planDay(app.state.jobs, cfg, coords, MONDAY);
    assert.ok(plan.unplanned.length > 0, 'an overbooked day must say what is left over');
    const ids = new Set(plan.stops.map(x => x.job.id));
    assert.ok(plan.unplanned.every(j => !ids.has(j.id)), 'nothing can be both planned and left over');
  });

  test('a job marked done is not planned again', async () => {
    const app = loadApp({ seed: 2 });
    const { list, cfg, coords } = jobs(app);
    list[0].done = true;
    const plan = await app.Scheduler.planDay(list, cfg, coords, MONDAY);
    assert.ok(!plan.stops.some(x => x.job.id === 'j1'));
  });

  test('Sunday is a day of its own (7), and a Sunday callout is still plannable', async () => {
    const app = loadApp({ seed: 2 });
    const { cfg, coords } = jobs(app);
    const sunday = [{ id: 's1', name: 'Emergency', address: 'as', durationMin: 60, date: '2026-09-27' }];
    coords.s1 = { lat: 38.245, lon: 21.735 };
    assert.equal(app.Scheduler.weekdayOf('2026-09-27'), 7, 'Sunday is not Saturday');
    assert.equal(app.Scheduler.weekdayOf('2026-09-26'), 6);
    // not a working day: it borrows the hours of the days that are
    cfg.workDays = [6]; cfg.dayHours = { 6: { start: '09:00', end: '15:00' } };
    let plan = await app.Scheduler.planDay(sunday, cfg, coords, '2026-09-27');
    assert.equal(plan.stops.length, 1, 'a Sunday callout must still be plannable');
    // a working day: its own hours
    cfg.workDays = [6, 7]; cfg.dayHours = { 6: { start: '09:00', end: '15:00' }, 7: { start: '10:00', end: '12:00' } };
    plan = await app.Scheduler.planDay(sunday, cfg, coords, '2026-09-27');
    assert.equal(plan.stops.length, 1);
    assert.ok(app.Scheduler.toMin(plan.stops[0].start) >= 600, 'Sunday hours are Sunday\'s');
  });

  test('a week can include Sunday when the person chooses it', async () => {
    const app = loadApp({ seed: 2 });
    const S = app.Scheduler;
    const sts = [student('u', { days: [7], window: { start: '10:00', end: '13:00' } })];
    const cfg = settings({ workDays: [1, 7], dayHours: { 1: { start: '15:00', end: '22:00' }, 7: { start: '10:00', end: '13:00' } } });
    app.setState({ students: sts, settings: cfg, coords: cityCoords(sts), schedule: {}, travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });
    const out = await S.optimizeWeek({ students: sts, settings: cfg, coords: cityCoords(sts), attempts: 1, warm: null, timeScale: 0.05 });
    assert.equal((out.schedule[7] || []).length, 1);
    assert.equal(app.DAYS_FULL[7], 'Κυριακή');
  });

  test('planning a day leaves the weekly schedule untouched', async () => {
    const app = loadApp({ seed: 2 });
    const { list, cfg, coords } = jobs(app);
    // The weekly roster and its schedule are a separate world and must survive
    // intact — mixing the two lists would make every existing rule ambiguous.
    const weekly = [student('w1', { lessonsPerWeek: 1 })];
    const weeklySchedule = { 1: [{ studentId: 'w1', studentName: 'w1', address: 'addr-w1',
      start: '15:00', end: '16:00', duration: 60 }] };
    app.setState({ students: weekly, schedule: weeklySchedule });
    const before = JSON.stringify(app.state.schedule);

    await app.Scheduler.planDay(list, cfg, coords, MONDAY);

    assert.equal(JSON.stringify(app.state.schedule), before, 'the weekly schedule must not move');
    assert.equal(app.state.students.length, 1, 'and the roster must not gain the jobs');
  });

  test('an empty day is an empty plan, not an error', async () => {
    const app = loadApp({ seed: 2 });
    const { cfg, coords } = jobs(app);
    const plan = await app.Scheduler.planDay([], cfg, coords, MONDAY);
    assert.deepStrictEqual(Array.from(plan.stops), []);
    assert.equal(plan.km, 0);
  });

  test('a nonsense date is refused rather than guessed at', async () => {
    const app = loadApp({ seed: 2 });
    const { list, cfg, coords } = jobs(app);
    assert.equal(await app.Scheduler.planDay(list, cfg, coords, 'not-a-date'), null);
  });
});

// ---------------------------------------------------------------------------
// The limits the user typed are the limits they get
// ---------------------------------------------------------------------------

describe('the working day the user set is not overridden by the app', () => {
  // Both of these shipped. The user's report was "it leaves huge gaps and
  // breaks the time limits I set, all by itself" — two separate defects, both
  // of them the app quietly substituting its own numbers for theirs.

  test('a lesson may not run past the end of the working day', async () => {
    const app = loadApp({ seed: 3 });
    const S = app.Scheduler;
    // The day ends at 21:00 and everything before 20:00 is blocked, so the
    // only room left is exactly one hour. The lesson needs seventy minutes.
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '17:00', end: '21:00' } },
      blockedSlots: [{ day: 1, start: '17:00', end: '20:00', reason: 'x' }] });
    const sts = [student('a', { days: [1], window: { start: '17:00', end: '23:00' },
      lessonDuration: 70 })];
    const coords = cityCoords(sts);
    app.setState({ coords, students: sts, settings: cfg,
      travelMatrix: null, travelMatrixPeak: null, travelMatrixOffPeak: null });

    const r = await S.runMultiAttempt(sts, cfg, coords, 3, false);
    const placed = r.schedule[1] || [];
    // It used to be placed 20:00–21:10: a hard-coded 15-minute tolerance let
    // the scheduler overshoot the one number the user had set by hand.
    assert.ok(placed.every(sl => S.toMin(sl.end) <= S.toMin('21:00')),
      `nothing may end after 21:00, got ${placed.map(s => s.start + '-' + s.end).join(', ')}`);
    assert.deepStrictEqual(Array.from(auditSchedule(S, r.schedule, sts, cfg)), []);
  });

  test('the tolerance comes back only when the user asks for it', async () => {
    const app = loadApp({ seed: 3 });
    const S = app.Scheduler;
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '17:00', end: '21:00' } },
      blockedSlots: [{ day: 1, start: '17:00', end: '20:00', reason: 'x' }],
      endFlexMin: 15 });
    const sts = [student('a', { days: [1], window: { start: '17:00', end: '23:00' },
      lessonDuration: 70 })];
    const coords = cityCoords(sts);
    app.setState({ coords, students: sts, settings: cfg,
      travelMatrix: null, travelMatrixPeak: null, travelMatrixOffPeak: null });

    const r = await S.runMultiAttempt(sts, cfg, coords, 3, false);
    assert.equal((r.schedule[1] || []).length, 1, 'with 15 minutes of slack it fits');
    assert.equal(r.schedule[1][0].end, '21:10');
  });

  test('the default for an existing user is strict, not the old 15 minutes', () => {
    const app = loadApp();
    app.setState({ settings: settings() });           // no endFlexMin at all
    assert.equal(app.Scheduler.endFlex(), 0);
  });
});

describe('planning a day the user has not configured', () => {
  const SATURDAY = '2026-10-03';

  function workdayHours(app) {
    const cfg = settings({ workDays: [1, 2, 3, 4, 5] });
    cfg.dayHours = Object.fromEntries([1, 2, 3, 4, 5]
      .map(d => [d, { start: '09:00', end: '14:00' }]));
    const list = [
      { id: 'j1', name: 'A', address: 'a1', durationMin: 60, date: SATURDAY },
      { id: 'j2', name: 'B', address: 'a2', durationMin: 60, date: SATURDAY },
    ];
    const coords = { home: { lat: 38.240, lon: 21.730 } };
    list.forEach((j, i) => { coords[j.id] = { lat: 38.24 + i / 300, lon: 21.73 + i / 400 }; });
    app.setState({ settings: cfg, coords, students: [], jobs: list, schedule: {},
      travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });
    return { list, cfg, coords };
  }

  test('borrows the hours the user actually works instead of inventing a day', async () => {
    const app = loadApp({ seed: 2 });
    const { list, cfg, coords } = workdayHours(app);
    const plan = await app.Scheduler.planDay(list, cfg, coords, SATURDAY, { budgetMs: 200 });
    // The old fallback was a hard-coded 08:00–20:00, so a user whose days run
    // 09:00–14:00 was handed a job starting at 08:00.
    assert.ok(plan.stops.length > 0, 'the day should still be plannable');
    for (const s of plan.stops) {
      assert.ok(app.Scheduler.toMin(s.start) >= app.Scheduler.toMin('09:00'),
        `${s.job.name} starts at ${s.start}, before any hour the user works`);
      assert.ok(app.Scheduler.toMin(s.end) <= app.Scheduler.toMin('14:00'),
        `${s.job.name} ends at ${s.end}, after any hour the user works`);
    }
  });

  test('and says that it borrowed them', async () => {
    const app = loadApp({ seed: 2 });
    const { list, cfg, coords } = workdayHours(app);
    const plan = await app.Scheduler.planDay(list, cfg, coords, SATURDAY, { budgetMs: 200 });
    assert.equal(plan.hours.assumed, true, 'a borrowed working day must be flagged, not silent');
    assert.equal(plan.hours.start, '09:00');
    assert.equal(plan.hours.end, '14:00');
  });

  test('a configured day is used exactly, and not flagged', async () => {
    const app = loadApp({ seed: 2 });
    const { list, cfg, coords } = workdayHours(app);
    const MONDAY_ = '2026-09-28';
    const l = list.map(j => ({ ...j, date: MONDAY_ }));
    const plan = await app.Scheduler.planDay(l, cfg, coords, MONDAY_, { budgetMs: 200 });
    assert.equal(plan.hours.assumed, false);
    assert.equal(plan.hours.start, '09:00');
  });
});

describe('the day plan explains its holes', () => {
  const FRIDAY = '2026-10-02';

  test('waiting forced by a customer window is named as such', async () => {
    const app = loadApp({ seed: 3 });
    const cfg = settings({ workDays: [1, 2, 3, 4, 5] });
    cfg.dayHours = { 5: { start: '08:00', end: '18:00' } };
    cfg.blockedSlots = [];
    const list = [
      { id: 'k1', name: 'Morning', address: 'a', durationMin: 60, date: FRIDAY,
        window: { start: '08:00', end: '10:00' } },
      { id: 'k2', name: 'Afternoon', address: 'b', durationMin: 60, date: FRIDAY,
        window: { start: '16:00', end: '18:00' } },
    ];
    const coords = { home: { lat: 38.24, lon: 21.73 } };
    list.forEach((j, i) => { coords[j.id] = { lat: 38.24 + i / 200, lon: 21.73 + i / 200 }; });
    app.setState({ settings: cfg, coords, students: [], schedule: {},
      travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });

    const plan = await app.Scheduler.planDay(list, cfg, coords, FRIDAY, { budgetMs: 300 });
    assert.equal(plan.stops.length, 2);
    // Six hours of nothing in the middle of the day looks like a broken app
    // until it says whose decision it was.
    assert.equal(plan.waits.length, 1, 'the hole must be reported');
    assert.equal(plan.waits[0].reason, 'window');
    assert.ok(plan.waits[0].minutes > 240, `got ${plan.waits[0].minutes} minutes`);
  });

  test('travel and the safety margin are not counted as waiting', async () => {
    const app = loadApp({ seed: 3 });
    const cfg = settings({ workDays: [5] });
    cfg.dayHours = { 5: { start: '08:00', end: '18:00' } };
    cfg.blockedSlots = [];
    const list = [];
    for (let i = 0; i < 4; i++)
      list.push({ id: 'n' + i, name: 'J' + i, address: 'a' + i, durationMin: 60, date: FRIDAY });
    const coords = { home: { lat: 38.24, lon: 21.73 } };
    list.forEach((j, i) => { coords[j.id] = { lat: 38.24 + i * 0.004, lon: 21.73 + i * 0.004 }; });
    app.setState({ settings: cfg, coords, students: [], schedule: {},
      travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });

    const plan = await app.Scheduler.planDay(list, cfg, coords, FRIDAY, { budgetMs: 300 });
    assert.equal(plan.stops.length, 4);
    assert.deepStrictEqual(Array.from(plan.waits), [],
      'a back-to-back day has no waiting to report');
  });
});

// ---------------------------------------------------------------------------
// Closing a hole with work from another day
// ---------------------------------------------------------------------------

// A move that fills one gap and leaves a BIGGER one behind. 'mover' fits
// Monday's hole, but on Tuesday he sits between p (free only until 16:00) and q
// (cannot start before 17:10): take him out and Tuesday has a hole neither can
// close. Legal, and still a bad trade, so it is refused on price.
function badTradeWeek(app) {
  const cfg = settings({ workDays: [1, 2],
    dayHours: { 1: { start: '15:00', end: '21:00' }, 2: { start: '15:00', end: '21:00' } } });
  const sts = [
    student('early', { days: [1], window: { start: '15:00', end: '16:00' } }),
    student('late',  { days: [1], window: { start: '17:30', end: '21:00' } }),
    student('mover', { days: [1, 2], window: { start: '15:00', end: '21:00' } }),
    student('p', { days: [2], window: { start: '15:00', end: '16:00' } }),
    student('q', { days: [2], window: { start: '17:10', end: '22:00' } }),
  ];
  const coords = { home: { lat: 38.240, lon: 21.730 }, early: { lat: 38.2405, lon: 21.7305 },
    late: { lat: 38.241, lon: 21.731 }, mover: { lat: 38.265, lon: 21.755 },
    p: { lat: 38.2655, lon: 21.7555 }, q: { lat: 38.266, lon: 21.756 } };
  app.setState({ coords, students: sts, settings: cfg,
    travelMatrix: null, travelMatrixPeak: null, travelMatrixOffPeak: null });
  const sched = {
    1: [slot('early', '15:00', '16:00', { address: 'addr-early' }),
        slot('late', '17:30', '18:30', { address: 'addr-late' })],
    2: [slot('p', '15:00', '16:00', { address: 'addr-p' }),
        slot('mover', '16:05', '17:05', { address: 'addr-mover' }),
        slot('q', '17:10', '18:10', { address: 'addr-q' })],
  };
  return { cfg, sts, sched };
}

describe('a long gap survives only if nobody can go in it', () => {
  // Everything else closes gaps within a single day: compactDays pulls lessons
  // earlier, tidyDays reorders them, and lnsRepair only places students who are
  // still short of lessons. Nothing moved an already-placed lesson across days,
  // so a hole on Monday that could only be filled from Tuesday stayed open.

  function world(over = {}) {
    const app = loadApp();
    const cfg = settings(Object.assign({
      workDays: [1, 2],
      dayHours: { 1: { start: '15:00', end: '21:00' }, 2: { start: '15:00', end: '21:00' } },
    }, over.cfg || {}));
    const sts = over.students || [
      student('early', { days: [1], window: { start: '15:00', end: '16:00' } }),
      student('late',  { days: [1], window: { start: '19:00', end: '21:00' } }),
      student('free',  { days: [1, 2], window: { start: '15:00', end: '21:00' } }),
    ];
    const coords = { home: { lat: 38.240, lon: 21.730 } };
    sts.forEach((s, i) => { coords[s.id] = { lat: 38.2405 + i / 2000, lon: 21.7305 + i / 2000 }; });
    app.setState({ coords, students: sts, settings: cfg,
      travelMatrix: null, travelMatrixPeak: null, travelMatrixOffPeak: null });
    return { app, cfg, sts };
  }

  // Monday: 15:00–16:00, then nothing until 19:00. Tuesday holds one lesson
  // whose student is free on Monday all afternoon.
  const holed = () => ({
    1: [slot('early', '15:00', '16:00', { address: 'addr-early' }),
        slot('late',  '19:00', '20:00', { address: 'addr-late' })],
    2: [slot('free',  '15:00', '16:00', { address: 'addr-free' })],
  });

  test('fills the hole from another day', () => {
    const { app, cfg, sts } = world();
    const sched = holed();
    const r = app.Scheduler.fillGaps(sched, sts, cfg);

    assert.equal(r.moved.length, 1, 'the movable lesson should have moved');
    assert.equal(r.moved[0].from, 2);
    assert.equal(r.moved[0].to, 1);
    const monday = sched[1].map(s => s.studentId);
    assert.ok(monday.includes('free'), `Monday is ${JSON.stringify(monday)}`);
    assert.deepStrictEqual(Array.from(sched[2]), [], 'and left Tuesday');
  });

  test('without dropping anyone or breaking a rule', () => {
    const { app, cfg, sts } = world();
    const sched = holed();
    const placedBefore = app.Scheduler.countTotal(sched);
    app.Scheduler.fillGaps(sched, sts, cfg);
    assert.equal(app.Scheduler.countTotal(sched), placedBefore,
      'a placement lost to tidy up a gap is a bad trade at any price');
    assert.deepStrictEqual(Array.from(auditSchedule(app.Scheduler, sched, sts, cfg)), []);
  });

  test('refuses when the student does not work that day', () => {
    const { app, cfg, sts } = world({
      students: [
        student('early', { days: [1], window: { start: '15:00', end: '16:00' } }),
        student('late',  { days: [1], window: { start: '19:00', end: '21:00' } }),
        student('free',  { days: [2], window: { start: '15:00', end: '21:00' } }),
      ],
    });
    const sched = holed();
    assert.equal(app.Scheduler.fillGaps(sched, sts, cfg).moved.length, 0);
    assert.equal(sched[2].length, 1, 'their Tuesday lesson stays put');
  });

  test('refuses when it would give someone two lessons in one day', () => {
    const { app, cfg, sts } = world();
    const sched = holed();
    // 'free' is already on Monday, so bringing their Tuesday lesson over too
    // is not closing a gap, it is a double booking.
    sched[1].push(slot('free', '20:30', '21:00', { address: 'addr-free', duration: 30 }));
    sched[1].sort((a, b) => app.Scheduler.toMin(a.start) - app.Scheduler.toMin(b.start));
    assert.equal(app.Scheduler.fillGaps(sched, sts, cfg).moved.length, 0);
  });

  test('leaves a short gap alone', () => {
    const { app, cfg, sts } = world();
    const S = app.Scheduler;
    // A hole a 30-minute lesson genuinely fits into, but not a long one. The
    // test proves the threshold is the reason it is refused, rather than the
    // arithmetic quietly making the move impossible anyway: with the threshold
    // lowered, the very same move goes through.
    const build = () => ({
      1: [slot('early', '15:00', '16:00', { address: 'addr-early' }),
          slot('late',  '16:40', '17:40', { address: 'addr-late' })],
      2: [slot('free',  '15:00', '15:30', { address: 'addr-free', duration: 30 })],
    });
    const sched = build();
    const before = JSON.stringify(sched);
    assert.equal(S.fillGaps(sched, sts, cfg).moved.length, 0, 'too short to be worth it');
    assert.equal(JSON.stringify(sched), before);

    const keep = S.GAP_FILL_MIN;
    try {
      S.GAP_FILL_MIN = 5;
      const loose = build();
      assert.equal(S.fillGaps(loose, sts, cfg).moved.length, 1,
        'the move itself is legal — only the threshold was stopping it');
    } finally { S.GAP_FILL_MIN = keep; }
  });

  test('never moves a lesson two people share', () => {
    const { app, cfg } = world();
    const sts = [
      student('early', { days: [1], window: { start: '15:00', end: '16:00' } }),
      student('late',  { days: [1], window: { start: '19:00', end: '21:00' } }),
      student('p1', { days: [1, 2], window: { start: '15:00', end: '21:00' }, pairedWith: 'p2' }),
      student('p2', { days: [1, 2], window: { start: '15:00', end: '21:00' }, pairedWith: 'p1' }),
    ];
    const coords = { home: { lat: 38.240, lon: 21.730 } };
    sts.forEach((s, i) => { coords[s.id] = { lat: 38.2405 + i / 2000, lon: 21.7305 + i / 2000 }; });
    app.setState({ coords, students: sts, settings: cfg });
    const sched = {
      1: [slot('early', '15:00', '16:00', { address: 'addr-early' }),
          slot('late',  '19:00', '20:00', { address: 'addr-late' })],
      2: [slot('p1', '15:00', '16:00', { address: 'addr-p1',
            pairedStudentId: 'p2', isGroup: true, groupMemberIds: ['p1', 'p2'] })],
    };
    assert.equal(app.Scheduler.fillGaps(sched, sts, cfg).moved.length, 0,
      'a shared session cannot be moved by considering one occupant');
  });

  test('refuses a move whose saving in waiting does not pay for its driving', () => {
    const app = loadApp();
    const { cfg, sts, sched } = badTradeWeek(app);
    const S = app.Scheduler;
    // Priced at 15 km an hour of waiting, this trade (90' closed, 70' opened,
    // ~7 km more) loses. At today's 30 km it wins: see the next test.
    S.IDLE_KM_PER_MIN = 0.25;
    // The premise: it IS legal, so the refusal is about price and not rules.
    const legal = Array.from(S.gapCandidates(sched, sts, cfg, 1, S.toMin('16:00'), S.toMin('17:30')));
    assert.ok(legal.some(c => c.studentId === 'mover'), 'the fixture must make the move legal');
    const before = JSON.stringify(sched);
    assert.equal(S.fillGaps(sched, sts, cfg).moved.length, 0,
      'a tidier Monday is not worth a Tuesday with a hole nobody can close');
    assert.equal(JSON.stringify(sched), before);
  });
  test('at 30 km an hour of waiting, a trade that lowers the week\'s waiting is taken', () => {
    // The owner's priority: closed idle time is worth a few more kilometres.
    const app = loadApp();
    const { cfg, sts, sched } = badTradeWeek(app);
    const S = app.Scheduler;
    assert.equal(S.IDLE_KM_PER_MIN, 0.5);
    const idle = (sch) => cfg.workDays.reduce((a, d) => a + S.dayIdle(sch[d], d, cfg), 0);
    const before = idle(sched);
    const r = S.fillGaps(sched, sts, cfg);
    assert.equal(r.moved.length, 1);
    assert.ok(idle(sched) < before, `waiting ${idle(sched)} must be below ${before}`);
  });


  test('a detour of several kilometres is now worth it to close a long gap', () => {
    // 'mover' can fill Monday's hole (18:20 is when 'late' starts) but lives a
    // few kilometres out, so it costs real driving. At five km an hour of
    // waiting the driving outweighed the gap and the move was refused; at
    // fifteen it is taken. The same candidate, legal both times — only the
    // price of waiting differs.
    const build = () => {
      const app = loadApp();
      const cfg = settings({ workDays: [1, 2],
        dayHours: { 1: { start: '15:00', end: '21:00' }, 2: { start: '15:00', end: '21:00' } } });
      const sts = [
        student('early', { days: [1], window: { start: '15:00', end: '16:00' } }),
        student('late',  { days: [1], window: { start: '18:20', end: '21:00' } }),
        student('mover', { days: [1, 2], window: { start: '15:00', end: '21:00' } }),
        student('p', { days: [2], window: { start: '15:00', end: '21:00' } }),
      ];
      const d = 0.025;
      const coords = { home: { lat: 38.24, lon: 21.73 }, early: { lat: 38.2405, lon: 21.7305 },
        late: { lat: 38.241, lon: 21.731 }, mover: { lat: 38.24 + d, lon: 21.73 + d },
        p: { lat: 38.24 + d + 0.0005, lon: 21.73 + d + 0.0005 } };
      app.setState({ coords, students: sts, settings: cfg,
        travelMatrix: null, travelMatrixPeak: null, travelMatrixOffPeak: null });
      const sched = { 1: [slot('early', '15:00', '16:00', { address: 'addr-early' }),
                          slot('late', '18:20', '19:20', { address: 'addr-late' })],
                      2: [slot('mover', '15:00', '16:00', { address: 'addr-mover' }),
                          slot('p', '16:05', '17:05', { address: 'addr-p' })] };
      return { S: app.Scheduler, cfg, sts, sched };
    };

    const old = build();
    old.S.IDLE_KM_PER_MIN = 0.083;                     // the previous price
    assert.ok(Array.from(old.S.gapCandidates(old.sched, old.sts, old.cfg, 1,
      old.S.toMin('16:00'), old.S.toMin('18:20'))).some(c => c.studentId === 'mover'),
      'the move must be legal, so the difference is price alone');
    assert.equal(old.S.fillGaps(old.sched, old.sts, old.cfg).moved.length, 0,
      'at five km an hour the detour outweighed the gap');

    const now = build();                                // the default
    assert.equal(now.S.fillGaps(now.sched, now.sts, now.cfg).moved.length, 1,
      'at the current price the same move is worth it');
  });

  test('a schedule with no long gaps comes back untouched', async () => {
    const app = loadApp({ seed: 5 });
    const cfg = settings({ workDays: [1, 2, 3] });
    const sts = Array.from({ length: 9 }, (_, i) =>
      student('s' + i, { days: [1, 2, 3], window: { start: '15:00', end: '22:00' },
        lessonsPerWeek: 1 }));
    const coords = cityCoords(sts);
    const sched = await runPipeline(app, sts, cfg, coords);
    const before = JSON.stringify(sched);
    const r = app.Scheduler.fillGaps(sched, sts, cfg);
    assert.equal(r.moved.length, 0);
    assert.equal(JSON.stringify(sched), before, 'a tight week must not be disturbed');
  });
});

// ---------------------------------------------------------------------------
// Things that silently switched the optimizer off
// ---------------------------------------------------------------------------

describe('the optimizer is not disabled by the working hours', () => {
  // Found by auditing rather than by a bug report, and it was the expensive
  // one: alnsOptimize laid every candidate day out starting at the exact
  // opening of the working day, so if the first student in that arrangement
  // was not free yet, the whole arrangement was declared infeasible. A tutor
  // whose hours begin at 15:00 while the students are at school until 17:00
  // therefore got NO optimization at all — the search rejected everything it
  // generated.

  function town(app, openAt) {
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: openAt, end: '22:00' } } });
    const sts = [
      student('a', { days: [1], window: { start: '17:00', end: '22:00' } }),
      student('b', { days: [1], window: { start: '17:00', end: '22:00' } }),
      student('c', { days: [1], window: { start: '17:00', end: '22:00' } }),
    ];
    // a and c are neighbours out of town; b is next door to home. Visiting
    // a, b, c in that order crosses the city twice for nothing.
    const coords = { home: { lat: 38.240, lon: 21.730 },
      a: { lat: 38.300, lon: 21.790 }, c: { lat: 38.302, lon: 21.792 },
      b: { lat: 38.241, lon: 21.731 } };
    app.setState({ coords, students: sts, settings: cfg,
      travelMatrix: null, travelMatrixPeak: null, travelMatrixOffPeak: null });
    return { cfg, sts, coords };
  }
  const badOrder = () => ({ 1: [
    slot('a', '17:00', '18:00', { address: 'addr-a' }),
    slot('b', '18:20', '19:20', { address: 'addr-b' }),
    slot('c', '19:40', '20:40', { address: 'addr-c' }),
  ]});

  async function optimisedKm(openAt) {
    const app = loadApp({ seed: 7 });
    const { cfg, sts, coords } = town(app, openAt);
    const S = app.Scheduler;
    const sched = badOrder();
    const km = () => S.dayKm(sched[1].slice()
      .sort((x, y) => S.toMin(x.start) - S.toMin(y.start)), 1, cfg);
    const before = km();
    await S.alnsOptimize(sched, sts, cfg, coords, 3000);
    assert.deepStrictEqual(Array.from(auditSchedule(S, sched, sts, cfg)), []);
    return { before, after: km() };
  }

  test('a day that opens before anyone is free still gets optimized', async () => {
    const open15 = await optimisedKm('15:00');
    assert.ok(open15.after < open15.before * 0.75,
      `the crossing should be removed: ${open15.before.toFixed(1)} -> ${open15.after.toFixed(1)} km`);
  });

  test('and reaches the same answer as a day that opens when they are', async () => {
    // The user's opening time is not information about the route. Two tutors
    // with identical students must get identical routes.
    const [wide, tight] = [await optimisedKm('15:00'), await optimisedKm('17:00')];
    assert.equal(wide.after.toFixed(1), tight.after.toFixed(1),
      `opening earlier must not cost quality: ${wide.after.toFixed(1)} vs ${tight.after.toFixed(1)}`);
  });
});

describe('the optimizer uses the same travel times as everything else', () => {
  // travelEstMin has always been time-aware; the optimizer simply never told
  // it what time it was, so every journey it costed came back at rush-hour
  // length. Testing the helper alone passes on the broken build — this project
  // has shipped three bugs that lived in the CALL, not the function — so this
  // goes through alnsOptimize and watches what it does with a morning.
  const MIN = 60;
  function morning(app) {
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '09:00', end: '13:00' } } });
    const sts = ['a', 'b', 'c'].map(id =>
      student(id, { days: [1], window: { start: '09:00', end: '13:00' }, lessonDuration: 60 }));
    // Distances: a and c are neighbours, b sits next to home. Order a,b,c
    // crosses town twice. Peak claims every leg takes an hour, off-peak five
    // minutes — so under peak timings three lessons cannot fit the morning at
    // all, and the optimizer rejects every arrangement it generates.
    const ids = ['home', 'a', 'b', 'c'];
    const pos = { home: 0, a: 10, b: 0.5, c: 10.2 };
    const dist = ids.map(i => ids.map(j => Math.abs(pos[i] - pos[j]) * 1000));
    const mk = (secs) => ({ coordIds: ids,
      durations: ids.map((i, x) => ids.map((j, y) => (x === y ? 0 : secs))),
      distances: dist });
    app.setState({ students: sts, settings: cfg,
      coords: { home: { lat: 38.24, lon: 21.73 }, a: { lat: 38.33, lon: 21.73 },
                b: { lat: 38.245, lon: 21.73 }, c: { lat: 38.332, lon: 21.73 } },
      travelMatrixPeak: mk(60 * MIN), travelMatrixOffPeak: mk(5 * MIN), travelMatrix: null });
    return { cfg, sts };
  }

  test('a morning is optimized using its own travel times, not rush hour', async () => {
    const app = loadApp({ seed: 4 });
    const { cfg, sts } = morning(app);
    const S = app.Scheduler;
    const sched = { 1: [
      slot('a', '09:00', '10:00', { address: 'addr-a' }),
      slot('b', '10:05', '11:05', { address: 'addr-b' }),
      slot('c', '11:10', '12:10', { address: 'addr-c' }),
    ]};
    const km = () => S.dayKm(sched[1].slice()
      .sort((x, y) => S.toMin(x.start) - S.toMin(y.start)), 1, cfg);
    const before = km();
    await S.alnsOptimize(sched, sts, cfg, {}, 3000);
    assert.ok(km() < before * 0.8,
      `the double crossing should go: ${before.toFixed(1)} -> ${km().toFixed(1)} km`);
  });

  test('and the helper itself still answers by time of day', () => {
    const app = loadApp();
    const { cfg } = morning(app);
    const S = app.Scheduler;
    assert.equal(S.travelEstMin('a', 'addr-a', 'b', 'addr-b', 1, S.toMin('10:00')), 5);
    assert.equal(S.travelEstMin('a', 'addr-a', 'b', 'addr-b', 1, S.toMin('17:00')), 60);
    assert.equal(S.travelEstMin('a', 'addr-a', 'b', 'addr-b', 1), 60, 'no time given: assume the worst');
  });
});

// ---------------------------------------------------------------------------
// Caching the things the search asks for two million times
// ---------------------------------------------------------------------------

describe('travel and time caches answer exactly what the slow path would', () => {
  // A cache that is merely fast is worthless; these check it is also the same.
  // Measured first: a 24-client search made 2,000,000 travelEstMin calls
  // against a few hundred distinct journeys, and haversineKm alone was 40% of
  // the scheduler's CPU.

  function world(withMatrix) {
    const app = loadApp();
    const sts = Array.from({ length: 8 }, (_, i) => student('s' + i));
    const cfg = settings({ workDays: [1, 2, 3, 4, 5, 6] });
    const coords = cityCoords(sts);
    const ids = ['home', ...sts.map(s => s.id)];
    // ASYMMETRIC on purpose: real road matrices are (one-way streets), and a
    // symmetric fixture cannot tell a cache that ignores direction from one
    // that respects it.
    const mk = (mult) => ({ coordIds: ids,
      durations: ids.map((_, a) => ids.map((__, b) => (a === b ? 0 : (a * 3 + b) * 60 * mult))),
      distances: ids.map((_, a) => ids.map((__, b) => (a === b ? 0 : (a * 3 + b) * 100 * mult))) });
    app.setState({ students: sts, settings: cfg, coords,
      travelMatrixPeak: withMatrix ? mk(2) : null,
      travelMatrixOffPeak: withMatrix ? mk(1) : null, travelMatrix: null });
    return { app, sts, cfg, coords, ids };
  }

  for (const withMatrix of [false, true]) {
    test(`same answers ${withMatrix ? 'with' : 'without'} a travel matrix`, () => {
      const { app, sts, ids } = world(withMatrix);
      const S = app.Scheduler;
      // Every combination that changes which matrix is consulted: day (Saturday
      // is special), and either side of rush hour, plus no time at all.
      const times = [null, S.toMin('09:00'), S.toMin('15:59'), S.toMin('16:00'),
                     S.toMin('19:59'), S.toMin('20:00'), S.toMin('23:00')];
      const names = [...ids, 'never-seen-before'];
      const cases = [];
      for (const a of names) for (const b of names)
        for (const d of [1, 5, 6]) for (const t of times)
          cases.push([a, 'addr-' + a, b, 'addr-' + b, d, t]);

      const slow = cases.map(c => [S._travelEstMinUncached(...c), S._travelEstKmUncached(...c)]);
      S.beginTravelCache();
      try {
        // Twice over, so a second hit is checked as well as the first fill.
        for (let pass = 0; pass < 2; pass++) {
          cases.forEach((c, i) => {
            assert.equal(S.travelEstMin(...c), slow[i][0],
              `minutes differ for ${JSON.stringify(c)} on pass ${pass}`);
            assert.equal(S.travelEstKm(...c), slow[i][1],
              `km differ for ${JSON.stringify(c)} on pass ${pass}`);
          });
        }
      } finally { S.endTravelCache(); }
      assert.ok(cases.length > 500, `worth checking: ${cases.length} combinations`);
    });
  }

  test('the cache does not outlive the run that opened it', () => {
    const { app } = world(false);
    const S = app.Scheduler;
    S.beginTravelCache();
    S.travelEstMin('s1', 'addr-s1', 's2', 'addr-s2', 1, 600);
    S.endTravelCache();
    assert.equal(S._travel, null,
      'a cache that survives the run would answer with distances to where someone used to live');
  });

  test('moving a client during a run is not served from a stale entry', () => {
    // The guarantee is structural — the cache is opened and closed around one
    // run, and coordinates cannot change inside one. This pins that down: with
    // no cache open, a coordinate change is visible immediately.
    const { app } = world(false);
    const S = app.Scheduler;
    const near = S.travelEstKm('home', 'h', 's1', 'addr-s1', 1);
    app.state.coords.s1 = { lat: 39.5, lon: 22.5 };
    const far = S.travelEstKm('home', 'h', 's1', 'addr-s1', 1);
    assert.ok(far > near * 5, `${near.toFixed(1)} -> ${far.toFixed(1)} km must be seen`);
  });

  test('a rebuilt matrix cannot be served the old index', () => {
    const { app, ids } = world(true);
    const S = app.Scheduler;
    const first = S.travelEstMin('s1', 'a', 's2', 'b', 1, S.toMin('17:00'));
    // A fresh matrix with the ids in a DIFFERENT ORDER, and values that depend
    // on position — so an index built for the old matrix reads the wrong cell
    // and returns the wrong number rather than coincidentally the right one.
    const rev = ids.slice().reverse();
    app.state.travelMatrixPeak = { coordIds: rev,
      durations: rev.map((_, a) => rev.map((__, b) => (a === b ? 0 : (a * 3 + b) * 60))),
      distances: rev.map((_, a) => rev.map((__, b) => (a === b ? 0 : (a * 3 + b) * 100))) };
    const ia = rev.indexOf('s1'), ib = rev.indexOf('s2');
    const want = (ia * 3 + ib);
    assert.equal(S.travelEstMin('s1', 'a', 's2', 'b', 1, S.toMin('17:00')), want,
      'the new matrix must be read with its own index');
    assert.notEqual(first, want, 'the fixture should have made these distinguishable');
  });

  test('parsing a time is memoized without changing what it returns', () => {
    const app = loadApp();
    const S = app.Scheduler;
    for (const [txt, want] of [['00:00', 0], ['09:05', 545], ['17:30', 1050], ['23:59', 1439]]) {
      assert.equal(S.toMin(txt), want);
      assert.equal(S.toMin(txt), want, 'and again, from the memo');
    }
    // Malformed input must go on behaving exactly as it did, not be remembered
    // as a real answer.
    assert.ok(Number.isNaN(S.toMin('nonsense')));
    assert.ok(Number.isNaN(S.toMin('nonsense')));
  });
});

// ---------------------------------------------------------------------------
// Saying why a gap is there
// ---------------------------------------------------------------------------

describe('a gap names the constraint that caused it', () => {
  // The user's report was "it leaves huge gaps". Some of those gaps are
  // unavoidable — but the screen said nothing about them, so an unavoidable
  // gap and a broken scheduler looked identical. explainGap read av.start,
  // the opening of a student's LARGEST free stretch, which since multi-window
  // availability shipped is not necessarily the stretch the lesson sits in.

  function day1(app, over = {}) {
    const S = app.Scheduler;
    const cfg = settings(Object.assign({ workDays: [1],
      dayHours: { 1: { start: '15:00', end: '22:00' } } }, over));
    const first = student('first', { days: [1], window: { start: '15:00', end: '22:00' } });
    const split = student('split', { days: [1], window: { start: '15:00', end: '16:00' } });
    // Free for an hour that is over before we could arrive, then again at 20:00.
    split.availability[1] = { on: true, start: '15:00', end: '16:00',
      windows: [[S.toMin('15:00'), S.toMin('16:00')], [S.toMin('20:00'), S.toMin('22:00')]] };
    const sts = [first, split];
    app.setState({ students: sts, settings: cfg,
      coords: { home: { lat: 38.240, lon: 21.730 },
        first: { lat: 38.241, lon: 21.731 }, split: { lat: 38.242, lon: 21.732 } },
      travelMatrix: null, travelMatrixPeak: null, travelMatrixOffPeak: null });
    return { cfg, sts };
  }

  test('a wait caused by a later free stretch is attributed to it', () => {
    const app = loadApp();
    const { cfg, sts } = day1(app);
    const why = app.Scheduler.explainGap(
      slot('first', '15:00', '16:00', { address: 'addr-first' }),
      slot('split', '20:00', '21:00', { address: 'addr-split' }), 1, sts, cfg);
    assert.ok(why, 'a four-hour wait must not come back unexplained');
    assert.equal(why.kind, 'availability');
    assert.equal(why.name, 'split');
    // 20:00, the start of the stretch the lesson actually sits in — not 15:00,
    // the start of the one it does not.
    assert.equal(why.from, '20:00');
  });

  test('no reason is reported when the lesson simply could have been earlier', () => {
    const app = loadApp();
    const S = app.Scheduler;
    const { cfg, sts } = day1(app);
    // Widen the first stretch so it CAN host the lesson right after the drive.
    sts[1].availability[1].windows = [[S.toMin('15:00'), S.toMin('18:00')],
                                      [S.toMin('20:00'), S.toMin('22:00')]];
    const why = S.explainGap(
      slot('first', '15:00', '16:00', { address: 'addr-first' }),
      slot('split', '20:00', '21:00', { address: 'addr-split' }), 1, sts, cfg);
    assert.equal(why, null,
      'inventing a constraint that is not there would excuse a bad schedule');
  });

  test('a break the user reserved is named as the break', () => {
    const app = loadApp();
    const S = app.Scheduler;
    const { cfg, sts } = day1(app, { blockedSlots: [{ day: 1, start: '16:00', end: '19:00' }] });
    sts[1].availability[1].windows = [[S.toMin('15:00'), S.toMin('22:00')]];
    const why = S.explainGap(
      slot('first', '15:00', '16:00', { address: 'addr-first' }),
      slot('split', '19:00', '20:00', { address: 'addr-split' }), 1, sts, cfg);
    assert.ok(why, 'the reserved break is the reason and should be said');
    assert.equal(why.kind, 'break');
    assert.equal(why.end, '19:00');
  });

  test('clearing a break can land inside a busy hour, and the answer is the later one', () => {
    const app = loadApp();
    const S = app.Scheduler;
    // One pass is not enough here. Availability first says 17:00; the break
    // then pushes to 17:10; and at 17:10 the half-hour lesson no longer fits
    // before that stretch closes at 17:35, so the real answer is the 19:00
    // stretch. A single pass would report the break — a constraint that has
    // already stopped being the binding one.
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '15:00', end: '22:00' } },
      blockedSlots: [{ day: 1, start: '16:00', end: '17:10' }] });
    const first = student('first', { days: [1], window: { start: '15:00', end: '22:00' } });
    const split = student('split', { days: [1], window: { start: '15:00', end: '22:00' },
      lessonDuration: 30 });
    split.availability[1] = { on: true, start: '19:00', end: '22:00',
      windows: [[S.toMin('15:00'), S.toMin('15:30')],
                [S.toMin('17:00'), S.toMin('17:35')],
                [S.toMin('19:00'), S.toMin('22:00')]] };
    const sts = [first, split];
    app.setState({ students: sts, settings: cfg,
      coords: { home: { lat: 38.240, lon: 21.730 },
        first: { lat: 38.241, lon: 21.731 }, split: { lat: 38.242, lon: 21.732 } },
      travelMatrix: null, travelMatrixPeak: null, travelMatrixOffPeak: null });

    const why = S.explainGap(
      slot('first', '15:00', '16:00', { address: 'addr-first' }),
      slot('split', '19:00', '19:30', { address: 'addr-split', duration: 30 }), 1, sts, cfg);
    assert.ok(why);
    assert.equal(why.kind, 'availability', `got ${JSON.stringify(why)}`);
    assert.equal(why.from, '19:00');
  });

  test('a break and a free stretch that push each other resolve to the later one', () => {
    const app = loadApp();
    const S = app.Scheduler;
    // Clearing the break lands at 18:00, inside an hour the student is busy;
    // their next stretch opens at 19:30. Reporting the break would name a
    // constraint that is no longer the binding one.
    const { cfg, sts } = day1(app, { blockedSlots: [{ day: 1, start: '16:00', end: '18:00' }] });
    sts[1].availability[1].windows = [[S.toMin('15:00'), S.toMin('15:30')],
                                      [S.toMin('19:30'), S.toMin('22:00')]];
    const why = S.explainGap(
      slot('first', '15:00', '16:00', { address: 'addr-first' }),
      slot('split', '19:30', '20:30', { address: 'addr-split' }), 1, sts, cfg);
    assert.ok(why);
    assert.equal(why.kind, 'availability');
    assert.equal(why.from, '19:30');
  });
});

// ---------------------------------------------------------------------------
// The shared layout primitives
// ---------------------------------------------------------------------------

describe('one answer to "where may this lesson go"', () => {
  // Five functions used to lay out a day, each with its own copy of these
  // steps, and they drifted: rebuildDay pinned the first lesson to the opening
  // of the working day and rejected every arrangement whose first student was
  // not free yet — switching the optimizer off for a month — while
  // relayoutDay, doing the same job, had it right the whole time.

  test('occupantIds names everyone a shared session ties up', () => {
    const S = loadApp().Scheduler;
    assert.deepStrictEqual(Array.from(S.occupantIds(slot('solo', '15:00', '16:00'))), ['solo']);
    assert.deepStrictEqual(
      Array.from(S.occupantIds(slot('a', '15:00', '16:00', { pairedStudentId: 'b' }))), ['a', 'b']);
    assert.deepStrictEqual(
      Array.from(S.occupantIds(slot('a', '15:00', '16:00',
        { groupMemberIds: ['a', 'b', 'c'], pairedStudentId: 'b' }))), ['a', 'b', 'c'],
      'a group lists its own members rather than the pair field');
  });

  test('a slot naming somebody who is not on the roster is left alone', () => {
    const S = loadApp().Scheduler;
    const byId = { a: student('a') };
    assert.equal(S.occupantsOf(slot('a', '15:00', '16:00', { pairedStudentId: 'ghost' }), byId), null,
      'guessing at a missing occupant is how a partner gets booked when busy');
    assert.equal(S.occupantsOf(slot('a', '15:00', '16:00'), byId).length, 1);
  });

  test('earliestLegal alternates between free stretches and breaks', () => {
    const S = loadApp().Scheduler;
    const m = (t) => S.toMin(t);
    // Free 15:00-15:30 and 17:00-17:35; a break until 17:10. Snapping into the
    // second stretch lands at 17:00, inside the break; clearing the break
    // lands at 17:10, where a 30-minute lesson no longer fits before 17:35.
    const wins = [[m('15:00'), m('15:30')], [m('17:00'), m('17:35')], [m('19:00'), m('22:00')]];
    const breaks = [{ start: m('16:00'), end: m('17:10') }];
    assert.equal(S.earliestLegal(wins, breaks, m('16:02'), 30), m('19:00'),
      'one pass of either check answers 17:00 or 17:10, and both are wrong');
    // With a shorter lesson the second stretch does work, after the break.
    assert.equal(S.earliestLegal(wins, breaks, m('16:02'), 20), m('17:10'));
    // Nothing left in the day.
    assert.equal(S.earliestLegal(wins, breaks, m('21:50'), 30), null);
  });

  test('usableWindows drops stretches too short to hold the lesson', () => {
    const app = loadApp();
    const S = app.Scheduler;
    const st = student('a', { days: [1], window: { start: '15:00', end: '22:00' } });
    st.availability[1] = { on: true, start: '19:00', end: '22:00',
      windows: [[S.toMin('15:00'), S.toMin('15:20')], [S.toMin('19:00'), S.toMin('22:00')]] };
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '15:00', end: '22:00' } } });
    app.setState({ students: [st], settings: cfg });

    assert.equal(S.usableWindows([st], 1, 20, cfg).wins.length, 2, 'both hold 20 minutes');
    assert.equal(S.usableWindows([st], 1, 60, cfg).wins.length, 1, 'only the evening holds an hour');
    assert.equal(S.usableWindows([st], 1, 600, cfg), null, 'nothing holds ten hours');
  });

  test('breaksOn reads only the day asked for', () => {
    const S = loadApp().Scheduler;
    const cfg = settings({ blockedSlots: [
      { day: 1, start: '16:00', end: '17:00' }, { day: 2, start: '18:00', end: '19:00' }] });
    // Compared as JSON: objects built inside the vm sandbox carry ITS Object
    // prototype, so deepStrictEqual fails on identity even when every field
    // matches. This is written up in LESSONS.md and still caught me out.
    assert.equal(JSON.stringify(S.breaksOn(1, cfg)), JSON.stringify([{ start: 960, end: 1020 }]));
    assert.equal(S.breaksOn(3, cfg).length, 0);
  });
});

// ---------------------------------------------------------------------------
// Filling a gap by hand: "who fits here?"
// ---------------------------------------------------------------------------

describe('choosing who goes into a gap', () => {
  // fillGaps closes a hole on its own when a move is a clear win. This is the
  // other half: the user looks at a hole and asks who fits, then picks.

  function world(extra = []) {
    const app = loadApp();
    const cfg = settings({ workDays: [1, 2],
      dayHours: { 1: { start: '15:00', end: '21:00' }, 2: { start: '15:00', end: '21:00' } } });
    const sts = [
      student('early', { days: [1], window: { start: '15:00', end: '16:00' } }),
      student('late',  { days: [1], window: { start: '19:00', end: '21:00' } }),
      student('mover', { days: [1, 2], window: { start: '15:00', end: '21:00' } }),   // placed on Tuesday
      student('short', { days: [1, 2], window: { start: '15:00', end: '21:00' } }),   // has no lesson yet
      ...extra,
    ];
    const coords = { home: { lat: 38.240, lon: 21.730 } };
    sts.forEach((s, i) => { coords[s.id] = { lat: 38.2405 + i / 2000, lon: 21.7305 + i / 2000 }; });
    app.setState({ coords, students: sts, settings: cfg,
      travelMatrix: null, travelMatrixPeak: null, travelMatrixOffPeak: null });
    const sched = {
      1: [slot('early', '15:00', '16:00', { address: 'addr-early' }),
          slot('late',  '19:00', '20:00', { address: 'addr-late' })],
      2: [slot('mover', '15:00', '16:00', { address: 'addr-mover' })],
    };
    return { app, cfg, sts, sched };
  }
  const M = (t) => t;

  test('offers both a lesson from another day and someone with none', () => {
    const { app, cfg, sts, sched } = world();
    const S = app.Scheduler;
    const c = S.gapCandidates(sched, sts, cfg, 1, S.toMin('16:00'), S.toMin('19:00'));
    const byId = Object.fromEntries(Array.from(c).map(x => [x.studentId, x]));
    assert.equal(byId.mover.kind, 'move');
    assert.equal(byId.mover.fromDay, 2);
    assert.equal(byId.short.kind, 'unplaced');
    assert.equal(byId.short.fromDay, null);
  });

  test('someone with no lesson is listed before someone who would just be shuffled', () => {
    const { app, cfg, sts, sched } = world();
    const S = app.Scheduler;
    const c = Array.from(S.gapCandidates(sched, sts, cfg, 1, S.toMin('16:00'), S.toMin('19:00')));
    assert.equal(c[0].kind, 'unplaced', `got ${c.map(x => x.kind).join(', ')}`);
  });

  test('everything offered fits inside the gap and breaks no rule', () => {
    const { app, cfg, sts, sched } = world();
    const S = app.Scheduler;
    const from = S.toMin('16:00'), to = S.toMin('19:00');
    for (const c of Array.from(S.gapCandidates(sched, sts, cfg, 1, from, to))) {
      assert.ok(S.toMin(c.start) >= from && S.toMin(c.end) <= to, `${c.name} sticks out of the gap`);
      const trial = JSON.parse(JSON.stringify(sched));
      assert.ok(S.applyGapCandidate(trial, sts, cfg, 1, c), `${c.name} was offered but cannot be applied`);
      assert.deepStrictEqual(Array.from(auditSchedule(S, trial, sts, cfg)), [],
        `${c.name} produced an invalid week`);
    }
  });

  test('a student not free that day is not offered', () => {
    const { app, cfg, sts, sched } = world([student('tue', { days: [2], window: { start: '15:00', end: '21:00' } })]);
    sched[2].push(slot('tue', '16:10', '17:10', { address: 'addr-tue' }));
    const S = app.Scheduler;
    const c = Array.from(S.gapCandidates(sched, sts, cfg, 1, S.toMin('16:00'), S.toMin('19:00')));
    assert.ok(!c.some(x => x.studentId === 'tue'), 'they only work Tuesdays');
  });

  test('a lesson longer than the gap is not offered', () => {
    const { app, cfg, sts, sched } = world([student('long', { days: [1, 2], lessonDuration: 240,
      window: { start: '15:00', end: '21:00' } })]);
    const S = app.Scheduler;
    const c = Array.from(S.gapCandidates(sched, sts, cfg, 1, S.toMin('16:00'), S.toMin('19:00')));
    assert.ok(!c.some(x => x.studentId === 'long'));
  });

  test('someone already on that day is not offered a second lesson', () => {
    const { app, cfg, sts, sched } = world();
    sched[1].push(slot('short', '20:00', '20:30', { address: 'addr-short', duration: 30 }));
    const S = app.Scheduler;
    const c = Array.from(S.gapCandidates(sched, sts, cfg, 1, S.toMin('16:00'), S.toMin('19:00')));
    assert.ok(!c.some(x => x.studentId === 'short'));
  });

  test('a shared session is never offered as a move', () => {
    const { app, cfg, sts, sched } = world();
    sched[2][0] = slot('mover', '15:00', '16:00', { address: 'addr-mover',
      pairedStudentId: 'short', isGroup: true, groupMemberIds: ['mover', 'short'] });
    const S = app.Scheduler;
    const c = Array.from(S.gapCandidates(sched, sts, cfg, 1, S.toMin('16:00'), S.toMin('19:00')));
    assert.ok(!c.some(x => x.kind === 'move'), 'a paired lesson cannot travel on one occupant');
  });

  test('someone in a pair or group is not offered a lesson on their own', () => {
    // Placing one half of a pair alone leaves the other without their shared
    // session, which is exactly what pairing exists to prevent.
    const { app, cfg, sts, sched } = world([
      student('half', { days: [1, 2], pairedWith: 'other', window: { start: '15:00', end: '21:00' } }),
      student('other', { days: [1, 2], pairedWith: 'half', window: { start: '15:00', end: '21:00' } }),
    ]);
    const S = app.Scheduler;
    const c = Array.from(S.gapCandidates(sched, sts, cfg, 1, S.toMin('16:00'), S.toMin('19:00')));
    assert.ok(!c.some(x => x.studentId === 'half' || x.studentId === 'other'),
      `a paired student was offered alone: ${c.map(x => x.studentId)}`);
  });

  test('among people with no lesson, the one who fits earliest is listed first', () => {
    // 'late' is available only from 17:30; 'early' from 15:00. In the roster
    // order 'late' comes first, so only an explicit sort puts 'early' on top.
    const { app, cfg, sts, sched } = world([
      student('latecomer', { days: [1, 2], window: { start: '17:30', end: '21:00' } }),
      student('earlybird', { days: [1, 2], window: { start: '15:00', end: '21:00' } }),
    ]);
    const S = app.Scheduler;
    const c = Array.from(S.gapCandidates(sched, sts, cfg, 1, S.toMin('16:00'), S.toMin('19:00')))
      .filter(x => x.kind === 'unplaced');
    const times = c.map(x => S.toMin(x.start));
    assert.ok(times.length >= 3);
    assert.deepStrictEqual(times.slice(), times.slice().sort((a, b) => a - b),
      `not in time order: ${c.map(x => x.studentId + '@' + x.start).join(', ')}`);
  });

  test('someone with no lesson stays above a move even when the move fits earlier', () => {
    // Filling a hole with a person who had nothing beats shuffling a lesson
    // that already existed — even if the shuffle would start sooner.
    const { app, cfg, sts, sched } = world();
    sts.find(x => x.id === 'short').availability[1] =
      { on: true, start: '17:00', end: '21:00', windows: [[1020, 1260]] };
    const S = app.Scheduler;
    const c = Array.from(S.gapCandidates(sched, sts, cfg, 1, S.toMin('16:00'), S.toMin('19:30')));
    const kinds = c.map(x => x.kind);
    assert.ok(kinds.includes('move') && kinds.includes('unplaced'), kinds.join(','));
    assert.equal(c[0].kind, 'unplaced', `got ${c.map(x => x.kind + ':' + x.start).join(' ')}`);
    const mv = c.find(x => x.kind === 'move'), un = c.find(x => x.kind === 'unplaced');
    assert.ok(S.toMin(mv.start) < S.toMin(un.start), 'the fixture must make the move start earlier');
  });

  test('an empty answer is an empty list, not an error', () => {
    const { app, cfg, sts, sched } = world();
    const S = app.Scheduler;
    // A gap of ten minutes: nothing fits.
    const c = S.gapCandidates(sched, sts, cfg, 1, S.toMin('16:00'), S.toMin('16:10'));
    assert.equal(c.length, 0);
  });

  test('applying moves the lesson and removes it from its old day', () => {
    const { app, cfg, sts, sched } = world();
    const S = app.Scheduler;
    const c = Array.from(S.gapCandidates(sched, sts, cfg, 1, S.toMin('16:00'), S.toMin('19:00')))
      .find(x => x.studentId === 'mover');
    const placedBefore = S.countTotal(sched);
    assert.equal(S.applyGapCandidate(sched, sts, cfg, 1, c), true);
    assert.ok(sched[1].some(x => x.studentId === 'mover'));
    assert.ok(!sched[2].some(x => x.studentId === 'mover'), 'left its old day');
    assert.equal(S.countTotal(sched), placedBefore, 'a move must not change how many are placed');
  });

  test('applying an unplaced student adds a lesson', () => {
    const { app, cfg, sts, sched } = world();
    const S = app.Scheduler;
    const c = Array.from(S.gapCandidates(sched, sts, cfg, 1, S.toMin('16:00'), S.toMin('19:00')))
      .find(x => x.studentId === 'short');
    const before = S.countTotal(sched);
    assert.equal(S.applyGapCandidate(sched, sts, cfg, 1, c), true);
    assert.equal(S.countTotal(sched), before + 1);
  });

  test('an offer that no longer fits is refused when applied', () => {
    // The list was drawn a moment ago; the schedule may have changed since.
    const { app, cfg, sts, sched } = world();
    const S = app.Scheduler;
    const c = Array.from(S.gapCandidates(sched, sts, cfg, 1, S.toMin('16:00'), S.toMin('19:00')))
      .find(x => x.studentId === 'short');
    // Someone else takes the gap first.
    sched[1].push(slot('mover', c.start, c.end, { address: 'addr-mover' }));
    sched[1].sort((a, b) => S.toMin(a.start) - S.toMin(b.start));
    const snapshot = JSON.stringify(sched);
    assert.equal(S.applyGapCandidate(sched, sts, cfg, 1, c), false);
    assert.equal(JSON.stringify(sched), snapshot, 'a refused offer must change nothing');
  });
});

// ---------------------------------------------------------------------------
// A short second look at the other days, after a gap is filled by hand
// ---------------------------------------------------------------------------

describe('refining the rest of the week after a gap is filled', () => {
  // Day 1 is the one the user just worked on. It is deliberately in a BAD
  // order too, so that if it were not protected the refinement would happily
  // "improve" it — which would be the app overruling the user a second after
  // asking them.

  function town() {
    const app = loadApp({ seed: 7 });
    const cfg = settings({ workDays: [1, 2, 3],
      dayHours: Object.fromEntries([1, 2, 3].map(d => [d, { start: '15:00', end: '22:00' }])) });
    const mk = (id, day) => student(id, { days: [day], window: { start: '17:00', end: '22:00' } });
    const sts = [mk('a1', 1), mk('b1', 1), mk('c1', 1), mk('a2', 2), mk('b2', 2), mk('c2', 2)];
    // In each day, a and c are neighbours out of town and b is next door to
    // home: visiting a, b, c in that order crosses the city twice for nothing.
    const coords = { home: { lat: 38.240, lon: 21.730 } };
    for (const d of ['1', '2']) {
      coords['a' + d] = { lat: 38.300, lon: 21.790 };
      coords['c' + d] = { lat: 38.302, lon: 21.792 };
      coords['b' + d] = { lat: 38.241, lon: 21.731 };
    }
    app.setState({ coords, students: sts, settings: cfg,
      travelMatrix: null, travelMatrixPeak: null, travelMatrixOffPeak: null });
    // Times leave the real drive between them, so the starting point is a
    // VALID schedule in a bad order rather than an impossible one — the audit
    // below would otherwise blame the refinement for the fixture.
    const day = (n) => [
      slot('a' + n, '17:00', '18:00', { address: 'addr-a' + n }),
      slot('b' + n, '18:35', '19:35', { address: 'addr-b' + n }),
      slot('c' + n, '20:10', '21:10', { address: 'addr-c' + n }),
    ];
    return { app, cfg, sts, sched: { 1: day(1), 2: day(2), 3: [] } };
  }
  const km = (S, sch, d, cfg) => S.dayKm(sch[d].slice()
    .sort((x, y) => S.toMin(x.start) - S.toMin(y.start)), d, cfg);

  test('the other days improve', async () => {
    const { app, cfg, sched } = town();
    const S = app.Scheduler;
    const before = km(S, sched, 2, cfg);
    const r = await S.refineExcept(sched, app.state.students, cfg, 1, 2500);
    assert.equal(r.adopted, true, `reason: ${r.reason}`);
    assert.ok(km(S, sched, 2, cfg) < before * 0.8,
      `the crossing on day 2 should go: ${before.toFixed(1)} -> ${km(S, sched, 2, cfg).toFixed(1)} km`);
    assert.ok(r.changed > 0);
  });

  test('the day the user worked on is left exactly as they made it', async () => {
    const { app, cfg, sched } = town();
    const S = app.Scheduler;
    const pinned = JSON.stringify(sched[1]);
    await S.refineExcept(sched, app.state.students, cfg, 1, 2500);
    assert.equal(JSON.stringify(sched[1]), pinned,
      'day 1 was in a bad order too, and must not have been touched');
  });

  test('it keeps everyone placed and breaks no rule', async () => {
    const { app, cfg, sts, sched } = town();
    const S = app.Scheduler;
    const placed = S.countTotal(sched);
    await S.refineExcept(sched, sts, cfg, 1, 2500);
    assert.equal(S.countTotal(sched), placed);
    assert.deepStrictEqual(Array.from(auditSchedule(S, sched, sts, cfg)), []);
  });

  test('a schedule already in good order comes back untouched', async () => {
    const { app, cfg, sts, sched } = town();
    const S = app.Scheduler;
    // Put day 2 in the good order first.
    sched[2] = [slot('b2', '17:00', '18:00', { address: 'addr-b2' }),
                slot('a2', '18:30', '19:30', { address: 'addr-a2' }),
                slot('c2', '19:33', '20:33', { address: 'addr-c2' })];
    await S.refineExcept(sched, sts, cfg, 1, 1500);   // let it settle once
    const settled = JSON.stringify(sched);
    const r = await S.refineExcept(sched, sts, cfg, 1, 1500);
    assert.equal(r.adopted, false);
    assert.equal(JSON.stringify(sched), settled, 'a second pass over a settled week must change nothing');
  });

  test('if the user changes something while it thinks, their change wins', async () => {
    // The passes yield to the browser, so a swap can happen mid-way. Adopting
    // the result would silently undo it.
    const { app, cfg, sts, sched } = town();
    const S = app.Scheduler;
    const pending = S.refineExcept(sched, sts, cfg, 1, 1500);
    sched[2][0].start = '17:05';                        // the user edits while it runs
    sched[2][0].end = '18:05';
    const edited = JSON.stringify(sched);
    const r = await pending;
    assert.equal(r.adopted, false);
    assert.match(r.reason, /meanwhile/);
    assert.equal(JSON.stringify(sched), edited, 'the edit must survive');
  });

  test('a refinement that would lose someone is thrown away', async () => {
    // None of the real passes makes a week worse, so a pass is forced to: it
    // quietly drops a lesson. Placing fewer people is the one outcome worse
    // than any gap, and verifySchedule does not notice a lesson that is
    // simply absent — only the score comparison does.
    const { app, cfg, sts, sched } = town();
    const S = app.Scheduler;
    S.tidyDays = (sch) => { sch[2].pop(); return { moves: 0 }; };
    const before = JSON.stringify(sched);
    const r = await S.refineExcept(sched, sts, cfg, 1, 1500);
    assert.equal(r.adopted, false);
    assert.equal(JSON.stringify(sched), before, 'nothing may change when the result is worse');
  });

  test('a refinement that would break a rule is thrown away', async () => {
    // A pass is forced to move a lesson before its student is free. The
    // number placed and the distance are unchanged, so only verifySchedule
    // can see that anything is wrong.
    const { app, cfg, sts, sched } = town();
    const S = app.Scheduler;
    S.tidyDays = (sch) => {
      const l = sch[2].find(x => x.studentId === 'b2');
      l.start = '15:00'; l.end = '16:00';               // b2 is free from 17:00
      return { moves: 0 };
    };
    const before = JSON.stringify(sched);
    const r = await S.refineExcept(sched, sts, cfg, 1, 1500);
    assert.equal(r.adopted, false, `an invalid week was adopted: ${r.reason}`);
    assert.equal(JSON.stringify(sched), before);
  });

  test('with only one day there is nothing to refine', async () => {
    const { app, sts, sched } = town();
    const S = app.Scheduler;
    const cfg1 = settings({ workDays: [1], dayHours: { 1: { start: '15:00', end: '22:00' } } });
    const r = await S.refineExcept({ 1: sched[1] }, sts, cfg1, 1, 500);
    assert.equal(r.adopted, false);
    assert.equal(r.changed, 0);
  });

  test('choosing someone for a gap triggers the refinement, pinned to that day', async () => {
    const app = loadApp();
    const S = app.Scheduler;
    const cfg = settings({ workDays: [1, 2],
      dayHours: { 1: { start: '15:00', end: '21:00' }, 2: { start: '15:00', end: '21:00' } } });
    const sts = [
      student('early', { days: [1], window: { start: '15:00', end: '16:00' } }),
      student('late',  { days: [1], window: { start: '19:00', end: '21:00' } }),
      student('short', { days: [1, 2], window: { start: '15:00', end: '21:00' } }),
    ];
    const coords = { home: { lat: 38.24, lon: 21.73 } };
    sts.forEach((s, i) => { coords[s.id] = { lat: 38.2405 + i / 2000, lon: 21.7305 + i / 2000 }; });
    app.setState({ coords, students: sts, settings: cfg, jobs: [],
      schedule: { 1: [slot('early', '15:00', '16:00', { address: 'addr-early' }),
                      slot('late', '19:00', '20:00', { address: 'addr-late' })], 2: [] },
      travelMatrix: null, travelMatrixPeak: null, travelMatrixOffPeak: null });

    const calls = [];
    S.refineExcept = async (...a) => { calls.push(a[3]); return { adopted: false, changed: 0 }; };
    const cand = S.gapCandidates(app.state.schedule, sts, cfg, 1, S.toMin('16:00'), S.toMin('19:00'))[0];
    app.state._gapFill = { day: 1, cands: [cand] };
    app.App.applyGapFill(0);
    await new Promise(r => setTimeout(r, 30));
    assert.deepStrictEqual(calls, [1], 'the refinement must be told which day to leave alone');
  });

  test('it is not started while a full calculation is running', async () => {
    const app = loadApp();
    const S = app.Scheduler;
    const cfg = settings({ workDays: [1, 2],
      dayHours: { 1: { start: '15:00', end: '21:00' }, 2: { start: '15:00', end: '21:00' } } });
    const sts = [student('early', { days: [1], window: { start: '15:00', end: '16:00' } }),
                 student('late', { days: [1], window: { start: '19:00', end: '21:00' } }),
                 student('short', { days: [1, 2], window: { start: '15:00', end: '21:00' } })];
    const coords = { home: { lat: 38.24, lon: 21.73 } };
    sts.forEach((s, i) => { coords[s.id] = { lat: 38.2405 + i / 2000, lon: 21.7305 + i / 2000 }; });
    app.setState({ coords, students: sts, settings: cfg, jobs: [],
      schedule: { 1: [slot('early', '15:00', '16:00', { address: 'addr-early' }),
                      slot('late', '19:00', '20:00', { address: 'addr-late' })], 2: [] },
      travelMatrix: null, travelMatrixPeak: null, travelMatrixOffPeak: null });
    let called = false;
    S.refineExcept = async () => { called = true; return { adopted: false }; };
    const cand = S.gapCandidates(app.state.schedule, sts, cfg, 1, S.toMin('16:00'), S.toMin('19:00'))[0];
    app.state._gapFill = { day: 1, cands: [cand] };
    app.state._schedulingInProgress = true;
    app.App.applyGapFill(0);
    await new Promise(r => setTimeout(r, 30));
    assert.equal(called, false, 'two things rewriting the schedule at once is how one is lost');
  });
});

// ---------------------------------------------------------------------------
// Gathering the days a change touched
// ---------------------------------------------------------------------------

describe('a change is judged, and left, gathered up', () => {
  // Any move or swap leaves a hole: the lesson that left its day, or the day
  // that had to be re-timed around a lesson of a different length. Until the
  // day is gathered up again, a good change looks worse than it is.

  function week(over = {}) {
    const app = loadApp();
    const cfg = settings(Object.assign({ workDays: [1, 2],
      dayHours: { 1: { start: '15:00', end: '22:00' }, 2: { start: '15:00', end: '22:00' } } }, over.cfg || {}));
    const mk = (id, days = [1, 2], from = '15:00') => student(id, { days, lessonDuration: 60,
      window: { start: from, end: '22:00' } });
    const sts = over.students || [mk('early', [1]), mk('late', [1], '17:00'),
      mk('p', [2]), mk('mover', [1, 2]), mk('q', [2])];
    const coords = { home: { lat: 38.240, lon: 21.730 } };
    sts.forEach((s, i) => { coords[s.id] = { lat: 38.2405 + i / 4000, lon: 21.7305 + i / 4000 }; });
    app.setState({ coords, students: sts, settings: cfg, jobs: [],
      travelMatrix: null, travelMatrixPeak: null, travelMatrixOffPeak: null });
    return { app, cfg, sts };
  }
  const order = (S, sch, d) => (sch[d] || []).slice()
    .sort((a, b) => S.toMin(a.start) - S.toMin(b.start));

  // Day 1 has a hole (16:00 to 17:20). Day 2 is packed, with 'mover' in the
  // middle. Moving 'mover' into day 1's hole leaves day 2 with a hole of its
  // own until 'q' moves up — so the move only pays once day 2 is gathered.
  const fixture = () => ({
    1: [slot('early', '15:00', '16:00', { address: 'addr-early' }),
        slot('late', '17:20', '18:20', { address: 'addr-late' })],
    2: [slot('p', '15:00', '16:00', { address: 'addr-p' }),
        slot('mover', '16:05', '17:05', { address: 'addr-mover' }),
        slot('q', '17:10', '18:10', { address: 'addr-q' })],
  });

  test('a move that only pays once the day it left is tidied is taken', () => {
    const { app, cfg, sts } = week();
    const S = app.Scheduler;
    const sched = fixture();
    const r = S.fillGaps(sched, sts, cfg);
    assert.equal(r.moved.length, 1, 'the move is a win after gathering, and was refused before');
    assert.equal(r.moved[0].name, 'mover');
    assert.ok(sched[1].some(x => x.studentId === 'mover'));
  });

  test('and the day it left is closed up, not left with the hole', () => {
    const { app, cfg, sts } = week();
    const S = app.Scheduler;
    const sched = fixture();
    S.fillGaps(sched, sts, cfg);
    const q = order(S, sched, 2).find(x => x.studentId === 'q');
    assert.ok(S.toMin(q.start) < S.toMin('17:10'),
      `q should have moved up into where mover was, but starts at ${q.start}`);
  });

  test('a candidate that is rejected leaves the real schedule untouched', () => {
    // Gathering changes start and end in place. On a shallow copy that reaches
    // the real lesson objects, so a REJECTED experiment used to move somebody.
    //
    // The candidate has to be LEGAL and then lose on price, or it never
    // reaches the gathering step and the test proves nothing.
    const app = loadApp();
    const { cfg, sts, sched } = badTradeWeek(app);
    const S = app.Scheduler;
    S.IDLE_KM_PER_MIN = 0.25;          // the price at which this candidate loses
    const legal = Array.from(S.gapCandidates(sched, sts, cfg, 1, S.toMin('16:00'), S.toMin('17:30')));
    assert.ok(legal.some(c => c.studentId === 'mover'), 'the fixture must make the move legal');
    const before = JSON.stringify(sched);
    const r = S.fillGaps(sched, sts, cfg);
    assert.equal(r.moved.length, 0);
    assert.equal(JSON.stringify(sched), before, 'a refused move must change nothing at all');
  });

  test('gatherDays touches only the days it is given', () => {
    const { app, cfg, sts } = week();
    const S = app.Scheduler;
    const sched = {
      1: [slot('early', '15:00', '16:00', { address: 'addr-early' }),
          slot('late', '19:00', '20:00', { address: 'addr-late' })],     // a hole, and NOT to be touched
      2: [slot('p', '15:00', '16:00', { address: 'addr-p' }),
          slot('q', '18:00', '19:00', { address: 'addr-q' })],           // a hole, to be closed
    };
    const day1 = JSON.stringify(sched[1]);
    S.gatherDays(sched, sts, cfg, [2]);
    assert.equal(JSON.stringify(sched[1]), day1, 'day 1 was not listed');
    assert.ok(S.toMin(sched[2][1].start) < S.toMin('18:00'), 'day 2 was listed and should have been closed up');
  });

  test('days outside the working week are ignored rather than invented', () => {
    const { app, cfg, sts } = week();
    const r = app.Scheduler.gatherDays({ 1: [], 2: [] }, sts, cfg, [6, 7]);
    assert.equal(r.moves, 0);
  });

  test('frozen lessons keep their order, and the free one still moves', () => {
    // a and c live next to each other, far out; b lives next to home. Visiting
    // a, b, c crosses the city twice. Unfrozen, the best fix trades a and b.
    // With a and b frozen that trade is forbidden — the user swapped them, and
    // putting them back would undo it — yet c is free, and can be lifted in
    // between so the far pair sit together.
    const { app, cfg } = week({ cfg: { workDays: [1], dayHours: { 1: { start: '15:00', end: '22:00' } } },
      students: ['a', 'b', 'c'].map(id => student(id, { days: [1], window: { start: '17:00', end: '22:00' } })) });
    const S = app.Scheduler;
    const sts = app.state.students;
    app.state.coords.a = { lat: 38.300, lon: 21.790 };
    app.state.coords.c = { lat: 38.302, lon: 21.792 };
    app.state.coords.b = { lat: 38.241, lon: 21.731 };
    const mk = () => ({ 1: [slot('a', '17:00', '18:00', { address: 'addr-a' }),
                            slot('b', '18:35', '19:35', { address: 'addr-b' }),
                            slot('c', '20:10', '21:10', { address: 'addr-c' })] });
    const ids = (sch) => order(S, sch, 1).map(x => x.studentId).join('');

    const free = mk(); S.tidyDays(free, sts, cfg);
    assert.ok(ids(free).indexOf('b') < ids(free).indexOf('a'),
      `control: unfrozen, b and a trade places, got ${ids(free)}`);

    const held = mk(); S.tidyDays(held, sts, cfg, new Set(['a', 'b']));
    assert.ok(ids(held).indexOf('a') < ids(held).indexOf('b'),
      `a and b are frozen and must stay in their order, got ${ids(held)}`);
    // "acb" and "cab" are the same drive read backwards; either is right. What
    // matters is that the two far-out addresses now sit side by side.
    assert.equal(Math.abs(ids(held).indexOf('a') - ids(held).indexOf('c')), 1,
      `c should have been lifted next to a, got ${ids(held)}`);
  });

  test('with a lesson frozen, another can be lifted to a better place', () => {
    // 'd' is free only from 19:00 and is frozen in front of 'z'. An exchange
    // can never put z ahead of d; lifting z and putting it down earlier can.
    const { app, cfg } = week({ cfg: { workDays: [1], dayHours: { 1: { start: '15:00', end: '22:00' } } },
      students: [student('x', { days: [1], window: { start: '15:00', end: '22:00' } }),
                 student('d', { days: [1], window: { start: '19:00', end: '22:00' } }),
                 student('z', { days: [1], window: { start: '15:00', end: '22:00' } })] });
    const S = app.Scheduler;
    const sts = app.state.students;
    const sched = { 1: [slot('x', '15:00', '16:00', { address: 'addr-x' }),
                        slot('d', '19:00', '20:00', { address: 'addr-d' }),
                        slot('z', '20:03', '21:03', { address: 'addr-z' })] };
    S.tidyDays(sched, sts, cfg, new Set(['x', 'd']));
    const ids = order(S, sched, 1).map(x => x.studentId).join('');
    assert.equal(ids, 'xzd', `z should have been lifted ahead of d, got ${ids}`);
  });
});

describe('the hand swap and the hand move gather the days they touched', () => {
  const mk = (id, from = '15:00') => student(id, { days: [1, 2], lessonDuration: 45,
    window: { start: from, end: '22:00' } });

  function world() {
    const app = loadApp();
    const cfg = settings({ workDays: [1, 2],
      dayHours: { 1: { start: '15:00', end: '22:00' }, 2: { start: '15:00', end: '22:00' } } });
    // 'd' is free only from 19:00.
    const sts = [mk('x'), mk('y'), mk('d', '19:00'), mk('z')];
    const coords = { home: { lat: 38.240, lon: 21.730 } };
    sts.forEach((s, i) => { coords[s.id] = { lat: 38.2405 + i / 4000, lon: 21.7305 + i / 4000 }; });
    app.setState({ coords, students: sts, settings: cfg, jobs: [],
      travelMatrix: null, travelMatrixPeak: null, travelMatrixOffPeak: null });
    return { app, cfg, sts };
  }
  const s45 = (id, a, b) => slot(id, a, b, { address: 'addr-' + id, duration: 45 });
  const ids = (S, sch, d) => sch[d].slice().sort((a, b) => S.toMin(a.start) - S.toMin(b.start))
    .map(x => x.studentId).join('');

  test('a swap that would leave a hole gets it closed, and the swap holds', () => {
    const { app } = world();
    const S = app.Scheduler;
    app.state.schedule = { 1: [s45('x', '15:00', '15:45'), s45('y', '15:48', '16:33'),
                               s45('d', '19:00', '19:45'), s45('z', '19:48', '20:33')], 2: [] };
    // The user swaps y and d. That puts d (free only from 19:00) ahead of y and
    // z, and leaves 15:45 to 19:00 empty with z stuck behind them.
    app.App._performSlotSwap(1, 1, 1, 2);
    const order = ids(S, app.state.schedule, 1);
    assert.ok(order.indexOf('d') < order.indexOf('y'), `the swap must hold: d before y, got ${order}`);
    assert.ok(order.indexOf('z') < order.indexOf('d'),
      `z should have moved up into the hole ahead of d, got ${order}`);
    assert.deepStrictEqual(Array.from(auditSchedule(S, app.state.schedule, app.state.students, app.state.settings)), []);
  });

  test('moving a lesson to another day closes up the day it left', () => {
    const { app } = world();
    const S = app.Scheduler;
    app.state.schedule = { 1: [], 2: [s45('x', '15:00', '15:45'), s45('y', '15:48', '16:33'),
                                    s45('z', '16:36', '17:21')] };
    // x leaves day 2 for day 1, leaving a hole at the very front of day 2.
    app.App._performSlotMoveToDay(2, app.state.schedule[2][0], 1);
    const day2 = app.state.schedule[2].slice().sort((a, b) => S.toMin(a.start) - S.toMin(b.start));
    assert.equal(day2.length, 2);
    assert.equal(day2[0].start, '15:00', `y should have moved up to the start of the day, got ${day2[0].start}`);
    assert.ok(app.state.schedule[1].some(x => x.studentId === 'x'), 'and x arrived on day 1');
  });
});

// ---------------------------------------------------------------------------
// Time economy: moving the lesson that CAUSES a wait to a day where it fits
// ---------------------------------------------------------------------------

describe('a lesson that causes a wait can move to a day it fits without waiting', () => {
  // The report: on Wednesday, Κυριάκος is free only from 20:00, so the teacher
  // sits around for half an hour before him. Tuesday had room for him, and the
  // scheduler left the wait in place. fillGaps only asks who could go INTO a
  // gap; it never asks whether the lesson AFTER the gap could go elsewhere —
  // and here Tuesday had no gap to go into, only the end of the day.

  function week(over = {}) {
    const app = loadApp();
    const S = app.Scheduler;
    const cfg = settings({ workDays: [2, 3],
      dayHours: { 2: { start: '15:00', end: '22:00' }, 3: { start: '15:00', end: '22:00' } } });
    const mk = (id, days, from = '15:00') => student(id, { days, lessonDuration: 60,
      window: { start: from, end: '22:00' } });
    const sts = over.students || [mk('u', [2]), mk('v', [2]), mk('a', [3]), mk('b', [3]), mk('k', [2, 3])];
    const k = sts.find(x => x.id === 'k');
    // Free on Wednesday only from 20:00.
    k.availability[3] = { on: true, start: '20:00', end: '22:00', windows: [[1200, 1320]] };
    const coords = { home: { lat: 38.240, lon: 21.730 } };
    sts.forEach((s, i) => { coords[s.id] = { lat: 38.2405 + i / 4000, lon: 21.7305 + i / 4000 }; });
    app.setState({ coords, students: sts, settings: cfg, jobs: [],
      travelMatrix: null, travelMatrixPeak: null, travelMatrixOffPeak: null });
    const sched = over.sched || {
      2: [slot('u', '15:00', '16:00', { address: 'addr-u' }), slot('v', '16:05', '17:05', { address: 'addr-v' })],
      3: [slot('a', '17:11', '18:11', { address: 'addr-a' }), slot('b', '18:14', '19:14', { address: 'addr-b' }),
          slot('k', '20:00', '21:00', { address: 'addr-k' })],
    };
    return { app, S, cfg, sts, sched };
  }
  const cost = (S, sch, cfg) => cfg.workDays.reduce((s, d) => s + S.dayCost((sch[d] || []).slice()
    .sort((a, b) => S.toMin(a.start) - S.toMin(b.start)), d, cfg), 0);

  test('fillGaps cannot see it: the other day has no gap to go into', () => {
    const { S, cfg, sts, sched } = week();
    assert.equal(S.fillGaps(sched, sts, cfg).moved.length, 0,
      'the premise of this scenario — if fillGaps handled it, nothing here would be new');
  });

  test('he moves to Tuesday, and the week gets cheaper', () => {
    const { S, cfg, sts, sched } = week();
    const before = cost(S, sched, cfg);
    const r = S.relocateForTime(sched, sts, cfg);
    assert.equal(r.moved.length, 1);
    assert.equal(r.moved[0].name, 'k');
    assert.equal(r.moved[0].to, 2);
    assert.ok(sched[2].some(x => x.studentId === 'k'), 'k is on Tuesday');
    assert.ok(!sched[3].some(x => x.studentId === 'k'), 'and gone from Wednesday');
    assert.ok(cost(S, sched, cfg) < before - 5, `${before.toFixed(1)} -> ${cost(S, sched, cfg).toFixed(1)}`);
  });

  test('Wednesday is closed up behind him, not left starting late', () => {
    const { S, cfg, sts, sched } = week();
    S.relocateForTime(sched, sts, cfg);
    const first = sched[3].slice().sort((a, b) => S.toMin(a.start) - S.toMin(b.start))[0];
    assert.equal(first.start, '15:00', `Wednesday should now start at the beginning of the day, got ${first.start}`);
  });

  test('nobody is dropped and no rule is broken', () => {
    const { S, cfg, sts, sched } = week();
    const placed = S.countTotal(sched);
    S.relocateForTime(sched, sts, cfg);
    assert.equal(S.countTotal(sched), placed);
    assert.deepStrictEqual(Array.from(auditSchedule(S, sched, sts, cfg)), []);
  });

  test('if he is not free on the other day, nothing moves', () => {
    const { S, cfg, sts, sched } = week();
    sts.find(x => x.id === 'k').availability[2] = { on: false };
    const before = JSON.stringify(sched);
    assert.equal(S.relocateForTime(sched, sts, cfg).moved.length, 0);
    assert.equal(JSON.stringify(sched), before);
  });

  test('if he is already on the other day, he is not given a second lesson', () => {
    const { S, cfg, sts, sched } = week();
    sched[2].push(slot('k', '17:10', '17:40', { address: 'addr-k', duration: 30 }));
    const before = JSON.stringify(sched);
    assert.equal(S.relocateForTime(sched, sts, cfg).moved.length, 0);
    assert.equal(JSON.stringify(sched), before);
  });

  test('if the other day has no room for him, nothing moves', () => {
    const { S, cfg, sts, sched } = week();
    // Tuesday ends at 17:30: after u and v there is no hour left.
    cfg.dayHours[2] = { start: '15:00', end: '17:30' };
    const before = JSON.stringify(sched);
    assert.equal(S.relocateForTime(sched, sts, cfg).moved.length, 0);
    assert.equal(JSON.stringify(sched), before, 'a refused move must leave the schedule byte for byte alone');
  });

  test('a lesson shared with someone else is not moved on one occupant\'s account', () => {
    // The partner is free on Tuesday too, so the move would be LEGAL. If it
    // were only illegal, the refusal would come from the rule set and prove
    // nothing about whether shared lessons are left alone on purpose.
    const mk = (id, days, from = '15:00') => student(id, { days, lessonDuration: 60,
      window: { start: from, end: '22:00' } });
    const { S, cfg, sts, sched } = week({ students: [mk('u', [2]), mk('v', [2]), mk('a', [3]),
      mk('b', [2, 3]), mk('k', [2, 3])] });
    const k = sched[3].find(x => x.studentId === 'k');
    k.pairedStudentId = 'b'; k.isGroup = true; k.groupMemberIds = ['k', 'b'];
    const before = JSON.stringify(sched);
    assert.equal(S.relocateForTime(sched, sts, cfg).moved.length, 0);
    assert.equal(JSON.stringify(sched), before);
  });

  test('a layout that breaks a rule is never adopted', () => {
    // No real pass produces an invalid day, so one is forced to: the target
    // day comes back with two lessons on top of each other.
    const { S, cfg, sts, sched } = week();
    S.relayoutDay = (arr) => arr.map(x => ({ ...x, start: '15:00', end: '16:00' }));
    const before = JSON.stringify(sched);
    assert.equal(S.relocateForTime(sched, sts, cfg).moved.length, 0);
    assert.equal(JSON.stringify(sched), before);
  });

  test('a move that would lose a lesson is never adopted', () => {
    // A lesson that has simply vanished breaks no rule — verifySchedule cannot
    // see an absence — and a week with fewer lessons in it is CHEAPER, so
    // only the count of who is placed stands between this and a silent loss.
    const { S, cfg, sts, sched } = week();
    const real = S.compactDays.bind(S);
    S.compactDays = (t, st, c) => { real(t, st, c); t[c.workDays[1]].pop(); };
    const before = JSON.stringify(sched);
    assert.equal(S.relocateForTime(sched, sts, cfg).moved.length, 0);
    assert.equal(JSON.stringify(sched), before);
  });

  test('a wait too short to matter moves nobody', () => {
    // Ten minutes of waiting is not worth uprooting anyone for.
    const { S, cfg, sts, sched } = week();
    sched[3][2] = slot('k', '19:24', '20:24', { address: 'addr-k' });   // b ends 19:14: about 7 min of waiting
    sts.find(x => x.id === 'k').availability[3] = { on: true, start: '19:24', end: '22:00', windows: [[1164, 1320]] };
    const before = JSON.stringify(sched);
    assert.equal(S.relocateForTime(sched, sts, cfg).moved.length, 0);
    assert.equal(JSON.stringify(sched), before);
  });

  test('a move that makes the week worse is not made', () => {
    // He can reach Tuesday, but only far across the city, on a day that is
    // otherwise all near home: the drive costs more than the wait it saves.
    const { S, cfg, sts, sched } = week();
    S.IDLE_KM_PER_MIN = 0.001;                          // waiting is all but free
    const before = JSON.stringify(sched);
    assert.equal(S.relocateForTime(sched, sts, cfg).moved.length, 0,
      'with waiting priced at nothing there is no reason to move him');
    assert.equal(JSON.stringify(sched), before);
  });

  test('the real pipeline actually calls it, and so does the refinement', () => {
    // Written and not wired is the mistake this project has made three times.
    const fs = require('fs');
    const { APP_FILE } = require('./harness');
    const src = require('./harness').appSource();
    // The pipeline lives in Scheduler.optimizeWeek (run in workers or on the page).
    const run = src.slice(src.indexOf('async optimizeWeek('));
    assert.match(run.slice(0, run.indexOf('\n  },\n')), /this\.relocateForTime\(/,
      'the week pipeline must run it');
    const app = src.slice(src.indexOf('async runAndNotify()'));
    assert.match(app.slice(0, app.indexOf('\n  },\n')), /_optimizeParallel\(|Scheduler\.optimizeWeek\(/, 'and the app must run that pipeline');
    const refine = src.slice(src.indexOf('async refineExcept('));
    assert.match(refine.slice(0, refine.indexOf('\n  },\n')), /this\.relocateForTime\(/,
      'and so must the short refinement after a gap is filled by hand');
  });
});

// ---------------------------------------------------------------------------
// Offering the move by hand, and saying why when it cannot be done
// ---------------------------------------------------------------------------

describe('the gap sheet offers to send the lesson after the gap to another day', () => {
  // The automatic pass did not move Κυριάκος off Wednesday, and the user knows
  // he fits on Tuesday because they have put him there in real life. Whatever
  // the automatic pass decides, the person should be able to do it in a tap —
  // and when it cannot be done, the sheet should say why, since a refusal
  // nobody can explain is indistinguishable from a bug.

  function world(over = {}) {
    const app = loadApp();
    const S = app.Scheduler;
    const cfg = settings({ workDays: [2, 3],
      dayHours: { 2: { start: '15:00', end: '22:00' }, 3: { start: '15:00', end: '22:00' } } });
    const mk = (id, days, from = '15:00') => student(id, { days, lessonDuration: 60,
      window: { start: from, end: '22:00' } });
    const sts = [mk('u', [2]), mk('v', [2]), mk('a', [3]), mk('b', [3]), mk('k', [2, 3])];
    sts[4].availability[3] = { on: true, start: '20:00', end: '22:00', windows: [[1200, 1320]] };
    const coords = { home: { lat: 38.240, lon: 21.730 } };
    sts.forEach((s, i) => { coords[s.id] = { lat: 38.2405 + i / 4000, lon: 21.7305 + i / 4000 }; });
    app.setState({ coords, students: sts, settings: cfg, jobs: [],
      travelMatrix: null, travelMatrixPeak: null, travelMatrixOffPeak: null });
    const sched = {
      2: [slot('u', '15:00', '16:00', { address: 'addr-u' }), slot('v', '16:05', '17:05', { address: 'addr-v' })],
      3: [slot('a', '17:11', '18:11', { address: 'addr-a' }), slot('b', '18:14', '19:14', { address: 'addr-b' }),
          slot('k', '20:00', '21:00', { address: 'addr-k' })],
    };
    return { app, S, cfg, sts, sched };
  }
  const gap = (S) => [S.toMin('19:14'), S.toMin('20:00')];
  const relocs = (S, sched, sts, cfg) => Array.from(S.gapCandidates(sched, sts, cfg, 3, ...gap(S)))
    .filter(c => c.kind === 'relocate');

  test('the lesson after the gap is offered on the other day', () => {
    const { S, cfg, sts, sched } = world();
    const r = relocs(S, sched, sts, cfg);
    assert.equal(r.length, 1);
    assert.equal(r[0].studentId, 'k');
    assert.equal(r[0].toDay, 2);
    assert.equal(r[0].cheaper, true, 'it saves the wait, so it is marked as the better week');
  });

  test('choosing it moves him, and nobody is lost or broken', () => {
    const { S, cfg, sts, sched } = world();
    const placed = S.countTotal(sched);
    const c = relocs(S, sched, sts, cfg)[0];
    assert.equal(S.applyGapCandidate(sched, sts, cfg, 3, c), true);
    assert.ok(sched[2].some(x => x.studentId === 'k'));
    assert.ok(!sched[3].some(x => x.studentId === 'k'));
    assert.equal(S.countTotal(sched), placed);
    assert.deepStrictEqual(Array.from(auditSchedule(S, sched, sts, cfg)), []);
  });

  test('a move the scheduler would not make on price is still offered, and marked so', () => {
    // The person may know something the price does not. Waiting is priced at
    // almost nothing here, so the automatic pass declines — but it is legal.
    const { S, cfg, sts, sched } = world();
    S.IDLE_KM_PER_MIN = 0.001;
    const r = relocs(S, sched, sts, cfg);
    assert.equal(r.length, 1, 'legal, so it must still be on the list');
    assert.equal(r[0].cheaper, false);
  });

  test('when he is not free on the other day, the sheet says so', () => {
    const { S, cfg, sts, sched } = world();
    sts.find(x => x.id === 'k').availability[2] = { on: false };
    const list = S.gapCandidates(sched, sts, cfg, 3, ...gap(S));
    assert.equal(Array.from(list).filter(c => c.kind === 'relocate').length, 0);
    assert.deepStrictEqual(Array.from(list.relocateNotes).map(n => [n.toDay, n.reason]), [[2, 'unavailable']]);
    assert.equal(list.afterName, 'k');
  });

  test('when the other day has no room, the sheet says that instead', () => {
    const { S, cfg, sts, sched } = world();
    cfg.dayHours[2] = { start: '15:00', end: '17:30' };
    const list = S.gapCandidates(sched, sts, cfg, 3, ...gap(S));
    assert.deepStrictEqual(Array.from(list.relocateNotes).map(n => [n.toDay, n.reason]), [[2, 'noroom']]);
  });

  test('when he is already on the other day, the sheet says that', () => {
    const { S, cfg, sts, sched } = world();
    sched[2].push(slot('k', '17:10', '17:40', { address: 'addr-k', duration: 30 }));
    const list = S.gapCandidates(sched, sts, cfg, 3, ...gap(S));
    assert.deepStrictEqual(Array.from(list.relocateNotes).map(n => [n.toDay, n.reason]), [[2, 'already']]);
  });

  test('a lesson shared with someone is not offered as a move on one occupant', () => {
    const mk = (id, days) => student(id, { days, lessonDuration: 60, window: { start: '15:00', end: '22:00' } });
    const { S, cfg, sts, sched } = world();
    sts.find(x => x.id === 'b').availability[2] = { on: true, start: '15:00', end: '22:00', windows: [[900, 1320]] };
    const k = sched[3].find(x => x.studentId === 'k');
    k.pairedStudentId = 'b'; k.isGroup = true; k.groupMemberIds = ['k', 'b'];
    assert.equal(relocs(S, sched, sts, cfg).length, 0);
  });

  test('an offer that no longer holds is refused when chosen', () => {
    const { S, cfg, sts, sched } = world();
    const c = relocs(S, sched, sts, cfg)[0];
    // Somebody moves him first.
    sched[3] = sched[3].filter(x => x.studentId !== 'k');
    const before = JSON.stringify(sched);
    assert.equal(S.applyGapCandidate(sched, sts, cfg, 3, c), false);
    assert.equal(JSON.stringify(sched), before);
  });

  test('the sheet shows the move and the reasons in the words the user reads', () => {
    const { app, S, cfg, sts, sched } = world();
    app.state.schedule = sched;
    const boxes = {};
    app.ctx.document.getElementById = (id) => (boxes[id] = boxes[id] ||
      { textContent: '', innerHTML: '', classList: { add() {}, remove() {} } });
    app.App.openGapFill(3, '19:14', '20:00');
    assert.match(boxes['gap-list'].innerHTML, /k · 1[67]:\d\d/, 'the offer is on the sheet');
    assert.match(boxes['gap-list'].innerHTML, /Τρίτη/, 'and says which day');

    // And with him unable to go: the reason, not an empty list.
    sts.find(x => x.id === 'k').availability[2] = { on: false };
    app.App.openGapFill(3, '19:14', '20:00');
    assert.match(boxes['gap-list'].innerHTML, /δεν είναι διαθέσιμος/,
      'a refusal with no explanation is indistinguishable from a bug');
  });

  test('choosing it from the sheet pins the day he lands on for the refinement', async () => {
    const { app, S, cfg, sts, sched } = world();
    app.state.schedule = sched;
    const pinned = [];
    S.refineExcept = async (...a) => { pinned.push(a[3]); return { adopted: false }; };
    const list = S.gapCandidates(sched, sts, cfg, 3, ...gap(S));
    app.state._gapFill = { day: 3, cands: Array.from(list) };
    const idx = Array.from(list).findIndex(c => c.kind === 'relocate');
    app.App.applyGapFill(idx);
    await new Promise(r => setTimeout(r, 30));
    assert.deepStrictEqual(pinned, [2], 'the refinement must leave the day he was put on alone');
  });

  test('choosing it closes up the day he left, and the day he arrived on', async () => {
    // Taking him off Wednesday leaves Wednesday starting late; putting him on
    // Tuesday can leave a hole there. Both days are gathered, with him frozen
    // where the user just put him.
    const { app, S, cfg, sts, sched } = world();
    app.state.schedule = sched;
    S.refineExcept = async () => ({ adopted: false });
    const list = S.gapCandidates(sched, sts, cfg, 3, ...gap(S));
    app.state._gapFill = { day: 3, cands: Array.from(list) };
    app.App.applyGapFill(Array.from(list).findIndex(c => c.kind === 'relocate'));
    await new Promise(r => setTimeout(r, 30));
    const wed = app.state.schedule[3].slice().sort((a, b) => S.toMin(a.start) - S.toMin(b.start));
    assert.equal(wed[0].start, '15:00',
      `Wednesday should start at the top of the day now that he has left, got ${wed[0].start}`);
    assert.ok(app.state.schedule[2].some(x => x.studentId === 'k'), 'and he is on Tuesday');
  });
});

// ---------------------------------------------------------------------------
// The day planner uses the map for its drives
// ---------------------------------------------------------------------------

describe('a day\'s jobs are timed from a road matrix, not a straight line', () => {
  // The weekly matrix holds the students and the home and nothing else. A
  // day's jobs are not in it, so every leg between two of them fell through to
  // a straight line at 25 km/h: no road, no traffic, and none of the correction
  // for OSRM's optimistic times. Shown by asking about two places at the same
  // coordinates, once as students and once as jobs: 40 minutes against 5.

  const mk = (ids, secs, metres) => ({ coordIds: ids,
    durations: ids.map((_, a) => ids.map((__, b) => (a === b ? 0 : secs))),
    distances: ids.map((_, a) => ids.map((__, b) => (a === b ? 0 : metres))) });

  function world(extra = {}) {
    const app = loadApp();
    const cfg = settings({ workDays: [1, 2, 3, 4, 5], dayHours: { 1: { start: '08:00', end: '18:00' } } });
    const coords = { home: { lat: 38.24, lon: 21.73 }, s1: { lat: 38.25, lon: 21.74 },
      s2: { lat: 38.26, lon: 21.75 }, j1: { lat: 38.25, lon: 21.74 }, j2: { lat: 38.26, lon: 21.75 } };
    app.setState(Object.assign({ settings: cfg, coords, students: [student('s1'), student('s2')],
      travelMatrixPeak: mk(['home', 's1', 's2'], 40 * 60, 30000),
      travelMatrixOffPeak: mk(['home', 's1', 's2'], 40 * 60, 30000),
      travelMatrix: null, dayMatrixPeak: null, dayMatrixOffPeak: null }, extra));
    return { app, S: app.Scheduler, cfg };
  }
  const leg = (S, a, b, atMin = 17 * 60) => S.travelEstMin(a, 'x', b, 'y', 1, atMin);

  test('without a day matrix the jobs fall back to a straight line (the old behaviour)', () => {
    const { S } = world();
    assert.equal(leg(S, 's1', 's2'), 40, 'students come from the weekly matrix');
    assert.equal(leg(S, 'j1', 'j2'), 5, 'jobs are in no matrix, so a straight line');
  });

  test('with a day matrix the jobs use it', () => {
    const { S } = world({ dayMatrixPeak: mk(['home', 'j1', 'j2'], 22 * 60, 15000),
                          dayMatrixOffPeak: mk(['home', 'j1', 'j2'], 22 * 60, 15000) });
    assert.equal(leg(S, 'j1', 'j2'), 22);
    assert.equal(S.travelEstKm('j1', 'x', 'j2', 'y', 1, 17 * 60), 15, 'kilometres too');
  });

  test('the weekly matrix still answers for students, and is not disturbed', () => {
    const { S } = world({ dayMatrixPeak: mk(['home', 'j1', 'j2'], 22 * 60, 15000),
                          dayMatrixOffPeak: mk(['home', 'j1', 'j2'], 22 * 60, 15000) });
    assert.equal(leg(S, 's1', 's2'), 40);
    assert.equal(S.travelEstKm('s1', 'x', 's2', 'y', 1, 17 * 60), 30);
  });

  test('a job in neither matrix still falls back rather than failing', () => {
    const { S } = world({ dayMatrixPeak: mk(['home', 'j1', 'j2'], 22 * 60, 15000),
                          dayMatrixOffPeak: mk(['home', 'j1', 'j2'], 22 * 60, 15000) });
    const m = leg(S, 'j1', 'j9');                       // j9 was never fetched
    assert.ok(Number.isFinite(m) && m >= 1);
  });

  test('the day matrix is chosen by time of day like the weekly one', () => {
    const { S } = world({ dayMatrixPeak: mk(['home', 'j1', 'j2'], 30 * 60, 1),
                          dayMatrixOffPeak: mk(['home', 'j1', 'j2'], 10 * 60, 1) });
    assert.equal(leg(S, 'j1', 'j2', 17 * 60), 30, 'inside the rush');
    assert.equal(leg(S, 'j1', 'j2', 10 * 60), 10, 'and outside it');
  });

  test('planning a day is timed by it: the second job starts after the real drive', async () => {
    const { app, S, cfg } = world({ dayMatrixPeak: mk(['home', 'j1', 'j2'], 40 * 60, 30000),
                                    dayMatrixOffPeak: mk(['home', 'j1', 'j2'], 40 * 60, 30000) });
    const MONDAY = '2026-09-28';
    const jobs = [{ id: 'j1', name: 'A', address: 'a', durationMin: 60, date: MONDAY },
                  { id: 'j2', name: 'B', address: 'b', durationMin: 60, date: MONDAY }];
    app.setState({ jobs });
    const plan = await S.planDay(jobs, cfg, app.state.coords, MONDAY, { optimise: false });
    assert.equal(plan.stops.length, 2);
    const [a, b] = plan.stops;
    const gap = S.toMin(b.start) - S.toMin(a.end);
    assert.ok(gap >= 40, `40 minutes of driving between them, but the plan leaves ${gap}`);
  });
});

describe('loading the day matrix', () => {
  const MONDAY = '2026-09-28';
  function world(over = {}) {
    const app = loadApp();
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '08:00', end: '18:00' } } });
    const coords = Object.assign({ home: { lat: 38.24, lon: 21.73 },
      j1: { lat: 38.25, lon: 21.74 }, j2: { lat: 38.26, lon: 21.75 } }, over.coords || {});
    const jobs = over.jobs || [
      { id: 'j1', name: 'A', address: 'a', durationMin: 60, date: MONDAY },
      { id: 'j2', name: 'B', address: 'b', durationMin: 60, date: MONDAY }];
    app.setState({ settings: over.settings || cfg, coords, jobs, students: [] });
    return app;
  }
  const fake = (n) => ({ durations: Array.from({ length: n }, (_, i) => Array.from({ length: n }, (__, j) => i === j ? 0 : 600)),
                         distances: Array.from({ length: n }, (_, i) => Array.from({ length: n }, (__, j) => i === j ? 0 : 5000)) });

  test('without HERE it asks OSRM, for the home and the day\'s jobs only', async () => {
    const app = world();
    let asked = null;
    app.Router.getMatrix = async (pts) => { asked = pts; return fake(pts.length); };
    const src = await app.App.loadDayMatrix(MONDAY);
    assert.equal(src, 'osrm');
    assert.equal(asked.length, 3, 'home plus two jobs');
    assert.deepStrictEqual(Array.from(app.state.dayMatrixPeak.coordIds), ['home', 'j1', 'j2']);
  });

  test('with HERE available it asks HERE for a peak and an off-peak matrix', async () => {
    const app = world({ settings: settings({ workDays: [1], hereApiKey: 'k',
      dayHours: { 1: { start: '08:00', end: '18:00' } } }) });
    const departures = [];
    app.Router.getHereMatrix = async (pts, key, dep) => { departures.push(dep); return fake(pts.length); };
    app.Router.getMatrix = async () => { throw new Error('OSRM must not be used when HERE answers'); };
    assert.equal(await app.App.loadDayMatrix(MONDAY), 'here');
    assert.equal(departures.length, 2);
    assert.notEqual(departures[0], departures[1], 'two different times of day');
    for (const d of departures) assert.ok(new Date(d) > new Date(Date.now() - 1000), 'a future time, which HERE requires');
  });

  test('if HERE fails it falls back to OSRM, and says so', async () => {
    const app = world({ settings: settings({ workDays: [1], hereApiKey: 'k',
      dayHours: { 1: { start: '08:00', end: '18:00' } } }) });
    app.Router.getHereMatrix = async () => { throw new Error('HERE 503'); };
    app.Router.getMatrix = async (pts) => fake(pts.length);
    assert.equal(await app.App.loadDayMatrix(MONDAY), 'osrm');
  });

  test('if nothing answers it says "estimate" and leaves no half-built matrix', async () => {
    const app = world();
    app.Router.getMatrix = async () => null;
    assert.equal(await app.App.loadDayMatrix(MONDAY), 'estimate');
    assert.equal(app.state.dayMatrixPeak, null);
    assert.equal(app.state.dayMatrixOffPeak, null);
  });

  test('a job with no position is left out rather than sent to the map as nothing', async () => {
    const app = world({ coords: { j2: null } });
    let asked = null;
    app.Router.getMatrix = async (pts) => { asked = pts; return fake(pts.length); };
    await app.App.loadDayMatrix(MONDAY);
    assert.equal(asked.length, 2, 'home and the one job that has a position');
    assert.deepStrictEqual(Array.from(app.state.dayMatrixPeak.coordIds), ['home', 'j1']);
  });

  test('a stale matrix from another day is cleared before the new one is built', async () => {
    const app = world();
    app.state.dayMatrixPeak = { coordIds: ['home', 'old'], durations: [[0, 1], [1, 0]], distances: [[0, 1], [1, 0]] };
    app.Router.getMatrix = async () => null;
    await app.App.loadDayMatrix(MONDAY);
    assert.equal(app.state.dayMatrixPeak, null, 'yesterday\'s matrix must not survive a failed reload');
  });

  test('planning the day loads the matrix first, and the plan says where the times came from', async () => {
    const app = world();
    const order = [];
    app.App.loadDayMatrix = async () => { order.push('matrix'); return 'osrm'; };
    app.Scheduler.planDay = async () => { order.push('plan'); return { stops: [], unplanned: [], km: 0 }; };
    app.App.renderDayPlanner = () => {};
    app.state.planDate = MONDAY;
    await app.App.planTheDay();
    assert.deepStrictEqual(order, ['matrix', 'plan'], 'the map must be asked BEFORE the plan is drawn up');
    assert.equal(app.state.dayPlan.timesFrom, 'osrm');
  });
});

describe('the first placement already respects the road matrix', () => {
  // geoOptimize re-lays every day out, and it timed the drive between two
  // lessons with a STRAIGHT LINE: its travel helper took coordinates and so
  // could not consult a matrix at all. Against a matrix that says the legs are
  // long, the first placement was impossible — four impossible drives in five
  // lessons — and later passes repaired it. In the week that repair happened to
  // succeed; in the day planner it dropped the second job outright.

  async function place(legMin) {
    const app = loadApp({ seed: 3 });
    const S = app.Scheduler;
    const cfg = settings({ workDays: [1, 2],
      dayHours: { 1: { start: '15:00', end: '22:00' }, 2: { start: '15:00', end: '22:00' } } });
    const sts = ['a', 'b', 'c', 'd', 'e'].map(id => student(id, { days: [1, 2], lessonDuration: 60,
      window: { start: '15:00', end: '22:00' } }));
    // All close together, so the straight line says a minute or two.
    const coords = { home: { lat: 38.24, lon: 21.73 } };
    sts.forEach((s, i) => { coords[s.id] = { lat: 38.2405 + i / 4000, lon: 21.7305 + i / 4000 }; });
    const ids = ['home', ...sts.map(s => s.id)];
    const mat = { coordIds: ids,
      durations: ids.map((_, a) => ids.map((__, b) => (a === b ? 0 : legMin * 60))),
      distances: ids.map((_, a) => ids.map((__, b) => (a === b ? 0 : 9000))) };
    app.setState({ coords, students: sts, settings: cfg, jobs: [],
      travelMatrixPeak: mat, travelMatrixOffPeak: mat, travelMatrix: null });
    const r = await S.runMultiAttempt(sts, cfg, coords, 2, false);
    return { S, sts, cfg, sched: r.schedule };
  }

  for (const leg of [25, 40]) {
    test(`with ${leg}-minute drives the schedule is valid BEFORE any repair pass`, async () => {
      const { S, sts, cfg, sched } = await place(leg);
      assert.deepStrictEqual(Array.from(auditSchedule(S, sched, sts, cfg)), [],
        'the first placement must not rely on a later pass to make its drives possible');
    });
  }

  test('lessons in different places are separated by at least the real drive', async () => {
    const { S, sched } = await place(40);
    for (const d of [1, 2]) {
      const day = (sched[d] || []).slice().sort((a, b) => S.toMin(a.start) - S.toMin(b.start));
      for (let i = 1; i < day.length; i++) {
        const gap = S.toMin(day[i].start) - S.toMin(day[i - 1].end);
        assert.ok(gap >= 40, `day ${d}: ${day[i - 1].studentId} to ${day[i].studentId} leaves ${gap} min for a 40-minute drive`);
      }
    }
  });

  test('with no matrix it behaves exactly as before: the straight line', async () => {
    const app = loadApp({ seed: 3 });
    const S = app.Scheduler;
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '15:00', end: '22:00' } } });
    const sts = ['a', 'b', 'c'].map(id => student(id, { days: [1], lessonDuration: 60,
      window: { start: '15:00', end: '22:00' } }));
    const coords = { home: { lat: 38.24, lon: 21.73 } };
    sts.forEach((s, i) => { coords[s.id] = { lat: 38.2405 + i / 4000, lon: 21.7305 + i / 4000 }; });
    app.setState({ coords, students: sts, settings: cfg, jobs: [],
      travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });
    const r = await S.runMultiAttempt(sts, cfg, coords, 2, false);
    assert.equal(S.countTotal(r.schedule), 3);
    assert.deepStrictEqual(Array.from(auditSchedule(S, r.schedule, sts, cfg)), []);
  });
});

// ---------------------------------------------------------------------------
// The day planner never plans on an invented position
// ---------------------------------------------------------------------------

describe('a job with no known position is reported, not planned on a guess', () => {
  // Saving a job geocodes it in the background, and nothing checked the result.
  // A lookup that failed or had not landed left the job with no position, and
  // safeCoord quietly turned that into a position hashed from the address text
  // — somewhere in Πάτρα with no relation to where the customer is. The plan
  // was drawn up on it without a word.

  const MONDAY = '2026-09-28';
  function world(coordsOver = {}) {
    const app = loadApp();
    const cfg = settings({ workDays: [1, 2, 3, 4, 5],
      dayHours: { 1: { start: '08:00', end: '18:00' } } });
    const coords = Object.assign({ home: { lat: 38.24, lon: 21.73 },
      j1: { lat: 38.25, lon: 21.74 }, j2: { lat: 38.26, lon: 21.75 } }, coordsOver);
    const jobs = [{ id: 'j1', name: 'A', address: 'a', durationMin: 60, date: MONDAY },
                  { id: 'j2', name: 'B', address: 'b', durationMin: 60, date: MONDAY }];
    app.setState({ settings: cfg, coords, jobs, students: [], dayMatrixPeak: null, dayMatrixOffPeak: null });
    return { app, S: app.Scheduler, cfg, jobs, coords };
  }

  test('a job without a position is listed apart and not scheduled', async () => {
    const { app, S, cfg, jobs, coords } = world();
    delete coords.j2;
    const plan = await S.planDay(jobs, cfg, coords, MONDAY, { optimise: false });
    assert.deepStrictEqual(Array.from(plan.stops).map(x => x.job.id), ['j1']);
    assert.deepStrictEqual(Array.from(plan.unlocated).map(j => j.id), ['j2']);
    assert.deepStrictEqual(Array.from(plan.unplanned), [], 'it is not merely "did not fit"');
  });

  test('a null or garbage position counts as unknown', async () => {
    for (const bad of [null, {}, { lat: NaN, lon: 21 }, { lat: 'x', lon: 'y' }]) {
      const { S, cfg, jobs, coords } = world({ j2: bad });
      const plan = await S.planDay(jobs, cfg, coords, MONDAY, { optimise: false });
      assert.deepStrictEqual(Array.from(plan.unlocated).map(j => j.id), ['j2'], JSON.stringify(bad));
    }
  });

  test('when nobody has a position there is nothing to plan and every job is listed', async () => {
    const { S, cfg, jobs } = world();
    const plan = await S.planDay(jobs, cfg, { home: { lat: 38.24, lon: 21.73 } }, MONDAY, { optimise: false });
    assert.equal(plan.stops.length, 0);
    assert.equal(plan.unlocated.length, 2);
  });

  test('without a home there is nothing to measure from, and it says so', async () => {
    const { S, cfg, jobs, coords } = world();
    delete coords.home;
    const plan = await S.planDay(jobs, cfg, coords, MONDAY, { optimise: false });
    assert.equal(plan.error, 'no-home');
    assert.equal(plan.stops.length, 0, 'no plan on a home invented from the address text');
  });

  test('a full set of positions plans exactly as before', async () => {
    const { S, cfg, jobs, coords } = world();
    const plan = await S.planDay(jobs, cfg, coords, MONDAY, { optimise: false });
    assert.equal(plan.stops.length, 2);
    assert.deepStrictEqual(Array.from(plan.unlocated), []);
  });
});

describe('planning the day finds the positions first, by the same rule as the week', () => {
  const MONDAY = '2026-09-28';
  function world(over = {}) {
    const app = loadApp();
    const cfg = settings(Object.assign({ workDays: [1], homeAddress: 'Πλατεία Γεωργίου 1',
      dayHours: { 1: { start: '08:00', end: '18:00' } } }, over.settings || {}));
    const jobs = [{ id: 'j1', name: 'A', address: 'Γούναρη 58', durationMin: 60, date: MONDAY },
                  { id: 'j2', name: 'B', address: 'Κορίνθου 10', durationMin: 60, date: MONDAY },
                  { id: 'j3', name: 'C', address: '', durationMin: 60, date: MONDAY }];
    app.setState({ settings: cfg, jobs, students: [], coords: over.coords || {} });
    app.App.renderDayPlanner = () => {};
    return app;
  }

  test('a missing home and missing jobs are geocoded before planning', async () => {
    const app = world();
    const asked = [];
    app.Router.geocode = async (a) => { asked.push(a); return { lat: 38.24 + asked.length / 100, lon: 21.73 }; };
    const geo = await app.App._ensureDayCoords(MONDAY);
    assert.deepStrictEqual(asked, ['Πλατεία Γεωργίου 1', 'Γούναρη 58', 'Κορίνθου 10'],
      'the home first, then each job; the job with no address is not looked up');
    assert.equal(geo.homeOk, true);
    assert.deepStrictEqual(Array.from(geo.missing), []);
    assert.ok(app.Scheduler.validCoord(app.state.coords.j1));
  });

  test('a position that is already known is not looked up again', async () => {
    const app = world({ coords: { home: { lat: 38.2, lon: 21.7 }, j1: { lat: 38.3, lon: 21.8 } } });
    const asked = [];
    app.Router.geocode = async (a) => { asked.push(a); return { lat: 38.1, lon: 21.6 }; };
    await app.App._ensureDayCoords(MONDAY);
    assert.deepStrictEqual(asked, ['Κορίνθου 10']);
  });

  test('with HERE available it uses HERE, not Nominatim', async () => {
    const app = world({ settings: { hereApiKey: 'k' } });
    const used = [];
    app.Router.geocodeHere = async (a) => { used.push('here'); return { lat: 38.2, lon: 21.7 }; };
    app.Router.geocode = async () => { used.push('nominatim'); return null; };
    await app.App._ensureDayCoords(MONDAY);
    assert.ok(used.length >= 2);
    assert.ok(used.every(u => u === 'here'), `Nominatim was used while HERE was available: ${used}`);
  });

  test('a lookup that fails is reported as missing, and the home reported as not found', async () => {
    const app = world();
    app.Router.geocode = async () => null;
    const geo = await app.App._ensureDayCoords(MONDAY);
    assert.equal(geo.homeOk, false);
    assert.ok(geo.missing.includes('home') && geo.missing.includes('j1'));
    assert.equal(app.state.coords.j1, undefined, 'and nothing is invented in its place');
  });

  test('a lookup that throws does not stop the others', async () => {
    const app = world();
    let n = 0;
    app.Router.geocode = async () => { n++; if (n === 2) throw new Error('rate limit'); return { lat: 38.2, lon: 21.7 }; };
    const geo = await app.App._ensureDayCoords(MONDAY);
    assert.deepStrictEqual(Array.from(geo.missing), ['j1']);
    assert.ok(app.Scheduler.validCoord(app.state.coords.j2), 'the third still got its position');
  });

  test('planning refuses, with a message, when the home cannot be found', async () => {
    const app = world();
    app.Router.geocode = async () => null;
    const toasts = [];
    app.Toast.show = (m) => toasts.push(m);
    let planned = false;
    app.Scheduler.planDay = async () => { planned = true; return { stops: [], unplanned: [], unlocated: [], km: 0 }; };
    app.state.planDate = MONDAY;
    await app.App.planTheDay();
    assert.equal(planned, false, 'no plan may be drawn up without a home');
    assert.ok(toasts.some(m => /σπιτιού/.test(m)), `the person must be told: ${toasts}`);
  });

  test('positions are found BEFORE the matrix and the plan', async () => {
    const app = world();
    const order = [];
    app.App._ensureDayCoords = async () => { order.push('geocode'); return { missing: [], homeOk: true }; };
    app.App.loadDayMatrix = async () => { order.push('matrix'); return 'osrm'; };
    app.Scheduler.planDay = async () => { order.push('plan'); return { stops: [], unplanned: [], unlocated: [], km: 0 }; };
    app.state.planDate = MONDAY;
    await app.App.planTheDay();
    assert.deepStrictEqual(order, ['geocode', 'matrix', 'plan']);
  });
});

describe('saving a job keeps its position honest', () => {
  function world() {
    const app = loadApp();
    app.setState({ settings: settings(), jobs: [], students: [],
      coords: { j1: { lat: 38.2, lon: 21.7 } } });
    app.App.renderDayPlanner = () => {};
    app.App.closeStudentDrawer = () => {};
    return app;
  }
  const form = (app, v) => {
    app.ctx.document.getElementById = (id) => (id in v)
      ? { value: v[id] } : { value: '', style: {}, classList: { add() {}, remove() {} } };
  };
  const base = { 'jb-name': 'A', 'jb-addr': 'Γούναρη 58', 'jb-dmin': '60', 'jb-dmax': '', 'jb-wfrom': '', 'jb-wto': '',
    'jb-phone': '', 'jb-service': '', 'jb-notes': '' };

  test('changing the address throws away the old position immediately', () => {
    const app = world();
    app.state.jobs = [{ id: 'j1', name: 'A', address: 'Παλιά διεύθυνση 1', durationMin: 60, date: '2026-09-28' }];
    app.state.editingJobId = 'j1';
    app.Router.geocode = () => new Promise(() => {});         // never answers
    form(app, { ...base, 'jb-addr': 'Νέα διεύθυνση 2' });
    app.App.saveJob();
    assert.equal(app.state.coords.j1, undefined,
      'a stale position is not just old, it is wrong, and must not be planned on while the lookup is pending');
  });

  test('saving without changing the address keeps the position it has', () => {
    const app = world();
    app.state.jobs = [{ id: 'j1', name: 'A', address: 'Γούναρη 58', durationMin: 60, date: '2026-09-28' }];
    app.state.editingJobId = 'j1';
    app.Router.geocode = async () => { throw new Error('no need to ask'); };
    form(app, base);
    app.App.saveJob();
    assert.deepStrictEqual(app.state.coords.j1, { lat: 38.2, lon: 21.7 });
  });

  test('the new position is looked up by the same rule as everything else', async () => {
    const app = world();
    app.state.settings.hereApiKey = 'k';
    const used = [];
    app.Router.geocodeHere = async () => { used.push('here'); return { lat: 38.5, lon: 21.9 }; };
    app.Router.geocode = async () => { used.push('nominatim'); return null; };
    form(app, base);
    app.App.saveJob();
    await new Promise(r => setTimeout(r, 30));
    assert.deepStrictEqual(used, ['here']);
    const id = app.state.jobs[0].id;
    assert.deepStrictEqual(app.state.coords[id], { lat: 38.5, lon: 21.9 });
  });

  test('a lookup that lands after the address was edited again is discarded', async () => {
    const app = world();
    let resolveFirst;
    app.Router.geocode = (a) => a === 'Πρώτη 1'
      ? new Promise(r => { resolveFirst = r; }) : Promise.resolve({ lat: 39, lon: 22 });
    form(app, { ...base, 'jb-addr': 'Πρώτη 1' });
    app.App.saveJob();
    const id = app.state.jobs[0].id;
    app.state.editingJobId = id;
    form(app, { ...base, 'jb-addr': 'Δεύτερη 2' });
    app.App.saveJob();
    await new Promise(r => setTimeout(r, 30));
    resolveFirst({ lat: 11, lon: 11 });                       // the OLD answer arrives last
    await new Promise(r => setTimeout(r, 30));
    assert.deepStrictEqual(app.state.coords[id], { lat: 39, lon: 22 },
      'the position for the address that is no longer there must not win');
  });

  test('deleting a job removes its position too', () => {
    const app = world();
    app.state.jobs = [{ id: 'j1', name: 'A', address: 'x', durationMin: 60 }];
    app.App.confirm = (title, text, cb) => cb();
    app.App.deleteJob('j1');
    assert.equal(app.state.coords.j1, undefined);
  });
});

describe('the job form finds addresses the way the student form does', () => {
  const src = require('./harness').appSource();
  function world() {
    const app = loadApp();
    app.setState({ settings: settings(), jobs: [], students: [], coords: {} });
    app.App.renderDayPlanner = () => {};
    app.App.closeStudentDrawer = () => {};
    return app;
  }
  const form = (app, v) => {
    const els = {};
    app.ctx.document.getElementById = (id) => (id in v)
      ? (els[id] = els[id] || { value: v[id], style: {} })
      : { value: '', style: {}, classList: { add() {}, remove() {} } };
    return els;
  };
  const base = { 'jb-name': 'A', 'jb-addr': '', 'jb-dmin': '60', 'jb-dmax': '', 'jb-wfrom': '', 'jb-wto': '',
    'jb-phone': '', 'jb-service': '', 'jb-notes': '' };

  test('the address field has a suggestion list, keyboard handling and a map pin', () => {
    const at = src.indexOf('id="jb-addr"');
    const chunk = src.slice(at - 200, at + 3200);
    assert.match(chunk, /data-input="App\.onAddrInput" data-input-args="\$\{jsa\(UI_VALUE, 'jb-addr-suggest'\)\}"/);
    assert.match(chunk, /data-keydown="App\.onAddrKey" data-keydown-args="\$\{jsa\(UI_EVENT, 'jb-addr-suggest'\)\}"/);
    assert.match(chunk, /id="jb-addr-suggest"/);
    assert.match(chunk, /data-click="App\.openMapPicker" data-args="\$\{jsa\('jb-addr'\)\}"/);
  });

  test('picking a suggestion fills the field and remembers the position', () => {
    const app = world();
    const els = form(app, { ...base });
    app.App.selectAddr('Γούναρη 58, Πάτρα', 38.24, 21.73, 'jb-addr-suggest');
    assert.match(els['jb-addr'].value, /Γούναρη 58/);
    assert.equal(JSON.stringify(app.App._jobAddrPendingCoord), JSON.stringify({ lat: 38.24, lon: 21.73 }));
  });

  test('the house number typed in the field survives picking a street', () => {
    const app = world();
    const els = form(app, { ...base, 'jb-addr': 'Γούναρη 58' });
    app.App.selectAddr('Γούναρη, Πάτρα', 38.24, 21.73, 'jb-addr-suggest');
    assert.match(els['jb-addr'].value, /Γούναρη 58/, 'the number the user typed is not the list\'s to drop');
  });

  test('the picked position is saved and no lookup is made', () => {
    const app = world();
    app.Router.geocode = async () => { throw new Error('should not ask'); };
    app.Router.geocodeHere = async () => { throw new Error('should not ask'); };
    form(app, { ...base, 'jb-addr': 'Γούναρη 58' });
    app.App._jobAddrPendingCoord = { lat: 38.24, lon: 21.73 };
    app.App.saveJob();
    assert.equal(JSON.stringify(app.state.coords[app.state.jobs[0].id]), JSON.stringify({ lat: 38.24, lon: 21.73 }));
    assert.equal(app.App._jobAddrPendingCoord, null, 'a pick belongs to one save only');
  });

  test('typing after picking throws the pick away', () => {
    const app = world();
    app.ctx.document.getElementById = () => ({ style: {}, innerHTML: '' });
    app.App._jobAddrPendingCoord = { lat: 1, lon: 1 };
    app.App.onAddrInput('Γούναρη 5', 'jb-addr-suggest');
    assert.equal(app.App._jobAddrPendingCoord, null);
  });

  test('the map pin sets the same pending position', () => {
    const app = world();
    form(app, { ...base });
    app.ctx.document.getElementById = (id) => id === 'jb-addr' ? { value: '' } : { style: {}, textContent: '' };
    app.Toast.show = () => {};
    app.App._mapPickerTarget = 'jb-addr';
    app.App._mapPickerCoord = { lat: 38.3, lon: 21.8 };
    app.App._mapPickerAddress = 'Κορίνθου 10, Πάτρα';
    app.App.confirmMapPicker();
    assert.equal(JSON.stringify(app.App._jobAddrPendingCoord), JSON.stringify({ lat: 38.3, lon: 21.8, src: 'pin' }),
      'a pin the person placed is marked as theirs');
    assert.equal(app.App._addrPendingCoord, null, 'not the student form\'s slot');
  });

  test('opening the form starts with no pick', () => {
    const app = world();
    app.App._jobAddrPendingCoord = { lat: 1, lon: 1 };
    try { app.App.openJobDrawer(); } catch (e) { /* DOM stubs may stop it after the reset */ }
    assert.equal(app.App._jobAddrPendingCoord, null);
  });
});

describe('reordering the stops of a planned day by hand', () => {
  const MONDAY = '2026-09-28';
  const cfgOf = () => settings({ workDays: [1], dayHours: { 1: { start: '08:00', end: '18:00' } } });

  async function planned(extraJobs, cfgOv) {
    const app = loadApp({ seed: 3 });
    const cfg = cfgOv || cfgOf();
    const list = extraJobs || [
      { id: 'a', name: 'A', address: 'a', durationMin: 60, date: MONDAY },
      { id: 'b', name: 'B', address: 'b', durationMin: 60, date: MONDAY },
      { id: 'c', name: 'C', address: 'c', durationMin: 60, date: MONDAY },
    ];
    const coords = { home: { lat: 38.240, lon: 21.730 } };
    list.forEach((j, i) => { coords[j.id] = { lat: 38.240 + i / 60, lon: 21.730 + i / 80 }; });
    app.setState({ jobs: list, settings: cfg, coords, students: [], schedule: {},
      travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });
    const plan = await app.Scheduler.planDay(list, cfg, coords, MONDAY);
    return { app, plan, cfg, coords, list };
  }
  const ids = (p) => Array.from(p.stops, x => x.job.id);

  test('a move changes the order and the times follow it', async () => {
    const { app, plan, cfg, coords } = await planned();
    const before = ids(plan);
    const r = app.Scheduler.reorderDay(plan, cfg, coords, 0, 2);
    assert.equal(r.ok, true);
    assert.deepStrictEqual(ids(r.plan), [before[1], before[2], before[0]]);
    const S = app.Scheduler;
    for (let i = 1; i < r.plan.stops.length; i++)
      assert.ok(S.toMin(r.plan.stops[i].start) >= S.toMin(r.plan.stops[i - 1].end),
        'stops must not overlap after a move');
    assert.deepStrictEqual(Array.from(r.plan.issues), []);
  });

  test('the kilometres are those of the new order, not the old', async () => {
    const { app, plan, cfg, coords } = await planned();
    const r = app.Scheduler.reorderDay(plan, cfg, coords, 0, 2);
    const slots = r.plan.stops.map(x => x.slot);
    const { cfg: dayCfg } = app.Scheduler._dayFrame(r.plan.stops.map(x => x.job), 1, cfg);
    assert.equal(r.plan.km, app.Scheduler.dayKm(slots, 1, dayCfg));
    // And a move whose order drives differently must show the difference.
    // (Which move that is depends on which of the equally short orders the
    // planner chose, so it is looked for rather than assumed.)
    let shown = false;
    for (let from = 0; from < 3 && !shown; from++) for (let to = 0; to < 3 && !shown; to++) {
      const m = app.Scheduler.reorderDay(plan, cfg, coords, from, to);
      if (m.ok && m.plan.km !== plan.km) {
        assert.equal(m.plan.km, app.Scheduler.dayKm(m.plan.stops.map(x => x.slot), 1, dayCfg));
        shown = true;
      }
    }
    assert.ok(shown, 'some move of a line of three stops must change the drive');
  });

  test('no job is lost or duplicated by a move', async () => {
    const { app, plan, cfg, coords } = await planned();
    const r = app.Scheduler.reorderDay(plan, cfg, coords, 1, 0);
    assert.deepStrictEqual(ids(r.plan).slice().sort(), ids(plan).slice().sort());
  });

  test('an order that breaks a window is refused and nothing changes', async () => {
    // X may only be seen 08:00-09:00, so it can only be first.
    const jobs = [
      { id: 'x', name: 'X', address: 'x', durationMin: 60, date: MONDAY, window: { start: '08:00', end: '09:00' } },
      { id: 'y', name: 'Y', address: 'y', durationMin: 60, date: MONDAY },
    ];
    const { app, plan, cfg, coords } = await planned(jobs);
    assert.deepStrictEqual(ids(plan), ['x', 'y']);
    const snapshot = JSON.stringify(plan.stops.map(x => [x.job.id, x.start, x.end]));
    const r = app.Scheduler.reorderDay(plan, cfg, coords, 0, 1);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'illegal');
    assert.equal(JSON.stringify(plan.stops.map(x => [x.job.id, x.start, x.end])), snapshot,
      'the plan handed in is not touched');
  });

  test('a stop that would end after closing time is refused', async () => {
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '08:00', end: '11:00' } } });
    const jobs = [
      { id: 'p', name: 'P', address: 'p', durationMin: 60, date: MONDAY },
      { id: 'q', name: 'Q', address: 'q', durationMin: 60, date: MONDAY, window: { start: '08:00', end: '09:00' } },
    ];
    const { app, plan, coords } = await planned(jobs, cfg);
    assert.equal(plan.stops.length, 2);
    const r = app.Scheduler.reorderDay(plan, cfg, coords, 0, 1);
    assert.equal(r.ok, false);
  });

  test('positions outside the list, and a move to the same place, do nothing', async () => {
    const { app, plan, cfg, coords } = await planned();
    const S = app.Scheduler;
    assert.equal(S.reorderDay(plan, cfg, coords, -1, 0).reason, 'bad-index');
    assert.equal(S.reorderDay(plan, cfg, coords, 0, 3).reason, 'bad-index');
    assert.equal(S.reorderDay(plan, cfg, coords, 0.5, 1).reason, 'bad-index');
    assert.equal(S.reorderDay(plan, cfg, coords, 1, 1).plan, plan);
  });

  test('a job that did not fit stays reported as not planned after a move', async () => {
    const jobs = [
      { id: 'a', name: 'A', address: 'a', durationMin: 60, date: MONDAY },
      { id: 'b', name: 'B', address: 'b', durationMin: 60, date: MONDAY },
      { id: 'huge', name: 'Huge', address: 'h', durationMin: 900, date: MONDAY },
    ];
    const { app, plan, cfg, coords } = await planned(jobs);
    assert.deepStrictEqual(Array.from(plan.unplanned, j => j.id), ['huge']);
    const r = app.Scheduler.reorderDay(plan, cfg, coords, 0, 1);
    assert.deepStrictEqual(Array.from(r.plan.unplanned, j => j.id), ['huge'],
      'a move must not make an unplaceable job disappear from the report');
  });

  test('the source of the travel times survives a move', async () => {
    const { app, plan, cfg, coords } = await planned();
    plan.timesFrom = 'osrm';
    const r = app.Scheduler.reorderDay(plan, cfg, coords, 0, 1);
    assert.equal(r.plan.timesFrom, 'osrm');
  });

  test('moveStop replaces the plan on success and keeps it, with a message, on refusal', async () => {
    const { app, plan } = await planned();
    const shown = [];
    app.Toast.show = (m, kind) => shown.push(kind);
    app.App.renderDayPlanner = () => {};
    app.state.dayPlan = plan;
    const first = ids(plan);
    app.App.moveStop(0, 1);
    assert.notDeepEqual(ids(app.state.dayPlan), first);
    assert.deepStrictEqual(shown, ['success']);

    const w = await planned([
      { id: 'x', name: 'X', address: 'x', durationMin: 60, date: MONDAY, window: { start: '08:00', end: '09:00' } },
      { id: 'y', name: 'Y', address: 'y', durationMin: 60, date: MONDAY },
    ]);
    w.app.Toast.show = (m, kind) => shown.push(kind);
    w.app.App.renderDayPlanner = () => {};
    w.app.state.dayPlan = w.plan;
    w.app.App.moveStop(0, 1);
    assert.equal(w.app.state.dayPlan, w.plan);
    assert.equal(shown[shown.length - 1], 'error');
  });

  test('every stop has move buttons, the first cannot go up and the last cannot go down', () => {
    const src = require('./harness').appSource();
    assert.match(src, /data-click="App\.moveStop" data-args="\$\{jsa\(i, -1\)\}"/);
    assert.match(src, /data-click="App\.moveStop" data-args="\$\{jsa\(i, 1\)\}"/);
    assert.match(src, /\$\{i===0\?'disabled':''\}/);
    assert.match(src, /\$\{i===plan\.stops\.length-1\?'disabled':''\}/);
  });
});

describe('a note becomes a job without a form', () => {
  const TODAY = '2026-09-30'; // a Wednesday
  const P = (text) => loadApp().QuickNote.parse(text, TODAY);
  const row = (r) => JSON.stringify([r.title, r.date, r.start, r.durationMin]);

  const CASES = [
    ['dentist tomorrow at 11',                   ['dentist', '2026-10-01', '11:00', null]],
    ['Οδοντίατρος αύριο στις 11',                ['Οδοντίατρος', '2026-10-01', '11:00', null]],
    ['coiffeur demain à 14h30',                  ['coiffeur', '2026-10-01', '14:30', null]],
    ['Zahnarzt morgen um 9 Uhr',                 ['Zahnarzt', '2026-10-01', '09:00', null]],
    ['meeting friday 3pm for 2 hours',           ['meeting', '2026-10-02', '15:00', 120]],
    ['κομμωτήριο μεθαύριο 10:30 για 45 λεπτά',   ['κομμωτήριο', '2026-10-02', '10:30', 45]],
    ['lunch 12:30 1.5 hours',                    ['lunch', null, '12:30', 90]],
    ['Arzt Montag 11h',                          ['Arzt', '2026-10-05', '11:00', null]],
    ['12am gym',                                 ['gym', null, '00:00', null]],
    ['call mom',                                 ['call mom', null, null, null]],
  ];
  for (const [text, want] of CASES)
    test(`reads "${text}"`, () => assert.equal(row(P(text)), JSON.stringify(want)));

  test('a house number is never a time', () => {
    assert.equal(row(P('Γούναρη 58 πλυντήριο')), JSON.stringify(['Γούναρη 58 πλυντήριο', null, null, null]));
    assert.equal(P('deliver to Ermou street 12 tomorrow').start, null);
    assert.equal(P('Γούναρη 58').start, null, 'above 23 it cannot be an hour');
  });

  test('a lone number at the end of a name is the hour: "μαγνητική 11"', () => {
    assert.equal(row(P('μαγνητική 11')), JSON.stringify(['μαγνητική', null, '11:00', null]));
    assert.equal(row(P('Μαγνητικη 11 αύριο')), JSON.stringify(['Μαγνητικη', '2026-10-01', '11:00', null]));
    assert.equal(P('καφές 9').start, '09:00');
  });

  test('zero is not an hour someone means by a bare number', () => {
    assert.equal(P('room 0').start, null);
    assert.equal(P('Γούναρη 58').start, null);
  });

  test('a number alone is not a note with a time: there is no name to attach it to', () => {
    const r = P('11');
    assert.equal(r.start, null);
    assert.equal(r.title, '11');
  });

  test('a house number after a street word stays in the title', () => {
    const r = P('Ermou street 12');
    assert.equal(r.start, null);
    assert.equal(r.title, 'Ermou street 12');
    assert.equal(P('Ermou Nr 12').start, null);
  });

  test('1 to 6 without am/pm is the afternoon, 7 to 12 is the morning or noon', () => {
    assert.equal(P('γιατρός 3').start, '15:00');
    assert.equal(P('doctor at 3').start, '15:00');
    assert.equal(P('doctor at 6:30').start, '18:30');
    assert.equal(P('doctor at 7').start, '07:00');
    assert.equal(P('doctor at 12').start, '12:00');
    assert.equal(P('doctor at 03:00').start, '03:00', 'a leading zero is a 24-hour time');
    assert.equal(P('doctor 3am').start, '03:00');
    assert.equal(P('Zahnarzt um 3 Uhr').start, '03:00', 'an explicit Uhr is taken as written');
  });

  test('a weekday said on that weekday means next week', () => {
    assert.equal(P('dentist wednesday').date, '2026-10-07');
  });

  test('an hour that does not exist is left in the title, not guessed', () => {
    const r = P('party at 25');
    assert.equal(r.start, null);
    assert.match(r.title, /25/);
  });

  test('a length outside sensible bounds is left alone', () => {
    assert.equal(P('nap for 2 min').durationMin, null);
    assert.equal(P('trip for 30 hours').durationMin, null);
  });

  test('a note that is only a day and time keeps its words as the title', () => {
    const r = P('tomorrow at 11');
    assert.equal(r.title, 'tomorrow at 11', 'an empty title would save a job with no name');
    assert.equal(r.start, '11:00');
  });

  test('an unnamed earlier job is not a place for an empty name', () => {
    const app = loadApp();
    app.setState({ settings: settings(), jobs: [{ id: 'x', name: '', address: 'Somewhere 1' }], students: [], coords: {} });
    assert.equal(app.App.rememberedPlace(''), null);
    assert.equal(app.App.rememberedPlace('   '), null);
  });

  test('an empty note gives an empty result', () => {
    assert.equal(row(P('   ')), JSON.stringify(['', null, null, null]));
  });

  function world() {
    const app = loadApp();
    app.setState({ settings: settings(), jobs: [], students: [], coords: {} });
    app.App.renderDayPlanner = () => {};
    return app;
  }
  const withBox = (app, text) => {
    app.ctx.document.getElementById = (id) => id === 'qn-text' ? { value: text } : null;
  };

  test('quickNoteAdd opens the job form filled in, and moves to that date', () => {
    const app = world();
    app.App.todayISO = () => TODAY;
    let got = null;
    app.App.openJobDrawer = (id, prefill) => { got = { id, prefill }; };
    withBox(app, 'dentist tomorrow at 11 for 30 min');
    app.App.quickNoteAdd();
    assert.equal(app.state.planDate, '2026-10-01');
    assert.equal(got.id, null);
    assert.equal(got.prefill.name, 'dentist');
    assert.equal(got.prefill.durationMin, 30);
    assert.equal(JSON.stringify(got.prefill.window), JSON.stringify({ start: '11:00', end: '11:30' }));
  });

  test('a note is never saved without the person seeing the form', () => {
    const app = world();
    app.App.todayISO = () => TODAY;
    app.App.openJobDrawer = () => {};
    withBox(app, 'dentist tomorrow at 11');
    app.App.quickNoteAdd();
    assert.equal(app.state.jobs.length, 0);
  });

  test('a place the person has been before is filled in by name', () => {
    const app = world();
    app.App.todayISO = () => TODAY;
    app.state.jobs = [{ id: 'old', name: 'Dentist', address: 'Κορίνθου 10', durationMin: 60, date: '2026-09-01' }];
    app.state.coords = { old: { lat: 38.25, lon: 21.74 } };
    let got = null;
    app.App.openJobDrawer = (id, prefill) => { got = prefill; };
    withBox(app, 'dentist tomorrow at 11');
    app.App.quickNoteAdd();
    assert.equal(got.address, 'Κορίνθου 10');
    assert.equal(JSON.stringify(got._coord), JSON.stringify({ lat: 38.25, lon: 21.74 }));
  });

  test('a name never seen before gets no invented place', () => {
    const app = world();
    app.state.jobs = [{ id: 'old', name: 'Dentist', address: 'Κορίνθου 10', durationMin: 60 }];
    assert.equal(app.App.rememberedPlace('Plumber'), null);
    assert.equal(app.App.rememberedPlace(''), null);
  });

  test('a remembered place with no known position is offered by address only', () => {
    const app = world();
    app.state.jobs = [{ id: 'old', name: 'Dentist', address: 'Κορίνθου 10', durationMin: 60 }];
    const p = app.App.rememberedPlace('DENTIST');
    assert.equal(p.address, 'Κορίνθου 10');
    assert.equal(p.coord, null);
  });

  test('the form for a note starts a NEW job, not an edit of one', () => {
    const src = require('./harness').appSource();
    assert.match(src, /state\.editingJobId = id && j \? j\.id : null;/);
    assert.match(src, /id="qn-text"/);
  });
});

describe('hours for one date, typed on the day screen', () => {
  const MONDAY = '2026-09-28';
  const jobs = [
    { id: 'a', name: 'A', address: 'a', durationMin: 60, date: MONDAY },
    { id: 'b', name: 'B', address: 'b', durationMin: 60, date: MONDAY },
    { id: 'c', name: 'C', address: 'c', durationMin: 60, date: MONDAY },
  ];
  function world() {
    const app = loadApp({ seed: 3 });
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '08:00', end: '18:00' } } });
    const coords = { home: { lat: 38.240, lon: 21.730 } };
    jobs.forEach((j, i) => { coords[j.id] = { lat: 38.240 + i / 60, lon: 21.730 + i / 80 }; });
    app.setState({ jobs: jobs.map(j => ({ ...j })), settings: cfg, coords, students: [], schedule: {} });
    return { app, cfg, coords };
  }

  test('the plan stays inside the hours given for that date', async () => {
    const { app, cfg, coords } = world();
    const plan = await app.Scheduler.planDay(jobs, cfg, coords, MONDAY, { hours: { start: '13:00', end: '16:30' } });
    assert.ok(plan.stops.length >= 1);
    for (const s of plan.stops) {
      assert.ok(app.Scheduler.toMin(s.start) >= 13 * 60, 'nothing before the day opens');
      assert.ok(app.Scheduler.toMin(s.end) <= 16 * 60 + 30, 'nothing after it closes');
    }
    assert.equal(plan.hours.start, '13:00');
    assert.equal(plan.hours.assumed, false);
  });

  test('without them the weekly hours still apply', async () => {
    const { app, cfg, coords } = world();
    const plan = await app.Scheduler.planDay(jobs, cfg, coords, MONDAY);
    assert.equal(plan.hours.start, '08:00');
    assert.equal(plan.stops.length, 3);
  });

  test('hours that end before they start are ignored, not obeyed', async () => {
    const { app, cfg, coords } = world();
    const plan = await app.Scheduler.planDay(jobs, cfg, coords, MONDAY, { hours: { start: '16:00', end: '09:00' } });
    assert.equal(plan.hours.start, '08:00');
  });

  test('a reorder keeps the date\'s own hours', async () => {
    const { app, cfg, coords } = world();
    const plan = await app.Scheduler.planDay(jobs, cfg, coords, MONDAY, { hours: { start: '13:00', end: '18:00' } });
    const r = app.Scheduler.reorderDay(plan, cfg, coords, 0, 2);
    assert.equal(r.ok, true);
    for (const s of r.plan.stops) assert.ok(app.Scheduler.toMin(s.start) >= 13 * 60);
  });

  test('typing the hours saves them as that weekday\'s hours (one source) and drops the old plan', () => {
    const { app } = world();
    app.App.renderDayPlanner = () => {};
    app.Toast.show = () => {};
    app.state.planDate = MONDAY;
    app.state.dayPlan = { date: MONDAY, stops: [] };
    app.ctx.document.getElementById = (id) => ({ 'day-h-from': { value: '10:00' }, 'day-h-to': { value: '15:00' } })[id] || null;
    app.App.setDateHours();
    assert.equal(app.state.settings.dayHours[1].start, '10:00', 'Settings show the same hours');
    assert.equal(app.state.settings.dayHours[1].end, '15:00');
    assert.equal(app.state.settings.dateHours, undefined, 'no per-date copy that could drift');
    assert.equal(app.state.dayPlan, null);
  });

  test('an end before the start is refused and nothing is saved', () => {
    const { app } = world();
    app.App.renderDayPlanner = () => {};
    const shown = [];
    app.Toast.show = (m, k) => shown.push(k);
    app.state.planDate = MONDAY;
    app.ctx.document.getElementById = (id) => ({ 'day-h-from': { value: '15:00' }, 'day-h-to': { value: '10:00' } })[id] || null;
    app.App.setDateHours();
    assert.equal(app.state.settings.dateHours, undefined);
    assert.deepStrictEqual(shown, ['error']);
  });

  test('the screen shows the weekday\'s hours; an old per-date copy no longer overrides them', () => {
    const { app } = world();
    assert.equal(app.App.dateHoursFor(MONDAY).start, '08:00');
    app.state.settings.dateHours = { [MONDAY]: { start: '11:00', end: '14:00' } };
    assert.equal(app.App.dateHoursFor(MONDAY).start, '08:00');
  });

  test('planTheDay hands the date\'s hours to the planner', async () => {
    const { app } = world();
    app.state.planDate = MONDAY;
    app.state.settings.dayHours[1] = { start: '13:00', end: '18:00' };
    app.App._ensureDayCoords = async () => ({ missing: [], homeOk: true });
    app.App.loadDayMatrix = async () => 'estimate';
    app.App.renderDayPlanner = () => {};
    app.Toast.show = () => {};
    await app.App.planTheDay();
    assert.ok(app.state.dayPlan.stops.length >= 1);
    for (const s of app.state.dayPlan.stops) assert.ok(app.Scheduler.toMin(s.start) >= 13 * 60);
  });
});

describe('errands: the day for people who are not at work', () => {
  const MONDAY = '2026-09-28';
  function world(extra) {
    const app = loadApp({ seed: 3 });
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '08:00', end: '12:00' } },
      blockedSlots: [{ day: 1, start: '18:00', end: '19:00', reason: '' }], ...(extra || {}) });
    const jobs = [
      { id: 'w1', name: 'Work A', address: 'a', durationMin: 60, date: MONDAY },
      { id: 'e1', name: 'Pharmacy', address: 'p', durationMin: 30, date: MONDAY, kind: 'errand' },
      { id: 'e2', name: 'Bank', address: 'b', durationMin: 30, date: MONDAY, kind: 'errand' },
      { id: 'e3', name: 'Post office', address: 'o', durationMin: 30, date: '2026-09-29', kind: 'errand' },
    ];
    const coords = { home: { lat: 38.240, lon: 21.730 } };
    jobs.forEach((j, i) => { coords[j.id] = { lat: 38.240 + i / 80, lon: 21.730 + i / 90 }; });
    app.setState({ jobs, settings: cfg, coords, students: [], schedule: {}, planDate: MONDAY });
    app.App.renderDayPlanner = () => {};
    app.App._ensureDayCoords = async () => ({ missing: [], homeOk: true });
    app.App.loadDayMatrix = async () => 'estimate';
    app.Toast.show = () => {};
    return app;
  }
  const names = (l) => Array.from(l, j => j.name).sort();

  test('work and errands are separate lists', () => {
    const app = world();
    app.state.scheduleMode = 'day';
    assert.deepStrictEqual(names(app.App.jobsFor(MONDAY)), ['Work A']);
    app.state.scheduleMode = 'errands';
    assert.deepStrictEqual(names(app.App.jobsFor(MONDAY)), ['Bank', 'Pharmacy']);
  });

  test('an errand day reads the same working hours as the work day (one source)', () => {
    const app = world();
    app.state.scheduleMode = 'errands';
    const e = app.App.dateHoursFor(MONDAY);
    app.state.scheduleMode = 'day';
    assert.deepStrictEqual(e, app.App.dateHoursFor(MONDAY));
  });

  test('errands are planned after working hours end, and past the work blocked slots', async () => {
    const app = world();
    app.state.scheduleMode = 'errands';
    app.state.settings.dateHours = { ['e:' + MONDAY]: { start: '17:30', end: '20:00' } };
    await app.App.planTheDay();
    const p = app.state.dayPlan;
    assert.equal(p.errand, true);
    assert.equal(p.stops.length, 2, 'the 18:00 work block must not stop errands');
    for (const s of p.stops) assert.ok(app.Scheduler.toMin(s.end) <= 20 * 60);
    assert.deepStrictEqual(names(p.stops.map(x => x.job)), ['Bank', 'Pharmacy']);
  });

  test('the work day still respects its blocked slots', async () => {
    const app = world();
    app.state.scheduleMode = 'day';
    app.state.settings.blockedSlots = [{ day: 1, start: '08:00', end: '12:00', reason: '' }];
    await app.App.planTheDay();
    assert.equal(app.state.dayPlan.stops.length, 0, 'the whole work day is blocked');
  });

  test('a reorder of an errand day keeps ignoring work breaks', async () => {
    const app = world();
    app.state.scheduleMode = 'errands';
    app.state.settings.blockedSlots = [{ day: 1, start: '09:00', end: '20:00', reason: '' }];
    await app.App.planTheDay();
    const p = app.state.dayPlan;
    assert.equal(p.stops.length, 2);
    const r = app.Scheduler.reorderDay(p, app.state.settings, app.state.coords, 0, 1);
    assert.equal(r.ok, true);
    assert.equal(r.plan.errand, true);
  });

  test('a saved errand is marked as one; a saved work job is not', async () => {
    const app = world();
    app.App.closeStudentDrawer = () => {};
    const els = { 'jb-name': 'Milk', 'jb-addr': '', 'jb-dmin': '30', 'jb-dmax': '', 'jb-wfrom': '', 'jb-wto': '' };
    app.ctx.document.getElementById = (id) => id in els ? { value: els[id] } : { value: '', style: {}, classList: { add() {}, remove() {} } };
    app.state.scheduleMode = 'errands';
    app.state.editingJobId = null;
    app.App.saveJob();
    await new Promise(r => setTimeout(r, 5));      // job ids are made from the clock
    app.state.scheduleMode = 'day';
    app.state.editingJobId = null;
    els['jb-name'] = 'Fix sink';
    app.App.saveJob();
    const milk = app.state.jobs.find(j => j.name === 'Milk');
    const sink = app.state.jobs.find(j => j.name === 'Fix sink');
    assert.equal(milk.kind, 'errand');
    assert.notEqual(sink.kind, 'errand');
  });

  test('a note in the errands tab defaults to 30 minutes, at work to 60', () => {
    const app = world();
    app.App.todayISO = () => MONDAY;
    const got = [];
    app.App.openJobDrawer = (id, pre) => got.push(pre.durationMin);
    app.ctx.document.getElementById = (id) => id === 'qn-text' ? { value: 'milk' } : null;
    app.state.scheduleMode = 'errands';
    app.App.quickNoteAdd();
    app.state.scheduleMode = 'day';
    app.App.quickNoteAdd();
    assert.deepStrictEqual(got, [30, 60]);
  });

  test('a plan made for work is not shown on the errands tab', () => {
    const src = require('./harness').appSource();
    assert.match(src, /!!state\.dayPlan\.errand === this\.isErrands\(\)/);
  });

  test('Day holds the day and the errands; Week is in the bottom bar; errands render the day screen', () => {
    const app = world();
    app.state.scheduleMode = 'errands';
    const html = app.App._modeTabsHtml();
    const calls = require('./harness').uiCalls(html);
    for (const k of ["'day'", "'errands'"]) assert.ok(calls.includes(`setScheduleMode(${k})`), k);
    assert.ok(!calls.includes("setScheduleMode('week')"));
    app.state.scheduleMode = 'week';
    assert.equal(app.App._modeTabsHtml(), '');
    const nav = require('fs').readFileSync(require('path').join(__dirname, '..', 'routiq.html'), 'utf8');
    for (const k of ['home', 'schedule-day', 'schedule-week', 'students']) assert.ok(nav.includes(`data-screen="${k}"`), k);
    assert.ok(!nav.includes('data-screen="settings"'), 'settings: from the profile button, not the bar');
    const src = require('./harness').appSource();
    assert.match(src, /if\(state\.scheduleMode === 'day' \|\| state\.scheduleMode === 'errands'\) return this\.renderDayPlanner\(\);/,
      'the test harness stubs renderSchedule, so the routing is checked in the source');
    app.App.setScheduleMode('nonsense');
    assert.equal(app.state.scheduleMode, 'week');
  });

  test('choosing the errands tab keeps it', () => {
    const app = world();
    app.App.setScheduleMode('errands');
    assert.equal(app.state.scheduleMode, 'errands');
    app.App.setScheduleMode('day');
    assert.equal(app.state.scheduleMode, 'day');
  });

  test('an errand day where nothing could be planned is still an errand day', async () => {
    const app = world();
    app.state.scheduleMode = 'errands';
    delete app.state.coords.e1; delete app.state.coords.e2;   // no positions: planDay returns early
    await app.App.planTheDay();
    assert.equal(app.state.dayPlan.errand, true, 'or the screen would hide it as a work plan');
  });

  test('moving a job to the next day changes its date and clears the plan', () => {
    const app = world();
    app.state.dayPlan = { date: MONDAY, stops: [] };
    app.App.moveJobDay('e1', 1);
    assert.equal(app.state.jobs.find(j => j.id === 'e1').date, '2026-09-29');
    assert.equal(app.state.dayPlan, null);
    app.App.moveJobDay('nobody', 1);
  });

  test('the day map is drawn from home and the stops in order, skipping unknown positions', () => {
    const app = world();
    const marks = [];
    const line = [];
    app.App._googleMapUpdate = (_el, opts) => {
      marks.push(...(opts.markers || []).map(m => m.label || ''));
      if(opts.polyline) line.push(opts.polyline.length);
      return Promise.resolve({});
    };
    app.ctx.document.getElementById = (id) => id === 'day-map' ? {} : null;
    delete app.state.coords.e2;
    const plan = { date: MONDAY, stops: [
      { job: { id: 'e1', name: 'Pharmacy' } }, { job: { id: 'e2', name: 'Bank' } }, { job: { id: 'w1', name: 'Work A' } }] };
    app.App._drawDayMap(plan);
    assert.deepStrictEqual(marks, ['', '1', '3']);
    assert.deepStrictEqual(line, [4], 'home, two known stops, and back home');
  });

  test('no map library or no container is not an error', () => {
    const app = world();
    app.App._drawDayMap({ date: MONDAY, stops: [] });
    app.ctx.document.getElementById = () => null;
    app.App._drawDayMap({ date: MONDAY, stops: [{ job: { id: 'e1' } }] });
  });
});

describe('Google Maps opens the leg from the previous stop, and wrong towns are flagged', () => {
  function world() {
    const app = loadApp();
    app.setState({ settings: settings({ homeAddress: 'Home St 1' }),
      jobs: [{ id: 'a', name: 'A', address: 'Addr A' }, { id: 'b', name: 'B', address: 'Addr B' }, { id: 'c', name: 'C', address: 'Addr C' }],
      students: [], schedule: {},
      coords: { home: { lat: 38.24, lon: 21.73 }, a: { lat: 38.25, lon: 21.74 }, b: { lat: 38.26, lon: 21.75 } } });
    const opened = [];
    app.ctx.window.open = (u) => opened.push(u);
    app.Toast.show = () => {};
    return { app, opened };
  }
  const q = (u) => Object.fromEntries(new (require('url').URL)(u).searchParams);

  test('the URL carries both the start and the destination', () => {
    const { app } = world();
    const u = app.App.buildGoogleLegUrl({ id: 'a', address: 'Addr A' }, { id: 'b', address: 'Addr B' });
    assert.equal(q(u).origin, '38.25,21.74');
    assert.equal(q(u).destination, '38.26,21.75');
    assert.equal(q(u).travelmode, 'driving');
  });

  test('without a start it is a destination-only link', () => {
    const { app } = world();
    const u = app.App.buildGoogleLegUrl(null, { id: 'b', address: 'Addr B' });
    assert.equal(q(u).origin, undefined);
    assert.equal(q(u).destination, '38.26,21.75');
  });

  test('a stop without any position or address gives no link', () => {
    const { app } = world();
    assert.equal(app.App.buildGoogleLegUrl(null, { id: 'zz', address: '' }), null);
  });

  test('the second stop of the day is reached from the first, the first from where I am', () => {
    const { app, opened } = world();
    app.state.dayPlan = { date: 'd', stops: [{ job: app.state.jobs[0] }, { job: app.state.jobs[1] }] };
    app.App.openJobInMaps('b');
    app.App.openJobInMaps('a');
    assert.equal(q(opened[0]).origin, '38.25,21.74');
    assert.equal(q(opened[1]).origin, undefined, 'no start: Google uses the phone\'s position');
  });

  test('a job that is not in the plan opens with no start', () => {
    const { app, opened } = world();
    app.state.dayPlan = { date: 'd', stops: [] };
    app.App.openJobInMaps('b');
    assert.equal(q(opened[0]).origin, undefined);
  });

  test('the weekly route does the same', () => {
    const { app, opened } = world();
    const S = app.Scheduler;
    app.state.students = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }];
    app.state.schedule = { 1: [
      { studentId: 'a', studentName: 'A', address: 'Addr A', start: '09:00', end: '10:00', duration: 60, mergedCount: 1 },
      { studentId: 'b', studentName: 'B', address: 'Addr B', start: '11:00', end: '12:00', duration: 60, mergedCount: 1 }] };
    app.App.openStopInMaps(1, 1);
    app.App.openStopInMaps(1, 0);
    assert.equal(q(opened[0]).origin, '38.25,21.74');
    assert.equal(q(opened[1]).origin, undefined);
  });

  test('a stop far from home is flagged, with the distance', () => {
    const { app } = world();
    app.state.coords.far = { lat: 37.98, lon: 23.72 };     // Athens
    assert.ok(app.App.suspiciousDistanceKm('far') > 150);
    assert.equal(app.App.suspiciousDistanceKm('a'), 0);
  });

  test('no position, or no home, is not called suspicious', () => {
    const { app } = world();
    assert.equal(app.App.suspiciousDistanceKm('nobody'), 0);
    delete app.state.coords.home;
    app.state.coords.far = { lat: 37.98, lon: 23.72 };
    assert.equal(app.App.suspiciousDistanceKm('far'), 0);
  });

  test('the day plan shows the warning on the stop', () => {
    const src = require('./harness').appSource();
    assert.match(src, /this\.suspiciousDistanceKm\(x\.job\.id\) \?/);
  });
});

describe('opening a leg in the Maps app itself', () => {
  function world(ua, platform) {
    const app = loadApp();
    app.setState({ settings: settings(), jobs: [{ id: 'a', name: 'A', address: 'Addr A' }, { id: 'b', name: 'B', address: 'Addr B' }],
      students: [], schedule: {},
      coords: { home: { lat: 38.24, lon: 21.73 }, a: { lat: 38.25, lon: 21.74 }, b: { lat: 38.26, lon: 21.75 } } });
    const opened = [], timers = [], shown = [];
    app.ctx.navigator = { userAgent: ua, platform: platform || '', maxTouchPoints: 0 };
    app.ctx.window.open = (u) => opened.push(u);
    app.ctx.window.location = { href: '' };
    app.ctx.setTimeout = (f, ms) => { timers.push({ f, ms }); return 1; };
    app.ctx.document.hidden = false;
    app.Toast.show = (m, k) => shown.push(k);
    return { app, opened, timers, shown, loc: () => app.ctx.window.location.href };
  }
  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)';
  const ANDROID = 'Mozilla/5.0 (Linux; Android 14)';
  const A = { id: 'a', address: 'Addr A' }, B = { id: 'b', address: 'Addr B' };

  test('the app link asks for driving directions between the two points', () => {
    const { app } = world(IPHONE);
    const u = app.App.buildGoogleAppUrl(A, B);
    assert.ok(u.startsWith('comgooglemaps://?'));
    const p = Object.fromEntries(new (require('url').URL)(u.replace('comgooglemaps://', 'https://x/')).searchParams);
    assert.equal(p.saddr, '38.25,21.74');
    assert.equal(p.daddr, '38.26,21.75');
    assert.equal(p.directionsmode, 'driving');
  });

  test('the first stop has no saddr, so the app starts from where the phone is', () => {
    const { app } = world(IPHONE);
    assert.ok(!app.App.buildGoogleAppUrl(null, B).includes('saddr'));
  });

  test('a stop with nothing to go to gives no app link', () => {
    const { app } = world(IPHONE);
    assert.equal(app.App.buildGoogleAppUrl(null, { id: 'zz', address: '' }), null);
  });

  test('on iPhone only the app is opened: no web link, and no timer that could open one later', () => {
    const { app, opened, timers, loc } = world(IPHONE);
    app.App.openLegInMaps(A, B);
    assert.ok(loc().startsWith('comgooglemaps://'));
    assert.deepStrictEqual(opened, []);
    assert.equal(timers.length, 0, 'iOS keeps the page in front while it asks; a fallback would fire beside the question');
  });

  test('an iPad that presents itself as a Mac is still iOS', () => {
    const { app, loc } = world('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'MacIntel');
    app.ctx.navigator.maxTouchPoints = 5;
    app.App.openLegInMaps(A, B);
    assert.ok(loc().startsWith('comgooglemaps://'));
  });

  test('on Android the Maps app opens straight into navigation, no browser tab', () => {
    const { app, opened, timers, loc } = world(ANDROID);
    app.App.openLegInMaps(A, B);
    assert.equal(opened.length, 0);
    assert.ok(loc().startsWith('intent://navigation?q=38.26%2C21.75'), loc());
    assert.ok(loc().includes('package=com.google.android.apps.maps'));
    assert.equal(timers.length, 0);
  });

  test('on a computer the web link is opened and no scheme is tried', () => {
    const { app, opened, loc } = world('Mozilla/5.0 (X11; Linux x86_64)');
    app.App.openLegInMaps(A, B);
    assert.equal(opened.length, 1);
    assert.equal(loc(), '');
  });

  test('with nowhere to go, the person is told and nothing is opened', () => {
    const { app, opened, shown, loc } = world(IPHONE);
    app.App.openLegInMaps(null, { id: 'zz', address: '' });
    assert.deepStrictEqual(shown, ['error']);
    assert.deepStrictEqual(opened, []);
    assert.equal(loc(), '');
  });
});

describe('Google Maps is singleton and the day map zooms to the stops', () => {
  const fs = require('fs'), path = require('path');
  const root = path.join(__dirname, '..');
  const html = require('./harness').appSource();

  test('Google Maps loads through runtime config, not a hardcoded key', () => {
    assert.match(html, /google-maps-config\.js/);
    assert.match(html, /ROUTEPAL_GOOGLE_MAPS_API_KEY/);
    assert.ok(!/ROUTEPAL_GOOGLE_MAPS_API_KEY\s*=\s*['"][^'"]+['"]/i.test(html), 'no literal key in HTML');
  });

  test('the service worker cache was renewed for the Google Maps migration', () => {
    const v = fs.readFileSync(path.join(root, 'sw.js'), 'utf8').match(/const CACHE = 'routepal-v(\d+)'/);
    assert.ok(v && Number(v[1]) >= 4, 'the cache must be renewed beyond the old Leaflet assets');
  });

  test('the map is fitted to the stops even when home is far away', () => {
    const app = loadApp();
    app.setState({ settings: settings(), jobs: [], students: [], schedule: {},
      coords: { home: { lat: 37.98, lon: 23.72 }, a: { lat: 38.25, lon: 21.74 }, b: { lat: 38.26, lon: 21.75 } } });
    let fitted = null;
    app.App._googleMapUpdate = (_el, opts) => { fitted = opts.fitBounds; return Promise.resolve({}); };
    app.ctx.document.getElementById = (id) => id === 'day-map' ? {} : null;
    app.App._drawDayMap({ stops: [{ job: { id: 'a', name: 'A' } }, { job: { id: 'b', name: 'B' } }] });
    assert.equal(JSON.stringify(fitted), JSON.stringify([{lat:38.25,lon:21.74},{lat:38.26,lon:21.75}]),
      'Athens as home must not stretch the view');
  });

  test('with no stop positions the map still opens, on home', () => {
    const app = loadApp();
    app.setState({ settings: settings(), jobs: [], students: [], schedule: {}, coords: { home: { lat: 38.24, lon: 21.73 } } });
    let view = null, fitted = null;
    app.App._googleMapUpdate = (_el, opts) => {
      view = [opts.center, opts.zoom];
      fitted = opts.fitBounds;
      return Promise.resolve({});
    };
    app.ctx.document.getElementById = (id) => id === 'day-map' ? {} : null;
    app.App._drawDayMap({ stops: [{ job: { id: 'nowhere', name: 'X' } }] });
    assert.equal(JSON.stringify(fitted), JSON.stringify([{lat:38.24,lon:21.73}]));
    assert.equal(JSON.stringify(view), JSON.stringify([{lat:38.24,lon:21.73},12]));
  });

});

describe('refineWeek: fit the lessons that are out, then win the kilometres back', () => {
  const H = { lat: 38.2466, lon: 21.7346 };
  function world(sts, cfg, coords) {
    const app = loadApp({ seed: 5 });
    app.setState({ students: sts, settings: cfg, coords: coords || cityCoords(sts),
      travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });
    return app;
  }
  const km = (S, sch, cfg) => cfg.workDays.reduce((a, d) => a + ((sch[d] || []).length ? S.dayKm(sch[d], d, cfg) : 0), 0);

  test('bestDayOrder finds the cheapest legal order, which the given one is not', () => {
    const sts = ['a', 'b', 'c'].map(id => student(id, { days: [1] }));
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '15:00', end: '22:00' } } });
    // a and c sit together far east; b is next to home. Visiting a, b, c doubles back.
    const coords = { home: H, a: { lat: H.lat, lon: H.lon + 0.06 }, b: { lat: H.lat, lon: H.lon + 0.005 },
      c: { lat: H.lat + 0.003, lon: H.lon + 0.06 } };
    const app = world(sts, cfg, coords), S = app.Scheduler;
    const given = [slot('a', '15:00', '16:00'), slot('b', '16:30', '17:30'), slot('c', '18:00', '19:00')];
    const r = S.bestDayOrder(given, 1, sts, cfg);
    let brute = Infinity;
    for (const p of [[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]]) {
      const laid = S.relayoutDay(p.map(i => given[i]), 1, sts, cfg);
      if (laid) brute = Math.min(brute, S.dayCost(laid, 1, cfg));
    }
    assert.ok(Math.abs(r.cost - brute) < 1e-6, `exact search ${r.cost} must equal the brute-force best ${brute}`);
    assert.ok(r.cost < S.dayCost(S.relayoutDay(given, 1, sts, cfg), 1, cfg));
    assert.equal(S.verifySchedule({ 1: r.laid }, sts, cfg).length, 0);
  });

  test('bestDayOrder says no when no order is legal', () => {
    const sts = [student('a', { days: [1], window: { start: '15:00', end: '16:00' } }),
                 student('b', { days: [1], window: { start: '15:00', end: '16:00' } })];
    const cfg = settings({ workDays: [1] });
    const S = world(sts, cfg).Scheduler;
    assert.equal(S.bestDayOrder([slot('a', '15:00', '16:00'), slot('b', '15:00', '16:00')], 1, sts, cfg), null);
  });

  test('a lesson that fits nowhere gets in by moving another lesson to a different day', async () => {
    const cfg = settings({ workDays: [1, 2], dayHours: { 1: { start: '17:00', end: '19:00' }, 2: { start: '17:00', end: '19:00' } } });
    const A = student('A', { days: [1], window: { start: '17:00', end: '18:00' } });   // Monday 17-18 only
    const B = student('B', { days: [1, 2], window: { start: '17:00', end: '19:00' } });
    const sts = [A, B];
    const app = world(sts, cfg), S = app.Scheduler;
    const sch = { 1: [slot('B', '17:00', '18:00')], 2: [] };
    assert.equal(S.bestDayOrder(S._byStart(sch[1]).concat([S._lessonSlot(A)]), 1, sts, cfg), null,
      'precondition: A cannot simply be added to Monday');
    const r = await S.ejectionChains(sch, sts, cfg, 3000);
    assert.equal(r.added, 1);
    assert.ok(sch[1].some(x => x.studentId === 'A'), 'A on Monday');
    assert.ok(sch[2].some(x => x.studentId === 'B'), 'B moved to Tuesday');
    assert.equal(S.verifySchedule(sch, sts, cfg).length, 0);
    assert.equal(auditSchedule(S, sch, sts, cfg).length, 0, 'and the independent audit agrees');
  });

  test('chains never move a pair, a group or a merged block', async () => {
    const cfg = settings({ workDays: [1, 2], dayHours: { 1: { start: '17:00', end: '19:00' }, 2: { start: '17:00', end: '19:00' } } });
    const A = student('A', { days: [1], window: { start: '17:00', end: '18:00' } });
    const B = student('B', { days: [1, 2], window: { start: '17:00', end: '19:00' }, pairedWith: 'C' });
    const C = student('C', { days: [1, 2], window: { start: '17:00', end: '19:00' }, pairedWith: 'B' });
    const sts = [A, B, C];
    const S = world(sts, cfg).Scheduler;
    const sch = { 1: [slot('B', '17:00', '18:00', { pairedStudentId: 'C' })], 2: [] };
    const before = JSON.stringify(sch);
    await S.ejectionChains(sch, sts, cfg, 2000);
    assert.equal(JSON.stringify(sch), before, 'the paired lesson stays where it is');
  });

  test('interDayMoves swaps lessons so each day stays on one side of town', async () => {
    const cfg = settings({ workDays: [1, 2] });
    const sts = ['N1', 'N2', 'S1', 'S2'].map(id => student(id, { days: [1, 2] }));
    const coords = { home: H,
      N1: { lat: H.lat + 0.05, lon: H.lon }, N2: { lat: H.lat + 0.052, lon: H.lon + 0.004 },
      S1: { lat: H.lat - 0.05, lon: H.lon }, S2: { lat: H.lat - 0.052, lon: H.lon + 0.004 } };
    const app = world(sts, cfg, coords), S = app.Scheduler;
    const sch = { 1: [slot('N1', '15:00', '16:00'), slot('S1', '17:00', '18:00')],
                  2: [slot('N2', '15:00', '16:00'), slot('S2', '17:00', '18:00')] };
    const k0 = km(S, sch, cfg), n0 = S.countTotal(sch);
    const m = await S.interDayMoves(sch, sts, cfg, 3000);
    assert.ok(m.swap + m.relocate >= 1);
    assert.ok(km(S, sch, cfg) < k0 - 1, `km ${km(S, sch, cfg)} must fall below ${k0}`);
    assert.equal(S.countTotal(sch), n0, 'no lesson lost');
    assert.equal(auditSchedule(S, sch, sts, cfg).length, 0);
  });

  test('string removals never lose a lesson and never make the week dearer', async () => {
    const sts = Array.from({ length: 10 }, (_, i) => student('s' + i, { days: [1, 2, 3], lessonsPerWeek: i % 3 ? 1 : 2 }));
    const cfg = settings({ workDays: [1, 2, 3], dayHours: Object.fromEntries([1, 2, 3].map(d => [d, { start: '15:00', end: '19:00' }])) });
    const app = world(sts, cfg), S = app.Scheduler;
    const sch = await runPipeline(app, sts, cfg, cityCoords(sts), { refine: 0 });
    const n0 = S.countTotal(sch), c0 = S._weekCost(sch, cfg);
    const r = await S.stringRemovals(sch, sts, cfg, 1500);
    assert.ok(r.iters > 0);
    assert.ok(S.countTotal(sch) >= n0);
    if (S.countTotal(sch) === n0) assert.ok(S._weekCost(sch, cfg) <= c0 + 1e-6);
    assert.equal(auditSchedule(S, sch, sts, cfg).length, 0);
  });

  test('refineWeek on a crowded week: never fewer lessons, never a broken week', async () => {
    for (const seed of [1, 2, 3]) {
      const sts = Array.from({ length: 14 }, (_, i) => student('s' + i, {
        days: [[1, 2], [2, 3], [1, 3], [1, 2, 3]][(i + seed) % 4], lessonsPerWeek: 1 + (i % 2),
        window: [{ start: '15:00', end: '18:00' }, { start: '16:00', end: '20:00' }][(i + seed) % 2] }));
      const cfg = settings({ workDays: [1, 2, 3], dayHours: Object.fromEntries([1, 2, 3].map(d => [d, { start: '15:00', end: '20:00' }])) });
      const app = loadApp({ seed });
      const sch = await runPipeline(app, sts, cfg, cityCoords(sts), { refine: 0 });
      const S = app.Scheduler, n0 = S.countTotal(sch);
      await S.refineWeek(sch, sts, cfg, 2000);
      assert.ok(S.countTotal(sch) >= n0, `seed ${seed}: ${S.countTotal(sch)} < ${n0}`);
      assert.equal(auditSchedule(S, sch, sts, cfg).length, 0, `seed ${seed}`);
    }
  });

  test('bestDayOrder matches a brute-force search on random days with windows', () => {
    const perms = (a) => a.length <= 1 ? [a] : a.flatMap((x, i) => perms(a.filter((_, j) => j !== i)).map(p => [x, ...p]));
    let r = 7; const rnd = () => ((r = (r * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let k = 0; k < 25; k++) {
      const ids = ['a', 'b', 'c', 'd'];
      const sts = ids.map(id => {
        const st = 15 * 60 + Math.floor(rnd() * 4) * 60, len = 60 + Math.floor(rnd() * 4) * 60;
        const f = (m) => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
        return student(id, { days: [1], window: { start: f(st), end: f(Math.min(22 * 60, st + len)) } });
      });
      const cfg = settings({ workDays: [1] });
      const coords = { home: H };
      ids.forEach(id => { coords[id] = { lat: H.lat + (rnd() - .5) * 0.08, lon: H.lon + (rnd() - .5) * 0.08 }; });
      const S = world(sts, cfg, coords).Scheduler;
      const given = ids.map(id => slot(id, '15:00', '16:00'));
      let brute = null;
      for (const p of perms([0, 1, 2, 3])) {
        const laid = S.relayoutDay(p.map(i => given[i]), 1, sts, cfg);
        if (laid) { const c = S.dayCost(laid, 1, cfg); if (brute === null || c < brute) brute = c; }
      }
      const got = S.bestDayOrder(given, 1, sts, cfg);
      if (brute === null) assert.equal(got, null, `case ${k}`);
      else assert.ok(got && Math.abs(got.cost - brute) < 1e-6, `case ${k}: ${got && got.cost} vs ${brute}`);
    }
  });

  test('a paired student who is missing a lesson is never given one on their own', async () => {
    const cfg = settings({ workDays: [1, 2] });
    const B = student('B', { days: [1, 2], pairedWith: 'C' }), C = student('C', { days: [1, 2], pairedWith: 'B' });
    const sts = [B, C];
    const S = world(sts, cfg).Scheduler;
    const sch = { 1: [], 2: [] };
    assert.equal(JSON.stringify(S._missingLessons(sch, sts)), '[]');
    await S.ejectionChains(sch, sts, cfg, 1000);
    assert.equal(S.countTotal(sch), 0);
  });

  test('a chain of three steps: A needs B\'s place, B needs D\'s, D has a free day', async () => {
    const H2 = { 1: { start: '17:00', end: '18:00' }, 2: { start: '17:00', end: '18:00' }, 3: { start: '17:00', end: '18:00' } };
    const cfg = settings({ workDays: [1, 2, 3], dayHours: H2 });
    const w = { start: '17:00', end: '18:00' };
    const A = student('A', { days: [1], window: w }), B = student('B', { days: [1, 2], window: w }),
          D = student('D', { days: [2, 3], window: w });
    const sts = [A, B, D];
    const S = world(sts, cfg).Scheduler;
    const sch = { 1: [slot('B', '17:00', '18:00')], 2: [slot('D', '17:00', '18:00')], 3: [] };
    const r = await S.ejectionChains(sch, sts, cfg, 4000);
    assert.equal(r.added, 1);
    assert.equal(JSON.stringify([1, 2, 3].map(d => sch[d].map(x => x.studentId).join())), JSON.stringify(['A', 'B', 'D']));
    assert.equal(auditSchedule(S, sch, sts, cfg).length, 0);
  });

  test('a week already laid out well is left exactly as it is', async () => {
    const cfg = settings({ workDays: [1, 2] });
    const sts = ['N1', 'N2', 'S1', 'S2'].map(id => student(id, { days: [1, 2] }));
    const coords = { home: H,
      N1: { lat: H.lat + 0.05, lon: H.lon }, N2: { lat: H.lat + 0.052, lon: H.lon + 0.004 },
      S1: { lat: H.lat - 0.05, lon: H.lon }, S2: { lat: H.lat - 0.052, lon: H.lon + 0.004 } };
    const S = world(sts, cfg, coords).Scheduler;
    const sch = { 1: S.bestDayOrder([slot('N1', '15:00', '16:00'), slot('N2', '17:00', '18:00')], 1, sts, cfg).laid,
                  2: S.bestDayOrder([slot('S1', '15:00', '16:00'), slot('S2', '17:00', '18:00')], 2, sts, cfg).laid };
    const before = JSON.stringify(sch);
    const m = await S.interDayMoves(sch, sts, cfg, 2000);
    assert.equal(JSON.stringify(m), JSON.stringify({ relocate: 0, swap: 0 }));
    assert.equal(JSON.stringify(sch), before);
  });

  test('when a day has room for no one else, the gain comes from a swap', async () => {
    // Two lessons a day at most, so nothing can simply be moved over.
    const cfg = settings({ workDays: [1, 2], dayHours: { 1: { start: '15:00', end: '17:40' }, 2: { start: '15:00', end: '17:40' } } });
    const sts = ['N1', 'N2', 'S1', 'S2'].map(id => student(id, { days: [1, 2] }));
    const coords = { home: H,
      N1: { lat: H.lat + 0.03, lon: H.lon }, N2: { lat: H.lat + 0.031, lon: H.lon + 0.003 },
      S1: { lat: H.lat - 0.03, lon: H.lon }, S2: { lat: H.lat - 0.031, lon: H.lon + 0.003 } };
    const S = world(sts, cfg, coords).Scheduler;
    const sch = { 1: S.relayoutDay([slot('N1', '15:00', '16:00'), slot('S1', '16:30', '17:30')], 1, sts, cfg),
                  2: S.relayoutDay([slot('N2', '15:00', '16:00'), slot('S2', '16:30', '17:30')], 2, sts, cfg) };
    assert.ok(sch[1] && sch[2], 'precondition: the starting week is legal');
    const k0 = km(S, sch, cfg);
    const m = await S.interDayMoves(sch, sts, cfg, 3000);
    assert.ok(m.swap >= 1, `expected a swap, got ${JSON.stringify(m)}`);
    assert.ok(km(S, sch, cfg) < k0 - 1);
    assert.equal(auditSchedule(S, sch, sts, cfg).length, 0);
  });

  test('no student is given two lessons on the same day', async () => {
    const cfg = settings({ workDays: [1, 2] });
    const sts = [student('X', { days: [1], lessonsPerWeek: 2 }), student('Y', { days: [1, 2] })];
    const S = world(sts, cfg).Scheduler;
    const sch = { 1: [slot('X', '15:00', '16:00')], 2: [slot('Y', '15:00', '16:00')] };
    await S.ejectionChains(sch, sts, cfg, 1000);
    await S.stringRemovals(sch, sts, cfg, 800);
    await S.interDayMoves(sch, sts, cfg, 800);
    assert.equal(sch[1].filter(x => x.studentId === 'X').length, 1, 'X is free only on Monday and has one lesson there');
  });

  test('the app runs refineWeek after relocateForTime and before the final check', () => {
    const src = require('./harness').appSource();
    const week = src.slice(src.indexOf('async optimizeWeek('));
    const iRel = week.indexOf('this.relocateForTime('), iRef = week.indexOf('this.refineWeek(');
    assert.ok(iRel > 0 && iRef > iRel, 'order in the pipeline: relocateForTime, then refineWeek');
    const run = src.slice(src.indexOf('async runAndNotify()'));
    const iOpt = run.indexOf('Scheduler.optimizeWeek('), iVer = run.indexOf('Scheduler.verifySchedule(state.schedule', iOpt);
    assert.ok(iOpt > 0 && iVer > iOpt, 'and the final check after it');
  });
});

describe('one note, several errands: each becomes its own box', () => {
  const TODAY = '2026-10-28';
  const M = (t, known) => JSON.parse(JSON.stringify(loadApp().QuickNote.parseMany(t, TODAY, known || [])));
  const brief = (xs) => xs.map(x => [x.title, x.place, x.start, x.date]);

  test('"αύριο φαρμακείο Κορίνθου γιατρός 12 Φιλοποίμενος και καφές κέντρο" is three things tomorrow', () => {
    assert.deepStrictEqual(brief(M('αύριο φαρμακείο Κορίνθου γιατρός 12 Φιλοποίμενος και καφές κέντρο')), [
      ['φαρμακείο', 'Κορίνθου', null, '2026-10-29'],
      ['γιατρός', 'Φιλοποίμενος', '12:00', '2026-10-29'],
      ['καφές', 'κέντρο', null, '2026-10-29'],
    ]);
  });

  test('a number after the place is the house number, not the hour', () => {
    assert.deepStrictEqual(brief(M('φαρμακείο Κορίνθου 12, γιατρός στις 11 Μαιζώνος')), [
      ['φαρμακείο', 'Κορίνθου 12', null, null],
      ['γιατρός', 'Μαιζώνος', '11:00', null],
    ]);
  });

  test('commas and joining words cut a note in any of the four languages', () => {
    assert.equal(M('tomorrow pharmacy Main street and dentist 3 Oak road').length, 2);
    assert.equal(M('pharmacie rue Haute et banque place Carnot').length, 2);
    assert.equal(M('Apotheke Hauptstraße und Bank Marktplatz').length, 2);
    assert.equal(M('τράπεζα, ταχυδρομείο, φούρνος').length, 3);
    assert.deepStrictEqual(M('πάρε δέμα Ερμού, πλήρωσε λογαριασμό').map(x => x.title), ['πάρε δέμα Ερμού', 'πλήρωσε λογαριασμό'],
      'a comma ends an item even when no word in it is a known activity');
  });

  test('a name used before counts as an activity', () => {
    assert.deepStrictEqual(brief(M('Μαγνητική 10 και Νίκος Γούναρη', ['Μαγνητική', 'Νίκος'])), [
      ['Μαγνητική', '', '10:00', null], ['Νίκος', 'Γούναρη', null, null]]);
  });

  test('a single thing is still one item, read the way it always was', () => {
    assert.deepStrictEqual(brief(M('οδοντίατρος αύριο στις 11')), [['οδοντίατρος', '', '11:00', '2026-10-29']]);
    assert.deepStrictEqual(brief(M('call mom')), [['call mom', '', null, null]]);
    assert.deepStrictEqual(M('   '), []);
  });

  function world() {
    const app = loadApp();
    app.setState({ settings: settings({ homeAddress: 'Πλατεία Γεωργίου 1, Πάτρα' }), jobs: [], students: [], coords: {} });
    app.App.todayISO = () => TODAY;
    app.App.renderDayPlanner = () => {};
    app.Toast.show = () => {};
    app.ctx.document.getElementById = (id) => id === 'qn-text' ? { value: app._note } : null;
    return app;
  }

  test('quickNoteAdd turns a several-item note into boxes on that day, with no form', () => {
    const app = world();
    let forms = 0;
    app.App.openJobDrawer = () => { forms++; };
    app.state.scheduleMode = 'errands';
    app.state.dayPlan = { date: '2026-10-29', stops: [], errand: true };
    app._note = 'αύριο φαρμακείο Κορίνθου γιατρός 12 Φιλοποίμενος και καφές κέντρο';
    app.App.quickNoteAdd();
    const J = app.state.jobs;
    assert.equal(forms, 0);
    assert.equal(J.length, 3);
    assert.deepStrictEqual(J.map(j => [j.name, j.address, j.date, j.kind]), [
      ['Φαρμακείο', 'Κορίνθου, Πάτρα', '2026-10-29', 'errand'],
      ['Γιατρός', 'Φιλοποίμενος, Πάτρα', '2026-10-29', 'errand'],
      ['Καφές', 'Πάτρα', '2026-10-29', 'errand'],
    ]);
    assert.equal(JSON.stringify(J[1].window), JSON.stringify({ start: '12:00', end: '12:30' }));
    assert.equal(J[0].window, null, 'no time given, no window');
    assert.equal(app.state.planDate, '2026-10-29');
    assert.equal(new Set(J.map(j => j.id)).size, 3, 'every box has its own id');
    assert.equal(app.state.dayPlan, null, 'the old plan no longer describes the day, and the new one waits for Plan');
  });

  test('a box with no place takes the remembered one', () => {
    const app = world();
    app.state.jobs = [{ id: 'old', name: 'Καφές', address: 'Ρήγα Φεραίου 5, Πάτρα', date: '2026-09-01' }];
    app.state.coords = { old: { lat: 38.25, lon: 21.74 } };
    app._note = 'τράπεζα Μαιζώνος και καφές';
    app.App.quickNoteAdd();
    const cafe = app.state.jobs.find(j => j.id !== 'old' && j.name === 'Καφές');
    assert.equal(cafe.address, 'Ρήγα Φεραίου 5, Πάτρα');
    assert.equal(JSON.stringify(app.state.coords[cafe.id]), JSON.stringify({ lat: 38.25, lon: 21.74 }));
  });

  test('the town is not added twice when the note already names it', () => {
    const app = world();
    app._note = 'φαρμακείο Κορίνθου Πάτρα και τράπεζα Μαιζώνος';
    app.App.quickNoteAdd();
    assert.equal(app.state.jobs[0].address, 'Κορίνθου Πάτρα');
  });

  test('a one-item note still opens the form', () => {
    const app = world();
    let got = null;
    app.App.openJobDrawer = (id, pre) => { got = pre; };
    app._note = 'οδοντίατρος αύριο στις 11';
    app.App.quickNoteAdd();
    assert.equal(app.state.jobs.length, 0);
    assert.equal(got.name, 'οδοντίατρος');
  });
});


describe('a map on every schedule view, a neutral start, and fewer settings', () => {
  const src = require('./harness').appSource();
  function mapWorld(coords) {
    const app = loadApp();
    app.setState({ settings: settings(), jobs: [], students: [], schedule: {}, coords });
    const calls = { view: null, fitted: null, markers: [], lines: 0 };
    app.App._googleMapUpdate = (_el, opts) => {
      calls.view = [opts.center, opts.zoom];
      calls.fitted = opts.fitBounds;
      calls.markers = (opts.markers || []).map(m => m.label || '');
      calls.lines = opts.polyline ? 1 : 0;
      return Promise.resolve({});
    };
    app.ctx.document.getElementById = (id) => ['day-map', 'week-map'].includes(id) ? {} : null;
    return { app, calls };
  }

  test('with no home and nothing planned the map opens on the town, not blank', () => {
    const { app, calls } = mapWorld({});
    app.App._drawStopsMap('day-map', [], { line: true });
    assert.equal(JSON.stringify(calls.view), JSON.stringify([{lat:38.2466,lon:21.7346},12]));
    assert.equal(calls.lines, 0, 'no line with nowhere to go');
  });

  test('before planning, the day map shows the day\'s jobs, unnumbered and unjoined', () => {
    const { app, calls } = mapWorld({ home: { lat: 38.24, lon: 21.73 }, j1: { lat: 38.25, lon: 21.74 } });
    app.state.planDate = '2026-11-02';
    app.state.jobs = [{ id: 'j1', name: 'A', date: '2026-11-02' }, { id: 'j2', name: 'B', date: '2026-11-03' }];
    app.App._drawDayMap(null);
    assert.equal(JSON.stringify(calls.markers), JSON.stringify(['', '•']));
    assert.equal(calls.lines, 0);
  });

  test('the map line is the exact road once it arrives, and stays straight if it never does', async () => {
    const { app, calls } = mapWorld({ home: { lat: 38.24, lon: 21.73 }, a: { lat: 38.25, lon: 21.74 }, b: { lat: 38.26, lon: 21.72 } });
    const lines = [];
    const base = app.App._googleMapUpdate;
    app.App._googleMapUpdate = (el, opts) => { lines.push(opts.polyline); return base(el, opts); };
    const road = [[38.24, 21.73], [38.245, 21.735], [38.25, 21.74], [38.255, 21.73], [38.26, 21.72], [38.24, 21.73]];
    app.Router.getRouteGeometry = async () => road;
    app.App._drawStopsMap('day-map', [{ c: { lat: 38.25, lon: 21.74 }, label: '1' }, { c: { lat: 38.26, lon: 21.72 }, label: '2' }], { line: true });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(lines.length, 2, 'straight first, then the road');
    assert.equal(lines[0].length, 4);
    assert.equal(lines[1].length, road.length);
    assert.equal(lines[1][1].lat, 38.245);
    lines.length = 0;
    app.Router.getRouteGeometry = async () => null;
    app.App._drawStopsMap('day-map', [{ c: { lat: 38.251, lon: 21.74 }, label: '1' }], { line: true });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(lines.length, 1, 'no road: the straight line stays');
  });

  test('the week map numbers the chosen day\'s lessons in time order', () => {
    const { app, calls } = mapWorld({ home: { lat: 38.24, lon: 21.73 }, a: { lat: 38.25, lon: 21.74 }, b: { lat: 38.26, lon: 21.72 } });
    app.state.scheduleDay = 2;
    app.state.schedule = { 2: [slot('b', '17:00', '18:00'), slot('a', '15:00', '16:00')] };
    app.App._drawWeekMap();
    assert.equal(JSON.stringify(calls.markers), JSON.stringify(['', '1', '2']));
    assert.equal(calls.lines, 1);
  });

  test('the day screen, home and the week (under the days) have a map', () => {
    assert.match(src, /<div id="week-map" class="wk-map">/);
    assert.match(src, /<div id="day-map" style="margin:0 16px 12px;height:/);
    assert.match(src, /<div id="home-map"/);
  });

  test('a new user starts as "other" — clients and appointments, not students', () => {
    const app = loadApp();
    assert.equal(app.defaultSettings().profession, 'other');
    app.setState({ settings: { ...app.defaultSettings(), profession: undefined } });
    assert.equal(app.getLabels().clients, 'Πελάτες');
    assert.match(src, /\$\{p\.value==='other'\?'selected':''\}/, 'the welcome screen preselects "other"');
  });

  test('settings show fuel consumption and price, and none of speed, map correction, travel mode or keys', () => {
    for (const gone of ['id="set-speed"', 'id="set-time-factor"', 'id="set-mode"', "t('settings_maps')", 'settings_here_key_shared_active'])
      assert.ok(!src.slice(src.indexOf('renderSettings(')).split('saveSettings(')[0].includes(gone), `${gone} must not be on the screen`);
    assert.match(src, /id="set-fuel"/);
    assert.match(src, /id="set-fuel-price"/);
  });

  test('the fuel cost uses the price the person set, 1.80 until they do', () => {
    const app = loadApp();
    app.setState({ settings: settings() });
    assert.equal(app.App.fuelPrice(), 1.8);
    app.state.settings.fuelPrice = 1.95;
    assert.equal(app.App.fuelPrice(), 1.95);
    app.state.settings.fuelPrice = 0;
    assert.equal(app.App.fuelPrice(), 1.8, 'zero is not a price');
    app.state.settings.fuelPrice = -2;
    assert.equal(app.App.fuelPrice(), 1.8, 'nor is a negative number');
    assert.ok(!/\*1\.8\)/.test(src), 'no hard-coded 1.8 left in a cost');
  });

  test('saving settings keeps a speed set earlier, and stores a new fuel price', async () => {
    const app = loadApp();
    app.setState({ settings: { ...settings(), avgCitySpeedKmh: 19 }, students: [], schedule: {} });
    const v = { 'set-fuel': '6.5', 'set-fuel-price': '1.92', 'set-margin': '3', 'set-name': '', 'set-home': 'x' };
    app.ctx.document.getElementById = (id) => (id in v) ? { value: v[id] } : null;
    app.ctx.document.querySelectorAll = () => [];
    app.Storage.loadSettings = () => ({});
    app.Toast.show = () => {};
    for (const f of ['renderSettings', 'runAndNotify', 'geocodeAll', 'renderHome', 'renderSchedule']) if (app.App[f]) app.App[f] = async () => {};
    try { await app.App.saveSettings(); } catch (e) { /* rendering after save needs the DOM */ }
    assert.equal(app.state.settings.avgCitySpeedKmh, 19);
    assert.equal(app.state.settings.fuelPrice, 1.92);
    assert.equal(app.state.settings.travelMode, 'car');
  });

  test('the day names no map provider; it warns only when times are rough', () => {
    const day = src.slice(src.indexOf('renderDayPlanner(){'), src.indexOf('renderDayPlanner(){') + 12000);
    assert.ok(!day.includes("t('day_times_' + plan.timesFrom)"), 'no "HERE / OpenStreetMap" line');
    assert.match(day, /plan\.timesFrom === 'estimate'/);
  });
});

describe('refineWeek respects the daily limit (maxPerDay)', () => {
  test('no step takes a day above the limit, or makes an over-full day fuller', async () => {
    for (const seed of [1, 2, 3, 4]) {
      const sts = Array.from({ length: 16 }, (_, i) => student('s' + i, { days: [1, 2, 3, 4], lessonsPerWeek: 1 }));
      const cfg = settings({ workDays: [1, 2, 3, 4], maxPerDay: 4 });
      const app = loadApp({ seed });
      const sch = await runPipeline(app, sts, cfg, cityCoords(sts), { refine: 0 });
      const S = app.Scheduler;
      const before = Object.fromEntries(cfg.workDays.map(d => [d, (sch[d] || []).length]));
      await S.refineWeek(sch, sts, cfg, 2500);
      for (const d of cfg.workDays) {
        const n = (sch[d] || []).length;
        assert.ok(n <= Math.max(4, before[d]), `seed ${seed}: day ${d} went from ${before[d]} to ${n}`);
        if (before[d] > 4) assert.ok(n <= before[d], `seed ${seed}: an over-full day ${d} grew`);
      }
      assert.equal(auditSchedule(S, sch, sts, cfg).length, 0);
    }
  });

  test('a chain can still bring a lesson into a full day by sending one out', async () => {
    const cfg = settings({ workDays: [1, 2], maxPerDay: 1,
      dayHours: { 1: { start: '15:00', end: '22:00' }, 2: { start: '15:00', end: '22:00' } } });
    const A = student('A', { days: [1] }), B = student('B', { days: [1, 2] });
    const sts = [A, B];
    const app = loadApp();
    app.setState({ students: sts, settings: cfg, coords: cityCoords(sts) });
    const S = app.Scheduler;
    const sch = { 1: [slot('B', '15:00', '16:00')], 2: [] };
    const r = await S.ejectionChains(sch, sts, cfg, 2000);
    assert.equal(r.added, 1);
    assert.equal(JSON.stringify([sch[1].length, sch[2].length]), '[1,1]');
  });

  test('the limit in the settings handed to refineWeek is the one obeyed', async () => {
    const H = { lat: 38.2466, lon: 21.7346 };
    const cfg = settings({ workDays: [1, 2], maxPerDay: 1 });
    const A = student('A', { days: [1] }), B = student('B', { days: [1, 2] });
    const sts = [A, B];
    const app = loadApp();
    // B lives next door to A: without a limit, Monday is by far the cheaper home for B.
    app.setState({ students: sts, settings: { ...cfg, maxPerDay: 0 },
      coords: { home: H, A: { lat: H.lat + 0.03, lon: H.lon }, B: { lat: H.lat + 0.0301, lon: H.lon } } });
    const S = app.Scheduler;
    const sch = { 1: [slot('A', '15:00', '16:00')], 2: [] };
    await S.refineWeek(sch, sts, cfg, 1500);
    assert.equal(S.countTotal(sch), 2, 'B is placed');
    assert.equal(sch[1].length, 1, 'but not on Monday, which is at its limit of one');
  });

  test('with no limit set nothing changes', () => {
    const app = loadApp();
    app.setState({ settings: settings() });
    const S = app.Scheduler, st = student('X', { days: [1] });
    const full = { 1: Array.from({ length: 9 }, (_, i) => slot('y' + i, '15:00', '16:00')) };
    assert.equal(S._canTake(st, 1, full), true);
  });
});

describe('finding a place by name or kind, and taking a Google Maps link', () => {
  function world() {
    const app = loadApp();
    app.setState({ settings: settings({ homeAddress: 'Πλατεία Γεωργίου 1, Πάτρα', hereApiKey: 'k' }), students: [], jobs: [],
      coords: { home: { lat: 38.2466, lon: 21.7346 } } });
    return app;
  }
  const flush = () => new Promise(r => setTimeout(r, 0));

  test('Discover results are asked for when there is no house number, and kept even when no word matches', async () => {
    const app = world();
    const asked = [];
    // A street whose name contains the word: it matches, and would push out a shop that does not.
    app.App._searchHere = async () => [{ name: 'Φανοποιού, Αθήνα', _matchText: 'Φανοποιού Αθήνα', lat: 37.9, lon: 23.7 }];
    app.App._geocodeHereForSuggest = async () => [];
    app.App._discoverHere = async (v) => { asked.push(v); return [
      { name: 'Car Body Νικολάου, Κορίνθου 45, Πάτρα', poiName: 'Car Body Νικολάου', _place: true, _category: 'Φανοποιείο',
        _matchText: 'Car Body Νικολάου Φανοποιείο', lat: 38.25, lon: 21.74 }]; };
    let shown = null;
    app.App._renderSuggestions = (box, list) => { shown = list; };
    app.ctx.document.getElementById = () => ({ style: {}, innerHTML: '' });
    app.ctx.setTimeout = (f) => f();
    app.App.onAddrInput('φανοποιου', 'jb-addr-suggest');
    for (let i = 0; i < 5; i++) await flush();
    assert.deepStrictEqual(asked, ['φανοποιου']);
    assert.ok(shown && shown.some(x => x.poiName === 'Car Body Νικολάου'), JSON.stringify(shown));
  });

  test('with a house number Discover is not asked: it is an address', async () => {
    const app = world();
    let asked = 0;
    app.App._searchHere = async () => [];
    app.App._geocodeHereForSuggest = async () => [];
    app.App._discoverHere = async () => { asked++; return []; };
    app.App._renderSuggestions = () => {};
    app.ctx.document.getElementById = () => ({ style: {}, innerHTML: '' });
    app.ctx.setTimeout = (f) => f();
    app.App.onAddrInput('Κορίνθου 45', 'jb-addr-suggest');
    for (let i = 0; i < 5; i++) await flush();
    assert.equal(asked, 0);
  });

  test('_discoverHere asks the Discover endpoint near home and maps shops with their category', async () => {
    const app = world();
    let url = null;
    app.Router._fetch = async (u) => { url = u; return { ok: true, json: async () => ({ items: [
      { title: 'Κομμωτήριο Μαρία', position: { lat: 38.25, lng: 21.74 },
        address: { label: 'Κομμωτήριο Μαρία, Ρήγα Φεραίου 5, Πάτρα', street: 'Ρήγα Φεραίου', houseNumber: '5', city: 'Πάτρα' },
        categories: [{ name: 'Κομμωτήριο' }] },
      { title: 'no position' }] }) }; };
    const r = await app.App._discoverHere('κομμωτηριο μαρια', 'k');
    const q = new (require('url').URL)(url);
    assert.equal(q.hostname, 'discover.search.hereapi.com');
    assert.equal(q.searchParams.get('at'), '38.2466,21.7346');
    assert.equal(r.length, 1);
    assert.equal(r[0]._place, true);
    assert.equal(r[0]._category, 'Κομμωτήριο');
    assert.match(r[0].name, /^Κομμωτήριο Μαρία, Ρήγα Φεραίου 5/);
  });

  test('Google Maps links: the pin is read, the short link is recognised, anything else is not a link', () => {
    const A = loadApp().App;
    assert.equal(JSON.stringify(A.parseMapsLink('https://www.google.com/maps/place/X/@38.2,21.7,17z/data=!4m6!3d38.24661!4d21.73462')),
      JSON.stringify({ lat: 38.24661, lon: 21.73462 }), 'the pin (!3d!4d), not the view (@)');
    assert.equal(JSON.stringify(A.parseMapsLink('https://maps.google.com/?q=38.25,21.74')), JSON.stringify({ lat: 38.25, lon: 21.74 }));
    assert.equal(A.parseMapsLink('https://maps.app.goo.gl/AbCdEf'), 'short');
    assert.equal(A.parseMapsLink('Γούναρη 58, Πάτρα'), null);
    assert.equal(A.parseMapsLink('https://example.com/@38.2,21.7'), null, 'only Google Maps links');
    assert.equal(A.parseMapsLink('https://www.google.com/maps/@95.0,21.7,12z'), null, 'no position that cannot exist');
  });

  test('pasting a full link fills the field with the address at that point and keeps the exact position', async () => {
    const app = world();
    app.App._reverseGeocode = async () => 'Κορίνθου 45, Πάτρα';
    const picked = [];
    app.App.selectAddr = (name, lat, lon, box) => picked.push([name, lat, lon, box]);
    app.ctx.document.getElementById = () => ({ style: {}, innerHTML: '' });
    app.App.onAddrInput('https://www.google.com/maps/place/X/data=!3d38.25!4d21.74', 'jb-addr-suggest');
    await flush(); await flush();
    assert.equal(JSON.stringify(picked), JSON.stringify([['Κορίνθου 45, Πάτρα', 38.25, 21.74, 'jb-addr-suggest']]));
  });

  test('a short link explains what to do instead of searching for the link text', () => {
    const app = world();
    const box = { style: {}, innerHTML: '' };
    let searched = false;
    app.App._searchHere = async () => { searched = true; return []; };
    app.ctx.document.getElementById = () => box;
    app.App.onAddrInput('https://maps.app.goo.gl/AbCdEf', 'jb-addr-suggest');
    assert.match(box.innerHTML, /σύντομος σύνδεσμος/);
    assert.equal(searched, false);
  });

  test('"Find on the map" stays in the app: it searches the name with the town and opens the in-app map there', async () => {
    const app = world();
    const opened = [], asked = [], picked = [];
    app.ctx.window.open = (u) => opened.push(u);
    app.Toast.show = () => {};
    const v = { 'jb-addr': '', 'jb-name': 'Κομμωτήριο Μαρία' };
    app.ctx.document.getElementById = (id) => (id in v) ? { value: v[id] } : null;
    app.Router.geocode = async (q) => { asked.push(q); return { lat: 38.25, lon: 21.74 }; };
    app.App.openMapPicker = (id, at) => picked.push([id, at]);
    app.App.findInGoogleMaps('jb-addr', 'jb-name');
    await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r));
    assert.deepStrictEqual(asked, ['Κομμωτήριο Μαρία, Πάτρα']);
    assert.deepStrictEqual(picked, [['jb-addr', { lat: 38.25, lon: 21.74 }]]);
    assert.deepStrictEqual(opened, [], 'no new tab to Google');
  });

  test('with nothing typed it asks for a name instead of opening an empty search', () => {
    const app = world();
    const shown = [];
    app.ctx.window.open = () => { throw new Error('should not open'); };
    app.Toast.show = (m, k) => shown.push(k);
    app.ctx.document.getElementById = () => ({ value: '' });
    app.App.findInGoogleMaps('jb-addr', 'jb-name');
    assert.deepStrictEqual(shown, ['info']);
  });

  test('both forms have the button', () => {
    const src = require('./harness').appSource();
    assert.match(src, /data-click="App\.findInGoogleMaps" data-args="\$\{jsa\('st-addr', 'st-name'\)\}"/);
    assert.match(src, /data-click="App\.findInGoogleMaps" data-args="\$\{jsa\('jb-addr', 'jb-name'\)\}"/);
  });
});


describe('house numbers: Google as the fallback, "I am here", and honest positions', () => {
  function world() {
    const app = loadApp();
    app.setState({ settings: settings({ homeAddress: 'Ψαρών 11, Αραχωβίτικα', hereApiKey: 'k' }), students: [], jobs: [],
      coords: { home: { lat: 38.3293, lon: 21.8422 } } });
    app.Toast.show = () => {};
    return app;
  }
  const flush = () => new Promise(r => setTimeout(r, 0));
  const inputs = (app, v) => { const els = {}; app.ctx.document.getElementById = (id) => (id in v) ? (els[id] = els[id] || { value: v[id], style: {} }) : { style: {}, innerHTML: '' }; return els; };

  test('Google is asked only when HERE has no house number, with the home town, and goes first', async () => {
    const app = world();
    const asked = [];
    app.App._searchHere = async () => [{ name: 'Ψαρών, Αραχωβίτικα', _matchText: 'Ψαρών Αραχωβίτικα', lat: 38.33, lon: 21.84 }];
    app.App._geocodeHereForSuggest = async () => [];
    app.App._discoverHere = async () => [];
    app.Router.geocodeGoogle = async (q) => { asked.push(q); return { lat: 38.3301, lon: 21.8431, placeId: 'P1', label: 'Ψαρών 11, Αραχωβίτικα 265 04', precise: true }; };
    let shown = null;
    app.App._renderSuggestions = (b, list) => { shown = list; };
    app.ctx.document.getElementById = () => ({ style: {}, innerHTML: '' });
    app.ctx.setTimeout = (f) => f();
    app.App.onAddrInput('Ψαρών 11', 'addr-suggest');
    for (let i = 0; i < 6; i++) await flush();
    assert.deepStrictEqual(asked, ['Ψαρών 11, Αραχωβίτικα']);
    assert.equal(shown[0]._src, 'google');
    assert.equal(shown[0].placeId, 'P1');
  });

  test('a Google answer that is only the street adds nothing', async () => {
    const app = world();
    app.App._searchHere = async () => [{ name: 'Ψαρών, Αραχωβίτικα', _matchText: 'Ψαρών Αραχωβίτικα', lat: 38.33, lon: 21.84 }];
    app.App._geocodeHereForSuggest = async () => [];
    app.App._discoverHere = async () => [];
    app.Router.geocodeGoogle = async () => ({ lat: 38.33, lon: 21.84, placeId: 'S', label: 'Ψαρών, Αραχωβίτικα', precise: false });
    let shown = null;
    app.App._renderSuggestions = (b, list) => { shown = list; };
    app.ctx.document.getElementById = () => ({ style: {}, innerHTML: '' });
    app.ctx.setTimeout = (f) => f();
    app.App.onAddrInput('Ψαρών 11', 'addr-suggest');
    for (let i = 0; i < 6; i++) await flush();
    assert.ok(!shown.some(r => r._src === 'google'), 'a street from Google is no better than the street from HERE');
  });

  test('HERE knowing the number means Google is not asked', async () => {
    const app = world();
    let asked = 0;
    app.App._searchHere = async () => [];
    app.App._geocodeHereForSuggest = async () => [{ name: 'Ψαρών 11, Αραχωβίτικα', _precise: true, lat: 38.33, lon: 21.84 }];
    app.App._discoverHere = async () => [];
    app.Router.geocodeGoogle = async () => { asked++; return null; };
    app.App._renderSuggestions = () => {};
    app.ctx.document.getElementById = () => ({ style: {}, innerHTML: '' });
    app.ctx.setTimeout = (f) => f();
    app.App.onAddrInput('Ψαρών 11', 'addr-suggest');
    for (let i = 0; i < 6; i++) await flush();
    assert.equal(asked, 0);
  });

  test('picking Google\'s answer keeps the person\'s own words, and the position with its date and place id', () => {
    const app = world();
    const els = inputs(app, { 'st-addr': 'Ψαρών 11' });
    app.App.updateStudentLocationMapMarker = () => {};
    app.App.selectAddr('Ψαρών 11, Αραχωβίτικα 265 04', 38.3301, 21.8431, 'addr-suggest', { _src: 'google', placeId: 'P1' });
    assert.equal(els['st-addr'].value, 'Ψαρών 11', 'not Google\'s formatted address');
    const c = app.App._addrPendingCoord;
    assert.equal(c.src, 'google'); assert.equal(c.placeId, 'P1'); assert.ok(Date.now() - c.at < 5000);
  });

  test('a street-only answer for an address with a number is marked as on the street', () => {
    const app = world();
    inputs(app, { 'st-addr': 'Ψαρών 11' });
    app.App.updateStudentLocationMapMarker = () => {};
    app.App.selectAddr('Ψαρών, Αραχωβίτικα', 38.33, 21.84, 'addr-suggest', { name: 'Ψαρών, Αραχωβίτικα' });
    assert.equal(app.App._addrPendingCoord.approx, true);
    app.App.selectAddr('Ψαρών 11, Αραχωβίτικα', 38.33, 21.84, 'addr-suggest', { _precise: true });
    assert.equal(app.App._addrPendingCoord.approx, undefined, 'an exact answer is not marked');
  });

  test('"I am here" keeps the typed address, stores the GPS point as the person\'s own, and says how accurate', () => {
    const app = world();
    const els = inputs(app, { 'jb-addr': 'Ψαρών 11' });
    const toasts = [];
    app.Toast.show = (m) => toasts.push(m);
    app.ctx.navigator = { geolocation: { getCurrentPosition: (ok) => ok({ coords: { latitude: 38.33012, longitude: 21.84315, accuracy: 8 } }) } };
    app.App.hereNow('jb-addr');
    assert.equal(els['jb-addr'].value, 'Ψαρών 11');
    assert.equal(JSON.stringify(app.App._jobAddrPendingCoord), JSON.stringify({ lat: 38.33012, lon: 21.84315, src: 'gps' }));
    assert.ok(toasts.some(m => /±8/.test(m)));
  });

  test('"I am here" with an empty field fills it from the point', async () => {
    const app = world();
    const els = inputs(app, { 'jb-addr': '' });
    app.App._reverseGeocode = async () => 'Ψαρών 11, Αραχωβίτικα, Ρίο, 26504';
    app.ctx.navigator = { geolocation: { getCurrentPosition: (ok) => ok({ coords: { latitude: 38.33, longitude: 21.84, accuracy: 10 } }) } };
    app.App.hereNow('jb-addr');
    await flush(); await flush();
    assert.equal(els['jb-addr'].value, 'Ψαρών 11, Αραχωβίτικα, Ρίο');
  });

  test('"I am here" on the home address saves home at once', () => {
    const app = world();
    inputs(app, { 'set-home': 'Ψαρών 11' });
    let saved = null;
    app.App.commitHomeLocation = (c, text) => { saved = [c, text]; };
    app.ctx.navigator = { geolocation: { getCurrentPosition: (ok) => ok({ coords: { latitude: 38.33, longitude: 21.84, accuracy: 5 } }) } };
    app.App.hereNow('set-home');
    assert.equal(saved[0].src, 'gps'); assert.equal(saved[1], 'Ψαρών 11');
  });

  test('no permission or no GPS is said plainly, and nothing changes', () => {
    const app = world();
    const kinds = [];
    app.Toast.show = (m, k) => kinds.push([m, k]);
    inputs(app, { 'jb-addr': 'x' });
    app.ctx.navigator = { geolocation: { getCurrentPosition: (ok, bad) => bad({ code: 1 }) } };
    app.App.hereNow('jb-addr');
    app.ctx.navigator = {};
    app.App.hereNow('jb-addr');
    assert.equal(app.App._jobAddrPendingCoord, null);
    assert.ok(kinds.some(([m, k]) => k === 'error' && /άδεια/.test(m)));
    assert.ok(kinds.some(([m, k]) => k === 'error' && /δεν δίνει θέση/.test(m)));
  });

  test('Google positions are renewed after 28 days and deleted at 30 if they cannot be', async () => {
    const app = world();
    const day = 86400000, now = Date.UTC(2026, 10, 30);
    app.state.coords = {
      fresh: { lat: 1, lon: 1, src: 'google', placeId: 'F', at: now - 10 * day },
      old:   { lat: 2, lon: 2, src: 'google', placeId: 'O', at: now - 29 * day },
      dead:  { lat: 3, lon: 3, src: 'google', placeId: 'D', at: now - 31 * day },
      mine:  { lat: 4, lon: 4, src: 'gps' },
    };
    const asked = [];
    app.Router.googlePlace = async (id) => { asked.push(id); return id === 'O' ? { lat: 2.5, lon: 2.5, placeId: 'O' } : null; };
    app.Storage.saveCoords = () => {};
    await app.App.refreshGoogleCoords(now);
    assert.deepStrictEqual(asked.sort(), ['D', 'O'], 'only those past 28 days are asked');
    assert.equal(app.state.coords.old.lat, 2.5); assert.equal(app.state.coords.old.at, now);
    assert.equal(app.state.coords.dead, undefined, 'not renewed by day 30: gone');
    assert.equal(app.state.coords.fresh.at, now - 10 * day);
    assert.equal(app.state.coords.mine.lat, 4, 'the person\'s own position is never touched');
  });

  test('a 29-day-old position that cannot be renewed is kept until day 30', async () => {
    const app = world();
    const day = 86400000, now = Date.UTC(2026, 10, 30);
    app.state.coords = { x: { lat: 2, lon: 2, src: 'google', placeId: 'X', at: now - 29 * day } };
    app.Router.googlePlace = async () => null;
    app.Storage.saveCoords = () => {};
    await app.App.refreshGoogleCoords(now);
    assert.equal(app.state.coords.x.lat, 2);
  });

  test('clients and jobs show whether their position is on the street or temporary', () => {
    const app = world();
    app.state.coords = { a: { lat: 1, lon: 1, approx: true }, g: { lat: 1, lon: 1, src: 'google', at: 1 }, m: { lat: 1, lon: 1, src: 'gps' } };
    assert.match(app.App._locationNote('a'), /θέση στην οδό/);
    assert.match(app.App._locationNote('g'), /προσωρινή θέση/);
    assert.equal(app.App._locationNote('m'), '');
    assert.equal(app.App._locationNote('none'), '');
  });

  test('every address field has the "I am here" button, and the refresh runs before each plan', () => {
    const src = require('./harness').appSource();
    for (const id of ['st-addr', 'jb-addr', 'set-home', 'ob-addr']) assert.ok(src.includes(`data-click="App.hereNow" data-args="\${jsa('${id}')}"`), id);
    assert.match(src.slice(src.indexOf('async runAndNotify()')), /await this\.refreshGoogleCoords\(\)/);
    assert.match(src.slice(src.indexOf('async _ensureDayCoords(date){')), /^async _ensureDayCoords\(date\)\{\s*try\{ await this\.refreshGoogleCoords\(\); \}/);
  });

  test('the same text asks Google once per session', async () => {
    const app = world();
    let n = 0;
    app.Router._google = async () => { n++; return { lat: 1, lon: 1, precise: true }; };
    await app.Router.geocodeGoogle('Ψαρών 11, Αραχωβίτικα');
    await app.Router.geocodeGoogle('ψαρων 11, αραχωβιτικα');
    await app.Router.geocodeGoogle('Ψαρών 12, Αραχωβίτικα');
    assert.equal(n, 2, 'accents and case do not make a new question');
  });

  test('Router._google reads Google\'s answer and calls nothing without the Worker', async () => {
    const app = world();
    assert.equal(await app.Router.geocodeGoogle('x'), null, 'API_BASE is empty in this build');
  });
});

describe('one student, lessons of different lengths in a week', () => {
  test('durOf names the length still missing, longest first, and changes nothing for one length', () => {
    const S = loadApp().Scheduler;
    const st = student('a', { lessonsPerWeek: 2, lessonDuration: 120, durations: [90, 120] });
    assert.equal(S.durOf(st, {}), 120);
    assert.equal(S.durOf(st, { 1: [slot('a', '15:00', '17:00')] }), 90);
    assert.equal(S.durOf(st, { 1: [slot('a', '15:00', '16:30')] }), 120);
    const plain = student('b', { lessonDuration: 60, lessonsPerWeek: 3 });
    assert.equal(S.durOf(plain, { 1: [slot('b', '15:00', '16:00')] }), 60);
    assert.equal(S.hasMixedDurations(student('c', { durations: [60, 60] })), false, 'equal lengths are not mixed');
  });

  test('the full pipeline gives one student a two-hour and a ninety-minute lesson', async () => {
    for (const seed of [1, 2, 3]) {
      const sts = [student('mix', { days: [1, 2, 3], lessonsPerWeek: 2, lessonDuration: 120, durations: [120, 90] }),
        ...Array.from({ length: 8 }, (_, i) => student('s' + i, { days: [1, 2, 3], lessonsPerWeek: 1 + (i % 2) }))];
      const cfg = settings({ workDays: [1, 2, 3] });
      const app = loadApp({ seed });
      const sch = await runPipeline(app, sts, cfg, cityCoords(sts), { refine: 800 });
      const S = app.Scheduler;
      const mine = Object.values(sch).flat().filter(x => x.studentId === 'mix')
        .map(x => S.toMin(x.end) - S.toMin(x.start)).sort((a, b) => b - a);
      assert.deepStrictEqual(mine, [120, 90], `seed ${seed}`);
      for (const x of Object.values(sch).flat().filter(x => x.studentId === 'mix'))
        assert.equal(x.duration, S.toMin(x.end) - S.toMin(x.start), `seed ${seed}: the duration shown matches the lesson`);
      assert.equal(auditSchedule(S, sch, sts, cfg).length, 0, `seed ${seed}: ${auditSchedule(S, sch, sts, cfg)}`);
    }
  });

  test('when only the shorter fits, it is the shorter that is placed, and the longer is reported missing', async () => {
    // Monday 15:00-16:30 only: room for the 90, never for the 120.
    const mix = student('mix', { days: [1], window: { start: '15:00', end: '16:30' }, lessonsPerWeek: 2, lessonDuration: 120, durations: [120, 90] });
    const cfg = settings({ workDays: [1] });
    const app = loadApp();
    const sch = await runPipeline(app, [mix], cfg, cityCoords([mix]), { refine: 300 });
    const S = app.Scheduler;
    const lens = Object.values(sch).flat().map(x => S.toMin(x.end) - S.toMin(x.start));
    assert.deepStrictEqual(lens, [90]);
    assert.equal(S.durOf(mix, sch), 120, 'what is still missing is the two-hour one');
  });

  test('a mixed student is never merged into a block or paired', async () => {
    const app = loadApp();
    const S = app.Scheduler;
    const a = student('a', { lessonsPerWeek: 2, lessonDuration: 120, durations: [120, 90], subject: 'X' });
    const b = student('b', { lessonsPerWeek: 2, lessonDuration: 120, subject: 'X' });
    assert.equal(S.pairViability(a, b, settings(), {}), null);
    const forced = { ...a, forceMerge: true, mergeMode: 'always' };
    const sch = await runPipeline(app, [forced], settings({ workDays: [1, 2] }), cityCoords([forced]), { refine: 200 });
    const mine = Object.values(sch).flat();
    assert.ok(mine.length >= 1);
    for (const sl of mine) assert.ok(!sl.merged, 'no merged block');
  });

  test('the form reads "120, 90" into lengths, the count and the longest, and ignores one or equal lengths', () => {
    const A = loadApp().App;
    assert.equal(JSON.stringify(A.parseDurations('120, 90')), '[120,90]');
    assert.equal(JSON.stringify(A.parseDurations('120 90 60')), '[120,90,60]');
    assert.equal(A.parseDurations('90'), null);
    assert.equal(A.parseDurations('60, 60'), null);
    assert.equal(A.parseDurations(''), null);
    assert.equal(JSON.stringify(A.parseDurations('5, 1000')), '[15,480]', 'clamped to sensible lengths');
  });

  test('the independent audit catches a lesson of a length nobody asked for', () => {
    const app = loadApp();
    const st = student('mix', { days: [1], lessonsPerWeek: 2, lessonDuration: 120, durations: [120, 90] });
    const cfg = settings({ workDays: [1] });
    app.setState({ students: [st], settings: cfg, coords: cityCoords([st]) });
    const errs = auditSchedule(app.Scheduler, { 1: [slot('mix', '15:00', '16:00')] }, [st], cfg);
    assert.ok(errs.some(e => /60-minute lesson/.test(e)), errs.join('; '));
  });
});


describe('flexible weekly time: "4 hours" splits into whatever fits', () => {
  const lensOf = (S, sch, id) => Object.values(sch).flat().filter(x => x.studentId === id)
    .map(x => S.toMin(x.end) - S.toMin(x.start)).sort((a, b) => b - a);

  test('starts from the longest pieces, a short scrap joins the last one', () => {
    const S = loadApp().Scheduler;
    const st = student('f', { lessonDuration: 120, flexMinutes: 240, minBlock: 60 });
    S.flexStart(st);
    assert.equal(JSON.stringify(st.durations), '[120,120]');
    assert.equal(st.lessonsPerWeek, 2);
    const odd = student('g', { lessonDuration: 120, flexMinutes: 270, minBlock: 60 });
    S.flexStart(odd);
    assert.equal(JSON.stringify(odd.durations), '[120,150]', '30 left over is shorter than the shortest piece');
    assert.equal(S.flexStart(student('h', { lessonDuration: 60 })), false, 'not flexible: untouched');
    const form = student('m', { lessonDuration: 60, flexMinutes: 240, minBlock: 60, maxBlock: 120 });
    S.flexStart(form);
    assert.equal(JSON.stringify(form.durations), '[120,120]', 'the longest piece, not the one-lesson length, sets the start');
  });

  test('splits only what is missing, never below the shortest piece', () => {
    const S = loadApp().Scheduler;
    const cfg = settings({ workDays: [1, 2, 3, 4, 5] });
    const st = student('f', { days: [1, 2, 3, 4, 5], lessonDuration: 120, flexMinutes: 240, minBlock: 60 });
    S.flexStart(st);
    const sch = { 1: [slot('f', '15:00', '17:00')] };
    assert.equal(JSON.stringify(S.flexSplit(sch, [st], cfg)), '["f"]');
    assert.equal(JSON.stringify(st.durations.slice().sort((a, b) => b - a)), '[120,60,60]');
    S.flexSplit({ 1: [slot('f', '15:00', '17:00')] }, [st], cfg);
    assert.equal(JSON.stringify(st.durations.slice().sort((a, b) => b - a)), '[120,60,60]', 'a 60 cannot split into two of at least 60');
    const placedAll = { 1: [slot('f', '15:00', '17:00')], 2: [slot('f', '15:00', '16:00')], 3: [slot('f', '15:00', '16:00')] };
    assert.equal(S.flexSplit(placedAll, [st], cfg).length, 0, 'nothing missing, nothing split');
  });

  test('no more pieces than days she is available', () => {
    const S = loadApp().Scheduler;
    const st = student('f', { days: [1, 2], lessonDuration: 120, flexMinutes: 240, minBlock: 60 });
    S.flexStart(st);
    assert.equal(S.flexSplit({}, [st], settings({ workDays: [1, 2, 3, 4, 5] })).length, 0);
  });

  test('only one-hour windows on four days: the pipeline gives four one-hour lessons', async () => {
    for (const seed of [1, 2, 3]) {
      const app = loadApp({ seed });
      const S = app.Scheduler;
      const f = student('f', { days: [1, 2, 3, 4], window: { start: '17:00', end: '18:00' }, lessonDuration: 120, flexMinutes: 240, minBlock: 60 });
      S.flexStart(f);
      const sts = [f, ...Array.from({ length: 6 }, (_, i) => student('s' + i, { days: [1, 2, 3, 4], lessonsPerWeek: 1 }))];
      const cfg = settings({ workDays: [1, 2, 3, 4] });
      const sch = await runPipeline(app, sts, cfg, cityCoords(sts), { refine: 600 });
      assert.equal(JSON.stringify(lensOf(S, sch, 'f')), '[60,60,60,60]', `seed ${seed}`);
      assert.equal(auditSchedule(S, sch, sts, cfg).length, 0, `seed ${seed}: ${auditSchedule(S, sch, sts, cfg)}`);
    }
  });

  test('room for two hours on one day and one-hour windows elsewhere: 2+1+1', async () => {
    const app = loadApp();
    const S = app.Scheduler;
    const f = student('f', { days: [1, 2, 3], lessonDuration: 120, flexMinutes: 240, minBlock: 60,
      availability: { 1: { on: true, start: '15:00', end: '17:00' }, 2: { on: true, start: '17:00', end: '18:00' }, 3: { on: true, start: '17:00', end: '18:00' } } });
    S.flexStart(f);
    const cfg = settings({ workDays: [1, 2, 3] });
    const sch = await runPipeline(app, [f], cfg, cityCoords([f]), { refine: 400 });
    assert.equal(JSON.stringify(lensOf(S, sch, 'f')), '[120,60,60]');
  });

  test('flexSync makes the pieces match the schedule that was kept', () => {
    const S = loadApp().Scheduler;
    const st = student('f', { lessonDuration: 120, flexMinutes: 240, minBlock: 60 });
    S.flexStart(st);
    S.flexSync({ 1: [slot('f', '15:00', '16:00')] }, [st]);
    assert.equal(JSON.stringify(st.durations), '[60,120,60]', '60 placed, 180 left as 120 + 60');
    assert.equal(st.lessonsPerWeek, 3);
  });

  test('a student without flexible time is untouched by the whole thing', async () => {
    const app = loadApp();
    const S = app.Scheduler;
    const st = student('p', { days: [1, 2], lessonDuration: 120, lessonsPerWeek: 2 });
    const before = JSON.stringify(st);
    assert.equal(S.flexSplit({}, [st], settings()).length, 0);
    S.flexSync({}, [st]);
    assert.equal(JSON.stringify(st), before);
  });
});


describe('found on a phone: new users, a stuck button, the week map', () => {
  const src = require('./harness').appSource();

  test('finishing the welcome gives working hours, so the first client can be saved', () => {
    const app = loadApp();
    app.setState({ settings: { ...app.defaultSettings() }, coords: {}, students: [] });
    app.ctx.document.getElementById = (id) => id === 'ob-addr' ? { value: 'Πλατεία Γεωργίου 1, Πάτρα' } : null;
    for (const f of ['updateNavLabels', 'renderHome', 'registerSW']) app.App[f] = () => {};
    app.App._obFinish();
    for (const d of app.state.settings.workDays) assert.ok(app.state.settings.dayHours[d], `day ${d} has hours`);
    const av = app.App.computeAvailabilityFromExceptions([]);
    assert.ok(Object.values(av).some(x => x.on), 'a new client is free on some day');
  });

  test('the welcome shown again from Settings changes nothing when closed', () => {
    const app = loadApp();
    app.setState({ settings: { ...app.defaultSettings(), dayHours: { 1: { start: '15:00', end: '22:00' } }, homeAddress: 'Σπίτι 1' }, coords: {}, students: [] });
    app.ctx.document.getElementById = (id) => id === 'ob-addr' ? { value: 'Άλλη 5, Πάτρα' } : null;
    for (const f of ['updateNavLabels', 'renderHome', 'registerSW', 'showOnboarding']) app.App[f] = () => {};
    const before = JSON.stringify(app.state.settings);
    app.App.replayWelcome();
    app.App._obFinish();
    assert.equal(JSON.stringify(app.state.settings), before);
    assert.ok(/data-click="App\.replayWelcome"/.test(src), 'the button is in Settings');
  });

  test('hours already set are not overwritten by the welcome', () => {
    const app = loadApp();
    app.setState({ settings: { ...app.defaultSettings(), dayHours: { 1: { start: '15:00', end: '22:00' } } }, coords: {}, students: [] });
    app.ctx.document.getElementById = (id) => id === 'ob-addr' ? { value: 'Πλατεία Γεωργίου 1, Πάτρα' } : null;
    for (const f of ['updateNavLabels', 'renderHome', 'registerSW']) app.App[f] = () => {};
    app.App._obFinish();
    assert.equal(app.state.settings.dayHours[1].start, '15:00');
  });

  test('the welcome does not finish with no starting point, but the demo does', () => {
    const app = loadApp();
    app.setState({ settings: { ...app.defaultSettings() }, coords: {}, students: [] });
    let removed = 0, demo = 0;
    app.ctx.document.getElementById = (id) => id === 'ob-addr' ? { value: '', focus(){} } : id === 'onboard-overlay' ? { remove(){ removed++; } } : null;
    for (const f of ['updateNavLabels', 'renderHome', 'registerSW']) app.App[f] = () => {};
    app.App.startDemo = () => { demo++; };
    let toasts = 0; app.Toast.show = () => { toasts++; };
    app.App._obFinish();
    assert.equal(toasts, 1, 'says why');
    assert.equal(removed, 0, 'stays open, asking for home');
    app.App._obFinish(true);
    assert.equal(removed, 1); assert.equal(demo, 1);
  });

  test('a client that cannot be saved gives the Save button back', () => {
    const app = loadApp();
    app.setState({ settings: { ...app.defaultSettings(), dayHours: {} }, students: [], coords: {} });
    const btn = { disabled: false, style: {}, textContent: 'Αποθήκευση' };
    const v = { 'st-name': 'Νίκος', 'st-addr': 'Μαιζώνος 1' };
    app.ctx.document.getElementById = (id) => (id in v) ? { value: v[id] } : null;
    app.ctx.document.querySelector = () => btn;
    app.Toast.show = () => {};
    app.App.saveStudent();
    assert.equal(btn.disabled, false);
    assert.equal(btn.textContent, 'Αποθήκευση');
  });

  test('the week map sits under the days, not in a folding panel', () => {
    assert.match(src, /<div id="week-map" class="wk-map">/);
    assert.ok(!/state\.weekMapOpen/.test(src));
  });

  test('on a touch screen every tappable chip is at least 36px high', () => {
    assert.match(src, /@media \(pointer: coarse\)\{\s*button\.chip, \.chip\[onclick\]\{ min-height:36px;/);
  });
});

describe('home is today: next stop, the day in order, add in one line, tick off', () => {
  function world(todayISO) {
    const app = loadApp();
    app.setState({ settings: settings({ workDays: [1, 2, 3, 4, 5] }), students: [], jobs: [],
      coords: { home: { lat: 38.2466, lon: 21.7346 } }, schedule: {} });
    app.App.todayISO = () => todayISO;
    app.Toast.show = () => {};
    return app;
  }
  const MON = '2026-11-02';

  test('the agenda mixes the week\'s lessons, jobs and errands by time, undated last and done at the end', () => {
    const app = world(MON);
    app.state.schedule = { 1: [slot('a', '17:00', '18:00', { studentName: 'Άννα' }), slot('b', '15:00', '16:00', { studentName: 'Βασίλης' })] };
    app.state.jobs = [
      { id: 'j1', name: 'Φαρμακείο', date: MON, kind: 'errand' },
      { id: 'j2', name: 'Τράπεζα', date: MON, kind: 'errand', window: { start: '11:00', end: '11:30' } },
      { id: 'j3', name: 'Ταχυδρομείο', date: MON, kind: 'errand', done: true, window: { start: '09:00', end: '09:30' } },
      { id: 'j4', name: 'Αύριο', date: '2026-11-03', kind: 'errand' },
    ];
    const order = app.App._todayAgenda().map(x => x.title);
    assert.equal(JSON.stringify(order), JSON.stringify(['Τράπεζα', 'Βασίλης', 'Άννα', 'Φαρμακείο', 'Ταχυδρομείο']));
  });

  test('a planned day gives its jobs the planned times', () => {
    const app = world(MON);
    app.state.jobs = [{ id: 'j1', name: 'Λέβητας', date: MON }];
    app.state.dayPlan = { date: MON, stops: [{ job: app.state.jobs[0], start: '10:20', end: '11:20' }] };
    const [x] = app.App._todayAgenda();
    assert.equal(x.time, '10:20'); assert.equal(x.kind, 'job');
  });

  test('typing on the home screen adds errands for today at once, no form', () => {
    const app = world(MON);
    let forms = 0;
    app.App.openJobDrawer = () => { forms++; };
    app.App.renderHome = () => {};
    app.ctx.document.getElementById = (id) => id === 'fab-qn' ? { value: 'φαρμακείο' } : null;
    app.App.homeQuickAdd();
    assert.equal(forms, 0);
    assert.equal(app.state.jobs.length, 1);
    assert.equal(app.state.jobs[0].name, 'Φαρμακείο');
    assert.equal(app.state.jobs[0].date, MON);
    assert.equal(app.state.jobs[0].kind, 'errand');
    assert.equal(app.state.scheduleMode, undefined, 'the schedule tab the person had is left as it was');
  });

  test('with AI on, one long spoken message is cut by meaning: pauses do not make 35 errands', async () => {
    const app = world(MON);
    app.App.renderHome = () => {};
    app.state.settings.voiceCloud = true;
    app.ctx.aiBase = () => 'x';
    const said = 'πάω στο φαρμακείο στην Ερμού 12 εεε στις 10 μετά να περάσω από την εφορία και μετά καφέ στο κέντρο';
    app.ctx.fetch = async (url, o) => { app.sent = { url, body: JSON.parse(o.body) };
      return { ok: true, json: async () => ({ items: [
        { title: 'Φαρμακείο', place: 'Ερμού 12', start: '10:00', duration_min: 0, date: '' },
        { title: 'Εφορία', place: '', start: '', duration_min: 0, date: '' },
        { title: 'Καφές', place: 'κέντρο', start: '', duration_min: 0, date: '' } ] }) }; };
    app.ctx.document.getElementById = (id) => id === 'fab-qn' ? { value: said } : null;
    app.App.homeQuickAdd();
    await new Promise(r => setTimeout(r, 50));
    assert.match(app.sent.url, /\/ai\/day$/);
    assert.equal(app.sent.body.text, said);
    assert.deepStrictEqual(app.state.jobs.map(j => j.name), ['Φαρμακείο', 'Εφορία', 'Καφές']);
    assert.equal(app.state.jobs[0].date, MON);
  });
  test('if the AI answer fails, the rules cut the message as before', async () => {
    const app = world(MON);
    app.App.renderHome = () => {};
    app.state.settings.voiceCloud = true;
    app.ctx.aiBase = () => 'x';
    app.ctx.fetch = async () => ({ ok: false });
    app.ctx.document.getElementById = (id) => id === 'fab-qn' ? { value: 'φαρμακείο' } : null;
    app.App.homeQuickAdd();
    await new Promise(r => setTimeout(r, 50));
    assert.deepStrictEqual(app.state.jobs.map(j => j.name), ['Φαρμακείο']);
  });

  test('with "Tomorrow" chosen on home, what is typed goes to tomorrow; a day word still wins', () => {
    const app = world(MON);
    app.App.renderHome = () => {};
    app.state.homeDay = 1;
    app.ctx.document.getElementById = (id) => id === 'fab-qn' ? { value: 'φαρμακείο' } : null;
    app.App.homeQuickAdd();
    assert.equal(app.state.jobs[0].date, '2026-11-03');
    assert.equal(app.App._todayAgenda(app.App.homeDateISO()).length, 1);
    assert.equal(app.App._todayAgenda().length, 0, 'today is still empty');
  });

  test('a day word still wins: "αύριο τράπεζα" is for tomorrow', () => {
    const app = world(MON);
    app.App.renderHome = () => {};
    app.ctx.document.getElementById = (id) => id === 'fab-qn' ? { value: 'αύριο τράπεζα και φούρνος' } : null;
    app.App.homeQuickAdd();
    assert.equal(JSON.stringify(app.state.jobs.map(j => [j.name, j.date])), JSON.stringify([['Τράπεζα', '2026-11-03'], ['Φούρνος', '2026-11-03']]));
  });

  test('ticking a job done is saved, drops the old plan, and ticking again undoes it', () => {
    const app = world(MON);
    app.state.jobs = [{ id: 'j1', name: 'Φαρμακείο', date: MON, kind: 'errand' }];
    app.state.dayPlan = { date: MON, stops: [] };
    app.state.currentScreen = 'home';
    let saved = 0; app.Storage.saveJobs = () => { saved++; };
    app.App.renderHome = () => {};
    app.App.toggleJobDone('j1');
    assert.equal(app.state.jobs[0].done, true); assert.equal(saved, 1); assert.equal(app.state.dayPlan, null);
    app.App.toggleJobDone('j1');
    assert.equal(app.state.jobs[0].done, false);
  });

  test('the days over the map: weekdays for a set week, dates for day-by-day work, both for both', () => {
    const app = world(MON);
    const labels = () => [...app.App._homeDaysHtml(MON).matchAll(/>([^<]*)<\/button>/g)].map(m => m[1]);
    app.state.schedule = { 2: [slot('a', '15:00', '16:00')] };
    assert.equal(labels()[1], 'Τρί');
    app.state.schedule = {}; app.state.jobs = [{ id: 'j', name: 'x', date: MON }];
    assert.equal(labels()[1], '3/11');
    app.state.schedule = { 2: [slot('a', '15:00', '16:00')] };
    assert.equal(labels()[1], 'Τρί 3');
    assert.equal(labels().length, 7);
    app.App.renderHome = () => {};
    app.App.setHomeDay(3);
    assert.equal(app.App.homeDateISO(), '2026-11-05');
  });

  test('the home screen shows the next stop, the map, the day tools and the statistics', () => {
    const src = require('./harness').appSource();
    const home = src.slice(src.indexOf('  _homeMapHtml(empty){'), src.indexOf('  homeQuickAdd(boxId){'));
    assert.match(home, /next-card/);
    assert.match(home, /id="home-map"/);
    assert.ok(!/id="home-qn"/.test(home), 'adding moved to the + button');
    assert.match(src, /id="nav-fab"/);
    assert.match(home, /data-click="App\.setHomeDay" data-args="\$\{jsa\(i\)\}"/, 'the next 7 days are one tap away');
    assert.ok(!/id="home-qa"/.test(home), 'no typing line on home: the + button adds');
    assert.match(home, /data-click="App\.homePlan"/, 'plan the day from home');
    assert.match(home, /_homeStatsHtml\(/, 'the statistics are back below the day');
  });
});

describe('the + button: choices in an arc, the screen decides the first', () => {
  test('home starts with an errand, clients with a client, the schedule with an appointment', () => {
    const app = loadApp();
    app.setState({ settings: settings(), students: [], jobs: [], coords: {}, schedule: {} });
    const first = (screen) => { app.state.currentScreen = screen; return app.App._fabItems().map(x => x.key); };
    assert.equal(first('home')[0], 'errand');
    assert.equal(first('students')[0], 'client');
    assert.equal(first('schedule')[0], 'job');
    for (const s of ['home', 'students', 'schedule', 'route', 'settings'])
      assert.equal(JSON.stringify(first(s).slice().sort()), JSON.stringify(['client', 'errand', 'job']), s + ': always the same three');
  });

  test('a long press is not also a tap: it opens dictation, not the menu', () => {
    const app = loadApp();
    app.setState({ settings: settings(), students: [], jobs: [], coords: {}, schedule: {} });
    let toggled = 0; app.App.fabToggle = () => { toggled++; };
    app.App._fabLong = true;
    app.App.fabClick({ preventDefault() {} });
    assert.equal(toggled, 0);
    app.App.fabClick({ preventDefault() {} });
    assert.equal(toggled, 1, 'the next ordinary tap opens it');
  });
});

describe('every home button does something', () => {
  const MON = '2026-11-02';
  function world() {
    const app = loadApp();
    app.setState({ settings: settings(), students: [student('c0')], jobs: [], coords: {}, schedule: {} });
    app.App.todayISO = () => MON;
    const calls = [];
    for (const f of ['nav', 'openStudentDrawer', 'openJobDrawer', 'renderSchedule', 'switchDay', 'planTheDay', 'renderHome'])
      app.App[f] = (...a) => { calls.push([f, ...a]); return f === 'planTheDay' ? Promise.resolve() : undefined; };
    return { app, calls };
  }
  test('a lesson opens its client; an errand opens its form on the errands day', () => {
    const { app, calls } = world();
    app.App.homeOpen('lesson', 'c0');
    assert.ok(calls.some(c => c[0] === 'openStudentDrawer' && c[1] === 'c0'));
    app.state.jobs = [{ id: 'j1', name: 'Φαρμακείο', date: MON, kind: 'errand' }];
    app.App.homeOpen('errand', 'j1');
    assert.equal(app.state.scheduleMode, 'errands'); assert.equal(app.state.planDate, MON);
    assert.ok(calls.some(c => c[0] === 'openJobDrawer' && c[1] === 'j1'));
  });
  test('plan: errands first, else the work jobs, else a message instead of nothing', async () => {
    const { app, calls } = world();
    const shown = []; app.Toast.show = (m) => shown.push(m);
    await app.App.homePlan();
    assert.equal(calls.filter(c => c[0] === 'planTheDay').length, 0);
    assert.equal(shown.length, 1, 'says how to add');
    app.state.jobs = [{ id: 'w1', name: 'Λέβητας', date: MON }];
    let modeSeen = null; app.App.planTheDay = async () => { modeSeen = app.state.scheduleMode; };
    await app.App.homePlan();
    assert.equal(modeSeen, 'day');
    app.state.jobs.push({ id: 'e1', name: 'Τράπεζα', date: MON, kind: 'errand' });
    await app.App.homePlan();
    assert.equal(modeSeen, 'errands');
    assert.equal(app.state.scheduleMode, undefined, 'the schedule tab is left as it was');
  });
  test('the statistics open where they come from', () => {
    const { app, calls } = world();
    app.App.homeGo('students'); app.App.homeGo('route'); app.App.homeGo('today');
    const navs = calls.filter(c => c[0] === 'nav').map(c => c[1]);
    assert.equal(JSON.stringify(navs), JSON.stringify(['students', 'route', 'schedule']));
    assert.ok(calls.some(c => c[0] === 'switchDay' && c[1] === 1), 'today: Monday');
  });
});

describe('before and after: the same rules, the same distances, only the planning differs', () => {
  const DATE = '2026-11-02';
  const dayWorld = (pts, extra = {}) => {
    const app = loadApp();
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '09:00', end: '20:00' } } });
    const coords = { home: { lat: 38.2466, lon: 21.7346 } };
    const jobs = pts.map((c, i) => { coords['j' + i] = c; return { id: 'j' + i, name: 'J' + i, date: DATE, address: 'a' + i, durationMin: 20, ...(extra[i] || {}) }; });
    app.setState({ settings: cfg, coords, students: [], jobs, schedule: {} });
    return { app, S: app.Scheduler, cfg, coords, jobs };
  };
  // East, west, east, west: the typed order zig-zags across town.
  const zig = [{ lat: 38.25, lon: 21.80 }, { lat: 38.25, lon: 21.67 }, { lat: 38.26, lon: 21.81 }, { lat: 38.26, lon: 21.66 }];

  test('the "before" is the order typed; the plan saves what that zig-zag wastes', async () => {
    const { S, cfg, coords, jobs } = dayWorld(zig);
    const p = await S.planDay(jobs, cfg, coords, DATE, { hours: { start: '09:00', end: '20:00' }, errand: true, budgetMs: 800 });
    assert.equal(p.before.kind, 'typed');
    assert.equal(p.before.stops, 4); assert.equal(p.after.stops, 4);
    assert.ok(p.after.km < p.before.km * 0.8, `${p.after.km} vs ${p.before.km}`);
    // the before is exactly the typed order laid out, measured by the same function
    const { clients } = S._dayFrame(jobs, 1, cfg, { start: '09:00', end: '20:00' }, true);
    const laid = S.relayoutDay(clients.map(c => S._lessonSlot(c, c.lessonDuration)), 1, clients, cfg);
    assert.equal(JSON.stringify(laid.map(x => x.studentId)), '["j0","j1","j2","j3"]');
    assert.equal(p.before.km.toFixed(6), S.dayKm(laid, 1, cfg).toFixed(6));
  });

  test('a day has two natural "before"s, as written and by due time: the saving is given between them', async () => {
    const { S, cfg, coords, jobs } = dayWorld(zig, { 0: { window: { start: '12:00', end: '20:00' } }, 1: { window: { start: '09:00', end: '20:00' } },
      2: { window: { start: '12:00', end: '20:00' } }, 3: { window: { start: '09:00', end: '20:00' } } });
    const p = await S.planDay(jobs, cfg, coords, DATE, { hours: { start: '09:00', end: '20:00' }, errand: true, budgetMs: 800 });
    assert.ok(p.before.range && p.before.range.km[1] > p.before.range.km[0], 'two different orders, two figures');
    assert.ok(p.before.range.km[0] <= p.before.km && p.before.km <= p.before.range.km[1], 'the typed order is one end or inside');
    const html = loadApp().App._savingsCardHtml({ kind: 'typed', before: { ...p.before, stops: 4, drive: 60, idle: 10 }, after: { km: 5, drive: 20, idle: 0, stops: 4 } }, 'day');
    assert.match(html, /\d+\.\d–\d+\.\d km/, 'from–to in the card');
  });

  test('an order that cannot work falls back to the order of time, never a bad one', () => {
    const { S, cfg, jobs } = dayWorld(zig, { 3: { window: { start: '09:00', end: '09:40' } } });
    const { clients } = S._dayFrame(jobs, 1, cfg, { start: '09:00', end: '20:00' }, true);
    const b = S.dayBaseline(clients, cfg, 1);
    assert.equal(b.kind, 'time');
    assert.equal(b.slots[0].studentId, 'j3', 'the 9:00 job goes first');
  });

  test('the plan is never worse than the typed order', async () => {
    // Typed in a straight line out of town; the "planner" is made to zig-zag.
    const pts = [{ lat: 38.25, lon: 21.75 }, { lat: 38.25, lon: 21.78 }, { lat: 38.25, lon: 21.81 }, { lat: 38.25, lon: 21.84 }];
    const { S, cfg, coords, jobs } = dayWorld(pts);
    const frame = S._dayFrame(jobs, 1, cfg, { start: '09:00', end: '20:00' }, true);
    const bad = S.relayoutDay([0, 3, 1, 2].map(i => S._lessonSlot(frame.clients[i], 20)), 1, frame.clients, frame.cfg);
    S.runMultiAttempt = async () => ({ schedule: { 1: bad } });
    S.alnsOptimize = async () => {}; S.tidyDays = () => {}; S.compactDays = () => {}; S.enforceConstraints = () => {};
    const p = await S.planDay(jobs, cfg, coords, DATE, { hours: { start: '09:00', end: '20:00' }, errand: true });
    assert.equal(JSON.stringify(p.stops.map(x => x.job.id)), '["j0","j1","j2","j3"]', 'the typed order is kept');
    assert.equal(p.after.km.toFixed(6), p.before.km.toFixed(6));
  });

  test('the saving is before minus after; more stops fitted is said, not turned into km', () => {
    const app = loadApp();
    app.setState({ settings: settings({ fuelConsumption: 10, fuelPrice: 2 }), students: [], jobs: [], coords: {}, schedule: {} });
    const s = app.App.savingsOf({ before: { km: 30, drive: 50, idle: 10, stops: 5 }, after: { km: 20, drive: 35, idle: 0, stops: 5 } });
    assert.equal(s.km, 10); assert.equal(s.minutes, 25); assert.equal(s.eur.toFixed(2), '2.00'); assert.equal(Math.round(s.pct), 33);
    const m = app.App.savingsOf({ before: { km: 30, drive: 50, idle: 0, stops: 5 }, after: { km: 40, drive: 60, idle: 0, stops: 6 } });
    assert.equal(m.same, false); assert.equal(m.more, 1); assert.equal(m.km, 0);
  });

  test('the week keeps its first plain placement as the "before"', async () => {
    const app = loadApp({ seed: 2 });
    const sts = Array.from({ length: 6 }, (_, i) => student('s' + i, { lessonsPerWeek: 1 }));
    const cfg = settings();
    app.setState({ coords: cityCoords(sts), students: sts, settings: cfg });
    const r = await app.Scheduler.runMultiAttempt(sts, cfg, cityCoords(sts), 2, false);
    assert.ok(r._baseline, 'kept');
    assert.equal(app.Scheduler.countTotal(r._baseline), 6);
  });

  test('records stay on the device, one per date, and the latest week', () => {
    const app = loadApp();
    app.setState({ settings: settings(), students: [], jobs: [], coords: {}, schedule: {} });
    let saved = null; app.Storage.saveSavings = (v) => { saved = v; };
    app.App.recordSavings('day', DATE + '|errands', { before: { km: 1 }, after: { km: 1 } });
    app.App.recordSavings('week', null, { before: { km: 2 }, after: { km: 1 } });
    assert.ok(saved.days[DATE + '|errands']); assert.equal(saved.week.before.km, 2);
  });
});

describe('swipe right to delete: the day closes the gap', () => {
  const DATE = '2030-01-07';
  async function planned(n = 4, extra = {}) {
    const app = loadApp();
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '09:00', end: '20:00' } } });
    const coords = { home: { lat: 38.2466, lon: 21.7346 } };
    const pts = [[38.25, 21.80], [38.25, 21.67], [38.26, 21.81], [38.26, 21.66]];
    const jobs = pts.slice(0, n).map((c, i) => { coords['e' + i] = { lat: c[0], lon: c[1] }; return { id: 'e' + i, name: 'E' + i, date: DATE, kind: 'errand', address: 'x' + i, durationMin: 30, ...(extra[i] || {}) }; });
    app.setState({ settings: cfg, coords, students: [], jobs, schedule: {} });
    const plan = await app.Scheduler.planDay(jobs, cfg, coords, DATE, { hours: { start: '09:00', end: '20:00' }, errand: true, budgetMs: 400 });
    return { app, S: app.Scheduler, cfg, plan };
  }
  test('a stop taken out: the ones after it move up, the ones before stay', async () => {
    const { S, cfg, plan } = await planned();
    const gone = plan.stops[1];
    const next = S.dropStop(plan, cfg, gone.job.id, null);
    assert.equal(next.stops.length, 3);
    assert.equal(next.stops[0].start, plan.stops[0].start, 'the first is untouched');
    assert.ok(S.toMin(next.stops[1].start) < S.toMin(plan.stops[2].start), 'the next one moved up');
    assert.equal(next.refit, true);
    assert.equal(next.issues.length, 0);
    assert.equal(next.before, null, 'the old before/after no longer applies');
  });
  test('today: what started before now keeps its time, the rest start from now', async () => {
    const { S, cfg, plan } = await planned();
    const nowMin = S.toMin(plan.stops[1].start) + 5;          // the second one is under way
    const next = S.dropStop(plan, cfg, plan.stops[2].job.id, nowMin);
    assert.equal(next.stops[0].start, plan.stops[0].start);
    assert.equal(next.stops[1].start, plan.stops[1].start, 'under way: not moved');
    assert.ok(S.toMin(next.stops[2].start) >= nowMin, 'nothing is put in the past');
  });
  test('the one under way deleted: the rest start from now, never in the past', async () => {
    const { S, cfg, plan } = await planned();
    const nowMin = S.toMin(plan.stops[0].start) + 10;
    const next = S.dropStop(plan, cfg, plan.stops[0].job.id, nowMin);
    for (const x of next.stops) assert.ok(S.toMin(x.start) >= nowMin, x.start);
  });
  test('if the rest no longer fit from now, they keep their times', async () => {
    const { S, cfg, plan } = await planned();
    const nowMin = S.toMin(plan.stops[1].start) - 1;
    const tight = { ...plan, hours: { start: '09:00', end: S.toTime(nowMin + 20) } };   // no room left for a 30-minute stop
    const next = S.dropStop(tight, cfg, plan.stops[3].job.id, nowMin);
    assert.equal(next.refit, false);
    assert.equal(JSON.stringify(next.stops.map(x => x.start)), JSON.stringify(plan.stops.slice(0, 3).map(x => x.start)));
  });
  test('the app deletes, offers undo, and undo brings the day back exactly', async () => {
    const { app, plan } = await planned();
    app.state.dayPlan = plan; app.state.currentScreen = 'schedule';
    app.App.renderSchedule = () => {};
    let action = null; app.Toast.show = (m, ty, d, a) => { action = a; };
    const id = plan.stops[1].job.id, times = JSON.stringify(plan.stops.map(x => x.start));
    app.App.swipeDeleteJob(id);
    assert.equal(app.state.jobs.length, 3); assert.equal(app.state.dayPlan.stops.length, 3);
    assert.ok(action && typeof action.run === 'function');
    action.run();
    assert.equal(app.state.jobs.length, 4);
    assert.equal(JSON.stringify(app.state.dayPlan.stops.map(x => x.start)), times);
  });
});

describe('the week as a ribbon: areas, and a day that opens in place', () => {
  test('the place of an address, as the geocoders write them', () => {
    const A = loadApp().App;
    assert.equal(A._placeOf('Ψαρών, 265 00 Ρίο, Ελλάδα'), 'Ρίο');
    assert.equal(A._placeOf('Αραχωβίτικα, Δημοτική Ενότητα Ρίου, 265 04'), 'Ρίου');
    assert.equal(A._placeOf('Θεοφράστου, Πάτρα, 264 43'), 'Πάτρα');
    assert.equal(A._placeOf('Ανθεμίου 9, Μέσα Αγυιά, Δημοτική Ενότητα Πατρέων, 264 41'), 'Πατρέων');
    assert.equal(A._placeOf('Ψαρών, Αραχοβίτικα, Ρίο'), 'Ρίο');
    assert.equal(A._placeOf('Κορίνθου 210'), 'Κορίνθου 210', 'nothing better: the address itself');
  });
  test('names that differ only in their ending are one area, named by the commonest form', () => {
    const app = loadApp();
    const st = (id, address) => student(id, { address });
    app.setState({ settings: settings(), students: [st('a', 'Ψαρών, 265 00 Ρίο, Ελλάδα'), st('b', 'Αραχωβίτικα, Δημοτική Ενότητα Ρίου, 265 04'), st('c', 'Ζαΐμη, 265 00 Ρίο, Ελλάδα'),
      st('d', 'Θεοφράστου, Πάτρα, 264 43'), st('e', 'Ανθεμίου 9, Μέσα Αγυιά, Δημοτική Ενότητα Πατρέων, 264 41')], schedule: {}, coords: {}, jobs: [] });
    const Z = app.App._zones();
    assert.equal(JSON.stringify(Z.list.map(g => [g.name, g.ids.length])), '[["Ρίο",3],["Πάτρα",2]]');
    assert.equal(Z.byId.b.name, 'Ρίο'); assert.equal(Z.byId.e.name, 'Πάτρα');
  });
  test('tapping a day opens it with its path and lessons; tapping again closes it', () => {
    const app = loadApp();
    const sts = [student('r', { address: 'Ψαρών, 265 00 Ρίο, Ελλάδα' }), student('p', { address: 'Θεοφράστου, Πάτρα, 264 43' })];
    app.setState({ settings: settings({ workDays: [1, 2] }), students: sts, coords: cityCoords(sts), jobs: [],
      schedule: { 1: [slot('r', '15:00', '16:00'), slot('p', '16:30', '17:30')], 2: [] }, scheduleDay: 1 });
    assert.ok(!/wk-row open/.test(app.App._weekRibbonHtml()), 'every day starts closed');
    app.ctx.document.getElementById = () => null;
    app.App.renderDaySlots = () => {}; app.App._drawWeekMap = () => {};
    app.App.toggleWeekDay(1);
    let html = app.App._weekRibbonHtml();
    assert.match(html, /class="wk-row open has-lessons"/);
    assert.match(html, /Ρίο<\/span><span class="wk-arrow">→<\/span><span[^>]*>Πάτρα/, 'where the day goes');
    assert.match(html, /id="day-slots"/);
    assert.ok(html.indexOf('id="week-map"') > html.indexOf('id="day-slots"'), 'the map is below the open day');
    app.App.toggleWeekDay(1);
    assert.equal(app.state.weekOpen, null, 'closed');
    assert.ok(!/id="day-slots"/.test(app.App._weekRibbonHtml()));
    app.App.toggleWeekDay(2);
    assert.equal(app.state.weekOpen, 2); assert.equal(app.state.scheduleDay, 2);
  });
});

describe('home: the map on top, cards that slide, the drive before each stop', () => {
  const MON = '2026-11-02';
  test('no big next-stop card; each stop shows the drive into it; the day ends at home', () => {
    const app = loadApp();
    const sts = [student('a', { address: 'Ψαρών, Ρίο', phone: '6941234567' }), student('b', { address: 'Θεοφράστου, Πάτρα', phone: '6941234568' })];
    app.setState({ settings: settings(), students: sts, coords: cityCoords(sts), jobs: [], schedule: { 1: [slot('a', '23:40', '23:45'), slot('b', '23:50', '23:55')] } });
    app.App.todayISO = () => MON; app.state.homeDay = 0;
    const L = { client: 'Πελάτης', clients: 'Πελάτες', session: 'Ραντεβού', sessions: 'Ραντεβού' };
    const html = app.App._homeTodayHtml(L, 0, 0, { km: 0 }, []);
    assert.ok(!/next-card main/.test(html), 'no big card for the next stop; the list below shows it');
    assert.equal((html.match(/class="rt-leg"/g) || []).length, 3, 'two drives in, one home');
    assert.equal((html.match(/class="rt-home/g) || []).length, 2, 'leaves home, comes back home');
    assert.match(html, /2 στάσεις/);
  });
  test('"in 13 hours" reads as hours, not 793 minutes', () => {
    const src = require('./harness').appSource();
    assert.match(src, /inMin < 60 \? tf\('home_in_min'/);
    assert.match(src, /home_in_hm:'σε \{h\}ω \{m\}′'/);
  });
});

describe('clients as a wallet of cards', () => {
  test('each card carries its colour, its times on the week, and a call button when there is a number', () => {
    const app = loadApp();
    const a = student('a', { name: 'Κοραλίνα', phone: '694 123 4567', color: 2 });
    app.setState({ settings: settings({ workDays: [1, 3] }), students: [a], coords: {}, jobs: [], schedule: { 1: [slot('a', '14:30', '15:30')], 3: [slot('a', '15:00', '16:00')] } });
    const html = app.App.studentCard(a);
    assert.match(html, /class="student-card wallet-card"[^>]*style="--cc:#d97706"/);
    assert.match(html, /<span>Δευ 14:30<\/span><span>Τετ 15:00<\/span>/);
    assert.match(html, /href="tel:6941234567"/);
  });
});

describe('more lessons than days they fit on: a double lesson where one fits', () => {
  const cfg = () => settings({ workDays: [1, 2, 3, 4, 5, 6], dayHours: Object.fromEntries([1, 2, 3, 4, 5, 6].map(d => [d, { start: '14:30', end: '22:00' }])) });
  const ioanna = (n) => student('io', { lessonsPerWeek: n, lessonDuration: 60, availability: {
    1: { on: true, start: '16:30', end: '21:30' }, 2: { on: true, start: '14:30', end: '15:04' }, 3: { on: true, start: '16:30', end: '19:15' },
    4: { on: true, start: '14:31', end: '15:00' }, 5: { on: true, start: '14:33', end: '15:00' }, 6: { on: false } } });
  test('four hours on three possible days become 2 + 1 + 1', () => {
    const S = loadApp().Scheduler;
    // Mon and Wed fit an hour (and two); Tue, Thu, Fri are under an hour; Sat off → 2 days... add Sat
    const st = ioanna(4); st.availability[6] = { on: true, start: '14:30', end: '17:30' };
    assert.equal(JSON.stringify(S.autoCombine(st, cfg())), '[120,60,60]');
  });
  test('nothing changes when the days are enough, or when no day holds a double', () => {
    const S = loadApp().Scheduler;
    const st = ioanna(2);
    assert.equal(S.autoCombine(st, cfg()), null, 'two lessons, two days');
    const tight = ioanna(3); tight.availability[1] = { on: true, start: '16:30', end: '17:45' }; tight.availability[3] = { on: true, start: '16:30', end: '17:45' };
    assert.equal(S.autoCombine(tight, cfg()), null, 'no day has two hours free');
    assert.equal(S.autoCombine({ ...ioanna(4), forceMerge: true, mergeMode: 'always' }, cfg()), null, 'merging already asked for');
  });
  test('with the double lesson every hour is placed', async () => {
    const app = loadApp({ seed: 1 }); const S = app.Scheduler;
    const st = ioanna(4); st.availability[6] = { on: true, start: '14:30', end: '17:30' };
    const c = cfg();
    const durs = S.autoCombine(st, c); st.durations = durs; st.lessonsPerWeek = durs.length; st.lessonDuration = Math.max(...durs);
    const sch = await runPipeline(app, [st], c, cityCoords([st]), { refine: 300 });
    const mins = Object.values(sch).flat().reduce((a, x) => a + S.toMin(x.end) - S.toMin(x.start), 0);
    assert.equal(mins, 240);
  });
});

describe('✕ stops the calculation at once', () => {
  test('without a worker the first phase runs on the page, as before', async () => {
    const app = loadApp();
    await assert.rejects(app.App._workerRun([], settings(), {}, 1), /no-worker|no-source/);
  });
  test('a tap hides the bar, gives Refresh back and stops the worker', () => {
    const app = loadApp();
    app.state._schedulingInProgress = true; app.state._schedulingCancelled = false;
    let stopped = null, hidden = false;
    app.App._schedWorker = { w: {}, reject: (e) => { stopped = e.message; } };
    app.ctx.schedProgress = (p) => { if (p === null) hidden = true; };
    app.App.cancelScheduling();
    assert.equal(app.state._schedulingCancelled, true);
    assert.equal(stopped, 'cancelled');
    assert.equal(app.state._cancelShown, true, 'the cancel is said once, at the tap');
  });
  test('every long loop of the refinement checks the cancel', () => {
    const src = require('./harness').appSource();
    assert.ok((src.match(/timeUp = \(\) => Date\.now\(\) - t0 > budgetMs \|\| this\._stopped\(\)/g) || []).length >= 4, 'ejection chains, inter-day moves, block moves, 2-opt*');
    assert.match(src, /while\(Date\.now\(\) - t0 < budgetMs && !this\._stopped\(\)\)/, 'string removals');
    assert.match(src, /round < 40 && Date\.now\(\) - t0 < budgetMs && !this\._stopped\(\)/, 'rebalancing');
  });
  test('after a cancel, the bar does not come back for the stopping run', () => {
    const app = loadApp();
    app.state._schedulingCancelled = true;
    let shown = false;
    app.ctx.document.getElementById = (id) => id === 'sched-overlay' ? { style: { set display(v){ if (v === 'block') shown = true; } }, classList: { add(){}, remove(){} } } : null;
    app.ctx.schedProgress(40, 'x', 'y');
    assert.equal(shown, false);
  });
});

describe('moves for whole runs and blocks', () => {
  const cfg = () => settings({ workDays: [1, 2], dayHours: { 1: { start: '15:00', end: '22:00' }, 2: { start: '15:00', end: '22:00' } } });
  // Two towns: E (east) and W (west), 15 km apart; home in between.
  const coords = { home: { lat: 38.25, lon: 21.75 }, e1: { lat: 38.25, lon: 21.84 }, e2: { lat: 38.251, lon: 21.841 }, w1: { lat: 38.25, lon: 21.66 }, w2: { lat: 38.251, lon: 21.661 } };
  test('2-opt*: east-then-west and west-then-east swap tails, one town a day', async () => {
    const app = loadApp(); const S = app.Scheduler;
    const sts = ['e1', 'e2', 'w1', 'w2'].map(id => student(id, { days: [1, 2] }));
    const c = cfg();
    app.setState({ settings: c, students: sts, coords, schedule: {} });
    // Monday goes east then west, Tuesday west then east: swapping the tails
    // gives one day in each town.
    const sch = { 1: [slot('e1', '15:00', '16:00'), slot('w1', '16:40', '17:40')], 2: [slot('w2', '15:00', '16:00'), slot('e2', '16:40', '17:40')] };
    const before = S._weekCost(sch, c);
    const r = await S.twoOptStar(sch, sts, c, 2000);
    assert.ok(r.moves >= 1);
    assert.ok(S._weekCost(sch, c) < before * 0.7, `${S._weekCost(sch, c)} vs ${before}`);
    assert.equal(S.verifySchedule(sch, sts, c).length, 0);
    // no day crosses town and back: each town's stops are together in the day
    for (const d of [1, 2]) {
      const seq = (sch[d] || []).map(x => x.studentId[0]).join('');
      assert.ok(!/ewe|wew/.test(seq), `day ${d}: ${seq}`);
    }
  });
  test('a merged double, which no other pass moves, goes to the day its neighbours are on', async () => {
    const app = loadApp(); const S = app.Scheduler;
    const dbl = student('e1', { days: [1, 2], lessonsPerWeek: 2, forceMerge: true, mergeMode: 'always' });
    const sts = [dbl, student('e2', { days: [2] }), student('w1', { days: [1] }), student('w2', { days: [1] })];
    const c = cfg();
    app.setState({ settings: c, students: sts, coords, schedule: {} });
    const block = { ...slot('e1', '15:00', '17:00'), merged: true, mergedCount: 2, duration: 120 };
    const sch = { 1: [block, slot('w1', '17:40', '18:40'), slot('w2', '18:45', '19:45')], 2: [slot('e2', '15:00', '16:00')] };
    const before = S._weekCost(sch, c);
    const r = await S.blockMoves(sch, sts, c, 2000);
    assert.equal(r.relocate + r.swap >= 1, true);
    assert.ok(sch[2].some(x => x.studentId === 'e1' && x.merged), 'the double moved to Tuesday, with e2');
    assert.ok(S._weekCost(sch, c) < before);
    assert.equal(S.verifySchedule(sch, sts, c).length, 0);
  });
});

describe('reminders: the phone calendar, and notifications while the app runs', () => {
  const MON = '2026-11-02';
  function world() {
    const app = loadApp();
    app.setState({ settings: settings(), students: [], jobs: [], coords: {}, schedule: {} });
    app.App.todayISO = () => MON;
    return app;
  }
  test('the calendar file has one event per timed, open item, with a 15-minute alarm', () => {
    const app = world();
    const ics = app.App.buildICS([
      { id: 'j1', title: 'Φαρμακείο, Κορίνθου', address: 'Κορίνθου 5, Πάτρα', time: '09:30', end: '10:00' },
      { id: 'j2', title: 'Χωρίς ώρα' }, { id: 'j3', title: 'Έγινε', time: '11:00', done: true }], MON, 15);
    assert.equal((ics.match(/BEGIN:VEVENT/g) || []).length, 1);
    assert.match(ics, /DTSTART:20261102T093000\r\n/);
    assert.match(ics, /DTEND:20261102T100000\r\n/);
    assert.match(ics, /TRIGGER:-PT15M/);
    assert.match(ics, /SUMMARY:Φαρμακείο\\, Κορίνθου/, 'commas are escaped');
    assert.match(ics, /^BEGIN:VCALENDAR\r\n[\s\S]*END:VCALENDAR\r\n$/);
  });
  test('an item without an end gets half an hour', () => {
    const ics = world().App.buildICS([{ id: 'a', title: 'x', time: '23:45' }], MON, 15);
    assert.match(ics, /DTEND:20261102T001500|DTEND:20261102T241500/);
  });
  test('reminders are set only with permission, only for what is still ahead, 15 minutes early', () => {
    const app = world();
    app.state.jobs = [
      { id: 'past', name: 'Past', date: MON, window: { start: '08:00', end: '08:30' } },
      { id: 'soon', name: 'Soon', date: MON, window: { start: '10:30', end: '11:00' } },
      { id: 'done', name: 'Done', date: MON, done: true, window: { start: '12:00', end: '12:30' } },
      { id: 'later', name: 'Later', date: MON, window: { start: '21:00', end: '21:30' } },
      { id: 'far',  name: 'Far',  date: MON, window: { start: '23:50', end: '23:55' } }];   // more than 12 hours out
    const timers = [];
    app.ctx.setTimeout = (f, ms) => { timers.push(ms); return timers.length; };
    app.ctx.clearTimeout = () => {};
    app.ctx.Notification = { permission: 'denied' };
    assert.equal(app.App.scheduleReminders(new Date(2026, 10, 2, 10, 0)), 0);
    app.ctx.Notification = { permission: 'granted' };
    const n = app.App.scheduleReminders(new Date(2026, 10, 2, 10, 0));
    assert.equal(n, 2);
    assert.equal(timers[0], 15 * 60000, '10:30 - 15 min = 10:15, a quarter of an hour from 10:00');
    assert.equal(timers[1], (20 * 60 + 45 - 600) * 60000);
  });
  test('the home screen offers the calendar, and reminders while permission is still to be asked', () => {
    const src = require('./harness').appSource();
    const home = src.slice(src.indexOf('  _homeTodayHtml('), src.indexOf('  homeQuickAdd(){'));
    assert.match(home, /data-click="App\.exportCalendar"/);
    assert.match(home, /Notification\.permission === 'default'[\s\S]*data-click="App\.enableReminders"/);
  });
});

describe('the day solver (solveDay)', () => {
  // Measured on Dumas et al. (1995): the week machinery, run on one day of
  // twenty jobs with tight windows, left customers out of days on which all
  // of them fit, and no extra time changed that. These pin the replacement.
  const T = require('./tsptw');
  const fixtures = require('./harness');
  const MONDAY = '2026-09-28';

  function dumas(name) {
    const inst = T.parseInstance(name);
    const { jobs, cfg, coords, date, matrix } = T.toDay(inst, fixtures);
    const app = loadApp({ seed: 1 });
    app.Scheduler.IDLE_KM_PER_MIN = 0; app.Scheduler.GAP_PENALTY_PER_MIN = 0;
    app.setState({ jobs, settings: cfg, coords, students: [], schedule: {},
      travelMatrixPeak: matrix, travelMatrixOffPeak: null, travelMatrix: null });
    return { app, inst, jobs, cfg, coords, date };
  }

  test('a tight twenty-job day that the old planner cut short is planned whole and legal', async () => {
    // n20w20.002: the old planner placed 15 of 20.
    const { app, inst, jobs, cfg, coords, date } = dumas('n20w20.002');
    const plan = await app.Scheduler.planDay(jobs, cfg, coords, date, { dayMs: 1500 });
    assert.equal(plan.stops.length, 20);
    assertClean(plan.issues);
    const v = T.verifyTour(inst, plan.stops.map(s => Number(s.job.id.slice(1))));
    assert.ok(v.valid, v.errors.join('; '));
  });

  test('on a day with room to choose it finds the known optimum, not just a legal order', async () => {
    // n20w100.001: the old planner left one out; with all in it was +30%.
    const { app, inst, jobs, cfg, coords, date } = dumas('n20w100.001');
    const plan = await app.Scheduler.planDay(jobs, cfg, coords, date, { dayMs: 1500 });
    const v = T.verifyTour(inst, plan.stops.map(s => Number(s.job.id.slice(1))));
    assert.ok(v.valid);
    assert.ok(v.cost <= T.parseSolution('n20w100.001').cost * 1.01, `cost ${v.cost}`);
  });

  function small(app, list, extra) {
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '08:00', end: '18:00' } }, ...(extra || {}) });
    const coords = { home: { lat: 38.240, lon: 21.730 } };
    list.forEach((j, i) => { coords[j.id] = { lat: 38.240 + (i + 1) / 300, lon: 21.730 + (i % 3) / 400 }; });
    app.setState({ jobs: list, settings: cfg, coords, students: [], schedule: {},
      travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });
    return { cfg, coords };
  }

  test('a reserved break stays free', async () => {
    const app = loadApp({ seed: 3 });
    const list = ['a', 'b', 'c', 'd'].map(id => ({ id, name: id, address: id, durationMin: 90, date: MONDAY }));
    const { cfg, coords } = small(app, list, { blockedSlots: [{ day: 1, start: '12:00', end: '13:30' }] });
    const plan = await app.Scheduler.planDay(list, cfg, coords, MONDAY, { dayMs: 500 });
    const S = app.Scheduler;
    assert.equal(plan.stops.length, 4);
    for (const s of plan.stops)
      assert.ok(S.toMin(s.end) <= 12 * 60 || S.toMin(s.start) >= 13 * 60 + 30, `${s.start}-${s.end} runs into the break`);
    assertClean(plan.issues);
  });

  test('when not everyone fits, the one left out is named and the rest is legal', async () => {
    const app = loadApp({ seed: 3 });
    const w = { start: '10:00', end: '11:00' };
    const list = [
      { id: 'x', name: 'x', address: 'x', durationMin: 60, date: MONDAY, window: w },
      { id: 'y', name: 'y', address: 'y', durationMin: 60, date: MONDAY, window: w },
      { id: 'z', name: 'z', address: 'z', durationMin: 30, date: MONDAY },
    ];
    const { cfg, coords } = small(app, list);
    const plan = await app.Scheduler.planDay(list, cfg, coords, MONDAY, { dayMs: 500 });
    assert.equal(plan.stops.length, 2);
    assert.equal(plan.unplanned.length, 1);
    assert.ok(['x', 'y'].includes(plan.unplanned[0].id));
    assertClean(plan.issues);
  });

  test('its fast legality check agrees with earliestLegal and relayoutDay\'s checks on random days', async () => {
    const app = loadApp({ seed: 9 });
    const S = app.Scheduler;
    let seed = 7; const r = (k) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % k; };
    let compared = 0;
    for (let round = 0; round < 40; round++) {
      const list = Array.from({ length: 6 }, (_, i) => {
        const a = 8 * 60 + r(8 * 60), b = a + 30 + r(4 * 60);
        return { id: 'j' + i, name: 'j' + i, address: 'j' + i, durationMin: 15 + r(90), date: MONDAY,
          window: r(3) ? { start: S.toTime(a), end: S.toTime(Math.min(b, 18 * 60)) } : undefined };
      });
      const blocked = r(2) ? [{ day: 1, start: S.toTime(11 * 60 + r(120)), end: S.toTime(13 * 60 + r(90)) }] : [];
      const { cfg } = small(app, list, { blockedSlots: blocked, endFlexMin: r(2) ? 0 : 15 });
      app.setState({ settings: cfg });
      const { clients, cfg: c2 } = S._dayFrame(list, 1, cfg);
      await S.solveDay(clients, c2, 1, { budgetMs: 1 });
      const legal = S._solveDayLegal;
      const dh = c2.dayHours[1], dayStart = S.toMin(dh.start), dayEnd = S.toMin(dh.end) + S.endFlex();
      const breaks = S.breaksOn(1, c2);
      clients.forEach((c, i) => {
        const dur = c.lessonDuration;
        const clipped = S.commonWindows([c], 1, c2).map(w => [Math.max(w[0], dayStart), Math.min(w[1], dayEnd)]);
        const wins = clipped.filter((w, k) => w[1] + S.windowFlex(clipped, k) - w[0] >= dur);
        if (!wins.length) return;
        for (let t = dayStart; t <= dayEnd; t += 7) {
          let want = S.earliestLegal(wins, breaks, Math.max(t, dayStart, wins[0][0]), dur);
          if (want !== null && (!clipped.some((w, k) => want >= w[0] && want + dur <= w[1] + S.windowFlex(clipped, k)) || want + dur > dayEnd)) want = null;
          assert.strictEqual(legal(i, Math.max(t, dayStart, wins[0][0])), want, `job ${i} at ${t}`);
          compared++;
        }
      });
    }
    assert.ok(compared > 1000, `only ${compared} comparisons`);
  });

  test('the day is laid out by relayoutDay itself, so its times are the app\'s times', async () => {
    const src = require('./harness').appSource();
    const body = src.slice(src.indexOf('  async solveDay('), src.indexOf('  // The one-day frame every day computation shares'));
    assert.match(body, /this\.relayoutDay\(best\.ord\.map/);
    assert.match(body, /this\.verifySchedule\(\{ \[day\]: slots \}/);
    assert.match(body, /this\.windowFlex\(clipped\[i\], k\)/);
  });
});

describe('each day of the week ordered by the day solver (polishDays)', () => {
  function zigzag() {
    const app = loadApp({ seed: 4 });
    const S = app.Scheduler;
    const sts = ['p', 'q', 'r', 's', 't'].map(id => student(id, { days: [1], window: { start: '09:00', end: '20:00' } }));
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '09:00', end: '20:00' } } });
    const coords = { home: { lat: 38.24, lon: 21.73 } };
    sts.forEach((s, i) => { coords[s.id] = { lat: 38.24 + (i + 1) / 100, lon: 21.73 }; });
    app.setState({ students: sts, settings: cfg, coords, travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });
    // far, near, far, near…: a line driven back and forth
    const order = ['t', 'p', 's', 'q', 'r'];
    const laid = S.relayoutDay(order.map(id => S._lessonSlot(sts.find(x => x.id === id), 60)), 1, sts, cfg);
    return { app, S, sts, cfg, schedule: { 1: laid } };
  }

  test('a day driven back and forth comes back in order, every lesson kept, nothing broken', async () => {
    const { S, sts, cfg, schedule } = zigzag();
    const before = S.dayCost(schedule[1], 1, cfg);
    await S.polishDays(schedule, sts, cfg, 300);
    assert.equal(schedule[1].length, 5);
    assert.ok(S.dayCost(schedule[1], 1, cfg) < before - 1, 'the day must get cheaper');
    assertClean(S.verifySchedule(schedule, sts, cfg));
  });

  test('a day with a double lesson is left alone', async () => {
    const { S, sts, cfg, schedule } = zigzag();
    schedule[1][2] = { ...schedule[1][2], merged: true, mergedCount: 2 };
    const was = JSON.stringify(schedule[1]);
    await S.polishDays(schedule, sts, cfg, 300);
    assert.equal(JSON.stringify(schedule[1]), was);
  });

  test('the week pipeline runs it after refineWeek', () => {
    const src = require('./harness').appSource();
    const body = src.slice(src.indexOf('  async optimizeWeek('), src.indexOf('  // Make each flexible student'));
    assert.ok(body.indexOf('this.refineWeek(') < body.indexOf('this.polishDays('));
  });
});

describe('the service worker shows "your week is ready"', () => {
  const sw = require('fs').readFileSync(require('path').join(__dirname, '..', 'sw.js'), 'utf8');
  test('a push becomes a notification, and tapping it opens the app', () => {
    assert.match(sw, /addEventListener\('push'[\s\S]*showNotification/);
    assert.match(sw, /addEventListener\('notificationclick'[\s\S]*(focus|openWindow)/);
  });
});

describe('anonymous usage counts (opt-in)', () => {
  function withProxy() {
    const sent = [];
    const app = loadApp({ seed: 1, apiBase: 'https://api.example', fetch: async (url, o) => { sent.push({ url, body: JSON.parse(o.body) }); return { ok: true, json: async () => ({}) }; } });
    return { app, sent };
  }

  test('nothing is sent before the person says yes', () => {
    const { app, sent } = withProxy();
    app.Usage.ping('open');
    app.Usage.maybeAsk();                       // asked, not answered
    app.Usage.ping('week', { same: true, km: 10, minutes: 30 });
    assert.equal(sent.length, 0);
  });

  test('after a yes: once a day per kind, and only the listed fields', () => {
    const { app, sent } = withProxy();
    app.Usage.setConsent(true);
    app.Usage.ping('open'); app.Usage.ping('open');
    app.Usage.ping('week', { same: true, km: 12.5, minutes: 40 });
    assert.equal(sent.length, 2);
    assert.match(sent[0].url, /\/a\/ping$/);
    assert.deepStrictEqual(Object.keys(sent[1].body).sort(), ['aid', 'kind', 'km', 'lang', 'min', 'prof', 'ver']);
    assert.match(sent[1].body.aid, /^[0-9a-f]{32}$/);
  });

  test('a no takes the id away, and without a proxy nothing exists to send to', () => {
    const { app, sent } = withProxy();
    app.Usage.setConsent(true); app.Usage.setConsent(false);
    app.Usage.ping('open');
    assert.equal(sent.length, 0);
    assert.equal(app.Usage._get().aid, undefined);
    const plain = loadApp({ seed: 1 });
    assert.equal(plain.Usage.available(), false);
  });
});

describe('clients who come to the professional\'s own place (workplace)', () => {
  function gym() {
    const app = loadApp({ seed: 2 });
    const S = app.Scheduler;
    const W = 'Γυμναστήριο, Ερμού 20, Πάτρα';
    const sts = ['a', 'b', 'c', 'd'].map(id => student(id, { address: W, atWorkplace: true, days: [1], window: { start: '09:00', end: '13:00' } }));
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '09:00', end: '13:00' } }, travelMargin: 3, workplaceAddress: W });
    const coords = { home: { lat: 38.24, lon: 21.73 }, workplace: { lat: 38.25, lon: 21.74 } };
    for (const s of sts) coords[s.id] = { ...coords.workplace };
    app.setState({ students: sts, settings: cfg, coords, travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });
    return { app, S, sts, cfg, coords };
  }

  test('sessions at one place follow one another: no drive, no margin', () => {
    const { S, sts, cfg } = gym();
    const laid = S.relayoutDay(sts.map(s => S._lessonSlot(s, 60)), 1, sts, cfg);
    assert.deepStrictEqual(Array.from(laid, x => x.start), ['09:00', '10:00', '11:00', '12:00']);
    assertClean(S.verifySchedule({ 1: laid }, sts, cfg));
    assert.equal(S.dayIdle(laid, 1, cfg), 0);
  });

  test('the day drives home to the workplace and back, once', () => {
    const { S, sts, cfg } = gym();
    const laid = S.relayoutDay(sts.map(s => S._lessonSlot(s, 60)), 1, sts, cfg);
    const oneWay = S.travelEstKm('home', '', 'a', sts[0].address, 1);
    assert.ok(Math.abs(S.dayKm(laid, 1, cfg) - 2 * oneWay) < 1e-9);
  });

  test('a full week fits four hour-long sessions into four hours', async () => {
    const { S, sts, cfg, coords } = gym();
    const out = await S.optimizeWeek({ students: sts, settings: cfg, coords, attempts: 1, warm: null, timeScale: 0.05 });
    assert.equal(S.countTotal(out.schedule), 4);
    assertClean(S.verifySchedule(out.schedule, sts, cfg));
  });

  test('on the compute server the workplace is a code, never its address', () => {
    const { sts, cfg, coords } = gym();
    const app = loadApp({ seed: 2, computeBase: 'https://compute.example' });
    app.setState({ students: sts, settings: cfg, coords, travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });
    const { job } = app.Remote.build({ students: sts, settings: cfg, coords, attempts: 1 });
    const text = JSON.stringify(job);
    assert.ok(!text.includes('Ερμού'), 'the workplace address left the phone');
    assert.ok(job.input.students.every(s => s.address === '§p1'));
  });
});

describe('locked appointments stay where they are', () => {
  function week() {
    const app = loadApp({ seed: 6 });
    const S = app.Scheduler;
    const sts = Array.from({ length: 8 }, (_, i) => student('k' + i, { lessonsPerWeek: i < 3 ? 2 : 1,
      days: [1, 2, 3, 4, 5], window: { start: '15:00', end: '21:00' } }));
    const cfg = settings({});
    const coords = cityCoords(sts);
    app.setState({ students: sts, settings: cfg, coords, schedule: {}, travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });
    return { app, S, sts, cfg, coords };
  }
  const find = (sch, id) => Object.entries(sch).flatMap(([d, l]) => l.filter(x => x.studentId === id).map(x => ({ d: Number(d), ...x })));

  test('a locked lesson is on the same day at the same time after a whole new plan', async () => {
    const { app, S, sts, cfg, coords } = week();
    const first = await S.optimizeWeek({ students: sts, settings: cfg, coords, attempts: 1, warm: null, timeScale: 0.05 });
    const sch = JSON.parse(JSON.stringify(first.schedule));
    // lock one lesson of a twice-a-week client and one of a once-a-week client, at odd places
    const a = find(sch, 'k0')[0], b = find(sch, 'k5')[0];
    sch[a.d].find(x => x.studentId === 'k0').locked = true;
    sch[b.d].find(x => x.studentId === 'k5').locked = true;

    const lk = S.lockSplit(sts, sch, cfg);
    assert.equal(Object.keys(lk.alias).length, 2);
    assert.equal(lk.students.find(x => x.id === 'k0').lessonsPerWeek, 1, 'the client keeps the other lesson');
    assert.ok(!lk.students.some(x => x.id === 'k5'), 'a client whose only lesson is locked is wholly the locked one');
    for (const [v, real] of Object.entries(lk.alias)) app.state.coords[v] = app.state.coords[real];
    app.setState({ idAlias: lk.alias });
    const out = await S.optimizeWeek({ students: lk.students, settings: cfg, coords: app.state.coords, attempts: 1, warm: null, timeScale: 0.05 });
    const joined = S.lockJoin(out.schedule, lk.alias);

    for (const was of [a, b]) {
      const now = find(joined, was.studentId).find(x => x.locked);
      assert.ok(now, was.studentId + ' lost its locked lesson');
      assert.deepStrictEqual([now.d, now.start, now.end], [was.d, was.start, was.end]);
    }
    assert.equal(S.countTotal(joined), 11);
    assert.equal(find(joined, 'k0').length, 2);
    assert.equal(new Set(find(joined, 'k0').map(x => x.d)).size, 2, 'the two lessons stay on different days');
    assertClean(S.verifySchedule(joined, sts, cfg));
  });

  test('a lock that no longer fits the client\'s hours is let go, not forced', () => {
    const { S, sts, cfg } = week();
    const sch = { 1: [{ ...S._lessonSlot(sts[4], 60), start: '10:00', end: '11:00', locked: true }] };
    const lk = S.lockSplit(sts, sch, cfg);
    assert.equal(Object.keys(lk.alias).length, 0);
    assert.equal(lk.dropped.length, 1);
    assert.ok(!lk.schedule[1][0].locked);
  });

  test('the plan button goes through lockSplit and puts the lessons back', () => {
    const src = require('./harness').appSource();
    const body = src.slice(src.indexOf('  async runAndNotify(){'), src.indexOf('    // Verify constraints'));
    assert.match(body, /Scheduler\.fixedSplit\(state\.students, scheduleBackup, state\.settings\)/);
    assert.match(body, /Scheduler\.lockSplit\(fxs\.students, fxs\.schedule, fxs\.settings\)/);
    assert.match(body, /Scheduler\.lockJoin\(out\.schedule, lk\.alias\)/);
    assert.match(body, /lk\.students\.filter\(s => !noLoc\.has\(s\.id\)\) : lk\.students/);
  });
});

describe('a new client goes into the week without moving anyone', () => {
  test('every existing lesson keeps its day and time; the new ones are legal', async () => {
    const app = loadApp({ seed: 7 });
    const S = app.Scheduler;
    const sts = Array.from({ length: 6 }, (_, i) => student('m' + i, { days: [1, 2, 3, 4, 5], window: { start: '15:00', end: '21:00' } }));
    const cfg = settings({});
    const coords = cityCoords(sts.concat([{ id: 'new' }]));
    app.setState({ students: sts, settings: cfg, coords, schedule: {}, travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });
    const out = await S.optimizeWeek({ students: sts, settings: cfg, coords, attempts: 1, warm: null, timeScale: 0.05 });
    const before = JSON.stringify(out.schedule);
    const nu = student('new', { lessonsPerWeek: 2, days: [1, 2, 3, 4, 5], window: { start: '15:00', end: '21:00' } });
    const all = sts.concat([nu]);
    app.setState({ students: all });
    const sch = JSON.parse(before);
    const res = S.placeKeeping(sch, nu, all, cfg);
    assert.equal(res.placed.length, 2); assert.equal(res.missing, 0);
    const old = JSON.parse(before);
    for (const d of Object.keys(old)) for (const sl of old[d])
      assert.ok(sch[d].some(x => x.studentId === sl.studentId && x.start === sl.start && x.end === sl.end), `${sl.studentId} moved`);
    assert.notEqual(res.placed[0].day, res.placed[1].day);
    assertClean(S.verifySchedule(sch, all, cfg));
  });

  test('when there is no room it says so and changes nothing', () => {
    const app = loadApp({ seed: 7 });
    const S = app.Scheduler;
    const a = student('a', { days: [1], window: { start: '15:00', end: '16:00' } });
    const b = student('b', { days: [1], window: { start: '15:00', end: '16:00' } });
    const cfg = settings({ workDays: [1] });
    app.setState({ students: [a, b], settings: cfg, coords: cityCoords([a, b]), travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });
    const sch = { 1: [{ ...S._lessonSlot(a, 60), start: '15:00', end: '16:00' }] };
    const was = JSON.stringify(sch);
    const res = S.placeKeeping(sch, b, [a, b], cfg);
    assert.equal(res.placed.length, 0); assert.equal(res.missing, 1);
    assert.equal(JSON.stringify(sch), was);
  });
});

describe('home, week and messages: less on screen', () => {
  const src = require('./harness').appSource();
  test('with no stop to show, the home map gives its room back', () => {
    assert.match(src, /\.home-mapwrap\.empty\{height:140px\}/);
    assert.match(src, /if\(!mapEmpty\) this\._drawStopsMap\('home-map'/);
  });
  test('the week statistics stay as cards (km, hours, lessons), and only once there are clients', () => {
    const body = src.slice(src.indexOf('  _homeStatsHtml(L, placedCount'), src.indexOf("  // Home, top:"));
    assert.match(body, /stat-card/);
    assert.match(src, /firstRun \? '' : this\._homeStatsHtml/);
  });
  test('the week map and the "did not fit" panel start folded', () => {
    assert.match(src, /<details class="fold fold-unplaced"/);
  });
  test('a locked appointment stands out, and the padlock is explained once', () => {
    assert.match(src, /\$\{slot\.locked\?' locked':''\}/);
    assert.match(src, /!this\._lockHintSeen\(\)/);
  });
  test('one message at a time', () => {
    const app = loadApp();
    const kids = [];
    const box = { children: kids, appendChild(x){ kids.push(x); x.remove = () => { const i = kids.indexOf(x); if (i >= 0) kids.splice(i, 1); }; } };
    const el = () => { const e = { style: {}, className: '', children: [], appendChild(c){ this.children.push(c); },
      querySelector(q){ return q === '.toast-action' && this.children.some(c => c.className === 'toast-action') ? {} : null; } }; return e; };
    app.ctx.document.getElementById = (id) => id === 'toast-container' ? box : null;
    app.ctx.document.createElement = el;
    app.Toast.show('one'); app.Toast.show('two'); app.Toast.show('three');
    assert.equal(kids.length, 1);
    app.Toast.show('undo me', 'info', 3000, { label: 'Undo', run(){} });
    app.Toast.show('plain');
    assert.equal(kids.length, 2, 'a plain message does not push out an Undo');
    app.Toast.show('another undo', 'info', 3000, { label: 'Undo', run(){} });
    assert.equal(kids.length, 1);
  });
});

describe('four tabs, one spelling of units', () => {
  const src = require('./harness').appSource();
  test('the route is reached from the schedule and lights the Day or Week tab', () => {
    assert.ok(!/class="nav-btn" data-screen="route"/.test(src));
    assert.match(src, /\(screen === 'schedule' \|\| screen === 'route'\)/);
    assert.match(src, /data-click="App\.openRouteOfDay"/);
    assert.match(src, /openRouteOfDay\(\)\{ state\.routeDay = state\.scheduleDay; this\.nav\('route'\); \}/);
  });
  test('Greek says Αρχική, minutes are ′ and kilometres km', () => {
    const app = loadApp();
    assert.equal(app.I18N.el.nav_home, 'Αρχική');
    assert.equal(app.I18N.el.unit_min, '′'); assert.equal(app.I18N.el.unit_km, 'km');
  });
});

describe('the first minutes: less to fill in', () => {
  const src = require('./harness').appSource();

  test('a pasted list becomes clients: name, address, times a week', () => {
    const app = loadApp();
    const rows = Array.from(app.App.parseClientLines('Μαρία, Κορίνθου 12, Πάτρα, 2\nΓιώργος; Ερμού 5\n\nΝίκος, Μαιζώνος 40, 3 φορές\nΆννα'));
    assert.deepStrictEqual(rows.map(r => [r.name, r.address, r.freq]),
      [['Μαρία', 'Κορίνθου 12, Πάτρα', 2], ['Γιώργος', 'Ερμού 5', 1], ['Νίκος', 'Μαιζώνος 40', 3], ['Άννα', '', 1]]);
  });

  test('a street number at the end of an address is not taken for times a week', () => {
    const app = loadApp();
    const rows = Array.from(app.App.parseClientLines('Μαρία, Κορίνθου 12'));
    assert.equal(rows[0].address, 'Κορίνθου 12'); assert.equal(rows[0].freq, 1);
  });

  test('imported clients are free whenever the working day is open, and a line with no address is left out', () => {
    const app = loadApp();
    const cfg = settings({});
    app.setState({ students: [], settings: cfg, coords: {}, schedule: {} });
    app.App.importClients('Μαρία, Κορίνθου 12 Πάτρα, 2\nΆννα');
    assert.equal(app.state.students.length, 1);
    const m = app.state.students[0];
    assert.equal(m.lessonsPerWeek, 2);
    assert.equal(Object.values(m.availability).filter(a => a.on).length, cfg.workDays.length);
  });

  test('with a workplace, a line with only a name comes to the workplace', () => {
    const app = loadApp();
    app.setState({ students: [], settings: settings({ workplaceAddress: 'Ερμού 20' }), coords: { workplace: { lat: 38.25, lon: 21.74 } }, schedule: {} });
    app.App.importClients('Άννα');
    assert.equal(app.state.students[0].atWorkplace, true);
    assert.equal(app.state.students[0].address, 'Ερμού 20');
    assert.deepStrictEqual({ ...app.state.coords[app.state.students[0].id] }, { lat: 38.25, lon: 21.74 });
  });

  test('the client form is in 3 steps: who & where, when, more', () => {
    const app = loadApp();
    app.setState({ students: [], settings: settings({}), coords: {}, schedule: {} });
    const html = app.App.buildStudentForm(null);
    const s2 = html.indexOf('class="st-step" data-step="2"'), more = html.indexOf('class="st-step" data-step="3"');
    assert.ok(s2 > 0 && more > s2);
    for (const id of ['st-name', 'st-addr', 'st-dur', 'st-freq', 'merge-field'])
      assert.ok(html.indexOf(`id="${id}"`) < s2, id + ' is in step 1');
    for (const id of ['st-win-from', 'avex-day', 'avex-start', 'avex-end'])
      assert.ok(html.indexOf(`id="${id}"`) > s2 && html.indexOf(`id="${id}"`) < more, id + ' is in step 2');
    for (const id of ['st-phone', 'st-subject', 'st-flex-hours', 'st-durations', 'st-type', 'st-group', 'st-paired', 'st-notes'])
      assert.ok(html.indexOf(`id="${id}"`) > more, id + ' belongs under "more"');
    assert.match(html, /data-step="2" hidden/); assert.match(html, /data-step="3" id="st-more" hidden/);
    // the map belongs to the address: under it, shut, and only built when asked for
    assert.ok(html.indexOf('id="st-loc-map"') > html.indexOf('id="st-addr"') && html.indexOf('id="st-loc-map"') < html.indexOf('id="st-dur"'));
    assert.match(html, /id="st-loc-wrap" style="display:none/);
    assert.match(html, /data-click="App\.toggleStudentMap"/);
    const st = student('x'); app.setState({ students: [st] });

    // length is picked with buttons (the profession's, here a tutor's), its
    // usual length picked for a new client, and an unusual one keeps its value
    assert.match(html, /class="seg-btn on"[^>]*>90′</);
    assert.match(app.App.buildStudentForm(student('y', { lessonDuration: 75 })), /id="st-dur-other"[^>]*value="75"/);
  });

  test('onboarding asks where the work happens and keeps the answer', () => {
    assert.match(src, /data-click="App\._obSelectMode" data-args="\$\{jsa\(jss\(m\), UI_EL\)\}"/);
    assert.match(src, /state\.settings\.workMode = this\._obMode \|\| 'clients'/);
  });

  test('with nothing entered, home offers the day first and hides the week statistics', () => {
    const body = src.slice(src.indexOf('  _homeTodayHtml('), src.indexOf('  // Add from the home screen'));
    assert.match(body, /const firstRun = !state\.students\.length && !\(state\.jobs \|\| \[\]\)\.length/);
    assert.match(body, /data-click="App\.homeQuickAdd" data-args="\$\{jsa\('home-first-qn'\)\}"/);
    assert.match(body, /firstRun \? '' : this\._homeStatsHtml/);
  });

  test('a lesson can be locked from the week view, and only a plain one', () => {
    assert.match(src, /Scheduler\.lockable\(slot, state\.students\.find/);
    assert.match(src, /data-click="App\.toggleSlotLock"/);
  });
});

describe('the quick plan', () => {
  const src = require('./harness').appSource();
  test('is the default; the thorough setting or "search deeper" runs the long one', () => {
    const body = src.slice(src.indexOf('  async runAndNotify(){'), src.indexOf('    // Verify constraints'));
    assert.match(body, /const deep = !!state\._deepOnce/);
    assert.match(body, /deep \? \{\} : [^\n]*\{ timeScale: 0\.25, p1: \{ backtrackMs: 1000, repairMs: 500 \} \}/);
    assert.match(body, /state\.settings\.demo \? \{ timeScale: 0\.1/, 'the example plans faster still');
    assert.match(body, /state\._deepOnce = true; App\.runAndNotify\(\)/);
  });
  test('a short budget still places every lesson of a week that fits, with no rule broken', async () => {
    const app = loadApp({ seed: 3 });
    const S = app.Scheduler;
    const sts = Array.from({ length: 10 }, (_, i) => student('q' + i, { lessonsPerWeek: 1 + (i % 2), days: [1, 2, 3, 4, 5], window: { start: '15:00', end: '21:00' } }));
    const cfg = settings({});
    const coords = cityCoords(sts);
    app.setState({ students: sts, settings: cfg, coords, schedule: {}, travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });
    const out = await S.optimizeWeek({ students: sts, settings: cfg, coords, attempts: 1, warm: null, shuffleFirst: true,
      timeScale: 0.05, p1: { backtrackMs: 600, repairMs: 300 } });
    assert.equal(S.countTotal(out.schedule), 15);
    assertClean(S.verifySchedule(out.schedule, sts, cfg));
  });
});

describe('sentences about a client, spoken or typed', () => {
  function app2() {
    const app = loadApp();
    const cfg = settings({ workDays: [1, 2, 3, 4, 5], dayHours: Object.fromEntries([1, 2, 3, 4, 5].map(d => [d, { start: '14:00', end: '21:00' }])) });
    const sts = [student('g', { name: 'Γιώργος Παπαδόπουλος' }), student('m', { name: 'Μαρία Νικολάου' }), student('e', { name: 'Ελένη' })];
    app.setState({ students: sts, settings: cfg, coords: {}, schedule: {} });
    return app;
  }
  const P = (app, txt) => { const r = app.ClientCommand ? app.ClientCommand.parse(txt, app.state.students) : null; return r && JSON.parse(JSON.stringify(r)); };

  test('"cannot <day> from 5 to 7" becomes a time they cannot do', () => {
    const app = app2();
    const C = app.ctx.ClientCommand || null; void C;
    const r = P(app, 'Γιώργος δεν μπορεί Τρίτη από 5 μέχρι 7');
    assert.deepStrictEqual(r, { kind: 'unavailable', id: 'g', name: 'Γιώργος Παπαδόπουλος', days: [2], start: 17 * 60, end: 19 * 60 });
  });
  test('cases, half hours, number words, two days, the whole day', () => {
    const app = app2();
    assert.deepStrictEqual(P(app, 'ο Γιώργο δεν μπορεί Πέμπτη 5 και μισή μέχρι 7').start, 17 * 60 + 30);
    assert.deepStrictEqual(P(app, 'Μαρία δεν μπορεί Δευτέρα από πέντε έως εφτά').end, 19 * 60);
    assert.deepStrictEqual(P(app, 'Μαρία δεν μπορεί Δευτέρα και Τετάρτη 17:00-19:30').days, [1, 3]);
    const whole = P(app, 'Ελένη δεν μπορεί Παρασκευή');
    assert.equal(whole.start, null); assert.deepStrictEqual(whole.days, [5]);
  });
  test('times a week and a new address', () => {
    const app = app2();
    assert.deepStrictEqual(P(app, 'Μαρία 2 φορές την εβδομάδα'), { kind: 'perweek', id: 'm', name: 'Μαρία Νικολάου', n: 2 });
    assert.equal(P(app, 'Ελένη μένει Κορίνθου 12, Πάτρα').address, 'Κορίνθου 12, Πάτρα');
  });
  test('anything that is not about a client is left to the errand box', () => {
    const app = app2();
    assert.equal(P(app, 'Μαρίνα δεν μπορεί Τρίτη'), null, 'Μαρίνα is not Μαρία');
    assert.equal(P(app, 'του Γιώργου δεν μπορεί Τρίτη').id, 'g');
    assert.equal(P(app, 'φαρμακείο αύριο στις 11'), null);
    assert.equal(P(app, 'Γιώργος'), null);
  });
  test('nothing is applied as heard: it is shown, and applied on "Correct", with Undo', () => {
    const app = app2();
    let toast = null; app.Toast.show = (msg, type, d, action) => { toast = { msg, action }; };
    assert.equal(app.App.clientCommand('Γιώργος δεν μπορεί Τρίτη από 5 μέχρι 7'), true);
    const g = app.state.students[0];
    assert.equal((g.availabilityExceptions || []).length, 0, 'not applied before "Correct"');
    const lines = Array.from(app.App._draftLines(app.App._proposal.draft, app.App._proposal.st), x => Array.from(x));
    assert.deepStrictEqual(lines, [['Δεν μπορεί', 'Τρίτη 17:00–19:00']]);
    app.App.proposalAccept();
    assert.equal(g.availabilityExceptions.length, 1);
    assert.deepStrictEqual(Array.from(g.availability[2].windows, w => Array.from(w)), [[14 * 60, 17 * 60], [19 * 60, 21 * 60]]);
    assert.match(toast.msg, /Γιώργος Παπαδόπουλος: ενημερώθηκε/);
    toast.action.run();
    assert.equal((g.availabilityExceptions || []).length, 0);
  });

  test('a whole new client in one sentence', () => {
    const app = app2();
    const d = JSON.parse(JSON.stringify(app.ClientCommand.parseNew(
      'Νέος πελάτης Νίκος Αντωνίου, Μαιζώνος 52 Πάτρα, 2 ώρες μαζί ή σπαστά, δεν μπορεί Τρίτη απόγευμα', ['Μαθηματικά'])));
    assert.deepStrictEqual(d, { name: 'Νίκος Αντωνίου', address: 'Μαιζώνος 52 Πάτρα', minutes: 120, perWeek: null, flex: true, subject: null,
      cannot: [{ days: [2], start: 13 * 60, end: 20 * 60 }], explicit: true });
    assert.equal(app.App.clientCommand('Νέος πελάτης Νίκος Αντωνίου, Μαιζώνος 52 Πάτρα, 2 ώρες μαζί ή σπαστά, δεν μπορεί Τρίτη απόγευμα'), true);
    app.App.proposalAccept();
    const n = app.state.students.find(x => x.name === 'Νίκος Αντωνίου');
    assert.ok(n); assert.equal(n.flexMinutes, 120); assert.equal(n.minBlock, 60); assert.equal(n.address, 'Μαιζώνος 52 Πάτρα');
    assert.equal(n.availabilityExceptions[0].day, 2);
  });

  test('without "new client", a sentence needs a capitalised name, two facts and no errand words', () => {
    const app = app2();
    const N = (txt) => app.ClientCommand.parseNew(txt, ['Μαθηματικά']);
    assert.ok(N('Αντώνης Κορίνθου 12, 90 λεπτά, 2 φορές'));
    assert.equal(N('Οδοντίατρος Κορίνθου 12 στις 11 για 30 λεπτά'), null, 'an errand with a time');
    assert.equal(N('φαρμακείο Κορίνθου 12 αύριο 30 λεπτά'), null);
    assert.equal(N('Αντώνης Κορίνθου 12'), null, 'one fact is not enough');
  });

  test('a full sentence about someone already on the list updates them instead of adding a twin', () => {
    const app = app2();
    app.App.clientCommand('Ελένη Μαρκου, Κορίνθου 40 Πάτρα, 2 φορές');
    assert.equal(app.App._proposal.base, null, 'another Ελένη, with a surname, is a new client');
    app.App.clientCommand('Νέος πελάτης Ελένη, Κορίνθου 40 Πάτρα, 2 φορές');
    assert.equal(app.App._proposal.base, null, '"new client" is always new');
    app.App.clientCommand('Ελένη Κορίνθου 40 Πάτρα 2 φορές την εβδομάδα');
    assert.equal(app.App._proposal.base.id, 'e');
    app.App.proposalAccept();
    assert.equal(app.state.students.length, 3);
    const e = app.state.students.find(x => x.id === 'e');
    assert.equal(e.lessonsPerWeek, 2); assert.equal(e.address, 'Κορίνθου 40 Πάτρα');
  });

  test('"Fix" opens the form filled in, and saving it is the usual save', () => {
    const src = require('./harness').appSource();
    const body = src.slice(src.indexOf('  proposalFix(){'), src.indexOf('  // "This one stays here"'));
    assert.match(body, /this\.buildStudentForm\(p\.st\)/);
    assert.match(body, /state\.editingStudentId = p\.base \? p\.base\.id : null/);
  });
});

describe('clients and their week from a calendar file (.ics)', () => {
  const ICS = [
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    // weekly Tue + Thu, 17:00-18:00, Athens
    'BEGIN:VEVENT', 'UID:a', 'SUMMARY:Γιώργος Π.', 'LOCATION:Κορίνθου 12\\, Πάτρα',
    'DTSTART;TZID=Europe/Athens:20261103T170000', 'DTEND;TZID=Europe/Athens:20261103T180000',
    'RRULE:FREQ=WEEKLY;BYDAY=TU,TH', 'END:VEVENT',
    // weekly Monday, 90 minutes, a folded long location line
    'BEGIN:VEVENT', 'UID:b', 'SUMMARY:Μαρία', 'LOCATION:Ερμού 5\\, ',
    ' Πάτρα', 'DTSTART:20261102T150000', 'DTEND:20261102T163000', 'RRULE:FREQ=WEEKLY', 'END:VEVENT',
    // one-off this week, no location
    'BEGIN:VEVENT', 'UID:c', 'SUMMARY:Ελένη', 'DTSTART:20261113T100000', 'DTEND:20261113T110000', 'END:VEVENT',
    // all-day and cancelled are not appointments
    'BEGIN:VEVENT', 'UID:d', 'SUMMARY:Αργία', 'DTSTART;VALUE=DATE:20261111', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:e', 'SUMMARY:Ακυρωμένο', 'STATUS:CANCELLED', 'DTSTART:20261112T100000', 'DTEND:20261112T110000', 'END:VEVENT',
    // ended weekly series
    'BEGIN:VEVENT', 'UID:f', 'SUMMARY:Παλιός', 'LOCATION:Πάτρα', 'DTSTART:20260901T090000', 'DTEND:20260901T100000', 'RRULE:FREQ=WEEKLY;UNTIL=20261001T000000Z', 'END:VEVENT',
    'END:VCALENDAR'].join('\r\n');
  const TODAY = new Date(2026, 10, 10, 12, 0);   // Tue 10 Nov 2026

  test('one week is read: repeats expanded, all-day, cancelled and ended series left out', () => {
    const app = loadApp();
    const C = app.CalendarImport;
    const wk = C.pickWeek(C.events(ICS), TODAY);
    const got = Array.from(wk.occ, o => [o.title, o.start.getDay(), o.start.getHours(), Math.round((o.end - o.start) / 60000)]);
    assert.deepStrictEqual(got.map(x => x.join('|')).sort(), [
      'Γιώργος Π.|2|17|60', 'Γιώργος Π.|4|17|60', 'Ελένη|5|10|60', 'Μαρία|1|15|90'].sort());
  });

  test('a week from a saved file is not the "before": the next plan is measured against the plain placement', () => {
    const src = require('./harness').appSource();
    const i = src.indexOf("data=JSON.parse(String(ev.target.result)");
    const tail = src.slice(i, i + 1500);
    assert.ok(i > 0 && /this\._applyBackup\(data\);[\s\S]*?state\._ownWeek = false;/.test(tail));
  });

  test('each title becomes a client with its times a week, length and address; the week becomes the schedule', () => {
    const app = loadApp();
    app.setState({ students: [], settings: settings({ workDays: [1, 2, 3, 4], dayHours: Object.fromEntries([1, 2, 3, 4].map(d => [d, { start: '14:00', end: '21:00' }])) }),
      coords: {}, schedule: {} });
    const res = app.App.importCalendarText(ICS, TODAY);
    assert.equal(res.added, 2); assert.equal(res.skipped, 1, 'Ελένη has no address and no workplace');
    const g = app.state.students.find(s => s.name === 'Γιώργος Π.');
    assert.equal(g.lessonsPerWeek, 2); assert.equal(g.lessonDuration, 60); assert.equal(g.address, 'Κορίνθου 12, Πάτρα');
    const m = app.state.students.find(s => s.name === 'Μαρία');
    assert.equal(m.lessonDuration, 90); assert.equal(m.address, 'Ερμού 5, Πάτρα');
    assert.deepStrictEqual(Array.from(app.state.schedule[2], x => x.start), ['17:00']);
    assert.equal(app.state._ownWeek, true, 'the first plan is measured against this week');
  });

  test('a client already on the list is not added twice, and a week already planned is not replaced', () => {
    const app = loadApp();
    const g = student('g', { name: 'Γιώργος Π.' });
    const planned = { 1: [{ studentId: 'g', start: '15:00', end: '16:00' }] };
    app.setState({ students: [g], settings: settings({}), coords: {}, schedule: planned });
    const res = app.App.importCalendarText(ICS, TODAY);
    assert.equal(res.added, 1);
    assert.equal(app.state.students.filter(s => s.name === 'Γιώργος Π.').length, 1);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(app.state.schedule)), planned);
  });

  test('with a workplace, a title with no location comes to the workplace', () => {
    const app = loadApp();
    app.setState({ students: [], settings: settings({ workplaceAddress: 'Γυμναστήριο' }), coords: {}, schedule: {} });
    const res = app.App.importCalendarText(ICS, TODAY);
    assert.equal(res.added, 3);
    assert.equal(app.state.students.find(s => s.name === 'Ελένη').atWorkplace, true);
  });

  test('the first plan after an import is measured against the imported week', () => {
    const src = require('./harness').appSource();
    assert.match(src, /const own = state\._ownWeek && Scheduler\.countTotal\(scheduleBackup\) \? scheduleBackup : null;/);
  });
});

describe('the first placement measures with the road matrix, not a straight line', () => {
  test('when the road distances disagree with the map, the order follows the roads', () => {
    const app = loadApp({ seed: 1 });
    const S = app.Scheduler;
    const a = student('a', { days: [1], window: { start: '15:00', end: '21:00' } });
    const b = student('b', { days: [1], window: { start: '15:00', end: '21:00' } });
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '15:00', end: '21:00' } } });
    // On the map A is next door and B across town; by road (a river, a
    // one-way system) B is the near one.
    const coords = { home: { lat: 38.240, lon: 21.730 }, a: { lat: 38.241, lon: 21.731 }, b: { lat: 38.300, lon: 21.800 } };
    const ids = ['home', 'a', 'b'];
    const km = { home: { a: 10, b: 1 }, a: { home: 10, b: 9 }, b: { home: 1, a: 9 } };
    const matrix = { coordIds: ids,
      distances: ids.map(x => ids.map(y => x === y ? 0 : km[x][y] * 1000)),
      durations: ids.map(x => ids.map(y => x === y ? 0 : km[x][y] * 120)) };
    app.setState({ students: [a, b], settings: cfg, coords, travelMatrixPeak: matrix, travelMatrixOffPeak: null, travelMatrix: null });
    const sch = { 1: [{ ...S._lessonSlot(a, 60), start: '15:00', end: '16:00' }, { ...S._lessonSlot(b, 60), start: '17:00', end: '18:00' }] };
    S.geoOptimize(sch, [a, b], cfg, coords);
    assert.equal(sch[1][0].studentId, 'b', 'nearest by road goes first');
  });
  test('the attempts are compared on dayKm, the same kilometres everything else uses', () => {
    const src = require('./harness').appSource();
    const body = src.slice(src.indexOf('  async runMultiAttempt('), src.indexOf('  // _SCHED_BUFFER kept'));
    assert.match(body, /km\+=this\.dayKm\(slots, day, settings\)/);
    assert.ok(!/haversineKm\(a,b\)\*1\.4/.test(body));
    const geo = src.slice(src.indexOf('  geoOptimize('), src.indexOf('    // Step 1: reorder within each day'));
    assert.ok(!/haversineKm/.test(geo), 'no straight line in the placement');
  });
});

describe('two clients at the very same position', () => {
  test('back to back with no margin is legal, for the app and for the independent audit', () => {
    const { auditSchedule } = require('./invariants');
    const app = loadApp({ seed: 1 });
    const S = app.Scheduler;
    // cityCoords gives clients 5 and 45 the same position: what made the
    // 60-client test fail now and then, depending on whether they met.
    const sts = Array.from({ length: 46 }, (_, i) => student('s' + i, { days: [2], window: { start: '15:00', end: '22:00' } }));
    const coords = cityCoords(sts);
    assert.deepStrictEqual({ ...coords.s5 }, { ...coords.s45 });
    const cfg = settings({ workDays: [2], travelMargin: 2 });
    app.setState({ students: sts, settings: cfg, coords, travelMatrixPeak: null, travelMatrixOffPeak: null, travelMatrix: null });
    const sch = { 2: [{ ...S._lessonSlot(sts[45], 60), start: '15:00', end: '16:00' }, { ...S._lessonSlot(sts[5], 60), start: '16:00', end: '17:00' }] };
    assertClean(S.verifySchedule(sch, sts, cfg));
    assertClean(auditSchedule(S, sch, sts, cfg));
    // and a different place still needs its drive and margin
    const far = { 2: [{ ...S._lessonSlot(sts[45], 60), start: '15:00', end: '16:00' }, { ...S._lessonSlot(sts[6], 60), start: '16:00', end: '17:00' }] };
    assert.ok(auditSchedule(S, far, sts, cfg).some(e => /impossible travel/.test(e)));
  });
});

describe('a Google Calendar export as it comes: a .zip, phones, moved and cancelled lessons', () => {
  const zlib = require('zlib');
  // A real .zip: local headers, deflated data, central directory, end record.
  function makeZip(files) {
    const parts = [], central = []; let offset = 0;
    for (const [name, text] of files) {
      const raw = Buffer.from(text, 'utf8'), data = zlib.deflateRawSync(raw), nm = Buffer.from(name);
      const crc = zlib.crc32 ? zlib.crc32(raw) : 0;
      const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8);
      lh.writeUInt32LE(crc >>> 0, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nm.length, 26);
      const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10);
      ch.writeUInt32LE(crc >>> 0, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(nm.length, 28); ch.writeUInt32LE(offset, 42);
      parts.push(lh, nm, data); central.push(ch, nm); offset += 30 + nm.length + data.length;
    }
    const cd = Buffer.concat(central), end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...parts, cd, end]);
  }
  const cal = (events) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'X-WR-TIMEZONE:Europe/Athens', ...events, 'END:VCALENDAR'].join('\r\n');
  const WORK = cal([
    // weekly Mon+Wed, one Wednesday cancelled (EXDATE), one Monday moved to Tuesday
    'BEGIN:VEVENT', 'UID:g1@google.com', 'SUMMARY:Γιώργος Αντωνίου - 6941234567', 'LOCATION:Μαιζώνος 52\\, Πάτρα 262 21\\, Ελλάδα',
    'DTSTART;TZID=Europe/Athens:20261102T170000', 'DTEND;TZID=Europe/Athens:20261102T180000',
    'RRULE:FREQ=WEEKLY;BYDAY=MO,WE', 'EXDATE;TZID=Europe/Athens:20261111T170000', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:g1@google.com', 'RECURRENCE-ID;TZID=Europe/Athens:20261109T170000', 'SUMMARY:Γιώργος Αντωνίου - 6941234567',
    'LOCATION:Μαιζώνος 52\\, Πάτρα 262 21\\, Ελλάδα', 'DTSTART;TZID=Europe/Athens:20261110T180000', 'DTEND;TZID=Europe/Athens:20261110T190000', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:m1@google.com', 'SUMMARY:Μαρία Ν.', 'LOCATION:Κορίνθου 12\\, Πάτρα', 'DESCRIPTION:τηλ. +30 697 123 4567\\nκουδούνι 3ος',
    'DTSTART;TZID=Europe/Athens:20261105T160000', 'DTEND;TZID=Europe/Athens:20261105T173000', 'RRULE:FREQ=WEEKLY', 'END:VEVENT']);
  const PERSONAL = cal(['BEGIN:VEVENT', 'UID:p1', 'SUMMARY:Οδοντίατρος', 'DTSTART:20261112T100000', 'DTEND:20261112T110000', 'END:VEVENT']);
  const TODAY = new Date(2026, 10, 10, 12, 0);   // Tue 10 Nov 2026: the week of 9-15 Nov

  test('the .zip is opened in the app and every calendar in it read', async () => {
    const app = loadApp();
    const zip = makeZip([['work@group.calendar.google.com.ics', WORK], ['me@gmail.com.ics', PERSONAL]]);
    const text = await app.CalendarImport.unzipIcs(new Uint8Array(zip).buffer);
    assert.match(text, /Γιώργος Αντωνίου/); assert.match(text, /Οδοντίατρος/);
  });

  test('a cancelled date and a moved lesson are counted once, where they really are', () => {
    const app = loadApp();
    const C = app.CalendarImport;
    const occ = Array.from(C.inWeek(C.events(WORK), C._monday(TODAY)), o => `${o.title}|${o.start.getDay()}|${o.start.getHours()}`);
    // Mon 9 moved to Tue 10 at 18:00; Wed 11 cancelled; Maria on Thursday
    assert.deepStrictEqual(occ.sort(), ['Γιώργος Αντωνίου - 6941234567|2|18', 'Μαρία Ν.|4|16'].sort());
  });

  test('the phone in the title or the description goes on the client, and out of the name', () => {
    const app = loadApp();
    app.setState({ students: [], settings: settings({}), coords: {}, schedule: {} });
    // the week before has the full pattern
    app.App.importCalendarText(WORK, new Date(2026, 10, 3, 12, 0));
    const g = app.state.students.find(s => /Γιώργος/.test(s.name));
    assert.equal(g.name, 'Γιώργος Αντωνίου');
    assert.equal(g.phone, '6941234567');
    assert.equal(g.lessonsPerWeek, 2);
    assert.equal(g.address, 'Μαιζώνος 52, Πάτρα 262 21, Ελλάδα');
    const m = app.state.students.find(s => s.name === 'Μαρία Ν.');
    assert.equal(m.phone, '+306971234567'); assert.equal(m.lessonDuration, 90);
  });
});

describe('dictation in the new-client form', () => {
  test('the form has a microphone, and a sentence fills it in', () => {
    const app = loadApp();
    app.setState({ students: [], settings: settings({}), coords: {}, schedule: {} });
    assert.match(app.App.buildStudentForm(null), /id="st-mic"/);
    assert.ok(!/id="st-mic"/.test(app.App.buildStudentForm(student('x'))), 'not when editing someone');
    let html = '';
    app.ctx.document.getElementById = (id) => id === 'drawer-student-body' ? { set innerHTML(v){ html = v; }, get innerHTML(){ return html; } } : null;
    app.Toast.show = () => {};
    assert.equal(app.App.fillFormFromSentence('Γιώργος Αντωνίου, Μαιζώνος 52 Πάτρα, 90 λεπτά, δύο φορές, δεν μπορεί Τρίτη από 5 μέχρι 7'), true);
    assert.match(html, /id="st-name"[^>]*value="Γιώργος Αντωνίου"/);
    assert.match(html, /id="st-addr"[^>]*value="Μαιζώνος 52 Πάτρα"/);
    assert.match(html, /id="st-dur"[^>]*value="90"/);
    assert.match(html, /<option value="2" selected>/);
    assert.match(html, /17:00/);
    assert.match(html, /«Γιώργος Αντωνίου, Μαιζώνος 52/);
  });
});

describe('sentences as speech writes them', () => {
  function setup() {
    const app = loadApp();
    const sts = [student('g', { name: 'Γιώργος Παπαδόπουλος' })];
    app.setState({ students: sts, settings: settings({}), coords: {}, schedule: {} });
    app.Toast.show = () => {};
    return app;
  }
  const said = (app, txt) => { app.App._proposal = null; const h = app.App.clientCommand(txt); const p = app.App._proposal;
    return { h, base: p && p.base && p.base.id, d: p && JSON.parse(JSON.stringify(p.draft)) }; };

  test('an existing client by first name, one fact is enough: length, times, cannot', () => {
    const app = setup();
    assert.equal(said(app, 'Γιώργος 3 ώρες').d.minutes, 180);
    assert.equal(said(app, 'Γιώργος 3 ώρες').base, 'g');
    const r = said(app, 'Γιώργος τρεις ώρες τρεις φορές την εβδομάδα');
    assert.equal(r.d.minutes, 180); assert.equal(r.d.perWeek, 3);
  });
  test('"5 με 7", "από τις 5 μέχρι τις 7", "17:00 με 19:30", and "3 με 2" read as two to three', () => {
    const app = setup();
    const c = (txt) => said(app, txt).d.cannot[0];
    assert.deepStrictEqual(c('Γιώργος δεν μπορεί Τετάρτη 5 με 7'), { days: [3], start: 17 * 60, end: 19 * 60 });
    assert.deepStrictEqual(c('Γιώργος δεν μπορεί την Τετάρτη από τις 5 μέχρι τις 7'), { days: [3], start: 17 * 60, end: 19 * 60 });
    assert.deepStrictEqual(c('Γιώργος δεν μπορεί Πέμπτη 17:00 με 19:30'), { days: [4], start: 17 * 60, end: 19 * 60 + 30 });
    assert.deepStrictEqual(c('Γιώργος δεν μπορεί Τρίτη 3 με 2'), { days: [2], start: 14 * 60, end: 15 * 60 });
  });
  test('numbers in words, "τρίωρο", "οδός", "στην Πάτρα"', () => {
    const app = setup();
    let d = said(app, 'νέος πελάτης Νίκος μένει Μαιζώνος πενήντα δύο στην Πάτρα τρίωρο 3 φορές').d;
    assert.equal(d.address, 'Μαιζώνος 52 Πάτρα'); assert.equal(d.minutes, 180); assert.equal(d.perWeek, 3); assert.equal(d.name, 'Νίκος');
    d = said(app, 'νέος πελάτης Νίκος οδός Κορίνθου 12 Πάτρα 3 ώρες').d;
    assert.equal(d.name, 'Νίκος'); assert.equal(d.address, 'οδός Κορίνθου 12 Πάτρα');
    d = said(app, 'νέος πελάτης Νίκος Αγίου Ανδρέου εκατόν είκοσι Πάτρα μιάμιση ώρα δύο φορές').d;
    assert.equal(d.address, 'Αγίου Ανδρέου 120 Πάτρα'); assert.equal(d.minutes, 90); assert.equal(d.perWeek, 2);
  });
  test('a time is never taken for a street number, and an errand stays an errand', () => {
    const app = setup();
    assert.equal(said(app, 'Γιώργος δεν μπορεί Τετάρτη 5 με 7').d.address, '');
    assert.equal(said(app, 'φαρμακείο αύριο στις 11').h, false);
    assert.equal(said(app, 'Γιώργος μένει Ερμού 5 στην Πάτρα').d.address, 'Ερμού 5 Πάτρα');
  });
});

describe('several "cannot" in one sentence', () => {
  const hm = (m) => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
  function read(txt, cfgOv) {
    const app = loadApp();
    app.setState({ students: [], settings: settings(cfgOv || {}), coords: {}, schedule: {} });
    const d = app.ClientCommand.parseNew(txt, []);
    return Array.from(d.cannot, c => Array.from(c.days).join(',') + ' ' + (c.start == null ? 'all' : hm(c.start) + '-' + hm(c.end)));
  }
  test('days and times go on after "και" and commas, without repeating "δεν μπορεί"', () => {
    assert.deepStrictEqual(read('νέος πελάτης Νίκος δεν μπορεί Τρίτη 5 με 7 και Πέμπτη 3 με 4'), ['2 17:00-19:00', '4 15:00-16:00']);
    assert.deepStrictEqual(read('νέος πελάτης Νίκος δεν μπορεί Τρίτη 5 με 7, Πέμπτη 3 με 4 και Παρασκευή'), ['2 17:00-19:00', '4 15:00-16:00', '5 all']);
    assert.deepStrictEqual(read('νέος πελάτης Νίκος δεν μπορεί Τρίτη 3 με 4 και 6 με 8'), ['2 15:00-16:00', '2 18:00-20:00']);
    assert.deepStrictEqual(read('νέος πελάτης Νίκος δεν μπορεί Δευτέρα και Τετάρτη 5 με 7 και Παρασκευή το πρωί'), ['1,3 17:00-19:00', '5 08:00-13:00']);
  });
  test('the second one is never taken for an address', () => {
    const app = loadApp();
    app.setState({ students: [], settings: settings({}), coords: {}, schedule: {} });
    assert.equal(app.ClientCommand.parseNew('νέος πελάτης Νίκος δεν μπορεί Τρίτη 5 με 7 και Πέμπτη 3 με 4', []).address, '');
  });
  test('morning or evening from the working day, or as said', () => {
    assert.deepStrictEqual(read('νέος πελάτης Νίκος δεν μπορεί Τετάρτη 7 με 8'), ['3 19:00-20:00'], 'works 15:00-22:00');
    assert.deepStrictEqual(read('νέος πελάτης Νίκος δεν μπορεί Τετάρτη 9 με 11', { dayHours: { 3: { start: '08:00', end: '14:00' } } }), ['3 09:00-11:00']);
    assert.deepStrictEqual(read('νέος πελάτης Νίκος δεν μπορεί Τρίτη 10 με 12 το πρωί'), ['2 10:00-12:00']);
    assert.deepStrictEqual(read('νέος πελάτης Νίκος δεν μπορεί Τρίτη 5 με 7 το απόγευμα και Πέμπτη 9 με 11 το πρωί'), ['2 17:00-19:00', '4 09:00-11:00']);
  });
});

describe('talking to it as to a person', () => {
  function said(txt) {
    const app = loadApp();
    app.setState({ students: [student('x', { name: 'Ελένη' })], settings: settings({}), coords: {}, schedule: {} });
    app.Toast.show = () => {};
    app.App._proposal = null;
    const h = app.App.clientCommand(txt);
    const p = app.App._proposal;
    return { h, base: p && p.base && p.base.id, d: p && JSON.parse(JSON.stringify(p.draft)) };
  }
  const hm = (m) => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
  test('"Πάμε να βάλουμε Γιώργος Κολυμπήτρας, Αρέθα 12. Δεν μπορεί Παρασκευή 4 με 6, Πέμπτη 3 με 9 και Σάββατο"', () => {
    const { h, base, d } = said('Πάμε να βάλουμε Γιώργος Κολυμπήτρας, Αρέθα 12. Δεν μπορεί Παρασκευή 4 με 6, Πέμπτη 3 με 9 και Σάββατο');
    assert.equal(h, true); assert.equal(base, null);
    assert.equal(d.name, 'Γιώργος Κολυμπήτρας'); assert.equal(d.address, 'Αρέθα 12');
    assert.deepStrictEqual(d.cannot.map(c => c.days.join() + ' ' + (c.start == null ? 'all' : hm(c.start) + '-' + hm(c.end))),
      ['5 16:00-18:00', '4 15:00-21:00', '6 all']);
  });
  test('"2 ώρες ξεχωριστές" is two lessons of an hour; "3 ώρες χωριστά 3 φορές" three of an hour', () => {
    let d = said('Πάμε να βάλουμε τον Γιώργο Κολυμπήτρα, Αρέθα 12, 2 ώρες ξεχωριστές').d;
    assert.equal(d.minutes, 60); assert.equal(d.perWeek, 2);
    assert.equal(d.name, 'Γιώργος Κολυμπήτρας', 'back to the nominative');
    d = said('θέλω να προσθέσω τον Νίκο Αντωνίου Μαιζώνος 52 3 ώρες χωριστά 3 φορές').d;
    assert.equal(d.minutes, 60); assert.equal(d.perWeek, 3); assert.equal(d.name, 'Νίκος Αντωνίου');
    const e = said('Ελένη 2 ώρες ξεχωριστές');
    assert.equal(e.base, 'x'); assert.equal(e.d.perWeek, 2); assert.equal(e.d.minutes, 60);
  });
  test('"βάλε έναν καινούριο, τη Μαρία Παππά, … θέλει δύο ώρες μαζί"', () => {
    const d = said('Βάλε έναν καινούριο, τη Μαρία Παππά, Κορίνθου 40, θέλει δύο ώρες μαζί').d;
    assert.equal(d.name, 'Μαρία Παππά'); assert.equal(d.address, 'Κορίνθου 40'); assert.equal(d.minutes, 120);
  });
  test('errands stay errands', () => {
    assert.equal(said('φαρμακείο αύριο στις 11').h, false);
    assert.equal(said('Να πάρω ψωμί αύριο').h, false);
  });
});

describe('understanding sentences with AI (opt-in, through the Worker)', () => {
  const ANSWER = { intent: 'new_client', name: 'Γιώργος Κολυμπήτρας', address: 'Αρέθα 12, Πάτρα', phone: '6941234567',
    minutes_per_lesson: 60, lessons_per_week: 2, flexible_total_minutes: 0, subject: '',
    cannot: [{ days: [5], start: '16:00', end: '18:00' }, { days: [4], start: '15:00', end: '21:00' }, { days: [6], start: '', end: '' }] };
  function setup({ on = true, answer = ANSWER, ok = true } = {}) {
    const sent = [];
    const app = loadApp({ apiBase: 'https://api.example', fetch: async (url, o) => { sent.push({ url, body: JSON.parse(o.body) });
      return { ok, json: async () => answer }; } });
    app.setState({ students: [student('m', { name: 'Μαρία Νικολάου' })], settings: settings({ aiAssist: on }), coords: {}, schedule: {} });
    app.Toast.show = () => {};
    return { app, sent };
  }
  const SENT = 'Πάμε να βάλουμε τον Γιώργο Κολυμπήτρα, Αρέθα δώδεκα, δύο ώρες ξεχωριστές. Δεν μπορεί Παρασκευή 4 με 6, Πέμπτη 3 με 9 και Σάββατο';

  test('with AI on, a sentence about a client is read by AI and shown for confirmation', async () => {
    const { app, sent } = setup();
    assert.equal(await app.App.clientCommandSmart(SENT), true);
    assert.equal(sent.length, 1); assert.match(sent[0].url, /\/ai\/client$/);
    const p = app.App._proposal;
    assert.equal(p.base, null); assert.equal(p.draft.viaAi, true);
    assert.equal(p.st.name, 'Γιώργος Κολυμπήτρας'); assert.equal(p.st.phone, '6941234567');
    assert.equal(p.st.lessonsPerWeek, 2); assert.equal(p.st.lessonDuration, 60);
    assert.equal(p.st.availabilityExceptions.length, 3);
    assert.equal(app.state.students.length, 1, 'nothing saved before "Correct"');
  });
  test('only the sentence, the date and the hours are sent: not the client list', async () => {
    const { app, sent } = setup();
    await app.App.clientCommandSmart(SENT);
    const b = sent[0].body;
    assert.deepStrictEqual(Object.keys(b).sort(), ['context', 'text']);
    assert.deepStrictEqual(Object.keys(b.context).sort(), ['dayHours', 'lang', 'today']);
    assert.ok(!JSON.stringify(b).includes('Νικολάου'));
  });
  test('errands never go to AI; with AI off nothing goes; on failure the rules read it', async () => {
    let { app, sent } = setup();
    assert.equal(await app.App.clientCommandSmart('φαρμακείο αύριο στις 11'), false);
    assert.equal(sent.length, 0);
    ({ app, sent } = setup({ on: false }));
    await app.App.clientCommandSmart(SENT);
    assert.equal(sent.length, 0);
    assert.equal(app.App._proposal.draft.viaAi, undefined, 'the rules read it');
    ({ app, sent } = setup({ ok: false }));
    assert.equal(await app.App.clientCommandSmart(SENT), true);
    assert.equal(sent.length, 1); assert.equal(app.App._proposal.draft.viaAi, undefined);
  });
  test('an AI answer naming someone on the list updates them', async () => {
    const { app } = setup({ answer: { ...ANSWER, intent: 'update_client', name: 'Μαρία', address: '', phone: '', lessons_per_week: 3, minutes_per_lesson: 0, cannot: [] } });
    await app.App.clientCommandSmart('Η Μαρία θέλει τρεις φορές');
    assert.equal(app.App._proposal.base.id, 'm');
    assert.equal(app.App._proposal.st.lessonsPerWeek, 3);
  });
  test('"not about a client" from AI falls back to the rules and the errand box', async () => {
    const { app } = setup({ answer: { ...ANSWER, intent: 'not_about_a_client' } });
    assert.equal(await app.App.clientCommandSmart('Να πάρω τηλέφωνο τον λογιστή για τις φορές'), false);
  });
});

describe('what is written under a client: the profession\'s word, their own words, or nothing', () => {
  function app2(profession) {
    const app = loadApp();
    app.setState({ students: [], settings: settings({ profession }), coords: {}, schedule: {} });
    return app;
  }
  test('a word from the current profession is shown in its language', () => {
    assert.equal(app2('tutor').subjectText('Μαθηματικά'), 'Μαθηματικά');
    assert.ok(app2('physiotherapy').subjectText('physio_back').length > 3);
  });
  test('another profession\'s word is not shown: a pupil is never labelled "Consultation"', () => {
    assert.equal(app2('tutor').subjectText('gen_consult'), '');
    assert.equal(app2('repair').subjectText('Μαθηματικά'), '');
  });
  test('nothing set shows nothing; typed words show as typed', () => {
    const app = app2('music');
    for (const v of ['', null, '—', 'Άλλο']) assert.equal(app.subjectText(v), '');
    assert.equal(app.subjectText('Πιάνο αρχάριοι'), 'Πιάνο αρχάριοι');
  });
  test('a client card and a new client carry no guessed service', () => {
    const app = app2('tutor');
    const st = student('x', { subject: 'gen_consult' });
    app.setState({ students: [st] });
    assert.ok(!/Συμβουλευτική/.test(app.App.studentCard(st)));
    app.App.importClients('Μαρία, Κορίνθου 12 Πάτρα');
    assert.equal(app.state.students.find(s => s.name === 'Μαρία').subject, '');
  });
  test('the form offers "not set" and the person\'s own words, and keeps typed words when editing', () => {
    const app = app2('music');
    let html = app.App.buildStudentForm(null);
    assert.match(html, /<option value="" selected>/);
    assert.match(html, /id="st-subject-own"/);
    html = app.App.buildStudentForm(student('y', { subject: 'Πιάνο αρχάριοι' }));
    assert.match(html, /id="st-subject-own"[^>]*value="Πιάνο αρχάριοι"/);
    assert.match(html, /<option value="Άλλο" selected>/);
  });
});

describe('the example: made-up clients, a hand-made week, and a clean way out', () => {
  function fresh() {
    const app = loadApp({ seed: 2 });
    app.setState({ students: [], jobs: [], settings: settings({ homeAddress: '' }), coords: {}, schedule: {} });
    app.App.nav = () => {}; app.Toast.show = () => {}; app.App.runAndNotify = () => {};
    return app;
  }
  test('it fills an empty app with eight example clients and a legal week to plan against', () => {
    const app = fresh();
    app.App.startDemo();
    const S = app.Scheduler, st = app.state;
    assert.equal(st.students.length, 8);
    assert.ok(st.students.every(x => /παράδειγμα/.test(x.name)), 'every name says it is an example');
    assert.equal(S.countTotal(st.schedule), 12);
    assert.equal(st.students.reduce((a, x) => a + x.lessonsPerWeek, 0), 12);
    assertClean(S.verifySchedule(st.schedule, st.students, st.settings));
    assert.equal(st._ownWeek, true, 'the hand-made week is the "before"');
    assert.equal(st.settings.demo, true);
  });
  test('planning the example really saves driving', async () => {
    const app = fresh();
    app.App.startDemo();
    const S = app.Scheduler, st = app.state;
    const before = S.measureWeek(st.schedule, st.settings).km;
    const out = await S.optimizeWeek({ students: st.students, settings: st.settings, coords: st.coords, attempts: 1, warm: null,
      timeScale: 0.1, p1: { backtrackMs: 1500, repairMs: 700 } });
    const after = S.measureWeek(out.schedule, st.settings).km;
    assert.equal(S.countTotal(out.schedule), 12);
    assert.ok(after < before * 0.85, `expected at least 15% less: ${before.toFixed(1)} -> ${after.toFixed(1)}`);
  });
  test('it does not open over real data, and leaving it removes everything it added', () => {
    const real = fresh();
    real.setState({ students: [student('mine')] });
    real.App.startDemo();
    assert.equal(real.state.students.length, 1);
    const app = fresh();
    app.App.startDemo(); app.App.endDemo();
    assert.equal(app.state.students.length, 0);
    assert.equal(app.Scheduler.countTotal(app.state.schedule), 0);
    assert.equal(app.state.settings.demo, false);
    assert.deepStrictEqual(Object.keys(app.state.coords), []);
  });
  test('the example opens with no slides by force; its eight slides wait behind a button on Home, showing its own numbers', () => {
    const app = fresh();
    let opened = 0; const realOpen = app.App.deckOpen;
    app.App.deckOpen = () => { opened++; };
    app.App.startDemo();
    assert.equal(opened, 0, 'owner 2026-12-19: do not throw people into the slides');
    assert.match(require('./harness').appSource(), /<button data-click="App\.deckOpen" class="demo-banner-again">/);
    app.App.deckOpen = realOpen;
    const html = app.App._deckHtml();
    assert.equal((html.match(/class="dk-slide"/g) || []).length, 8);
    assert.match(html, /data-click="App\.deckClose"/, 'skip');
    assert.match(html, /data-click="App\.deckMove" data-args="\[-1\]"/, 'back');
    assert.match(html, /data-click="App\.deckMove" data-args="\[1\]"/, 'next');
    for (const lang of ['el', 'en', 'fr', 'de'])
      for (const k of Object.keys(app.I18N.el).filter(k => k.startsWith('dk_')))
        assert.ok(app.I18N[lang][k], `${lang}.${k}`);
    // Before the plan: the hand-made week, and "being planned".
    const box = { innerHTML: '', querySelector: () => null };
    app.ctx.document.getElementById = (id) => id === 'dk-num' ? box : null;
    app.App._deckNumbers();
    assert.ok(box.innerHTML.includes(Math.round(app.App._deckHand.km) + ' km'), box.innerHTML);
    assert.ok(box.innerHTML.includes(app.t('dk_n_calc')));
    // The plan arrives while the slides are open: the numbers fill in.
    app.App._deckAt = 4;
    app.App.recordSavings('week', null, { kind: 'own', before: { km: 40, drive: 60, idle: 90, stops: 12 }, after: { km: 28, drive: 45, idle: 30, stops: 12 } });
    assert.ok(box.innerHTML.includes('40 km') && box.innerHTML.includes('28 km'), box.innerHTML);
    assert.ok(box.innerHTML.includes('−30%'));
    assert.ok(!box.innerHTML.includes(app.t('dk_n_calc')));
  });
  test('the slides: Next on the last one opens the week, Back stops at the first', () => {
    const app = fresh();
    let went = null; app.App.nav = (s) => { went = s; };
    app.App._deckAt = 0; app.App.deckMove(-1);
    assert.equal(app.App._deckAt, 0);
    app.App._deckAt = 7; app.App.deckMove(1);
    assert.equal(went, 'schedule'); assert.equal(app.App._deckAt, -1, 'closed');
  });
});

describe('the printed week opens with a timetable on its side', () => {
  test('a column per working day, and every appointment a block as tall as it lasts', () => {
    const app = loadApp();
    const S = app.Scheduler;
    const sts = ['a', 'b'].map(id => student(id, { name: 'Πελάτης ' + id, days: [1], window: { start: '15:00', end: '21:00' } }));
    const cfg = settings({ workDays: [1, 2, 3] });
    app.setState({ students: sts, settings: cfg, coords: cityCoords(sts), jobs: [],
      schedule: { 1: [{ ...S._lessonSlot(sts[0], 60), start: '15:00', end: '16:00' }, { ...S._lessonSlot(sts[1], 120), start: '17:00', end: '19:00' }] } });
    const html = app.App._pdfGrid('Δοκιμή', 'σήμερα', ['#059669'], 700);
    assert.equal((html.match(/class="pdf-g-col"/g) || []).length, 3);
    const heights = Array.from(html.matchAll(/class="pdf-g-block" style="top:([\d.]+)px;height:([\d.]+)px/g), m => [Number(m[1]), Number(m[2])]);
    assert.equal(heights.length, 2);
    assert.ok(Math.abs(heights[1][1] - 2 * heights[0][1]) < 3, 'two hours are twice as tall as one');
    assert.ok(heights[1][0] > heights[0][0] + heights[0][1], 'the later one sits lower, with the gap between them');
    assert.match(html, /15:00–16:00/); assert.match(html, /Πελάτης b/);
  });
  test('the file is one page, on its side', () => {
    const src = require('./harness').appSource();
    const body = src.slice(src.indexOf('  async printSchedule(){'), src.indexOf('  // The week as a timetable'));
    assert.match(body, /orientation:'landscape'/);
    assert.match(body, /this\._pdfGrid\(/);
    assert.ok(!/addPage/.test(body));
  });
});

describe('before and after: fuel and CO2 beside the kilometres', () => {
  function card(fuelType) {
    const app = loadApp();
    app.setState({ settings: settings({ fuelConsumption: 8, fuelPrice: 1.5, fuelType }) });
    const rec = { kind: 'own', before: { km: 150, drive: 300, idle: 40, stops: 30 }, after: { km: 100, drive: 200, idle: 0, stops: 30 } };
    return { app, s: app.App.savingsOf(rec), html: app.App._savingsCardHtml(rec, 'week') };
  }
  test('litres, euros and CO2 follow the kilometres, the consumption and the fuel', () => {
    const { s } = card('petrol');
    assert.equal(s.km, 50); assert.ok(Math.abs(s.litres - 4) < 1e-9); assert.ok(Math.abs(s.eur - 6) < 1e-9);
    assert.ok(Math.abs(s.co2 - 4 * 2.31) < 1e-9);
    assert.ok(Math.abs(card('lpg').s.co2 - 4 * 1.61) < 1e-9, 'LPG burns cleaner per litre');
    assert.ok(Math.abs(card(undefined).s.co2 - 4 * 2.31) < 1e-9, 'petrol when nothing is set');
  });
  test('the card is a table: before, after and the difference for km, driving, waiting, fuel, cost and CO2', () => {
    const { html } = card('diesel');
    for (const k of ['Χιλιόμετρα', 'Οδήγηση', 'Αναμονή', 'Καύσιμο', 'Κόστος καυσίμου', 'CO₂']) assert.ok(html.includes(k), k);
    assert.match(html, /150\.0<\/td><td>100\.0<\/td><td class="ba-good">−50\.0 km/);
    assert.match(html, /12\.0 L<\/td><td>8\.0 L<\/td><td class="ba-good">−4\.0 L/);
    assert.match(html, /32\.2 kg<\/td><td>21\.4 kg<\/td><td class="ba-good">−10\.7 kg/);
    assert.match(html, /48 εβδομάδες\): ≈ 2400 km, 112 ώρες, €288 και 515 kg CO₂/);
  });
  test('a plan that drives more says so with a plus, not in green', () => {
    const app = loadApp();
    app.setState({ settings: settings({}) });
    const html = app.App._savingsCardHtml({ kind: 'plain', before: { km: 100, drive: 200, idle: 60, stops: 10 }, after: { km: 104, drive: 205, idle: 0, stops: 10 } }, 'week');
    assert.match(html, /<td class="">\+4\.0 km/);
    assert.ok(!/εβδομάδες\)/.test(html), 'no yearly saving when there is none');
  });
});

describe('start-time grid', () => {
  test('5 minutes unless set; 1 to 30 accepted, anything else falls back to 5', () => {
    const { Scheduler } = loadApp();
    assert.equal(Scheduler.timeGrid(settings({})), 5);
    assert.equal(Scheduler.timeGrid(settings({ timeGrid: 1 })), 1);
    assert.equal(Scheduler.timeGrid(settings({ timeGrid: 15 })), 15);
    assert.equal(Scheduler.timeGrid(settings({ timeGrid: 0 })), 5);
    assert.equal(Scheduler.timeGrid(settings({ timeGrid: 90 })), 5);
    assert.equal(Scheduler.timeGrid(null), 5);
  });
});

describe('a length said in any of the usual ways', () => {
  const CASES = [
    ['2 ώρες', 120], ['δίωρο', 120], ['κανά δίωρο', 120], ['2 ωρών', 120], ['2h', 120], ['2ωρο', 120], ['τρίωρο', 180],
    ['μία ώρα', 60], ['ένα ωράκι', 60], ['ωρίτσα', 60], ['εξήντα λεπτά', 60],
    ['μιάμιση ώρα', 90], ['ενάμιση ώρα', 90], ['μία και μισή ώρα', 90], ['μια ώρα και μισή', 90], ['ώρα και μισή', 90],
    ['1,5 ώρα', 90], ['1.5 ώρες', 90], ['90 λεπτά', 90], ["90'", 90], ['90′', 90], ['90λ', 90], ['1h30', 90], ['1 ώρα 30 λεπτά', 90],
    ['μισή ώρα', 30], ['μισάωρο', 30], ['τρία τέταρτα', 45], ['ένα τέταρτο', 15],
    ['ώρα και τέταρτο', 75], ['μία ώρα και ένα τέταρτο', 75], ['1 ώρα και 15', 75], ['1 ώρα και 15 λεπτά', 75],
    ['δυόμισι ώρες', 150], ['2,5 ώρες', 150], ['2 ώρες και 30 λεπτά', 150], ['δυο ώρες και 15', 135],
  ];
  test('each one in a sentence gives its minutes', () => {
    const { ClientCommand } = loadApp();
    const wrong = CASES.map(([said, min]) => [said, min, ClientCommand.parseNew('Νέος πελάτης Γιώργος Παπάς, ' + said + ' την εβδομάδα', []).minutes])
      .filter(([, min, got]) => got !== min);
    assert.deepStrictEqual(wrong, []);
  });
  test('a house number before "ώρα" is not hours, and "και" before a range is not minutes', () => {
    const { ClientCommand } = loadApp();
    assert.equal(ClientCommand.parseNew('νέα μαθήτρια Κατερίνα, Ερμού 5, ώρα και τέταρτο, δύο φορές', []).minutes, 75);
    const d = ClientCommand.parseNew('νέος πελάτης Πέτρος, Αγίου Νικολάου 15, 2 ώρες και 5 με 7 δεν μπορεί Πέμπτη', []);
    assert.equal(d.minutes, 120);
    const m = ClientCommand.parseNew('Νέος πελάτης Μαρία Παπαδοπούλου Κορίνθου 52 Πάτρα 1,5 ώρα 2 φορές δεν μπορεί Τρίτη 5,30 με 7', []);
    assert.equal(m.minutes, 90); assert.equal(m.address, 'Κορίνθου 52 Πάτρα');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(m.cannot)), [{ days: [2], start: 1050, end: 1140 }]);
  });
});

describe('nothing sticks out on a narrow phone (checked in a browser at 320–1280 px, 4 languages)', () => {
  const css = () => require('fs').readFileSync(require('path').join(__dirname, '..', 'css', 'app.css'), 'utf8');
  const rule = (c, sel) => { const m = new RegExp('(^|[\\n}])' + sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\{').exec(c); if(!m) return ''; const i = m.index + m[1].length; return c.slice(i, c.indexOf('}', i) + 1); };
  test('the tour: no pulsing ring, and on a narrow phone Back is an arrow so Skip, Back and Next fit', () => {
    const c = css(), src = require('./harness').appSource();
    assert.ok(!/tourRing/.test(c) && !/\.tour-hole::after/.test(c), 'the lit spot does not pulse');
    assert.match(c, /@media \(max-width:379px\)\{[^\n]*\.tour-back-i\{display:inline\}\.tour-back-t\{display:none\}/);
    assert.match(src, /class="tour-back"[^>]*aria-label="\$\{esc\(t\('tour_back'\)\)\}"><span class="tour-back-i" aria-hidden="true">‹<\/span><span class="tour-back-t">/);
    assert.match(rule(c, '.tour-skip'), /min-width:0/, 'Skip gives way first');
    // the typed example keeps its end in view, as a real field does
    assert.match(src, /typeGhost = \(txt\) => \{[\s\S]*?justifyContent = 'flex-end'/);
  });
  test('the + menu tiles hold the longest word of every language, centred where the arc puts them', () => {
    const c = css(), src = require('./harness').appSource();
    const tile = rule(c, '.fab-item');
    const w = +tile.match(/width:(\d+)px/)[1], ml = +tile.match(/margin:-\d+px 0 0 -(\d+)px/)[1];
    assert.equal(ml * 2, w, 'centred on its point');
    assert.ok(w >= 92, 'wide enough for «Rendez-vous» and «Appointment» (81 px at 12.5 px bold)');
    const pad = +src.match(/R = 132, pad = (\d+);/)[1];
    assert.ok(pad >= w / 2 + 8, 'never touching the edge of the screen');
    assert.ok(+rule(c, '.fab-item span').match(/max-width:(\d+)px/)[1] <= w - 8);
  });
  test('the week shows the length, not the address, and only where it fits; the progress line shows all its words', () => {
    const c = css(), src = require('./harness').appSource();
    assert.ok(!/\.wk-body \.slot-meta \.chip:nth-child\(2\)/.test(c), 'not "the second chip": without a subject that was the address');
    assert.match(c, /\.wk-body \.slot-meta \.chip-dur\{display:inline-flex/);
    assert.match(src, /class="chip chip-gray chip-dur">\$\{slot\._totalDur\}/);
    assert.match(c, /@media \(max-width:419px\)\{\.wk-body \.slot-meta\{display:none\}/, 'on a phone it ran under the lock button');
    const sub = rule(c, '.sched-sub');
    assert.ok(!/nowrap|ellipsis/.test(sub) && /-webkit-line-clamp:2/.test(sub) && /min-height:calc\(2em \* 1\.35\)/.test(sub), sub);
  });
  test('the example banner, the week numbers, the date row and long buttons wrap instead of running off the screen', () => {
    const c = css(), src = require('./harness').appSource();
    assert.match(rule(c, '.demo-banner'), /flex-wrap:wrap/);
    assert.match(src, /class="btn btn-primary demo-banner-end">\$\{esc\(t\('demo_end'\)\)\}/);
    assert.ok(!/white-space:nowrap">\$\{esc\(t\('demo_end'\)\)\}/.test(src));
    assert.match(c, /\.home-stats\{grid-template-columns:repeat\(3,minmax\(0,1fr\)\)!important/);
    assert.match(rule(c, '.btn-full'), /white-space:normal/);
    assert.match(src, /id="plan-date" value="\$\{esc\(date\)\}" style="flex:1;min-width:0"/);
    assert.match(rule(c, '.home-summary'), /flex-wrap:wrap/);
  });
  test('the page says its language, so words break by its rules and screen readers read it right', () => {
    const app = loadApp();
    const de = {}; app.ctx.document.documentElement = de;
    app.state.settings.language = 'de';
    app.ctx.applyLanguageArrays();
    assert.equal(de.lang, 'de');
  });
});

describe('motion that answers a tap', () => {
  const css = () => require('fs').readFileSync(require('path').join(__dirname, '..', 'css', 'app.css'), 'utf8');
  test('a row is the same row whatever its time, so after a new plan it glides instead of popping in', () => {
    const app = loadApp();
    const el = (a) => ({ getAttribute: (k) => a[k] ?? null });
    assert.equal(app.App._flipKey(el({ 'data-swipe': 'slot:3:demo2:15:00:16:00' })), 'slot:3:demo2');
    assert.equal(app.App._flipKey(el({ 'data-swipe': 'slot:3:demo2:17:16:18:16' })), 'slot:3:demo2');
    assert.equal(app.App._flipKey(el({ 'data-swipe': 'job:j1' })), 'job:j1');
    assert.equal(app.App._flipKey(el({ 'data-swipe': 'student:s1' })), 'student:s1');
  });
  test('screens come in from the side of their tab; the tab pill glides; none of it when the phone asks for less motion', () => {
    const c = css(), src = require('./harness').appSource();
    assert.match(src, /const order = \['home', 'schedule-day', 'schedule-week', 'students', 'settings'\];[\s\S]*?b > a \? 'slide-r' : 'slide-l'/);
    assert.match(src, /this\._flipOff = true;[\s\S]*?finally\{ this\._flipOff = false; \}/, 'a screen drawn afresh does not glide from its last visit');
    assert.match(c, /@keyframes slideFromR\{from\{opacity:0;transform:translateX\(28px\)\}/);
    assert.match(c, /\.nav-ind\{[^}]*transition:transform/, 'a transition, so a second tap turns it round half-way');
    assert.match(c, /@media \(prefers-reduced-motion:reduce\)\{\.nav-ind\{transition:none\}\.screen\.active\.slide-r,\.screen\.active\.slide-l\{animation:none\}\.fold::details-content\{transition:none\}\}/);
    assert.match(src, /if\(this\._flipOff \|\| this\._flipping \|\| !scr \|\| this\._calm\(\)/);
    assert.match(c, /\.fold::details-content\{block-size:0;overflow:hidden;transition:block-size/);
  });
  test('the week numbers on Home carry their value, so a changed one counts to its new value', () => {
    const app = loadApp();
    const html = app.App._homeStatsHtml({ sessions: 'x', clients: 'y' }, 12, 12, { km: 44.5, real: true });
    assert.match(html, /<b class="cnt" data-count="12" data-count-key="hs2">12<\/b>/);
    assert.match(html, /data-count="44\.5" data-count-key="hs5"/);
  });
});

describe('where things are (owner 2026-12-19)', () => {
  test('the saved copy is loaded and kept from Clients, with the other ways to bring clients in, not at the bottom of Settings', () => {
    const src = require('./harness').appSource();
    assert.ok(!/t\('settings_copy_title'\)/.test(src), 'no copy section in Settings');
    const cl = src.slice(src.indexOf('  renderStudents(){'), src.indexOf('  toggleStudentsMap(){'));
    for (const w of ['App.openPasteClients', 'App.openCalendarImport', 'App.importData', 'App.exportData']) assert.ok(cl.includes(`data-click="${w}"`), w);
    const app = loadApp();
    for (const l of ['el', 'en', 'fr', 'de']) assert.ok(!/Settings|Ρυθμίσεις|Réglages|Einstellungen/.test(app.I18N[l].import_not_backup), l);
  });
  test('the AI switch is in the main part of Settings, not under "More settings"', () => {
    const src = require('./harness').appSource();
    const ai = src.indexOf('id="set-ai"'), more = src.indexOf('<details id="set-more"');
    assert.ok(ai > 0 && more > 0 && ai < more, 'before the fold');
    const app = loadApp();
    for (const l of ['el', 'en', 'fr', 'de']) assert.ok(app.I18N[l].settings_ai_title, l);
  });
});

describe('the tour for new people', () => {
  test('nine steps, every text in all four languages, skip and finish are remembered', () => {
    const app = loadApp();
    assert.equal(app.App._tourSteps().length, 9);
    const src = require('./harness').appSource();
    for (const l of ['el', 'en', 'fr', 'de']) {
      const T = app.ctx.I18N ? app.ctx.I18N[l] : null;
      if (!T) continue;
      for (let n = 1; n <= 9; n++) for (const x of ['t', 'b']) assert.ok(T['tour_' + n + '_' + x], l + ' tour_' + n + '_' + x);
      for (const k of ['tour_skip', 'tour_next', 'tour_back', 'tour_done', 'tour_replay', 'tour_replay_hint', 'tour_ex_addr', 'tour_ex_day']) assert.ok(T[k], l + ' ' + k);
    }
    // Owner 2026-12-19: nothing starts by itself. The welcome offers two choices.
    assert.ok(!/tourMaybe/.test(src), 'no tour by force after Get started');
    assert.match(src, /class="ob-demo" data-click="App\._obFinish" data-args="\$\{jsa\(true\)\}"/, 'See an example');
    assert.match(src, /class="ob-demo ob-how" data-click="App\._obTour"/, 'See how it works');
    assert.match(src, /_obTour\(\)\{[\s\S]*?ov\.style\.display = 'none';\s*this\.tourStart\(\);/);
    assert.match(src, /tourEnd\(\)\{[\s\S]*?ov\.style\.display = 'flex';/, 'and back to the welcome after it');
    for (const l of ['el', 'en', 'fr', 'de']) assert.ok(app.I18N[l].ob_how, l);
    assert.match(src, /data-click="App\.tourStart"/, 'and again from Settings');
    const store = {}; app.ctx.localStorage = { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = v; } };
    app.ctx.document.getElementById = () => null;
    app.App.nav = () => {};
    app.App.tourEnd();
    assert.equal(store.rp_tour, '1');
  });
  test('each step lights the real field or button of its screen, and names its button by its own label', () => {
    const app = loadApp();
    const src = require('./harness').appSource();
    const want = ['id="set-home"', 'id="tour-days"', 'id="wday-', 'class="dh-start"', 'class="dh-end"', 'data-click="App.saveSettings"',
      'data-click="App.openStudentDrawer"', 'data-click="App.runAndNotify"', 'id="qn-text"', 'data-click="App.quickNoteAdd"', 'data-click="App.planTheDay"',
      'id="nav-fab"', 'data-screen="home"'];
    for (const w of want) assert.ok(src.includes(w), 'the app has ' + w);
    const steps = app.App._tourSteps();
    const sels = steps.flatMap(s => [s.sel, ...(s.taps || []).map(x => x.sel)]).filter(x => typeof x === 'string').join(' ');
    for (const w of ['#set-home', '#tour-days', '.dh-start', 'App.saveSettings', 'App.openStudentDrawer', 'App.runAndNotify', 'App.quickNoteAdd', 'App.planTheDay', '#nav-fab'])
      assert.ok(sels.includes(w), 'a step shows ' + w);
    // The texts quote the buttons as they read on screen, in every language.
    for (const l of ['el', 'en', 'fr', 'de']) {
      app.state.settings.language = l;
      app.App._tourAt = 3;
      const s4 = app.tf('tour_4_b', { btn: app.t('settings_save'), add: app.t('qn_add') });
      assert.ok(s4.includes(app.t('settings_save')), l + ': ' + s4);
      const s7 = app.tf('tour_7_b', { btn: app.t('day_plan_btn'), add: app.t('qn_add') });
      assert.ok(s7.includes(app.t('day_plan_btn')) && s7.includes(app.t('qn_add')), l + ': ' + s7);
      assert.ok(!/\{/.test(app.t('tour_5_t')), l + ': ' + app.t('tour_5_t'));
    }
  });
});
