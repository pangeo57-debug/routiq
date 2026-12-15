'use strict';
/**
 * Level 4: put the lesson on the wanted day and re-plan THAT day only, plus
 * the per-day overview (green / yellow / orange) that the move panel shows.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { loadApp, student, settings, slot, uiCalls } = require('./harness');

const HERE = { lat: 38.241, lon: 21.731 };
function week(app, { days = [1, 2, 3, 4, 5], sts, sched, extra = {} }) {
  const cfg = settings(Object.assign({ workDays: days }, extra));
  app.setState({ coords: Object.assign({ home: { lat: 38.24, lon: 21.73 } },
    Object.fromEntries(sts.map(s => [s.id, HERE]))), settings: cfg, students: sts, schedule: sched });
  return { cfg, S: app.Scheduler };
}
const hours = (end) => Object.fromEntries([1, 2, 3, 4, 5].map(d => [d, { start: '15:00', end: d === 3 ? end : '22:00' }]));

describe('replanDayOptions', () => {
  // Wednesday 15:00-18:00. B and C sit at 15:30 and 16:45, leaving no hour
  // anywhere. Sliding B to 15:00 and C to 17:00 opens 16:00-17:00 for G.
  // B and C can only be on Wednesday, so no swap to another day exists.
  function scene(app, extraC = {}) {
    const sts = [
      student('G', { days: [1, 2, 3] }),
      student('B', { days: [3] }),
      student('C', Object.assign({ days: [3] }, extraC)),
    ];
    const sched = { 1: [slot('G', '15:00', '16:00')], 2: [], 3: [slot('B', '15:30', '16:30'), slot('C', '16:45', '17:45')], 4: [], 5: [] };
    return Object.assign({ sts, sched }, week(app, { sts, sched, extra: { dayHours: hours('18:00'), travelMargin: 0 } }));
  }

  test('levels 1-3 find nothing, level 4 re-plans Wednesday', () => {
    const app = loadApp();
    const { sts, sched, cfg, S } = scene(app);
    const simple = S.findRescheduleOptions(sched, sts, cfg, { studentId: 'G', day: 1, start: '15:00' }, 3, null);
    assert.equal(simple.options.filter(o => o.level <= 2).length, 0, 'no gap and no swap');
    const l4 = S.replanDayOptions(sched, sts, cfg, { studentId: 'G', day: 1, start: '15:00' }, 3, null);
    assert.ok(l4.length >= 1, 'a re-plan is found');
    const o = l4[0];
    assert.equal(o.level, 4);
    assert.equal(o.kind, 'replan');
    assert.equal(o.moves[0].studentId, 'G');
    assert.ok(o.moves.length >= 2, 'it names who else moves');
    for (const m of o.moves.slice(1)) assert.equal(m.toDay, 3, 'the others stay on Wednesday');
    assert.ok(o.displacedMin > 0);
    const r = S.applyRescheduleOption(sched, sts, cfg, o);
    assert.equal(r.ok, true);
    assert.deepStrictEqual(Array.from(S.verifySchedule(sched, sts, cfg)), []);
    assert.equal(sched[1].length, 0);
    assert.equal(sched[3].length, 3);
    S.restoreDays(sched, r.before);
    assert.equal(sched[1].length, 1, 'undo puts it back');
  });

  test('a locked lesson is never moved', () => {
    const app = loadApp();
    const { sts, sched, cfg, S } = scene(app);
    sched[3][1].locked = true;
    for (const o of S.replanDayOptions(sched, sts, cfg, { studentId: 'G', day: 1, start: '15:00' }, 3, null))
      assert.ok(!o.moves.some(m => m.studentId === 'C'), 'C is locked');
  });

  test('nobody is moved outside their own hours', () => {
    const app = loadApp();
    const { sts, sched, cfg, S } = scene(app);
    sts[2].availability[3] = { on: true, start: '16:45', end: '18:00' };
    sts[1].availability[3] = { on: true, start: '15:30', end: '18:00' };
    const opts = S.replanDayOptions(sched, sts, cfg, { studentId: 'G', day: 1, start: '15:00' }, 3, null);
    assert.ok(opts.length >= 1, 'they can still go later');
    for (const o of opts) {
      const b = o.moves.find(m => m.studentId === 'B'), c = o.moves.find(m => m.studentId === 'C');
      if (b) assert.ok(S.toMin(b.toStart) >= S.toMin('15:30'), 'B not before 15:30');
      if (c) assert.ok(S.toMin(c.toStart) >= S.toMin('16:45'), 'C not before 16:45');
    }
  });
});

describe('dayChoices', () => {
  test('one line per working day, coloured by what it takes', () => {
    const app = loadApp();
    const sts = [
      student('G', { days: [1, 2, 3, 4] }),
      student('B', { days: [3] }),
      student('C', { days: [3] }),
    ];
    const sched = { 1: [slot('G', '15:00', '16:00')], 2: [], 3: [slot('B', '15:30', '16:30'), slot('C', '16:45', '17:45')], 4: [], 5: [] };
    const { cfg, S } = week(app, { sts, sched, extra: { dayHours: hours('18:00'), travelMargin: 0 } });
    const rows = Object.fromEntries(Array.from(S.dayChoices(sched, sts, cfg, { studentId: 'G', day: 1, start: '15:00' })).map(r => [r.day, r]));
    assert.equal(rows[1].status, 'current');
    assert.equal(rows[2].status, 'free');
    assert.equal(rows[3].status, 'replan');
    assert.equal(rows[4].status, 'free');
    assert.equal(rows[5].status, 'force', 'G is not free on Friday: possible only by asking G');
    assert.ok(rows[5].options[0].relax, 'it says it goes outside G\'s hours');
  });

  test('a day that only works by making two days in a row is marked', () => {
    const app = loadApp();
    const sts = [student('G', { days: [1, 2, 3, 4, 5], lessonsPerWeek: 2 })];
    const sched = { 1: [slot('G', '15:00', '16:00')], 2: [], 3: [slot('G', '15:00', '16:00')], 4: [], 5: [] };
    const { cfg, S } = week(app, { sts, sched });
    const rows = Object.fromEntries(Array.from(S.dayChoices(sched, sts, cfg, { studentId: 'G', day: 1, start: '15:00' })).map(r => [r.day, r]));
    assert.equal(rows[2].spacing, true, 'Tuesday sits next to Wednesday');
    assert.equal(rows[4].spacing, true, 'Thursday too');
    assert.equal(rows[5].spacing, false, 'Friday is clean');
    assert.equal(rows[3].status, 'off', 'already there on Wednesday');
  });
});

describe('the day chooser panel', () => {
  test('shows every day with its colour, opens a day, applies a re-plan', () => {
    const app = loadApp();
    const sts = [student('G', { days: [1, 2, 3] }), student('B', { days: [3] }), student('C', { days: [3] })];
    const sched = { 1: [slot('G', '15:00', '16:00')], 2: [slot('B', '15:00', '22:00')], 3: [slot('B', '15:30', '16:30'), slot('C', '16:45', '17:45')], 4: [], 5: [] };
    sts[1].availability[2] = { on: true, start: '15:00', end: '22:00' };
    week(app, { sts, sched, extra: { dayHours: hours('18:00'), travelMargin: 0 } });
    const els = {};
    app.ctx.document.getElementById = (id) => els[id] || (els[id] = {
      style: {}, textContent: '', innerHTML: '', classList: { add() {}, remove() {}, contains() { return false; } }, setAttribute() {} });
    app.Toast.show = () => {};
    assert.equal(app.App.openDayChooser({ studentId: 'G', day: 1, start: '15:00' }), true);
    const html = els['rs-list'].innerHTML;
    assert.match(uiCalls(html), /App\.showDayOptions\(3\)/, 'Wednesday can be opened');
    assert.match(html, /var\(--orange/, 'orange for a re-plan');
    app.App.showDayOptions(3);
    assert.match(uiCalls(els['rs-list'].innerHTML), /App\.applyRescheduleOption\(0\)/);
    app.App.applyRescheduleOption(0);
    const st = app.state;
    assert.equal(st.schedule[1].length, 0);
    assert.ok(st.schedule[3].some(x => x.studentId === 'G'));
  });
});

describe('forceDayOptions (level 5): what it would take', () => {
  // Wednesday 15:00-18:00 is full: B 15-16, C 16-17, D 17-18, each free only then.
  function full(app, cDays) {
    const sts = [
      student('G', { days: [1, 3] }),
      student('B', { days: [3] }), student('C', { days: cDays }), student('D', { days: [3] }),
    ];
    sts[1].availability[3] = { on: true, start: '15:00', end: '16:00' };
    sts[3].availability[3] = { on: true, start: '17:00', end: '18:00' };
    sts[2].availability[3] = { on: true, start: '16:00', end: '17:00' };
    const sched = { 1: [slot('G', '15:00', '16:00')], 2: [], 3: [slot('B', '15:00', '16:00'), slot('C', '16:00', '17:00'), slot('D', '17:00', '18:00')], 4: [], 5: [] };
    return Object.assign({ sts, sched }, week(app, { sts, sched, extra: { dayHours: hours('18:00'), travelMargin: 0 } }));
  }

  test('someone is sent to another day, preferring a day that already changes', () => {
    const app = loadApp();
    const { sts, sched, cfg, S } = full(app, [1, 3, 4]);
    assert.equal(S.replanDayOptions(sched, sts, cfg, { studentId: 'G', day: 1, start: '15:00' }, 3).length, 0, 'no level 4');
    const o = S.forceDayOptions(sched, sts, cfg, { studentId: 'G', day: 1, start: '15:00' }, 3)[0];
    assert.ok(o, 'level 5 finds a way');
    const ev = o.moves.find(m => m.role === 'evicted');
    assert.ok(ev, 'someone leaves Wednesday');
    assert.equal(ev.toDay, 1, 'to Monday, which the move already frees: only two days change');
    assert.equal(o.touchedDays.length, 2);
    assert.equal(ev.toStart, '15:00', 'into the place G leaves');
    assert.equal(o.swapWith, ev.name, 'and it is called a swap');
  });

  test('outside the person\'s own hours: offered, flagged, hours stretched on apply, back on undo', () => {
    const app = loadApp();
    const sts = [student('G', { days: [1, 2] })];
    const sched = { 1: [slot('G', '15:00', '16:00')], 2: [], 3: [], 4: [], 5: [] };
    const { cfg, S } = week(app, { sts, sched });
    const o = S.forceDayOptions(sched, sts, cfg, { studentId: 'G', day: 1, start: '15:00' }, 3)[0];
    assert.ok(o && o.relax, 'Wednesday is not one of G\'s days, but it can be asked');
    const r = S.applyRescheduleOption(sched, sts, cfg, o);
    assert.equal(r.ok, true);
    assert.equal(sts[0].availability[3].on, true, 'G\'s Wednesday is now open');
    assert.deepStrictEqual(Array.from(S.verifySchedule(sched, sts, cfg)), []);
    S.restoreDays(sched, r.before, sts, r.availability);
    assert.equal(sched[1].length, 1);
    assert.equal(!!(sts[0].availability[3] && sts[0].availability[3].on), false, 'and closed again');
  });
});

describe('bumpDayOptions: the last resort', () => {
  test('a day nothing else can fix still gets an answer: who steps out', () => {
    const app = loadApp();
    // Wednesday 15-18 holds B, C, D, each free only in their hour and on no
    // other day: nobody can move anywhere. G is free on Wednesday.
    const sts = [student('G', { days: [1, 3] }), student('B', { days: [3] }), student('C', { days: [3] }), student('D', { days: [3] })];
    sts[1].availability[3] = { on: true, start: '15:00', end: '16:00' };
    sts[2].availability[3] = { on: true, start: '16:00', end: '17:00' };
    sts[3].availability[3] = { on: true, start: '17:00', end: '18:00' };
    const sched = { 1: [slot('G', '15:00', '16:00')], 2: [], 3: [slot('B', '15:00', '16:00'), slot('C', '16:00', '17:00'), slot('D', '17:00', '18:00')], 4: [], 5: [] };
    const { cfg, S } = week(app, { sts, sched, extra: { dayHours: hours('18:00'), travelMargin: 0 } });
    const ref = { studentId: 'G', day: 1, start: '15:00' };
    assert.equal(S.forceDayOptions(sched, sts, cfg, ref, 3).length, 0, 'nobody can go elsewhere');
    const o = S.bumpDayOptions(sched, sts, cfg, ref, 3)[0];
    assert.ok(o, 'but G can still go there');
    assert.equal(o.bumped.length, 1, 'pushing out one');
    assert.equal(o.recalc, true);
    const rows = Object.fromEntries(Array.from(S.dayChoices(sched, sts, cfg, ref)).map(r => [r.day, r]));
    assert.equal(rows[3].status, 'force', 'never "does not fit" on a day G is free');
    const r = S.applyRescheduleOption(sched, sts, cfg, o);
    assert.equal(r.ok, true);
    assert.ok(sched[3].some(x => x.studentId === 'G'));
    assert.equal(sched[3].length, 3, 'one stepped out, G in');
  });
});

describe('final per-day polish keeps locks', () => {
  test('polishDays through lockSplit never moves a locked lesson and never costs more', async () => {
    const app = loadApp();
    const sts = ['A', 'B', 'C', 'D'].map(id => student(id, {}));
    const sched = { 1: [slot('A', '15:00', '16:00'), slot('B', '16:30', '17:30'), slot('C', '18:00', '19:00'), slot('D', '19:30', '20:30')], 2: [], 3: [], 4: [], 5: [] };
    sched[1][2].locked = true;
    const { cfg, S } = week(app, { sts, sched });
    app.state.coords = { home: { lat: 38.24, lon: 21.73 }, A: { lat: 38.20, lon: 21.70 }, B: { lat: 38.30, lon: 21.80 }, C: { lat: 38.21, lon: 21.71 }, D: { lat: 38.29, lon: 21.79 } };
    const before = S.dayCost(sched[1], 1, cfg);
    const lk = S.lockSplit(sts, sched, cfg);
    for (const [v, real] of Object.entries(lk.alias)) app.state.coords[v] = app.state.coords[real];
    app.state.idAlias = lk.alias;
    await S.polishDays(lk.schedule, lk.students, cfg, 300);
    const out = S.lockJoin(lk.schedule, lk.alias);
    app.state.idAlias = null;
    const c = out[1].find(x => x.studentId === 'C');
    assert.equal(c.start, '18:00'); assert.equal(c.locked, true);
    assert.ok(S.dayCost(out[1], 1, cfg) <= before + 1e-6);
    assert.equal(out[1].length, 4);
  });
});
