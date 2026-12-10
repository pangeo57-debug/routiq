// A client's own window ("available 09:00-12:00", "after 17:00"): the week
// planner keeps them inside it, or reports them with the reason. Patras set of
// the acceptance test: 8 clients, Friday, 09:00-20:00, 60 min each.
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { loadApp, student, settings } = require('./harness');

const PATRAS = {
  home: { lat: 38.2466, lon: 21.7346 },
  A: { lat: 38.2455, lon: 21.7346 }, // Riga Feraiou 120
  B: { lat: 38.2330, lon: 21.7250 }, // Akti Dymaion 80
  C: { lat: 38.2480, lon: 21.7380 }, // Korinthou 300
  D: { lat: 38.2900, lon: 21.7890 }, // Panepistimio Rio
  E: { lat: 38.2470, lon: 21.7360 }, // Maizonos 110
  F: { lat: 38.2490, lon: 21.7330 }, // Agiou Nikolaou 60
  G: { lat: 38.2465, lon: 21.7350 }, // Ermou 45
  H: { lat: 38.1700, lon: 21.6700 }, // Vrachneika
};
const toMin = (x) => { const [h, m] = x.split(':').map(Number); return h * 60 + m; };

function setup(win) {
  const app = loadApp();
  const cfg = settings({ workDays: [5], dayHours: { 5: { start: '09:00', end: '20:00' } } });
  app.setState({ settings: { ...app.defaultSettings(), ...cfg } });
  const sts = 'ABCDEFGH'.split('').map((k) => {
    const st = student(k, { days: [5], lessonsPerWeek: 1, lessonDuration: 60 });
    st.availWindow = win[k];
    st.availability = app.App.computeAvailabilityFromExceptions([], null, st.availWindow);
    return st;
  });
  return { app, cfg, sts, coords: { ...PATRAS } };
}

describe('per-client available window', () => {
  test('the window becomes the client\'s availability, inside the working hours', () => {
    const { sts } = setup({ D: { start: '09:00', end: '12:00' }, H: { start: '17:00', end: '' } });
    const d = sts.find((s) => s.id === 'D').availability[5], h = sts.find((s) => s.id === 'H').availability[5];
    assert.deepStrictEqual([d.start, d.end], ['09:00', '12:00']);
    assert.deepStrictEqual([h.start, h.end], ['17:00', '20:00']);
  });

  test('Friday: D before 12:00, H at/after 17:00, everyone placed', async () => {
    const { app, cfg, sts, coords } = setup({ D: { start: '09:00', end: '12:00' }, H: { start: '17:00', end: '20:00' } });
    const out = await app.Scheduler.optimizeWeek({ students: sts, settings: cfg, coords, attempts: 1, warm: null, timeScale: 0.05 });
    const fri = (out.schedule || out)[5] || [];
    const at = (id) => fri.find((e) => e.studentId === id);
    assert.equal(fri.length, 8, 'all 8 on Friday');
    assert.ok(toMin(at('D').end) <= toMin('12:00'), 'D ends by 12:00: ' + at('D').start);
    assert.ok(toMin(at('H').start) >= toMin('17:00'), 'H starts at/after 17:00: ' + at('H').start);
  });

  test('a window too small to fit is reported with its reason, never placed outside', async () => {
    const { app, cfg, sts, coords } = setup({ D: { start: '09:00', end: '09:30' } });
    const out = await app.Scheduler.optimizeWeek({ students: sts, settings: cfg, coords, attempts: 1, warm: null, timeScale: 0.05 });
    const fri = (out.schedule || out)[5] || [];
    assert.ok(!fri.some((e) => e.studentId === 'D'), 'D is not placed outside 09:00-09:30');
    const why = app.App.windowReason(sts.find((s) => s.id === 'D'));
    assert.match(why, /09:30/);
  });
});

describe('typed 24-hour times', () => {
  test('09:00, 9, 930, 17.30 and 1730 all read as 24-hour times; nonsense is refused', () => {
    const { app } = setup({});
    const n = (v) => app.App.normTime(v);
    assert.equal(n('09:00'), '09:00'); assert.equal(n('9'), '09:00'); assert.equal(n('930'), '09:30');
    assert.equal(n('17.30'), '17:30'); assert.equal(n('1730'), '17:30'); assert.equal(n('15:00'), '15:00');
    assert.equal(n(''), ''); assert.equal(n('25:00'), null); assert.equal(n('9pm'), null);
  });
  test('no field asks the phone for its 12-hour picker any more', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'js', 'app.js'), 'utf8');
    assert.ok(!src.includes('type="time"'));
  });
});

describe('leaving the example', () => {
  test('"Start with my own" clears every job and obligation made during the example', () => {
    const { app } = setup({});
    app.App.nav = () => {}; app.Toast.show = () => {};
    app.setState({ students: [], jobs: [{ id: 'j1', name: 'odontiatros', address: 'Ermou 1, Athens', date: '2026-12-11' }, { id: 'j2', kind: 'errand', name: 'bank', date: '2026-12-11' }] });
    app.state.settings.demo = true;
    app.App.endDemo();
    assert.equal(app.state.jobs.length, 0);
  });
});

describe('one and many', () => {
  test('"1 δουλειά", "2 δουλειές"', () => {
    const { app } = setup({});
    const tf = app.ctx.tf || app.tf;
    assert.match(tf('day_jobs_count', { n: 1, date: 'x' }), /^1 δουλειά /);
    assert.match(tf('day_jobs_count', { n: 2, date: 'x' }), /^2 δουλειές /);
  });
});
